import {Array as EffectArray, Cause, Context, Effect, Exit, FileSystem, Layer, Option, Path, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {SecureRandom} from 'effect/crypto';
import {
  CommandCleanupUnconfirmed,
  CommandExecutor,
  CommandOutputLimitExceeded,
  CommandTimedOut,
  type CommandExecutionError,
  type CommandOptions,
  type CommandSession,
} from '@threadnote/platform/command';
import {
  CallerReadCancellation,
  makeReadDeadline,
  isReadCleanupUnconfirmed,
  hasReadCleanupUnconfirmed,
  readDeadlineRemaining,
  withinReadDeadline,
  ReadDeadlineExceeded,
  type ReadDeadline,
} from '@threadnote/platform/read_deadline';
import {RecallEmbeddingWakePort} from '@threadnote/recall/background/demand';
import {forkDetachedRecallWake} from './detached_wakes.js';
import {readRecallLexicalDemand} from '@threadnote/recall/background/lexical-demand';
import {requestMissingRecallReadyDirectory} from '@threadnote/recall/index';
import {SystemInfo} from '@threadnote/platform/system';
import {
  RecallReadyReadBoundary,
  RecallReadyReadBoundaryError,
  recallReadyReadRequestSchema,
  recallReadyReadResponseSchema,
  type RecallReadyReadRequest,
  type RecallReadyReadTiming,
} from '@threadnote/recall/read_boundary';
import {
  RECALL_READY_READ_INPUT_BYTES,
  RECALL_READY_READ_OUTPUT_BYTES,
  recallReadyReadBinding,
} from './ready_read_worker.js';
import {RECALL_READY_READ_WORKER_ARGUMENT, RECALL_READY_READ_CALLER_CANCELLATION_ARGUMENT} from '../worker_protocol.js';

export const RECALL_READY_READ_MILLISECONDS = 2_000;
/** Actual CLI/MCP composition opts in; injected services and explicit writers keep direct semantics. */
export class ReadyRecallReadWorkerAdmission extends Context.Service<
  ReadyRecallReadWorkerAdmission,
  {readonly enabled: true}
>()('@threadnote/threadnote/recall/ready_read_boundary/ReadyRecallReadWorkerAdmission') {}
export const readyRecallReadWorkerAdmissionLayer = Layer.succeed(ReadyRecallReadWorkerAdmission, {enabled: true});
import {ReadDeadlineContext as ReadyRecallReadDeadline} from '@threadnote/platform/read_deadline';
export {ReadDeadlineContext as ReadyRecallReadDeadline} from '@threadnote/platform/read_deadline';
// The supported spawner may spend up to one second checking the group after KILL.
// Stop compute before that reserve; zero CommandExecutor timeouts mean unbounded.
const CLEANUP_AND_DECODE_RESERVE_MILLISECONDS = 1_100;

export function readyReadWorkerInvocation(executable: string, entrypoint: string) {
  const name = EffectString.toLowerCase(
    EffectString.split('/')(EffectString.replaceAll('\\', '/')(executable)).at(-1) ?? '',
  );
  const source = name === 'bun' || name === 'bun.exe';
  // Only the application's ordinary source entry is replaced. Explicit injected
  // entrypoints keep their own protocol/cancellation behavior; compiled workers
  // continue to use the same executable and private role argument.
  const workerEntrypoint =
    source && entrypoint === Bun.fileURLToPath(new URL('../standalone.ts', import.meta.url))
      ? Bun.fileURLToPath(new URL('./ready_read_entry.ts', import.meta.url))
      : entrypoint;
  return {
    executable,
    arguments: [...(source ? [workerEntrypoint] : []), RECALL_READY_READ_WORKER_ARGUMENT],
  };
}

/**
 * The worker sessions of one call. Sequential reads share one live worker; a read that overlaps another uses a
 * one-shot worker. A failed read kills its session, and the next read starts a fresh one.
 */
export interface ReadyRecallReadSessions {
  session: CommandSession | undefined;
  openedAt: number;
  sequence: number;
  busy: boolean;
  heldMilliseconds: number;
  opened: boolean;
}

export const makeReadyRecallReadSessions = (): ReadyRecallReadSessions => ({
  session: undefined,
  openedAt: 0,
  sequence: 0,
  busy: false,
  heldMilliseconds: 0,
  opened: false,
});

const settleSession = (sessions: ReadyRecallReadSessions, session: CommandSession) => {
  if (sessions.session !== session) return;
  sessions.heldMilliseconds += performance.now() - sessions.openedAt;
  sessions.session = undefined;
};

/** Ends a session at once with verified owned exit; a session that already ended returns its first outcome. */
const killSession = (sessions: ReadyRecallReadSessions, session: CommandSession) =>
  session.kill.pipe(
    Effect.ensuring(Effect.sync(() => settleSession(sessions, session))),
    Effect.mapError(() => RecallReadyReadBoundaryError.make({reason: 'cleanup-unconfirmed'})),
  );

/** Closes the live session of a call; its owned exit must be verified like a one-shot worker's. */
export const closeReadyRecallReadSessions = (sessions: ReadyRecallReadSessions) =>
  Effect.suspend(() => {
    const session = sessions.session;
    if (session === undefined) return Effect.void;
    return session.close.pipe(
      Effect.ensuring(Effect.sync(() => settleSession(sessions, session))),
      Effect.mapError(() => RecallReadyReadBoundaryError.make({reason: 'cleanup-unconfirmed'})),
    );
  });

const commandBoundaryError = (error: CommandExecutionError) =>
  RecallReadyReadBoundaryError.make({
    reason: Schema.is(CommandCleanupUnconfirmed)(error)
      ? 'cleanup-unconfirmed'
      : Schema.is(CommandTimedOut)(error)
        ? 'budget-exhausted'
        : Schema.is(CommandOutputLimitExceeded)(error)
          ? 'output-limit'
          : 'worker-failed',
  });

export const makeReadyRecallReadBoundary = Effect.fn('recall.makeReadyReadBoundary')(function* (
  deadline: ReadDeadline | undefined,
  sessions?: ReadyRecallReadSessions,
) {
  const command = yield* CommandExecutor;
  const system = yield* SystemInfo;
  const wake = yield* RecallEmbeddingWakePort;
  const maintenanceContext = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom | SystemInfo
  >();
  const invocation = readyReadWorkerInvocation(system.executablePath, system.developmentEntrypoint);
  const wakeQueuedMaintenance = (request: RecallReadyReadRequest, requested?: boolean) => {
    if (
      !wake ||
      requested === false ||
      (requested !== true &&
        ['status', 'generation', 'vector-readiness', 'vector-state', 'vector-scores'].includes(request.operation))
    )
      return Effect.void;
    // A worker interrupted after durable enqueue may not have returned its wake bit.
    // Read only this request's bounded demand receipt; never enqueue a new revision here.
    // The 50 ms bound covers only this check. A check that does not finish wakes anyway.
    const check = Effect.gen(function* () {
      const variants =
        request.operation === 'memory-connections'
          ? [false, true]
          : ['includeInactive' in request.options ? request.options.includeInactive : false];
      const demands = yield* Effect.forEach(variants, includeInactive =>
        readRecallLexicalDemand({
          ...request.config,
          includeInactive,
        }),
      );
      return EffectArray.some(demands, demand => demand?.revision !== undefined);
    });
    const pending =
      requested === true
        ? Effect.succeed(true)
        : (deadline === undefined ? check : withinReadDeadline(deadline, check)).pipe(
            Effect.timeout('50 millis'),
            Effect.catchCause(cause => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(true))),
          );
    return pending.pipe(
      Effect.flatMap(queued =>
        queued
          ? // The wake bounds its own lock waits and spawn. Detach it so the read budget or the
            // caller's cancellation cannot cut it off before launch and strand the accepted demand.
            // The process exit awaits it, so a command that fails right after the read keeps the wake.
            forkDetachedRecallWake(wake(request.config.agentContextHome).pipe(Effect.ignore))
          : Effect.void,
      ),
      Effect.provide(maintenanceContext),
      Effect.provideService(CallerReadCancellation, false),
    );
  };
  return RecallReadyReadBoundary.of({
    read: request =>
      Effect.gen(function* () {
        if (
          deadline !== undefined &&
          (yield* readDeadlineRemaining(deadline, CLEANUP_AND_DECODE_RESERVE_MILLISECONDS)) <= 0
        )
          return yield* RecallReadyReadBoundaryError.make({reason: 'budget-exhausted'});
        const input = yield* Effect.try({
          try: () => new TextEncoder().encode(JSON.stringify(request)),
          catch: () => RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'}),
        });
        if (input.byteLength > RECALL_READY_READ_INPUT_BYTES)
          return yield* RecallReadyReadBoundaryError.make({reason: 'input-limit'});
        if (
          request.operation === 'sections' &&
          request.options.mode === 'baseline' &&
          request.options.query.length > 0 &&
          !request.options.memoryRefs?.length
        ) {
          // Cold topical reads have no useful native work when the whole ready
          // directory is positively absent. Unknown or existing storage still
          // takes the owned worker path; no readiness observation is cached.
          const checked = yield* Schema.decodeEffect(Schema.fromJsonString(recallReadyReadRequestSchema), {
            onExcessProperty: 'error',
          })(new TextDecoder().decode(input)).pipe(
            Effect.mapError(() => RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'})),
          );
          if (checked.operation !== 'sections')
            return yield* RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'});
          const allowance =
            deadline === undefined
              ? undefined
              : yield* readDeadlineRemaining(deadline, CLEANUP_AND_DECODE_RESERVE_MILLISECONDS);
          if (allowance !== undefined && allowance <= 0)
            return yield* RecallReadyReadBoundaryError.make({reason: 'budget-exhausted'});
          let maintenanceRequested = false;
          const checkMissing = requestMissingRecallReadyDirectory(checked.config, checked.options.includeInactive).pipe(
            Effect.provideService(RecallEmbeddingWakePort, () =>
              Effect.sync(() => {
                maintenanceRequested = true;
              }),
            ),
            Effect.provide(maintenanceContext),
          );
          const absent = yield* allowance === undefined
            ? checkMissing
            : checkMissing.pipe(
                Effect.timeoutOrElse({
                  duration: allowance,
                  orElse: () => Effect.fail(RecallReadyReadBoundaryError.make({reason: 'budget-exhausted'})),
                }),
              );
          if (absent) {
            yield* wakeQueuedMaintenance(request, maintenanceRequested);
            if (deadline !== undefined && (yield* readDeadlineRemaining(deadline)) <= 0)
              return yield* RecallReadyReadBoundaryError.make({reason: 'budget-exhausted'});
            return {
              protocol: 1 as const,
              binding: recallReadyReadBinding(checked),
              operation: 'sections' as const,
              observations: [],
              maintenanceRequested,
              outcome: 'unavailable' as const,
            };
          }
        }
        const timeoutMs =
          deadline === undefined ? 0 : yield* readDeadlineRemaining(deadline, CLEANUP_AND_DECODE_RESERVE_MILLISECONDS);
        if (deadline !== undefined && timeoutMs <= 0)
          return yield* RecallReadyReadBoundaryError.make({reason: 'budget-exhausted'});
        const workerArguments =
          deadline === undefined
            ? [...invocation.arguments, RECALL_READY_READ_CALLER_CANCELLATION_ARGUMENT]
            : invocation.arguments;
        const env = {...system.environment(), THREADNOTE_HOME: request.config.agentContextHome};
        const verifyOwnedProcessExit = system.platform === 'win32' ? ('leader' as const) : ('group' as const);
        const openSession = command.openSession;
        const sequence = sessions === undefined ? undefined : sessions.sequence + 1;
        // One call reads one home. An overlapping read, or a line over the worker's input bound, uses a one-shot worker.
        const line =
          sequence === undefined || openSession === undefined || sessions?.busy !== false
            ? undefined
            : yield* Effect.try({
                try: () => new TextEncoder().encode(JSON.stringify({sequence, request})),
                catch: () => RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'}),
              });
        const sessionRead =
          sessions !== undefined &&
          openSession !== undefined &&
          line !== undefined &&
          line.byteLength <= RECALL_READY_READ_INPUT_BYTES &&
          !sessions.busy;
        const commandStartedAt = performance.now();
        let used: CommandSession | undefined;
        let stdout: string;
        if (sessionRead) {
          sessions.busy = true;
          stdout = yield* Effect.gen(function* () {
            // A failed or exited worker is replaced; its exit is verified first.
            if (sessions.session !== undefined && !sessions.session.usable())
              yield* killSession(sessions, sessions.session);
            // The spawned worker is recorded before any interruption can land, so the call always closes it.
            const session =
              sessions.session ??
              (yield* openSession(invocation.executable, workerArguments, {
                env,
                forceKillAfterMilliseconds: 0,
                verifyOwnedProcessExit,
              }).pipe(
                Effect.tap(opened =>
                  Effect.sync(() => {
                    sessions.session = opened;
                    sessions.openedAt = performance.now();
                    sessions.opened = true;
                  }),
                ),
                Effect.uninterruptible,
              ));
            used = session;
            sessions.sequence += 1;
            return yield* session.request(line, {maxOutputBytes: RECALL_READY_READ_OUTPUT_BYTES, timeoutMs});
          }).pipe(
            Effect.mapError(error =>
              Schema.is(RecallReadyReadBoundaryError)(error) ? error : commandBoundaryError(error),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                sessions.busy = false;
              }),
            ),
          );
        } else {
          const result = yield* command
            .execute(invocation.executable, workerArguments, {
              env,
              input,
              maxOutputBytes: RECALL_READY_READ_OUTPUT_BYTES,
              timeoutMs,
              forceKillAfterMilliseconds: 0,
              sensitiveOutput: true,
              verifyOwnedProcessExit,
            })
            .pipe(Effect.mapError(commandBoundaryError));
          stdout = result.stdout;
        }
        const decodeStartedAt = performance.now();
        // A rejected session response ends its worker with the same owned cleanup proof as any other failure.
        const rejectSession = (error: RecallReadyReadBoundaryError) =>
          used === undefined || sessions === undefined
            ? Effect.fail(error)
            : killSession(sessions, used).pipe(Effect.andThen(Effect.fail(error)));
        // Only scoped command completion or a live session response is usable; no detached ownership or late output.
        const response = yield* Schema.decodeEffect(Schema.fromJsonString(recallReadyReadResponseSchema), {
          onExcessProperty: 'error',
        })(stdout).pipe(
          Effect.catch(() => rejectSession(RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'}))),
        );
        if (
          response.binding !== recallReadyReadBinding(request) ||
          response.operation !== request.operation ||
          response.sequence !== (used === undefined ? undefined : sequence)
        )
          return yield* rejectSession(RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'}));
        if (response.outcome === 'failed' && response.failure !== undefined)
          return yield* RecallReadyReadBoundaryError.make({reason: response.failure});
        const timing: RecallReadyReadTiming = {
          commandMilliseconds: decodeStartedAt - commandStartedAt,
          decodeMilliseconds: performance.now() - decodeStartedAt,
          ...(response.workerMilliseconds === undefined ? {} : {workerMilliseconds: response.workerMilliseconds}),
          ...(response.workerBootMilliseconds === undefined
            ? {}
            : {workerBootMilliseconds: response.workerBootMilliseconds}),
        };
        yield* wakeQueuedMaintenance(request, response.maintenanceRequested);
        if (deadline !== undefined && (yield* readDeadlineRemaining(deadline)) <= 0)
          return yield* RecallReadyReadBoundaryError.make({reason: 'budget-exhausted'});
        return {...response, timing};
      }).pipe(
        Effect.onError(cause => {
          if (Cause.hasInterrupts(cause)) return Effect.void;
          const error = Option.getOrUndefined(Cause.findErrorOption(cause));
          return Schema.is(RecallReadyReadBoundaryError)(error) && error.reason === 'cleanup-unconfirmed'
            ? Effect.void
            : wakeQueuedMaintenance(request);
        }),
      ),
  });
});

/** Owned reads use an explicit bounded policy or foreground caller cancellation. */
export function withReadyRecallReadBoundary<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly boundProgram?: boolean;
    readonly callerCancellation?: boolean;
    readonly readMilliseconds?: number;
    /**
     * Serve the call's sequential reads from one worker session. The session closes when the call ends; the call
     * then fails with cleanup-unconfirmed if its owned exit cannot be verified. `onSessionHold` receives the time
     * the call held worker sessions, and so their standalone process leases.
     */
    readonly session?: {readonly onSessionHold?: (milliseconds: number) => Effect.Effect<void>};
  } = {},
) {
  const program = Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(RecallReadyReadBoundary))) return yield* effect;
    if (Option.isNone(yield* Effect.serviceOption(ReadyRecallReadWorkerAdmission))) return yield* effect;
    const deadline = (yield* CallerReadCancellation)
      ? undefined
      : yield* makeReadDeadline(options.readMilliseconds ?? RECALL_READY_READ_MILLISECONDS);
    const sessions = options.session === undefined ? undefined : makeReadyRecallReadSessions();
    const boundary = yield* makeReadyRecallReadBoundary(deadline, sessions);
    const run = (options.boundProgram && deadline !== undefined ? withinReadDeadline(deadline, effect) : effect).pipe(
      Effect.provideService(RecallReadyReadBoundary, boundary),
      effect =>
        deadline === undefined ? effect : effect.pipe(Effect.provideService(ReadyRecallReadDeadline, deadline)),
    );
    if (sessions === undefined) return yield* run;
    const onSessionHold = options.session?.onSessionHold;
    return yield* Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(restore(run));
        const closed = yield* Effect.exit(closeReadyRecallReadSessions(sessions));
        if (sessions.opened && onSessionHold !== undefined)
          yield* onSessionHold(Math.round(sessions.heldMilliseconds * 1000) / 1000);
        if (Exit.isFailure(closed))
          return yield* Effect.failCause(Exit.isFailure(exit) ? Cause.combine(exit.cause, closed.cause) : closed.cause);
        return yield* exit;
      }),
    );
  });
  if (!options.callerCancellation) return program;
  return Effect.gen(function* () {
    const external = yield* Effect.serviceOption(ReadyRecallReadDeadline);
    const command = yield* CommandExecutor;
    // These metadata-only Git children belong to this foreground query. Preserve
    // other commands (including background launches) and every executor method.
    const queryOptions = (executable: string, args: readonly string[], settings?: CommandOptions) => {
      const name = EffectString.split('/')(EffectString.replaceAll('\\', '/')(executable)).at(-1);
      const offset = args[0] === '-C' ? 2 : 0;
      const verb = args[offset];
      const metadataQuery =
        verb === 'rev-parse' ||
        (verb === 'remote' && (args.length === offset + 1 || args[offset + 1] === 'get-url')) ||
        (verb === 'branch' && args[offset + 1] === '--show-current');
      return (name === 'git' || name === 'git.exe') && metadataQuery ? {...settings, timeoutMs: 0} : settings;
    };
    const executeBytes = command.executeBytes;
    const queryCommands = CommandExecutor.of({
      ...command,
      execute: (executable, args, settings) =>
        command.execute(executable, args, queryOptions(executable, args, settings)),
      ...(executeBytes === undefined
        ? {}
        : {
            executeBytes: (executable: string, args: readonly string[], settings?: CommandOptions) =>
              executeBytes(executable, args, queryOptions(executable, args, settings)),
          }),
    });
    return yield* (Option.isSome(external) ? withinReadDeadline(external.value, program) : program).pipe(
      Effect.provideService(CommandExecutor, queryCommands),
    );
  }).pipe(Effect.provideService(CallerReadCancellation, true));
}

/** Bounded consumers reserve closing proof; foreground recall waits for its caller. */
export function optionalReadyRecallRead<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: {readonly closingReadMilliseconds?: number} = {},
) {
  return Effect.gen(function* () {
    const deadline = yield* Effect.serviceOption(ReadyRecallReadDeadline);
    const optional = <B, F, S>(program: Effect.Effect<B, F, S>) =>
      program.pipe(
        Effect.matchEffect({
          onSuccess: value => Effect.succeedSome(value),
          onFailure: error => (isReadCleanupUnconfirmed(error) ? Effect.fail(error) : Effect.succeed(Option.none<B>())),
        }),
      );
    if ((yield* CallerReadCancellation) || Option.isNone(deadline)) return yield* optional(effect);
    const available = yield* readDeadlineRemaining(deadline.value, CLEANUP_AND_DECODE_RESERVE_MILLISECONDS);
    // Reserve the observed model-free read cost before admitting optional refinement.
    // This consumes the existing compute allowance; neither deadline nor cleanup reserve changes.
    const remaining = Math.max(0, available - Math.max(0, options.closingReadMilliseconds ?? 0));
    if (remaining <= 0) return Option.none<A>();
    let cleanupFailure: Cause.Cause<E> | undefined;
    const exit = yield* effect.pipe(
      Effect.onExit(exit =>
        Effect.sync(() => {
          if (Exit.isFailure(exit) && hasReadCleanupUnconfirmed(exit.cause)) cleanupFailure = exit.cause;
        }),
      ),
      Effect.timeoutOrElse({duration: remaining, orElse: () => Effect.fail(ReadDeadlineExceeded.make({}))}),
      Effect.flatMap(value =>
        readDeadlineRemaining(deadline.value, CLEANUP_AND_DECODE_RESERVE_MILLISECONDS).pipe(
          Effect.flatMap(left => (left > 0 ? Effect.succeed(value) : Effect.fail(ReadDeadlineExceeded.make({})))),
        ),
      ),
      Effect.exit,
    );
    if (cleanupFailure !== undefined) return yield* Effect.failCause(cleanupFailure);
    return yield* optional(Exit.isFailure(exit) ? Effect.failCause(exit.cause) : Effect.succeed(exit.value));
  });
}

/** Private transport inspection for focused request-binding tests. */
export const readyRecallReadRequestBinding = (request: RecallReadyReadRequest) => recallReadyReadBinding(request);
