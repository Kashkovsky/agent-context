import {SecureRandom} from 'effect/crypto';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
  Array as EffectArray,
  Cause,
  Clock,
  Context,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Schema,
  String as EffectString,
} from 'effect';
import {withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {
  runtimeOpenTextDirectoryNameReader,
  runtimeReadBoundedStableRegularFile,
  SystemInfo,
} from '@threadnote/platform/system';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {fromPromise, fromPromiseInterruptible} from '@threadnote/platform/errors';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {observeCanonicalProcessInstanceIdentity} from '../process/process_identity.js';
import {
  compiledHandoffSaveIdentity,
  eligibleOwnedHandoff,
  CurrentHandoffSaveObserver,
  HANDOFF_SAVE_HISTORY_LIMIT,
  HANDOFF_SAVE_READY_MILLISECONDS,
  HANDOFF_SAVE_RECEIPT_BYTES,
  HANDOFF_SAVE_RESULT_MILLISECONDS,
  HANDOFF_SAVE_WORKER_ARGUMENT,
  HANDOFF_SAVE_FAILURE_MESSAGE_CHARACTERS,
  handoffSaveOperationIdSchema,
  handoffSaveReceiptSchema,
  handoffSaveRetrySafe,
  handoffSaveResponseSchema,
  type HandoffSaveFailure,
  type HandoffSaveReceipt,
  type HandoffSaveStage,
} from './handoff_save_contract.js';

/** Typed worker failure; the receipt keeps its code and bounded message, never memory content. */
class HandoffSaveRejected {
  readonly _tag = 'HandoffSaveRejected';
  constructor(readonly failure: HandoffSaveFailure) {}
}
const rejected = (code: HandoffSaveFailure['code'], message: string) =>
  Effect.fail(
    new HandoffSaveRejected({code, message: EffectString.slice(0, HANDOFF_SAVE_FAILURE_MESSAGE_CHARACTERS)(message)}),
  );
const failureFromCause = (cause: Cause.Cause<unknown>): HandoffSaveFailure => {
  const error = Cause.squash(cause);
  return error instanceof HandoffSaveRejected
    ? error.failure
    : {code: 'worker-error', message: 'The save worker stopped unexpectedly.'};
};

class HandoffSaveOperationError extends Schema.TaggedError<
  HandoffSaveOperationError,
  {readonly brand: unique symbol}
>()('HandoffSaveOperationError', {
  message: Schema.String,
}) {}
const terminal = (value: HandoffSaveReceipt) =>
  value.stage === 'complete' || value.stage === 'not-started' || handoffSaveRetrySafe(value);
const lockOptions = {
  createParentDirectory: false,
  retryIntervalMilliseconds: 10,
  waitTimeoutMilliseconds: 100,
  staleAfterMilliseconds: 300_000,
  useCanonicalProcessStartIdentity: true,
} as const;
const accountKey = (config: RuntimeConfig) => sha256HexSync(JSON.stringify([config.account]));
const scopeKey = (config: RuntimeConfig) => sha256HexSync(JSON.stringify([config.account, config.user]));
const paths = (path: Path.Path, config: RuntimeConfig, operationId: string) => {
  const accountDirectory = path.join(
    config.agentContextHome,
    'memory-operations',
    'handoff-save-v1',
    accountKey(config),
  );
  const directory = path.join(accountDirectory, scopeKey(config));
  return {
    directory,
    receipt: path.join(directory, operationId + '.json'),
    owner: path.join(accountDirectory, 'owner.json'),
    intake: path.join(accountDirectory, 'intake.lock'),
    decision: path.join(directory, operationId + '.decision.lock'),
    cancel: path.join(directory, operationId + '.cancel'),
  };
};
/** Existing canonical home plus four private directories, never recursive recreation. */
const privateScope = Effect.fn('handoffSave.privateScope')(function* (config: RuntimeConfig, create = false) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(config.agentContextHome);
  const pins: {name: string; dev: bigint; ino: bigint}[] = [];
  const pin = (name: string) =>
    Effect.gen(function* () {
      if ((yield* fs.realPath(name)) !== name)
        return yield* HandoffSaveOperationError.make({message: 'Private operation directory is redirected.'});
      const info = yield* fs.stat(name);
      if (info.type !== 'Directory' || Option.isNone(info.ino))
        return yield* HandoffSaveOperationError.make({message: 'Private directory identity is unavailable.'});
      pins.push({name, dev: info.dev, ino: info.ino.value});
    });
  const assert = Effect.gen(function* () {
    for (const known of pins) {
      if ((yield* fs.realPath(known.name)) !== known.name)
        return yield* HandoffSaveOperationError.make({message: 'Private directory changed.'});
      const info = yield* fs.stat(known.name);
      if (info.type !== 'Directory' || info.dev !== known.dev || Option.getOrUndefined(info.ino) !== known.ino)
        return yield* HandoffSaveOperationError.make({message: 'Private directory changed.'});
    }
  });
  yield* pin(home);
  let directory = home;
  for (const component of ['memory-operations', 'handoff-save-v1', accountKey(config), scopeKey(config)]) {
    yield* assert;
    directory = path.join(directory, component);
    if (!(yield* fs.exists(directory))) {
      if (!create) return undefined;
      yield* fs.makeDirectory(directory, {mode: 0o700}).pipe(
        Effect.catchIf(
          error => error.reason._tag === 'AlreadyExists',
          () => Effect.void,
        ),
      );
    }
    yield* pin(directory);
  }
  yield* assert;
  return {config: {...config, agentContextHome: home}, assert};
});
const readReceipt = Effect.fn('handoffSave.readReceipt')(function* (config: RuntimeConfig, operationId: string) {
  const fs = yield* FileSystem.FileSystem;
  const scope = yield* privateScope(config);
  if (!scope) return undefined;
  const file = paths(yield* Path.Path, scope.config, operationId).receipt;
  if (!(yield* fs.exists(file))) return undefined;
  const bytes = yield* fromPromise('handoffSave.readReceipt', () =>
    runtimeReadBoundedStableRegularFile(file, HANDOFF_SAVE_RECEIPT_BYTES),
  );
  const parsed: unknown = yield* Effect.try(() => JSON.parse(new TextDecoder().decode(bytes)));
  const value = yield* Schema.decodeUnknownEffect(handoffSaveReceiptSchema, {onExcessProperty: 'error'})(parsed);
  if (value.operationId !== operationId || value.account !== config.account || value.user !== config.user)
    return yield* HandoffSaveOperationError.make({message: 'Handoff operation scope mismatch.'});
  yield* scope.assert;
  return value;
});
type HandoffPrivateScope = NonNullable<Effect.Success<ReturnType<typeof privateScope>>>;
const writeReceipt = Effect.fn('handoffSave.writeReceipt')(function* (
  config: RuntimeConfig,
  value: HandoffSaveReceipt,
  scope: HandoffPrivateScope,
  expected?: HandoffSaveReceipt,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* scope.assert;
  const location = paths(yield* Path.Path, scope.config, value.operationId);
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > HANDOFF_SAVE_RECEIPT_BYTES)
    return yield* HandoffSaveOperationError.make({message: 'Handoff receipt exceeds its bound.'});
  const checkPrevious = Effect.gen(function* () {
    yield* scope.assert;
    const current = yield* readReceipt(scope.config, value.operationId);
    if (
      expected === undefined
        ? current !== undefined
        : current === undefined || !Schema.toEquivalence(handoffSaveReceiptSchema)(current, expected)
    )
      return yield* HandoffSaveOperationError.make({message: 'Private receipt authority changed.'});
    yield* scope.assert;
  });
  yield* checkPrevious;
  const temporary = location.receipt + '.' + (yield* (yield* SecureRandom.SecureRandom).uuidV4()) + '.tmp';
  yield* scope.assert;
  yield* fs.writeFileString(temporary, encoded, {flag: 'wx', mode: 0o600});
  yield* syncWritableFile(fs, temporary);
  yield* scope.assert;
  yield* checkPrevious;
  yield* fs.rename(temporary, location.receipt);
  yield* syncDirectoryBestEffort(fs, location.directory);
});
const intakeOwnerSchema = Schema.Struct({
  operationId: handoffSaveOperationIdSchema,
  user: Schema.String.check(Schema.isMaxLength(256)),
  processId: Schema.Int,
  processStartIdentity: Schema.String.check(Schema.isMaxLength(512)),
});
const sameLiveOwner = Effect.fn('handoffSave.sameOwner')(function* (
  value: Pick<HandoffSaveReceipt, 'processId' | 'processStartIdentity'>,
) {
  const system = yield* SystemInfo;
  if (!system.isProcessRunning(value.processId)) return false;
  const observed = yield* observeCanonicalProcessInstanceIdentity(system, value.processId);
  return observed === undefined || observed === value.processStartIdentity;
});
/**
 * Under the account intake lock: whether another live owner holds the account, and whether one more
 * receipt fits once the oldest dead receipts retire.
 */
const reviewIntake = Effect.fn('handoffSave.reviewIntake')(function* (
  config: RuntimeConfig,
  scope: HandoffPrivateScope,
  location: Pick<ReturnType<typeof paths>, 'directory' | 'owner'>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* scope.assert;
  let previousOwner: string | undefined;
  let liveOwner = false;
  if (yield* fs.exists(location.owner)) {
    const bytes = yield* fromPromise('handoffSave.owner', () =>
      runtimeReadBoundedStableRegularFile(location.owner, 2048),
    );
    const parsed: unknown = yield* Effect.try(() => JSON.parse(new TextDecoder().decode(bytes)));
    const owner = yield* Schema.decodeUnknownEffect(intakeOwnerSchema, {onExcessProperty: 'error'})(parsed);
    liveOwner = yield* sameLiveOwner(owner);
    if (!liveOwner && owner.user === config.user) previousOwner = owner.operationId;
  }
  const directory = yield* fromPromise('handoffSave.history', () =>
    runtimeOpenTextDirectoryNameReader(location.directory, {entryKind: 'file'}),
  );
  let count = 0;
  let pages = 0;
  const names = new Set<string>();
  const settled: HandoffSaveReceipt[] = [];
  const uncertain: HandoffSaveReceipt[] = [];
  try {
    for (;;) {
      if (++pages > 4) return {liveOwner, room: false};
      const page = yield* fromPromise('handoffSave.historyPage', () => directory.readPage(64));
      for (const name of page.names) {
        names.add(name);
        if (!/^[a-f0-9-]{36}\.json$/u.test(name)) continue;
        if (++count > HANDOFF_SAVE_HISTORY_LIMIT) return {liveOwner, room: false};
        const oldId = EffectString.slice(0, -5)(name);
        const old = yield* readReceipt(config, oldId);
        if (
          old &&
          old.operationId !== previousOwner &&
          !(yield* sameLiveOwner(old)) &&
          !(yield* fs.exists(paths(path, config, oldId).decision))
        )
          (terminal(old) || !old.goPossible ? settled : uncertain).push(old);
      }
      if (page.done) break;
    }
  } finally {
    yield* fromPromise('handoffSave.closeHistory', () => directory.close());
  }
  // Retain recent results below capacity, including results not yet collected by their caller.
  // A dead uncertain receipt retires only after every settled one; its status stays unknown either way.
  const oldest = (left: HandoffSaveReceipt, right: HandoffSaveReceipt) =>
    left.updatedAt - right.updatedAt || (left.operationId < right.operationId ? -1 : 1);
  for (const old of EffectArray.take([...settled.sort(oldest), ...uncertain.sort(oldest)], 4)) {
    if (count < HANDOFF_SAVE_HISTORY_LIMIT) break;
    const previous = paths(path, config, old.operationId);
    yield* scope.assert;
    if (names.has(old.operationId + '.cancel')) {
      const cancel = new TextDecoder().decode(
        yield* fromPromise('handoffSave.retiredCancel', () =>
          runtimeReadBoundedStableRegularFile(previous.cancel, 256),
        ),
      );
      if (cancel !== old.operationId) continue;
      yield* fs.remove(previous.cancel);
    }
    yield* fs.remove(previous.receipt);
    count--;
  }
  return {liveOwner, room: count < HANDOFF_SAVE_HISTORY_LIMIT};
});
function resultForReceipt(value: HandoffSaveReceipt): CallToolResult {
  if (value.stage === 'complete' && value.response)
    return {
      ...value.response,
      content: [...value.response.content],
      structuredContent: {...value.response.structuredContent, operationId: value.operationId, state: 'complete'},
    };
  if (value.stage === 'complete' && value.result)
    return {
      content: [{type: 'text', text: `Stored memory: ${value.result.memoryUri}`}],
      structuredContent: {...value.result, operationId: value.operationId, state: 'complete'},
    };
  if (value.stage === 'not-started' && value.response)
    return {
      content: [...value.response.content],
      structuredContent: {
        ...value.response.structuredContent,
        operationId: value.operationId,
        state: 'not-started',
        authorized: false,
      },
    };
  if (value.stage === 'failed') {
    const failure: HandoffSaveFailure = value.failure ?? {
      code: 'worker-error',
      message: 'The save worker recorded no reason.',
    };
    const retrySafe = handoffSaveRetrySafe(value);
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `Handoff save failed (${failure.code}): ${failure.message} ${
            retrySafe
              ? 'Nothing was written. Fix the cause, then resubmit; replacing an existing handoff needs its replaceUri.'
              : 'The write may have been applied. Read the target memory and run threadnote repair before any resubmit.'
          }`,
        },
      ],
      structuredContent: {
        operationId: value.operationId,
        state: retrySafe ? 'failed' : 'unknown',
        stage: value.stage,
        failureCode: failure.code,
        failureMessage: failure.message,
        retrySafe,
        possiblyApplied: value.possiblyApplied,
        canonicalObserved: value.canonicalObserved,
        lexicalVerified: value.lexicalVerified,
      },
    };
  }
  return {
    content: [
      {
        type: 'text',
        text:
          value.stage === 'not-started'
            ? 'Handoff save was not started and nothing was written. Retrying this save is safe.'
            : 'Handoff save has no verified complete result. Inspect memory_write_status; do not resubmit an uncertain save.',
      },
    ],
    structuredContent: {
      operationId: value.operationId,
      state: value.stage === 'not-started' ? 'not-started' : 'pending',
      stage: value.stage,
      canonicalObserved: value.canonicalObserved,
      lexicalVerified: value.lexicalVerified,
    },
  };
}
export const inspectHandoffSaveOperation = Effect.fn('handoffSave.inspect')(
  function* (config: RuntimeConfig, operationId: string, cancel = false) {
    if (!Schema.is(handoffSaveOperationIdSchema)(operationId))
      return {isError: true, content: [{type: 'text' as const, text: 'Invalid handoff operation ID.'}]};
    const scope = yield* privateScope(config);
    if (!scope)
      return {
        content: [{type: 'text' as const, text: 'Operation receipt unavailable; outcome is unknown. Do not replay.'}],
        structuredContent: {operationId, state: 'unknown'},
      };
    let value = yield* readReceipt(scope.config, operationId);
    yield* scope.assert;
    if (!value)
      return {
        content: [
          {
            type: 'text' as const,
            text: 'Operation receipt unavailable; outcome is unknown. Do not resubmit a possibly authorized save.',
          },
        ],
        structuredContent: {operationId, state: 'unknown'},
      };
    if (cancel && !terminal(value)) {
      const fs = yield* FileSystem.FileSystem;
      const location = paths(yield* Path.Path, scope.config, operationId);
      yield* scope.assert;
      yield* withExclusiveFileLock(
        fs,
        location.decision,
        lockOptions,
        Effect.gen(function* () {
          yield* scope.assert;
          const latest = yield* readReceipt(config, operationId);
          if (!latest || terminal(latest)) return;
          yield* scope.assert;
          if (!(yield* fs.exists(location.cancel))) {
            yield* fs.writeFileString(location.cancel, operationId, {flag: 'wx', mode: 0o600});
            yield* syncWritableFile(fs, location.cancel);
            yield* syncDirectoryBestEffort(fs, location.directory);
          }
        }),
      );
      value = (yield* readReceipt(scope.config, operationId)) ?? value;
      yield* scope.assert;
      // Cancellation is a separate intent, never an authorization or a stage rewrite.
      // Only pre-go workers are stopped; an authorized writer finishes required durability.
      if (!value.authorized && !terminal(value)) {
        const system = yield* SystemInfo;
        const observed = yield* observeCanonicalProcessInstanceIdentity(system, value.processId);
        yield* scope.assert;
        if (observed === value.processStartIdentity)
          yield* Effect.sync(() => system.signalProcess(value!.processId, 'SIGTERM')).pipe(Effect.ignore);
      }
    }
    const alive = yield* sameLiveOwner(value);
    yield* scope.assert;
    const result =
      value.stage === 'complete' && alive
        ? pendingResult(operationId, true, value.prepared?.uri)
        : resultForReceipt(value);
    return {
      ...result,
      structuredContent: {
        ...result.structuredContent,
        sequence: value.sequence,
        stage: value.stage,
        alive,
        state:
          value.stage === 'complete' && alive
            ? 'pending'
            : terminal(value)
              ? value.stage
              : alive
                ? 'pending'
                : 'unknown',
        updatedAt: value.updatedAt,
        authorized: value.authorized,
        ...(value.authorized && value.prepared && value.stage !== 'failed' ? {memoryUri: value.prepared.uri} : {}),
        possiblyApplied: value.possiblyApplied,
        canonicalObserved: value.canonicalObserved,
        lexicalVerified: value.lexicalVerified,
        ...(cancel ? {cancellationRequested: true} : {}),
      },
    };
  },
  Effect.catchCauseIf(
    cause => !Cause.hasInterrupts(cause),
    () =>
      Effect.succeed({
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: 'Operation receipt is unavailable or invalid; the outcome is unknown. Do not replay a possibly authorized save.',
          },
        ],
        structuredContent: {state: 'unknown'},
      }),
  ),
);

const parentFrameSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('ready'),
    operationId: handoffSaveOperationIdSchema,
    source: Schema.Unknown,
    processId: Schema.Int,
    processStartIdentity: Schema.String,
    memoryUri: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal('result'),
    operationId: handoffSaveOperationIdSchema,
    source: Schema.Unknown,
    receipt: handoffSaveReceiptSchema,
  }),
]);
const executableStamp = (value: FileSystem.File.Info) => [
  value.dev,
  Option.getOrUndefined(value.ino),
  value.size,
  Option.getOrUndefined(value.mtime)?.getTime(),
];
interface HandoffSaveChild {
  readonly pid: number;
  readonly stdin: {write(value: string): number | Promise<number>; flush(): number | Promise<number>; end(): unknown};
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly kill: (signal?: NodeJS.Signals) => unknown;
}
export const CurrentHandoffSaveSpawn = Context.Reference<
  ((options: {readonly executable: string; readonly environment: NodeJS.ProcessEnv}) => HandoffSaveChild) | undefined
>('threadnote/HandoffSaveSpawn', {defaultValue: () => undefined});
const activeChildren = new Map<number, {readonly child: HandoffSaveChild; authorized: boolean}>();
process.once('exit', () => {
  for (const {child, authorized} of activeChildren.values())
    if (!authorized) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* Process already exited. */
      }
    }
});
/** An authorized save already owns its final URI; only durability and indexing remain. */
const pendingResult = (operationId: string, authorized: boolean, memoryUri?: string): CallToolResult => ({
  content: [
    {
      type: 'text',
      text: authorized
        ? `Handoff save is authorized and finishes in the background${memoryUri === undefined ? '' : `; on success it is stored at ${memoryUri}`}. Do not resubmit. To confirm, call memory_write_status {"operationId":"${operationId}"}.`
        : 'Handoff save was not authorized. Inspect memory_write_status before retrying this operation.',
    },
  ],
  structuredContent: {
    operationId,
    state: authorized ? 'pending' : 'not-started',
    authorized,
    ...(authorized && memoryUri !== undefined ? {memoryUri} : {}),
  },
});
const anotherSaveInProgress = {
  content: [
    {
      type: 'text' as const,
      text: 'Handoff save was not started because another handoff save is still running. Nothing was written; retrying this save is safe once that save finishes.',
    },
  ],
  structuredContent: {reason: 'another-save-in-progress'},
} satisfies typeof handoffSaveResponseSchema.Type;
const workerNotReady = {
  content: [
    {
      type: 'text' as const,
      text: 'Handoff save was not started because its save worker could not start or did not become ready. Nothing was written; retrying this save is safe.',
    },
  ],
  structuredContent: {reason: 'worker-not-ready'},
} satisfies typeof handoffSaveResponseSchema.Type;

/**
 * Only the parent sends go. Once a worker it never authorized has exited, nothing can still write for
 * its operation, so the parent closes it as not started under the intake lock and history bound.
 */
const closeUnstarted = Effect.fn('handoffSave.closeUnstarted')(
  function* (
    config: RuntimeConfig,
    operationId: string,
    child: HandoffSaveChild,
    basis: Pick<HandoffSaveReceipt, 'source' | 'intentDigest'>,
  ) {
    yield* fromPromise('handoffSave.workerExit', () => child.exited);
    const scope = yield* privateScope(config);
    if (!scope) return undefined;
    const location = paths(yield* Path.Path, scope.config, operationId);
    return yield* withExclusiveFileLock(
      yield* FileSystem.FileSystem,
      location.intake,
      {...lockOptions, waitTimeoutMilliseconds: HANDOFF_SAVE_READY_MILLISECONDS},
      Effect.gen(function* () {
        const current = yield* readReceipt(scope.config, operationId);
        if (
          current ? terminal(current) || current.authorized : !(yield* reviewIntake(scope.config, scope, location)).room
        )
          return current;
        const now = yield* Clock.currentTimeMillis;
        const closed: HandoffSaveReceipt = current
          ? {
              ...current,
              sequence: current.sequence + 1,
              updatedAt: Math.max(now, current.updatedAt),
              stage: 'not-started',
              response: workerNotReady,
            }
          : {
              format: 'threadnote-handoff-save',
              version: 1,
              operationId,
              account: config.account,
              user: config.user,
              ...basis,
              processId: child.pid,
              processStartIdentity: '',
              sequence: 0,
              updatedAt: now,
              stage: 'not-started',
              goPossible: false,
              authorized: false,
              possiblyApplied: false,
              canonicalObserved: false,
              lexicalVerified: false,
              response: workerNotReady,
            };
        yield* writeReceipt(scope.config, closed, scope, current);
        return closed;
      }),
    );
  },
  Effect.catchCauseIf(
    cause => !Cause.hasInterrupts(cause),
    () => Effect.void,
  ),
);

/** Pumps belong to the process supervisor, not the finished MCP request scope. */
function superviseChildFrames(
  child: HandoffSaveChild,
  owned: {authorized: boolean},
  config: RuntimeConfig,
  operationId: string,
  identity: unknown,
) {
  const {
    promise: ready,
    resolve: readyResolve,
    reject: readyReject,
  } = Promise.withResolvers<typeof parentFrameSchema.Type>();
  const {promise: result, resolve: resultResolve, reject: resultReject} = Promise.withResolvers<HandoffSaveReceipt>();
  void ready.catch(() => {});
  void result.catch(() => {});
  let valid = true;
  let seenReady = false;
  void (async () => {
    const next = frameReader(child.stdout);
    for (;;) {
      const raw = await next();
      if (raw === undefined) throw new Error('Handoff pipe closed without a result.');
      const frame = Schema.decodeUnknownSync(parentFrameSchema, {onExcessProperty: 'error'})(raw);
      if (frame.operationId !== operationId || JSON.stringify(frame.source) !== JSON.stringify(identity))
        throw new Error('Handoff worker identity changed.');
      if (frame.type === 'ready') {
        if (seenReady || owned.authorized) throw new Error('Repeated handoff ready frame.');
        seenReady = true;
        readyResolve(frame);
      } else {
        const receipt = frame.receipt;
        // Before go, the only valid result is the worker's own recorded refusal.
        const refused = !owned.authorized && !seenReady && receipt.stage === 'not-started';
        if (
          (!owned.authorized && !refused) ||
          receipt.operationId !== operationId ||
          receipt.account !== config.account ||
          receipt.user !== config.user ||
          receipt.processId !== child.pid
        )
          throw new Error('Handoff result scope changed.');
        if (refused) {
          readyResolve(frame);
          return;
        }
        await child.exited;
        resultResolve(receipt);
        return;
      }
    }
  })().catch(error => {
    valid = false;
    readyReject(error);
    resultReject(error);
  });
  return {ready, result, valid: () => valid};
}

/**
 * The in-memory authorization latch precedes the go frame. The parent writes a receipt only to close an
 * operation it never authorized, after that operation's worker has exited.
 */
export const launchOwnedHandoffSave = Effect.fn('handoffSave.launch')(function* (
  config: RuntimeConfig,
  args: Readonly<Record<string, unknown>>,
) {
  const identity = compiledHandoffSaveIdentity();
  if (!identity) return yield* Effect.die(new Error('Owned saves require a qualified compiled runtime.'));
  const system = yield* SystemInfo;
  const fs = yield* FileSystem.FileSystem;
  const spawn = yield* CurrentHandoffSaveSpawn;
  const operationId = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  let owned: {child: HandoffSaveChild; authorized: boolean} | undefined;
  let preparedUri: string | undefined;
  let stopped = false;
  const stopUnapproved = Effect.sync(() => {
    if (owned && !owned.authorized && !stopped) {
      stopped = true;
      try {
        owned.child.stdin.end();
        owned.child.kill('SIGTERM');
      } catch {
        /* Exact handle already exited. */
      }
    }
  });
  const prepare = Effect.gen(function* () {
    const before = yield* fs.stat(system.executablePath);
    const environment = {...system.environment(), THREADNOTE_HANDOFF_SAVE_HOME: config.agentContextHome};
    const child = yield* Effect.sync(() =>
      spawn
        ? spawn({executable: system.executablePath, environment})
        : Bun.spawn({
            cmd: [system.executablePath, HANDOFF_SAVE_WORKER_ARGUMENT],
            env: environment,
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'ignore',
          }),
    );
    const owner = {child, authorized: false};
    owned = owner;
    activeChildren.set(child.pid, owner);
    void child.exited.finally(() => {
      if (activeChildren.get(child.pid) === owner) activeChildren.delete(child.pid);
    });
    const frames = superviseChildFrames(child, owner, config, operationId, identity);
    yield* fromPromise('handoffSave.sendRequest', async () => {
      await child.stdin.write(
        JSON.stringify({
          protocol: 1,
          operationId,
          source: identity,
          config: {
            account: config.account,
            user: config.user,
            agentId: config.agentId,
            agentContextHome: config.agentContextHome,
            manifestPath: config.manifestPath,
          },
          args,
        }) + '\n',
      );
      await child.stdin.flush();
    });
    const frame = yield* fromPromise('handoffSave.ready', () => frames.ready);
    if (frame.type === 'result') return {refused: frame.receipt};
    preparedUri = frame.memoryUri;
    const observed = yield* observeCanonicalProcessInstanceIdentity(system, child.pid);
    const after = yield* fs.stat(system.executablePath);
    if (
      !frames.valid() ||
      frame.processId !== child.pid ||
      !observed ||
      observed !== frame.processStartIdentity ||
      EffectArray.some(executableStamp(before), (value, index) => value !== executableStamp(after)[index])
    )
      return yield* HandoffSaveOperationError.make({message: 'Handoff executable or process instance changed.'});
    return {owner, frames};
  });
  const notStarted = Effect.gen(function* () {
    if (!owned)
      return {
        content: [...workerNotReady.content],
        structuredContent: {...workerNotReady.structuredContent, state: 'not-started', authorized: false},
      } satisfies CallToolResult;
    const child = owned.child;
    yield* stopUnapproved;
    // The close outlives this request when the worker exits after the wait, as a stopped worker does.
    const closing = yield* closeUnstarted(config, operationId, child, {
      source: identity,
      intentDigest: sha256HexSync(JSON.stringify(args)),
    }).pipe(Effect.forkDetach);
    const closed = yield* Fiber.join(closing).pipe(Effect.timeoutOption(HANDOFF_SAVE_RESULT_MILLISECONDS));
    return Option.isSome(closed) && closed.value ? resultForReceipt(closed.value) : pendingResult(operationId, false);
  });
  return yield* Effect.gen(function* () {
    const ready = yield* prepare.pipe(Effect.timeoutOption(HANDOFF_SAVE_READY_MILLISECONDS));
    if (Option.isNone(ready)) return yield* notStarted;
    if (ready.value.refused) return resultForReceipt(ready.value.refused);
    const {owner, frames} = ready.value;
    // No await, mutation or durable I/O may intervene between the latch and go authorization.
    owner.authorized = true;
    const completed = yield* fromPromise('handoffSave.goAndResult', async () => {
      await owner.child.stdin.write(JSON.stringify({protocol: 1, type: 'go', operationId, source: identity}) + '\n');
      await owner.child.stdin.flush();
      await owner.child.stdin.end();
      return await frames.result;
    }).pipe(Effect.timeoutOption(HANDOFF_SAVE_RESULT_MILLISECONDS));
    return Option.isSome(completed) ? resultForReceipt(completed.value) : pendingResult(operationId, true, preparedUri);
  }).pipe(
    Effect.catchCauseIf(
      cause => !Cause.hasInterrupts(cause),
      () => (owned?.authorized ? Effect.succeed(pendingResult(operationId, true, preparedUri)) : notStarted),
    ),
    Effect.ensuring(stopUnapproved),
  );
});

/** A bounded streaming reader: one request and one decision; no body is persisted. */
function frameReader(stream: ReadableStream<Uint8Array>) {
  const iterator = stream[Symbol.asyncIterator]();
  const decoder = new TextDecoder();
  let buffer = '';
  return async () => {
    for (;;) {
      const end = Option.getOrElse(EffectString.indexOf('\n')(buffer), () => -1);
      if (end >= 0) {
        const frame: unknown = JSON.parse(EffectString.slice(0, end)(buffer));
        buffer = EffectString.slice(end + 1)(buffer);
        return frame;
      }
      const next = await iterator.next();
      if (next.done) return undefined;
      buffer += decoder.decode(next.value, {stream: true});
      if (Buffer.byteLength(buffer) > HANDOFF_SAVE_RECEIPT_BYTES) throw new Error('Oversized handoff request.');
    }
  };
}
const workerRequestSchema = Schema.Struct({
  protocol: Schema.Literal(1),
  operationId: handoffSaveOperationIdSchema,
  source: Schema.Unknown,
  args: Schema.Record(Schema.String, Schema.Unknown),
  config: Schema.Struct({
    account: Schema.String,
    user: Schema.String,
    agentId: Schema.String,
    agentContextHome: Schema.String,
    manifestPath: Schema.String,
  }),
});
const goSchema = Schema.Struct({
  protocol: Schema.Literal(1),
  type: Schema.Literal('go'),
  operationId: handoffSaveOperationIdSchema,
  source: Schema.Unknown,
});

export const runHandoffSaveWorker = Effect.fn('handoffSave.worker')(function* () {
  const identity = compiledHandoffSaveIdentity();
  if (!identity) return;
  const next = frameReader(Bun.stdin.stream());
  const request = yield* fromPromise('handoffSave.readRequest', next).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(workerRequestSchema)),
  );
  if (JSON.stringify(request.source) !== JSON.stringify(identity)) return;
  const {operationId, args} = request;
  if (!eligibleOwnedHandoff(args, request.config.user)) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const home = yield* fs.realPath(request.config.agentContextHome);
  const config = {...request.config, agentContextHome: home};
  if ((yield* fs.realPath(system.environment().THREADNOTE_HANDOFF_SAVE_HOME ?? '')) !== home) return;
  const start = yield* observeCanonicalProcessInstanceIdentity(system, system.processId);
  if (!start) return;
  const scope = yield* privateScope(config, true);
  if (!scope) return;
  const location = paths(path, scope.config, operationId);
  let value: HandoffSaveReceipt = {
    format: 'threadnote-handoff-save',
    version: 1,
    operationId,
    account: config.account,
    user: config.user,
    source: identity,
    intentDigest: sha256HexSync(JSON.stringify(args)),
    processId: system.processId,
    processStartIdentity: start,
    sequence: 0,
    updatedAt: yield* Clock.currentTimeMillis,
    stage: 'preparing',
    goPossible: false,
    authorized: false,
    possiblyApplied: false,
    canonicalObserved: false,
    lexicalVerified: false,
  };
  const persist = (patch: Partial<HandoffSaveReceipt>) =>
    Effect.gen(function* () {
      if (terminal(value)) return;
      const updated = {
        ...value,
        ...patch,
        sequence: value.sequence + 1,
        updatedAt: Math.max(yield* Clock.currentTimeMillis, value.updatedAt),
      };
      yield* writeReceipt(config, updated, scope, value);
      value = updated;
    });
  const admitted = yield* withExclusiveFileLock(
    fs,
    location.intake,
    lockOptions,
    Effect.gen(function* () {
      const intake = yield* reviewIntake(config, scope, location);
      if (!intake.room) return false;
      if (intake.liveOwner) {
        // One owned save runs per account. Record the refusal so status reports it instead of unknown.
        value = {...value, stage: 'not-started', response: anotherSaveInProgress};
        yield* writeReceipt(config, value, scope);
        return false;
      }
      yield* writeReceipt(config, value, scope);
      const temporary =
        location.owner + '.' + operationId + '.' + (yield* (yield* SecureRandom.SecureRandom).uuidV4()) + '.tmp';
      yield* scope.assert;
      yield* fs.writeFileString(
        temporary,
        JSON.stringify({operationId, user: config.user, processId: system.processId, processStartIdentity: start}),
        {flag: 'wx', mode: 0o600},
      );
      yield* syncWritableFile(fs, temporary);
      yield* scope.assert;
      yield* fs.rename(temporary, location.owner);
      yield* syncDirectoryBestEffort(fs, location.directory);
      return true;
    }),
  );
  const send = (frame: object) =>
    fromPromise('handoffSave.send', async () => {
      await Bun.write(Bun.stdout, JSON.stringify({...frame, operationId, source: identity}) + '\n');
    });
  if (!admitted) {
    if (value.stage === 'not-started') yield* send({type: 'result', receipt: value});
    return;
  }
  const observerContext = yield* Effect.context<import('../effect/runtime.js').ApplicationServices>();
  const gate = (prepared: import('../mcp/server/memory.js').PreparedPersonalMemoryWrite) =>
    Effect.gen(function* () {
      if (value.goPossible) return yield* Effect.die(new Error('Repeated handoff mutation gate.'));
      const {canonicalMemoryDocumentContent} = yield* fromPromiseInterruptible(
        () => import('@threadnote/memory/document'),
        cause => cause,
      ).pipe(Effect.orDie);
      yield* persist({
        stage: 'prepared',
        goPossible: true,
        ...(prepared.sourceWitnesses ? {sourceWitnesses: prepared.sourceWitnesses} : {}),
        prepared: {
          uri: prepared.memoryUri,
          memoryId: prepared.finalMetadata.memoryId!,
          desiredRevision: sha256HexSync(canonicalMemoryDocumentContent(prepared.memory)),
          ...(prepared.expectedReplaceContent === undefined
            ? {}
            : {previousRevision: sha256HexSync(canonicalMemoryDocumentContent(prepared.expectedReplaceContent))}),
        },
      });
      yield* send({
        type: 'ready',
        processId: system.processId,
        processStartIdentity: start,
        memoryUri: prepared.memoryUri,
      });
      const decision = yield* fromPromise('handoffSave.readDecision', next);
      const go =
        Schema.is(goSchema)(decision) &&
        decision.operationId === operationId &&
        JSON.stringify(decision.source) === JSON.stringify(identity);
      yield* scope.assert;
      const authorized = yield* withExclusiveFileLock(
        fs,
        location.decision,
        lockOptions,
        Effect.gen(function* () {
          if (!go || (yield* fs.exists(location.cancel))) {
            yield* persist({stage: 'not-started'});
            return false;
          }
          yield* persist({stage: 'authorized', authorized: true});
          return true;
        }),
      );
      if (!authorized) return yield* Effect.die(new Error('Handoff save was not authorized.'));
    }).pipe(Effect.provideContext(observerContext), Effect.orDie);
  const observer = {
    prepared: gate,
    stage: (stage: HandoffSaveStage) =>
      Effect.gen(function* () {
        if (stage === 'canonical-observed' && value.prepared) {
          const [{readMemoryRecordsByUri}, {canonicalMemoryDocumentContent}] = yield* fromPromiseInterruptible(
            () => Promise.all([import('../mcp/server/memory.js'), import('@threadnote/memory/document')]),
            cause => cause,
          ).pipe(Effect.orDie);
          const [record] = yield* readMemoryRecordsByUri(config, [value.prepared.uri]);
          const observed =
            record?.metadata.memoryId === value.prepared.memoryId &&
            sha256HexSync(canonicalMemoryDocumentContent(record.content)) === value.prepared.desiredRevision;
          yield* persist({stage, canonicalObserved: observed});
        } else yield* persist({stage, ...(stage === 'canonical-possibly-applied' ? {possiblyApplied: true} : {})});
      }).pipe(Effect.provideContext(observerContext), Effect.orDie),
  };
  const outcome = yield* Effect.gen(function* () {
    const [{EffectMcpServerRegistry}, {registerStoreTool}] = yield* fromPromiseInterruptible(
      () => Promise.all([import('../effect/ai/mcp.js'), import('../mcp/server/store.js')]),
      cause => cause,
    ).pipe(Effect.orDie);
    const registry = new EffectMcpServerRegistry();
    registerStoreTool(registry, config, 'remember_context', 'Store memory.');
    const result = yield* registry
      .invokeTool('remember_context', args)
      .pipe(Effect.provideService(CurrentHandoffSaveObserver, observer));
    if (!value.authorized || !value.prepared)
      return yield* Effect.die(new Error('Handoff completed without its required gate.'));
    const reason = Option.match(
      EffectArray.findFirst(result.content, part => part.type === 'text'),
      {
        onNone: () => 'The write was rejected.',
        onSome: part => (part.type === 'text' ? part.text : ''),
      },
    );
    // A rejection before the canonical write began leaves nothing to verify and stays safe to resubmit.
    if (result.isError === true && !value.possiblyApplied) return yield* rejected('write-rejected', reason);
    const [{readMemoryRecordsByUri}, {canonicalMemoryDocumentContent}, {recallIndexStatus}] =
      yield* fromPromiseInterruptible(
        () =>
          Promise.all([
            import('../mcp/server/memory.js'),
            import('@threadnote/memory/document'),
            import('@threadnote/recall/index'),
          ]),
        cause => cause,
      ).pipe(Effect.orDie);
    const [record] = yield* readMemoryRecordsByUri(config, [value.prepared.uri]);
    const canonicalObserved =
      record?.metadata.memoryId === value.prepared.memoryId &&
      sha256HexSync(canonicalMemoryDocumentContent(record.content)) === value.prepared.desiredRevision;
    yield* persist({canonicalObserved});
    const lexical = yield* recallIndexStatus(config, false);
    const lexicalVerified = lexical.ready && lexical.generation !== undefined;
    yield* persist({lexicalVerified, ...(lexical.generation ? {lexicalGeneration: lexical.generation} : {})});
    if (result.isError === true) return yield* rejected('write-rejected', reason);
    if (!canonicalObserved)
      return yield* rejected(
        'canonical-unverified',
        'The saved file did not match the write. Read it before resubmitting.',
      );
    if (!lexicalVerified)
      return yield* rejected(
        'lexical-unverified',
        'The memory was saved but lexical recall is not ready. Run threadnote repair; do not resubmit.',
      );
    const cleanup =
      result.structuredContent !== undefined &&
      result.structuredContent !== null &&
      typeof result.structuredContent === 'object' &&
      'replacementCleanupPending' in result.structuredContent &&
      result.structuredContent.replacementCleanupPending === true;
    const response = yield* Schema.decodeUnknownEffect(handoffSaveResponseSchema)(result);
    yield* persist({
      stage: 'complete',
      response,
      result: {memoryUri: value.prepared.uri, replacementCleanupPending: cleanup},
    });
  }).pipe(Effect.exit);
  if (outcome._tag === 'Failure' && !terminal(value))
    yield* persist(
      value.authorized ? {stage: 'failed', failure: failureFromCause(outcome.cause)} : {stage: 'not-started'},
    );
  yield* send({type: 'result', receipt: value});
});
