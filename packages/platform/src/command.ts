import {Array as EffectArray} from 'effect';
import {Cause, Context, Deferred, Effect, Exit, Layer, Option, Queue, Schema, Scope, Sink, Stdio, Stream} from 'effect';
import * as ChildProcess from 'effect/process/ChildProcess';
import * as CommandLine from 'effect/process/CommandLine';
import {ChildProcessSpawner} from 'effect/process/ChildProcessSpawner';
import {redactSensitiveText} from '@threadnote/platform/scrubber';
import {ChildEnvironmentPolicy, type ChildEnvironmentPolicyShape} from './child-environment-policy.js';
import {SystemInfo, type SystemInfoShape} from './system.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface CommandOptions {
  readonly allowFailure?: boolean;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** @internal Permit one explicitly selected private index for a Git child. */
  readonly trustedGitIndexFile?: string;
  readonly input?: Uint8Array;
  /**
   * @internal `execute` only, in place of `input`: spawn now and write stdin when this completes. `timeoutMs` bounds
   * the wait for it; from then on the completed `timeoutMs` bounds the command. A prestarted worker loads its code
   * before its request, while the request's own deadline still bounds the request. Here a zero timeout is not
   * caller-owned: it ends the command at once.
   */
  readonly deferredInput?: Deferred.Deferred<CommandDeferredInput>;
  /** Set to zero to collect output without a byte ceiling. */
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
  /** @internal Request-owned native reads reserve this termination grace inside their deadline. */
  readonly forceKillAfterMilliseconds?: number;
  /** @internal A native-read worker's children inherit its owned process group. */
  readonly detached?: boolean;
  /** @internal Private stdin/stdout protocols must not copy response payloads into failure diagnostics. */
  readonly sensitiveOutput?: boolean;
  /** @internal Refuse native-read results until scoped cleanup has observed actual owned exit. */
  readonly verifyOwnedProcessExit?: 'leader' | 'group';
  /**
   * @internal `execute` only: observe each complete stdout line as it arrives, before any timeout.
   * Lines longer than `COMMAND_STDOUT_LINE_OBSERVER_CHARACTERS` are skipped. No line is kept on any error.
   */
  readonly onStdoutLine?: (line: string) => void;
}

export interface CommandDeferredInput {
  readonly input: Uint8Array;
  readonly timeoutMs: number;
}

export interface BinaryCommandResult {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: Uint8Array;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}

export interface CommandInvocation {
  readonly args: readonly string[];
  readonly executable: string;
  readonly shell?: string;
}

/** Spawn settings of a long-lived framed child; each request then carries its own bounds. */
/** Failure diagnostics of a session never copy its stdout or stderr. */
export interface CommandSessionOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly forceKillAfterMilliseconds?: number;
  /** Refuse to report a clean close or a failed request until the owned process has exited. */
  readonly verifyOwnedProcessExit?: 'leader' | 'group';
}

export interface CommandSessionRequestOptions {
  /** Bytes of the one response line, without its newline. Zero means no ceiling. */
  readonly maxOutputBytes: number;
  /** Zero means the caller owns cancellation. */
  readonly timeoutMs: number;
}

/**
 * One owned child that answers newline-framed requests on stdin with exactly one stdout line each, in order.
 * Requests do not overlap. Any failed, timed-out, over-limit or interrupted request ends the whole session: the
 * child is killed and its exit verified, and every later request fails. Start a new session for the next request.
 * Opening is uninterruptible, so a spawned child always reaches its owner, which must close or kill it.
 */
export interface CommandSession {
  readonly processId: number;
  readonly request: (
    input: Uint8Array,
    options: CommandSessionRequestOptions,
  ) => Effect.Effect<string, CommandExecutionError>;
  /** True until a request fails, the child ends its output or the session closes. */
  readonly usable: () => boolean;
  /** Ends stdin, waits a bounded grace for the child to exit, kills it if needed and verifies owned exit. */
  readonly close: Effect.Effect<void, CommandCleanupUnconfirmed>;
  /** Kills the child at once, for example after the caller rejected a response, and verifies owned exit. */
  readonly kill: Effect.Effect<void, CommandCleanupUnconfirmed>;
}

export interface DetachedCommandOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Preserve only a valid current alias for one declared Threadnote child. */
  readonly intendedChild?: string;
}

export interface StreamingCommandOptions {
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Inherit child stdout/stderr from this process. Only safe on a live TTY;
   * detached auto-update workers inherit ignored stdio and must pipe so
   * failures can be captured.
   */
  readonly inheritOutput?: boolean;
  /**
   * Inherit child stdin. Independent of `inheritOutput` so `threadnote update | tee`
   * can still answer prompts while piping logs. Detached workers leave this
   * unset so stdin is ignored.
   */
  readonly inheritStdin?: boolean;
  readonly maxOutputChars?: number;
}

const CommandFields = {
  args: Schema.Array(Schema.String),
  executable: Schema.String,
  message: Schema.String,
};

export class CommandFailed extends Schema.TaggedError<CommandFailed, {readonly brand: unique symbol}>()(
  'CommandFailed',
  {
    ...CommandFields,
    exitCode: Schema.Finite,
    stderr: Schema.String,
    stdout: Schema.String,
  },
) {}

export class CommandTimedOut extends Schema.TaggedError<CommandTimedOut, {readonly brand: unique symbol}>()(
  'CommandTimedOut',
  {
    ...CommandFields,
    timeoutMs: Schema.Finite,
  },
) {}

const COMMAND_STDOUT_LINE_OBSERVER_CHARACTERS = 4096;

export class CommandOutputLimitExceeded extends Schema.TaggedError<
  CommandOutputLimitExceeded,
  {readonly brand: unique symbol}
>()('CommandOutputLimitExceeded', {
  ...CommandFields,
  maxOutputBytes: Schema.Finite,
}) {}

export class CommandSpawnFailed extends Schema.TaggedError<CommandSpawnFailed, {readonly brand: unique symbol}>()(
  'CommandSpawnFailed',
  {
    ...CommandFields,
    cause: Schema.Defect(),
  },
) {}

export class CommandCleanupUnconfirmed extends Schema.TaggedError<
  CommandCleanupUnconfirmed,
  {readonly brand: unique symbol}
>()('CommandCleanupUnconfirmed', CommandFields) {}

export type CommandExecutionError =
  CommandFailed | CommandOutputLimitExceeded | CommandSpawnFailed | CommandTimedOut | CommandCleanupUnconfirmed;

export class CommandExecutor extends Context.Service<
  CommandExecutor,
  {
    readonly execute: (
      executable: string,
      args: readonly string[],
      options?: CommandOptions,
    ) => Effect.Effect<CommandResult, CommandExecutionError>;
    readonly executeBytes?: (
      executable: string,
      args: readonly string[],
      options?: CommandOptions,
    ) => Effect.Effect<BinaryCommandResult, CommandExecutionError>;
    readonly executeStreaming: (
      executable: string,
      args: readonly string[],
      options?: StreamingCommandOptions,
    ) => Effect.Effect<CommandResult>;
    readonly spawnDetached?: (
      executable: string,
      args: readonly string[],
      options?: DetachedCommandOptions,
    ) => Effect.Effect<boolean>;
    /** Adapters without it have no long-lived children; callers fall back to one `execute` per request. */
    readonly openSession?: (
      executable: string,
      args: readonly string[],
      options?: CommandSessionOptions,
    ) => Effect.Effect<CommandSession, CommandSpawnFailed>;
  }
>()('@threadnote/platform/command/CommandExecutor') {
  static readonly layer = Layer.effect(
    CommandExecutor,
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner;
      const stdio = yield* Stdio.Stdio;
      const system = yield* SystemInfo;
      const childEnvironmentPolicy = yield* ChildEnvironmentPolicy;
      return CommandExecutor.of({
        execute: (executable, args, options) =>
          executeCommand(executable, args, options, system, childEnvironmentPolicy).pipe(
            Effect.provideService(ChildProcessSpawner, childProcessSpawner),
          ),
        executeBytes: (executable, args, options) =>
          executeBinaryCommand(executable, args, options, system, childEnvironmentPolicy).pipe(
            Effect.provideService(ChildProcessSpawner, childProcessSpawner),
          ),
        executeStreaming: (executable, args, options) =>
          executeStreamingCommand(executable, args, options, system, childEnvironmentPolicy).pipe(
            Effect.provideService(ChildProcessSpawner, childProcessSpawner),
            Effect.provideService(Stdio.Stdio, stdio),
          ),
        spawnDetached: (executable, args, options) =>
          spawnDetachedCommand(executable, args, options ?? {}, system, childEnvironmentPolicy).pipe(
            Effect.provideService(ChildProcessSpawner, childProcessSpawner),
          ),
        openSession: (executable, args, options) =>
          openCommandSession(executable, args, options ?? {}, system, childEnvironmentPolicy).pipe(
            Effect.provideService(ChildProcessSpawner, childProcessSpawner),
            Effect.uninterruptible,
          ),
      });
    }),
  );
}

export const runCommandEffect = Effect.fn('runCommandEffect')(function* (
  executable: string,
  args: readonly string[],
  options: CommandOptions = {},
) {
  const command = yield* CommandExecutor;
  return yield* command.execute(executable, args, options);
});

export const runBinaryCommandEffect = Effect.fn('runBinaryCommandEffect')(function* (
  executable: string,
  args: readonly string[],
  options: CommandOptions = {},
) {
  const command = yield* CommandExecutor;
  if (!command.executeBytes) {
    return yield* CommandSpawnFailed.make({
      args,
      cause: new Error('The configured command adapter does not support binary output.'),
      executable,
      message: 'The configured command adapter does not support binary output.',
    });
  }
  return yield* command.executeBytes(executable, args, options);
});

export const runStreamingCommandEffect = Effect.fn('runStreamingCommandEffect')(function* (
  executable: string,
  args: readonly string[],
  options: StreamingCommandOptions = {},
) {
  const command = yield* CommandExecutor;
  return yield* command.executeStreaming(executable, args, options);
});

export const runDetachedCommandEffect = Effect.fn('runDetachedCommandEffect')(function* (
  executable: string,
  args: readonly string[],
  options: DetachedCommandOptions = {},
) {
  const command = yield* CommandExecutor;
  if (!command.spawnDetached) return false;
  return yield* command.spawnDetached(executable, args, options);
});

const executeCommand = Effect.fn('CommandExecutor.execute')(function* (
  executable: string,
  args: readonly string[],
  options: CommandOptions = {},
  system: SystemInfoShape,
  childEnvironmentPolicy: ChildEnvironmentPolicyShape,
) {
  const environment = system.environment();
  const maxOutputBytes = options.maxOutputBytes ?? commandMaxOutputBytes(environment);
  const timeoutMs = options.timeoutMs ?? commandTimeoutMs(environment);
  const command = formatCommandDisplay(executable, args);
  const safeArgs = redactCommandArgs(args);
  const safeExecutable = redactSensitiveText(executable);
  const spawnFailed = (cause: unknown) => commandSpawnFailure(command, safeExecutable, safeArgs, cause);
  const outputExceeded = CommandOutputLimitExceeded.make({
    args: safeArgs,
    executable: safeExecutable,
    maxOutputBytes,
    message: `${command} exceeded output limit of ${maxOutputBytes} bytes`,
  });
  let ownedProcessId: number | undefined;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const invocation = yield* Effect.try({
        try: () =>
          resolveCommandInvocation(
            executable,
            args,
            system.platform,
            environment.ComSpec ?? environment.COMSPEC ?? 'cmd.exe',
          ),
        catch: spawnFailed,
      });
      const handle = yield* ChildProcess.make(invocation.executable, [...invocation.args], {
        cwd: options.cwd,
        env: commandEnvironment(
          executable,
          options.env,
          environment,
          childEnvironmentPolicy,
          options.trustedGitIndexFile,
        ),
        forceKillAfter: options.forceKillAfterMilliseconds ?? 1000,
        detached: options.detached,
        shell: invocation.shell,
        stdin:
          options.deferredInput !== undefined
            ? Stream.fromEffect(Effect.map(Deferred.await(options.deferredInput), deferred => deferred.input))
            : options.input
              ? Stream.make(options.input)
              : 'ignore',
      }).pipe(Effect.mapError(spawnFailed));
      ownedProcessId = Number(handle.pid);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectCommandOutput(
            handle.stdout,
            maxOutputBytes,
            outputExceeded,
            options.onStdoutLine === undefined ? undefined : stdoutLineObserver(options.onStdoutLine),
          ).pipe(Effect.mapError(cause => (Schema.is(CommandOutputLimitExceeded)(cause) ? cause : spawnFailed(cause)))),
          collectCommandOutput(handle.stderr, maxOutputBytes, outputExceeded).pipe(
            Effect.mapError(cause => (Schema.is(CommandOutputLimitExceeded)(cause) ? cause : spawnFailed(cause))),
          ),
          handle.exitCode.pipe(Effect.mapBoth({onSuccess: Number, onFailure: spawnFailed})),
        ],
        {concurrency: 'unbounded'},
      );
      const result = {exitCode, stderr, stdout};
      if (exitCode === 0) {
        return result;
      }
      return yield* CommandFailed.make({
        args: safeArgs,
        executable: safeExecutable,
        exitCode,
        message: options.sensitiveOutput
          ? `${command} failed.`
          : redactSensitiveText(`${command} failed: ${stderr || stdout}`),
        stderr: options.sensitiveOutput ? '' : redactSensitiveText(stderr),
        stdout: options.sensitiveOutput ? '' : redactSensitiveText(stdout),
      });
    }),
  );
  const timedOut = CommandTimedOut.make({
    args: safeArgs,
    executable: safeExecutable,
    message: `${command} timed out after ${timeoutMs}ms`,
    timeoutMs,
  });
  const deferredInput = options.deferredInput;
  // Both phases end like `timeoutOrElse`: the losing command is interrupted and its scope kills the process.
  const deferredDeadline =
    deferredInput === undefined
      ? undefined
      : Deferred.await(deferredInput).pipe(
          Effect.timeoutOption(Math.max(0, timeoutMs)),
          Effect.flatMap(started =>
            Option.isNone(started)
              ? Effect.fail(timedOut)
              : Effect.sleep(Math.max(0, started.value.timeoutMs)).pipe(
                  Effect.andThen(
                    Effect.fail(
                      CommandTimedOut.make({
                        args: safeArgs,
                        executable: safeExecutable,
                        message: `${command} timed out after ${started.value.timeoutMs}ms`,
                        timeoutMs: started.value.timeoutMs,
                      }),
                    ),
                  ),
                ),
          ),
        );
  const bounded = verifyOwnedCommandExit(
    deferredDeadline !== undefined
      ? Effect.raceFirst(run, deferredDeadline)
      : timeoutMs <= 0
        ? run
        : run.pipe(
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () => Effect.fail(timedOut),
            }),
          ),
    () => ownedProcessId,
    options,
    system,
    {args: safeArgs, executable: safeExecutable, message: `${command} cleanup could not confirm owned process exit.`},
  );
  return yield* options.allowFailure === true
    ? bounded.pipe(Effect.catch(error => Effect.succeed(commandErrorResult(error))))
    : bounded;
});

const executeBinaryCommand = Effect.fn('CommandExecutor.executeBinary')(function* (
  executable: string,
  args: readonly string[],
  options: CommandOptions = {},
  system: SystemInfoShape,
  childEnvironmentPolicy: ChildEnvironmentPolicyShape,
) {
  const environment = system.environment();
  const maxOutputBytes = options.maxOutputBytes ?? commandMaxOutputBytes(environment);
  const timeoutMs = options.timeoutMs ?? commandTimeoutMs(environment);
  const command = formatCommandDisplay(executable, args);
  const safeArgs = redactCommandArgs(args);
  const safeExecutable = redactSensitiveText(executable);
  const spawnFailed = (cause: unknown) => commandSpawnFailure(command, safeExecutable, safeArgs, cause);
  const outputExceeded = CommandOutputLimitExceeded.make({
    args: safeArgs,
    executable: safeExecutable,
    maxOutputBytes,
    message: `${command} exceeded output limit of ${maxOutputBytes} bytes`,
  });
  let ownedProcessId: number | undefined;
  const run = Effect.scoped(
    Effect.gen(function* () {
      const invocation = yield* Effect.try({
        try: () =>
          resolveCommandInvocation(
            executable,
            args,
            system.platform,
            environment.ComSpec ?? environment.COMSPEC ?? 'cmd.exe',
          ),
        catch: spawnFailed,
      });
      const handle = yield* ChildProcess.make(invocation.executable, [...invocation.args], {
        cwd: options.cwd,
        env: commandEnvironment(
          executable,
          options.env,
          environment,
          childEnvironmentPolicy,
          options.trustedGitIndexFile,
        ),
        forceKillAfter: options.forceKillAfterMilliseconds ?? 1000,
        detached: options.detached,
        shell: invocation.shell,
        stdin: options.input ? Stream.make(options.input) : 'ignore',
      }).pipe(Effect.mapError(spawnFailed));
      ownedProcessId = Number(handle.pid);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectCommandBytes(handle.stdout, maxOutputBytes, outputExceeded).pipe(
            Effect.mapError(cause => (Schema.is(CommandOutputLimitExceeded)(cause) ? cause : spawnFailed(cause))),
          ),
          collectCommandOutput(handle.stderr, maxOutputBytes, outputExceeded).pipe(
            Effect.mapError(cause => (Schema.is(CommandOutputLimitExceeded)(cause) ? cause : spawnFailed(cause))),
          ),
          handle.exitCode.pipe(Effect.mapBoth({onSuccess: Number, onFailure: spawnFailed})),
        ],
        {concurrency: 'unbounded'},
      );
      if (exitCode === 0) {
        return {exitCode, stderr, stdout};
      }
      const decoded = new TextDecoder().decode(stdout);
      return yield* CommandFailed.make({
        args: safeArgs,
        executable: safeExecutable,
        exitCode,
        message: options.sensitiveOutput
          ? `${command} failed.`
          : redactSensitiveText(`${command} failed: ${stderr || decoded}`),
        stderr: options.sensitiveOutput ? '' : redactSensitiveText(stderr),
        stdout: options.sensitiveOutput ? '' : redactSensitiveText(decoded),
      });
    }),
  );
  const timedOut = CommandTimedOut.make({
    args: safeArgs,
    executable: safeExecutable,
    message: `${command} timed out after ${timeoutMs}ms`,
    timeoutMs,
  });
  return yield* verifyOwnedCommandExit(
    timeoutMs <= 0
      ? run
      : run.pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () => Effect.fail(timedOut),
          }),
        ),
    () => ownedProcessId,
    options,
    system,
    {args: safeArgs, executable: safeExecutable, message: `${command} cleanup could not confirm owned process exit.`},
  );
});

/** How long `close` waits for a session child to exit by itself after its stdin ends. */
const COMMAND_SESSION_CLOSE_GRACE_MILLISECONDS = 1000;

type SessionMessage =
  | {readonly _tag: 'line'; readonly line: string}
  | {readonly _tag: 'limit'}
  | {readonly _tag: 'unrequested'}
  | {readonly _tag: 'ended'};

const NEWLINE = 10;

const openCommandSession = Effect.fn('CommandExecutor.openSession')(function* (
  executable: string,
  args: readonly string[],
  options: CommandSessionOptions,
  system: SystemInfoShape,
  childEnvironmentPolicy: ChildEnvironmentPolicyShape,
) {
  const environment = system.environment();
  const command = formatCommandDisplay(executable, args);
  const safeArgs = redactCommandArgs(args);
  const safeExecutable = redactSensitiveText(executable);
  const spawnFailed = (cause: unknown) => commandSpawnFailure(command, safeExecutable, safeArgs, cause);
  const invocation = yield* Effect.try({
    try: () =>
      resolveCommandInvocation(
        executable,
        args,
        system.platform,
        environment.ComSpec ?? environment.COMSPEC ?? 'cmd.exe',
      ),
    catch: spawnFailed,
  });
  const scope = yield* Scope.make();
  const stdin = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const messages = yield* Queue.unbounded<SessionMessage>();
  const handle = yield* ChildProcess.make(invocation.executable, [...invocation.args], {
    env: commandEnvironment(executable, options.env, environment, childEnvironmentPolicy),
    forceKillAfter: options.forceKillAfterMilliseconds ?? 1000,
    shell: invocation.shell,
    stdin: Stream.fromQueue(stdin),
  }).pipe(
    Scope.provide(scope),
    Effect.mapError(spawnFailed),
    Effect.onError(() => Scope.close(scope, Exit.void)),
  );
  const processId = Number(handle.pid);
  let state: 'idle' | 'busy' | 'closed' = 'idle';
  // The current request's ceiling; output while no request waits is a protocol fault and ends the session.
  let limit: number | undefined;
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let overflowed = false;
  // Set once the child can serve no further request, even if that happens while a request is still settling.
  let retired = false;
  // Output past the request's ceiling, or with no request waiting, ends the session like an exited child.
  const refuse = () => {
    overflowed = true;
    retired = true;
    const tag = limit === undefined ? ('unrequested' as const) : ('limit' as const);
    if (state === 'idle') state = 'closed';
    return Queue.offer(messages, {_tag: tag});
  };
  const reader = handle.stdout.pipe(
    Stream.runForEach(chunk =>
      Effect.gen(function* () {
        if (overflowed) return;
        let start = 0;
        for (let index = chunk.indexOf(NEWLINE); index !== -1; index = chunk.indexOf(NEWLINE, start)) {
          const part = chunk.subarray(start, index);
          start = index + 1;
          if (limit === undefined || (limit > 0 && pendingBytes + part.byteLength > limit)) {
            return yield* refuse();
          }
          const bytes = new Uint8Array(pendingBytes + part.byteLength);
          let offset = 0;
          for (const piece of pending) {
            bytes.set(piece, offset);
            offset += piece.byteLength;
          }
          bytes.set(part, offset);
          pending = [];
          pendingBytes = 0;
          limit = undefined;
          yield* Queue.offer(messages, {_tag: 'line', line: new TextDecoder().decode(bytes)});
        }
        const rest = chunk.subarray(start);
        if (rest.byteLength === 0) return;
        if (limit === undefined || (limit > 0 && pendingBytes + rest.byteLength > limit)) {
          return yield* refuse();
        }
        // The stream may reuse its buffer; keep a copy of a partial line.
        pending.push(rest.slice());
        pendingBytes += rest.byteLength;
      }),
    ),
    Effect.ignore,
    // A child that ended its output serves no further request; its owner still closes and verifies it.
    Effect.andThen(
      Effect.sync(() => {
        retired = true;
        if (state === 'idle') state = 'closed';
      }),
    ),
    Effect.andThen(Queue.offer(messages, {_tag: 'ended'})),
  );
  yield* Effect.forkIn(reader, scope);
  yield* Effect.forkIn(Stream.runDrain(handle.stderr).pipe(Effect.ignore), scope);

  let graceMilliseconds = COMMAND_SESSION_CLOSE_GRACE_MILLISECONDS;
  const cleanupFailure = CommandCleanupUnconfirmed.make({
    args: [...safeArgs],
    executable: safeExecutable,
    message: `${command} cleanup could not confirm owned process exit.`,
  });
  // Runs once; every later caller observes the same verified outcome.
  const finish = yield* Effect.cached(
    Effect.gen(function* () {
      state = 'closed';
      yield* Queue.end(stdin);
      if (graceMilliseconds > 0) yield* handle.exitCode.pipe(Effect.timeoutOption(graceMilliseconds), Effect.ignore);
      yield* Scope.close(scope, Exit.void);
      if (options.verifyOwnedProcessExit !== undefined && !ownedCommandExitConfirmed(processId, options, system))
        return yield* cleanupFailure;
    }).pipe(Effect.uninterruptible),
  );
  const ended = (message: string) =>
    CommandFailed.make({
      args: safeArgs,
      executable: safeExecutable,
      exitCode: -1,
      message: `${command} ${message}`,
      stderr: '',
      stdout: '',
    });
  const request = (input: Uint8Array, requestOptions: CommandSessionRequestOptions) =>
    Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        if (state !== 'idle') return yield* ended('session is not available for a request.');
        state = 'busy';
        limit = requestOptions.maxOutputBytes;
        const exchange = Effect.gen(function* () {
          const framed = new Uint8Array(input.byteLength + 1);
          framed.set(input);
          framed[input.byteLength] = NEWLINE;
          if (!(yield* Queue.offer(stdin, framed))) return yield* ended('session input is closed.');
          const message = yield* Queue.take(messages);
          switch (message._tag) {
            case 'line':
              return message.line;
            case 'limit':
              return yield* CommandOutputLimitExceeded.make({
                args: safeArgs,
                executable: safeExecutable,
                maxOutputBytes: requestOptions.maxOutputBytes,
                message: `${command} exceeded output limit of ${requestOptions.maxOutputBytes} bytes`,
              });
            case 'unrequested':
              return yield* ended('session wrote output that no request asked for (protocol fault).');
            case 'ended':
              return yield* ended('session ended before its response.');
          }
        });
        const bounded =
          requestOptions.timeoutMs <= 0
            ? exchange
            : exchange.pipe(
                Effect.timeoutOrElse({
                  duration: requestOptions.timeoutMs,
                  orElse: () =>
                    Effect.fail(
                      CommandTimedOut.make({
                        args: safeArgs,
                        executable: safeExecutable,
                        message: `${command} timed out after ${requestOptions.timeoutMs}ms`,
                        timeoutMs: requestOptions.timeoutMs,
                      }),
                    ),
                }),
              );
        const exit = yield* Effect.exit(restore(bounded));
        if (Exit.isSuccess(exit)) {
          state = retired ? 'closed' : 'idle';
          return exit.value;
        }
        // No cancellation inside a running session: the request's failure ends the child.
        graceMilliseconds = 0;
        const cleanup = yield* Effect.exit(finish);
        if (Exit.isFailure(cleanup)) {
          return yield* Cause.hasInterrupts(exit.cause)
            ? Effect.failCause(Cause.combine(exit.cause, Cause.fail(cleanupFailure)))
            : Effect.fail(cleanupFailure);
        }
        return yield* Effect.failCause(exit.cause);
      }),
    );
  return {
    processId,
    request,
    usable: () => state === 'idle',
    close: finish,
    kill: Effect.suspend(() => {
      graceMilliseconds = 0;
      return finish;
    }),
  } satisfies CommandSession;
});

function ownedCommandExitConfirmed(
  owned: number,
  options: {readonly verifyOwnedProcessExit?: 'leader' | 'group'; readonly detached?: boolean},
  system: SystemInfoShape,
) {
  return (
    !system.isProcessRunning(owned) &&
    (options.verifyOwnedProcessExit !== 'group' ||
      (options.detached !== false && system.isProcessGroupRunning?.(owned) === false))
  );
}

function verifyOwnedCommandExit<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  processId: () => number | undefined,
  options: CommandOptions,
  system: SystemInfoShape,
  failure: {readonly args: readonly string[]; readonly executable: string; readonly message: string},
) {
  if (options.verifyOwnedProcessExit === undefined) return effect;
  return Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(restore(effect));
      const owned = processId();
      const confirmed = owned === undefined || ownedCommandExitConfirmed(owned, options, system);
      if (!confirmed) {
        const error = CommandCleanupUnconfirmed.make({...failure, args: [...failure.args]});
        if (Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause))
          return yield* Effect.failCause(Cause.combine(exit.cause, Cause.fail(error)));
        return yield* error;
      }
      return Exit.isFailure(exit) ? yield* Effect.failCause(exit.cause) : exit.value;
    }),
  );
}

const executeStreamingCommand = Effect.fn('CommandExecutor.executeStreaming')(function* (
  executable: string,
  args: readonly string[],
  options: StreamingCommandOptions = {},
  system: SystemInfoShape,
  childEnvironmentPolicy: ChildEnvironmentPolicyShape,
) {
  const environment = system.environment();
  const maxOutputChars = options.maxOutputChars ?? 64_000;
  const command = formatCommandDisplay(executable, args);
  const safeArgs = redactCommandArgs(args);
  const safeExecutable = redactSensitiveText(executable);
  const spawnFailed = (cause: unknown) => commandSpawnFailure(command, safeExecutable, safeArgs, cause);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const invocation = yield* Effect.try({
        try: () =>
          resolveCommandInvocation(
            executable,
            args,
            system.platform,
            environment.ComSpec ?? environment.COMSPEC ?? 'cmd.exe',
          ),
        catch: spawnFailed,
      });
      const inheritOutput = options.inheritOutput === true;
      const inheritStdin = options.inheritStdin === true || inheritOutput;
      const handle = yield* ChildProcess.make(invocation.executable, [...invocation.args], {
        env: commandEnvironment(executable, options.env, environment, childEnvironmentPolicy),
        forceKillAfter: 1000,
        shell: invocation.shell,
        stdin: inheritStdin ? 'inherit' : 'ignore',
        stderr: inheritOutput ? 'inherit' : 'pipe',
        stdout: inheritOutput ? 'inherit' : 'pipe',
      }).pipe(Effect.mapError(spawnFailed));
      if (inheritOutput) {
        return {
          exitCode: Number(yield* handle.exitCode.pipe(Effect.mapError(spawnFailed))),
          stderr: '',
          stdout: '',
        };
      }
      const stdio = yield* Stdio.Stdio;
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectStreamingOutput(handle.stdout, stdio.stdout({endOnDone: false}), maxOutputChars).pipe(
            Effect.orElseSucceed(() => ''),
          ),
          collectStreamingOutput(handle.stderr, stdio.stderr({endOnDone: false}), maxOutputChars).pipe(
            Effect.orElseSucceed(() => ''),
          ),
          handle.exitCode.pipe(
            Effect.map(Number),
            Effect.orElseSucceed(() => 1),
          ),
        ],
        {concurrency: 'unbounded'},
      );
      return {exitCode, stderr, stdout};
    }),
  ).pipe(
    Effect.catchIf(Schema.is(CommandSpawnFailed), cause =>
      Effect.succeed({exitCode: 1, stderr: `${cause.message}\n`, stdout: ''}),
    ),
  );
});

const spawnDetachedCommand = Effect.fn('CommandExecutor.spawnDetached')(function* (
  executable: string,
  args: readonly string[],
  options: DetachedCommandOptions,
  system: SystemInfoShape,
  childEnvironmentPolicy: ChildEnvironmentPolicyShape,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* ChildProcess.make(executable, [...args], {
        cwd: options.cwd,
        detached: true,
        env:
          options.intendedChild === undefined
            ? commandEnvironment(executable, options.env, system.environment(), childEnvironmentPolicy)
            : childEnvironmentPolicy.preserveIntendedChild(options.env ?? system.environment(), options.intendedChild),
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      yield* handle.unref.pipe(Effect.asVoid);
      return true;
    }),
  ).pipe(Effect.orElseSucceed(() => false));
});

function collectCommandOutput(
  stream: Stream.Stream<Uint8Array, unknown>,
  maxOutputBytes: number,
  outputExceeded: CommandOutputLimitExceeded,
  observeChunk?: (chunk: string) => void,
) {
  const encoder = new TextEncoder();
  return stream.pipe(
    Stream.decodeText,
    Stream.runFoldEffect(
      () => ({chunks: [] as string[], size: 0}),
      (current, chunk) => {
        observeChunk?.(chunk);
        const size = current.size + encoder.encode(chunk).byteLength;
        if (maxOutputBytes > 0 && size > maxOutputBytes) return Effect.fail(outputExceeded);
        current.chunks.push(chunk);
        return Effect.succeed({chunks: current.chunks, size});
      },
    ),
    Effect.map(output => EffectArray.join(output.chunks, '')),
  );
}

/** Splits decoded chunks into complete lines and holds at most one bounded partial line. */
function stdoutLineObserver(onLine: (line: string) => void): (chunk: string) => void {
  let pending = '';
  let overflow = false;
  return chunk => {
    const parts = EffectString.split('\n')(chunk);
    const last = parts.pop() ?? '';
    for (const part of parts) {
      const line = `${pending}${part}`;
      if (!overflow && line.length <= COMMAND_STDOUT_LINE_OBSERVER_CHARACTERS) onLine(line);
      pending = '';
      overflow = false;
    }
    if (overflow) return;
    pending = `${pending}${last}`;
    if (pending.length > COMMAND_STDOUT_LINE_OBSERVER_CHARACTERS) {
      pending = '';
      overflow = true;
    }
  };
}

function collectCommandBytes(
  stream: Stream.Stream<Uint8Array, unknown>,
  maxOutputBytes: number,
  outputExceeded: CommandOutputLimitExceeded,
) {
  return Effect.gen(function* () {
    const chunks: Uint8Array[] = [];
    let size = 0;
    yield* stream.pipe(
      Stream.runForEach(chunk => {
        size += chunk.byteLength;
        if (maxOutputBytes > 0 && size > maxOutputBytes) return Effect.fail(outputExceeded);
        chunks.push(chunk);
        return Effect.void;
      }),
    );
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  });
}

function collectStreamingOutput(
  stream: Stream.Stream<Uint8Array, unknown>,
  sink: Sink.Sink<void, string | Uint8Array, never, unknown>,
  maxOutputChars: number,
) {
  return stream.pipe(
    Stream.decodeText,
    Stream.runFoldEffect(
      () => '',
      (current, chunk) =>
        // Parent stdout/stderr may be ignored (detached auto-update). Keep
        // draining the child so a full pipe cannot deadlock, and keep the
        // capture even when the parent tee write fails.
        Stream.run(Stream.make(chunk), sink).pipe(
          Effect.ignore,
          Effect.as(appendOutputTail(current, chunk, maxOutputChars)),
        ),
    ),
  );
}

function appendOutputTail(current: string, chunk: string, maxOutputChars: number): string {
  const next = `${current}${chunk}`;
  return next.length <= maxOutputChars ? next : Effect2.pipe(next, EffectString.slice(next.length - maxOutputChars));
}

function commandSpawnFailure(
  command: string,
  safeExecutable: string,
  safeArgs: readonly string[],
  cause: unknown,
): CommandSpawnFailed {
  const message = causeMessage(cause);
  return CommandSpawnFailed.make({
    args: safeArgs,
    cause: new Error(redactSensitiveText(message)),
    executable: safeExecutable,
    message: redactSensitiveText(`${command} failed to start: ${message}`),
  });
}

function commandErrorResult(error: CommandExecutionError): CommandResult {
  switch (error._tag) {
    case 'CommandFailed':
      return {exitCode: error.exitCode, stderr: error.stderr, stdout: error.stdout};
    case 'CommandOutputLimitExceeded':
    case 'CommandCleanupUnconfirmed':
    case 'CommandTimedOut':
      return {exitCode: 124, stderr: error.message, stdout: ''};
    case 'CommandSpawnFailed':
      return {exitCode: 127, stderr: error.message, stdout: ''};
  }
}

function causeMessage(cause: unknown): string {
  return cause instanceof Error
    ? cause.message
    : typeof cause === 'object' && cause !== null && 'message' in cause
      ? String(cause.message)
      : String(cause);
}

const WINDOWS_COMMAND_META = /([()\][%!^"`<>&|;, *?])/g;

export function resolveCommandInvocation(
  executable: string,
  args: readonly string[],
  currentPlatform: NodeJS.Platform,
  comspec = 'cmd.exe',
): CommandInvocation {
  if (currentPlatform !== 'win32' || !/\.(?:bat|cmd)$/i.test(executable)) {
    return {args, executable};
  }
  for (const value of [executable, ...args]) {
    if (Effect2.pipe(value, EffectString.includes('\0')) || /[\r\n]/.test(value)) {
      throw new Error('Windows batch commands do not accept NUL, CR, or LF characters.');
    }
  }
  const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(executable);
  const command = escapeWindowsCommand(executable);
  const escapedArgs = EffectArray.map(args, arg => escapeWindowsArgument(arg, doubleEscape));
  return {
    args: [],
    executable: EffectArray.join([command, ...escapedArgs], ' '),
    shell: comspec,
  };
}

function escapeWindowsCommand(value: string): string {
  return Effect2.pipe(value, EffectString.replace(WINDOWS_COMMAND_META, '^$1'));
}

function escapeWindowsArgument(value: string, doubleEscape: boolean): string {
  let escaped = Effect2.pipe(
    value,
    EffectString.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"'),
    EffectString.replace(/(?=(\\+?)?)\1$/, '$1$1'),
  );
  escaped = Effect2.pipe(`"${escaped}"`, EffectString.replace(WINDOWS_COMMAND_META, '^$1'));
  return doubleEscape ? Effect2.pipe(escaped, EffectString.replace(WINDOWS_COMMAND_META, '^$1')) : escaped;
}

export function isGitExecutable(executable: string): boolean {
  const name = Effect2.pipe(executable, EffectString.replaceAll('\\', '/'), EffectString.split('/')).at(-1) ?? '';
  return /^(?:git)(?:\.(?:bat|cmd|com|exe))?$/i.test(name);
}

export const windowsTaskkillExecutable = Effect.fn('CommandExecutor.windowsTaskkillExecutable')(function* () {
  const environment = (yield* SystemInfo).environment();
  return `${Effect2.pipe(environment.SystemRoot ?? 'C:\\Windows', EffectString.replace(/[\\/]+$/, ''))}\\System32\\taskkill.exe`;
});

/** Variables that select a repository or index and override `git -C <path>`. */
export const GIT_ENVIRONMENT_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_QUARANTINE_PATH',
] as const;

export function withoutGitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = {...env};
  for (const key of GIT_ENVIRONMENT_KEYS) {
    delete next[key];
  }
  return next;
}

export function commandEnvironment(
  executable: string,
  env: NodeJS.ProcessEnv | undefined,
  systemEnvironment: NodeJS.ProcessEnv,
  childEnvironmentPolicy: ChildEnvironmentPolicyShape,
  trustedGitIndexFile?: string,
): NodeJS.ProcessEnv | undefined {
  const sanitized = childEnvironmentPolicy.sanitizeExternal(env ?? systemEnvironment);
  if (!isGitExecutable(executable)) return sanitized;
  const gitEnvironment = withoutGitEnvironment(sanitized);
  return trustedGitIndexFile === undefined
    ? gitEnvironment
    : {...gitEnvironment, GIT_INDEX_FILE: trustedGitIndexFile, GIT_OPTIONAL_LOCKS: '1'};
}

export function formatShellCommand(executable: string, args: readonly string[]): string {
  const values = isGitExecutable(executable) ? formatGitCommandValues(executable, args) : [executable, ...args];
  return redactSensitiveText(EffectArray.join(EffectArray.map(values, shellQuote), ' '));
}

/** Reading-only diagnostics; executable setup and login snippets use formatShellCommand. */
export function formatCommandDisplay(executable: string, args: readonly string[]): string {
  const values = isGitExecutable(executable) ? formatGitCommandValues(executable, args) : [executable, ...args];
  const redactedValues = EffectArray.map(values, redactSensitiveText);
  // Hide arguments when credential recognition spans words; quoting can otherwise obscure that boundary.
  const words =
    redactSensitiveText(EffectArray.join(values, ' ')) === EffectArray.join(redactedValues, ' ')
      ? redactedValues
      : [redactedValues[0], '[REDACTED]'];
  return redactSensitiveText(CommandLine.display(words));
}

const GIT_PATH_ARGUMENT_ROLES = new Map<string, 'gitdir' | 'worktree'>([
  ['-C', 'worktree'],
  ['--git-dir', 'gitdir'],
  ['--separate-git-dir', 'gitdir'],
  ['--work-tree', 'worktree'],
]);

function formatGitCommandValues(executable: string, args: readonly string[]): readonly string[] {
  const formattedArgs = [...args];
  const separatorIndex = args.indexOf('--');
  const optionLimit = separatorIndex >= 0 ? separatorIndex : args.length;
  for (let index = 0; index < optionLimit; index += 1) {
    const argument = args[index];
    const role = GIT_PATH_ARGUMENT_ROLES.get(argument);
    if (role !== undefined && index + 1 < optionLimit) {
      formattedArgs[index + 1] = replaceSensitiveValueWithRole(args[index + 1], role);
      index += 1;
      continue;
    }
    for (const [option, optionRole] of GIT_PATH_ARGUMENT_ROLES) {
      const prefix = `${option}=`;
      if (Effect2.pipe(argument, EffectString.startsWith(prefix))) {
        formattedArgs[index] =
          `${prefix}${replaceSensitiveValueWithRole(Effect2.pipe(argument, EffectString.slice(prefix.length)), optionRole)}`;
        break;
      }
    }
  }

  if (args[0] === 'clone' && separatorIndex > 0 && separatorIndex + 1 < args.length) {
    formattedArgs[separatorIndex + 1] = replaceSensitiveValueWithRole(args[separatorIndex + 1], 'repository');
    if (separatorIndex + 2 < args.length) {
      formattedArgs[separatorIndex + 2] = replaceSensitiveValueWithRole(args[separatorIndex + 2], 'worktree');
    }
  }

  return [replaceSensitiveValueWithRole(executable, 'git'), ...formattedArgs];
}

function replaceSensitiveValueWithRole(value: string, role: 'git' | 'gitdir' | 'repository' | 'worktree'): string {
  return redactSensitiveText(value) === value ? value : `<${role}>`;
}

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(value)) {
    return value;
  }
  return `'${Effect2.pipe(value, EffectString.replaceAll("'", "'\"'\"'"))}'`;
}

export function commandTimeoutMs(environment: Readonly<Record<string, string | undefined>>): number {
  return positiveIntegerFromEnv(environment, 'THREADNOTE_COMMAND_TIMEOUT_MS') ?? 10 * 60 * 1000;
}

export function commandMaxOutputBytes(environment: Readonly<Record<string, string | undefined>>): number {
  return positiveIntegerFromEnv(environment, 'THREADNOTE_COMMAND_MAX_OUTPUT_BYTES') ?? 5 * 1024 * 1024;
}

function positiveIntegerFromEnv(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): number | undefined {
  const value = environment[name];
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function redactCommandArgs(args: readonly string[]): readonly string[] {
  const combined = EffectArray.join(args, ' ');
  if (redactSensitiveText(combined) !== combined) {
    return ['[REDACTED]'];
  }
  return EffectArray.map(args, redactSensitiveText);
}
