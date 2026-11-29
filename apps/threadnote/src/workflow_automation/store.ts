import {SecureRandom} from 'effect/crypto';
import {Array as EffectArray, Context, Effect, FileSystem, Option, Path, Result, Schema} from 'effect';
import {fromPromise, fromPromiseInterruptible} from '@threadnote/platform/errors';
import {runtimeLstat} from '@threadnote/platform/system';
import {memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {FileLockTimeout, fileLockBusyMessage, withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {NativeCyclePlanSchema} from '@threadnote/workflow-automations/cycle';
import {
  decodeNativeWorkflowState,
  NativeWorkflowStateSchema,
  nativeWorkflowStateVersion,
  type NativeWorkflowState,
} from '@threadnote/workflow-automations/native';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {decodeBoundedWorkflowJson, encodeBoundedWorkflowJson} from '../workflow_memory/journal_codec.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {CurrentWorkflowReadCache, immutableWorkflowImage} from '../workflow_memory/read_cache.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export const CurrentNativeAuthoringSave = Context.Reference<string | undefined>('threadnote/NativeAuthoringSave', {
  defaultValue: () => undefined,
});
export const CurrentNativeCloseoutSave = Context.Reference<string | undefined>('threadnote/NativeCloseoutSave', {
  defaultValue: () => undefined,
});
/** Internal test/service budget can reduce the ceiling, never increase the protocol limit. */
export const CurrentNativeOperationLimit = Context.Reference<number>('threadnote/NativeOperationLimit', {
  defaultValue: () => 4096,
});

const issue = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const STATE_CODEC = 'threadnote-native-workflow-state-gzip-v1';
function checkRunId(runId: string): void {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(runId) ||
    Effect2.pipe(runId, EffectString.includes('..')) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(runId) ||
    ['constructor', 'prototype'].includes(runId)
  )
    throw issue('invalid-request', 'Native run IDs must be bounded portable identifiers, never paths.');
}

/** Fixed private namespace. Neither requests nor legacy helper files select this root. */
const stateDirectory = Effect.fn('workflowAutomation.stateDirectory')(function* (
  config: RuntimeConfig,
  create: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let directory = yield* fs.realPath(config.agentContextHome);
  for (const segment of ['workflow-automations', 'native-v1']) {
    directory = path.join(directory, segment);
    if (Option.isSome(yield* fs.readLink(directory).pipe(Effect.option)))
      return yield* issue('unsafe-state', 'Native run state directories cannot be symbolic links.');
    if (!(yield* fs.exists(directory))) {
      if (!create) return undefined;
      yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
    }
    if (
      Option.isSome(yield* fs.readLink(directory).pipe(Effect.option)) ||
      (yield* fs.stat(directory)).type !== 'Directory' ||
      (yield* fs.realPath(directory)) !== directory
    )
      return yield* issue('unsafe-state', 'Native run state must stay in its canonical private directory.');
  }
  return directory;
});

const statePath = Effect.fn('workflowAutomation.statePath')(function* (
  config: RuntimeConfig,
  runId: string,
  create = false,
) {
  yield* Effect.try({
    try: () => checkRunId(runId),
    catch: error =>
      Schema.is(WorkflowAutomationError)(error)
        ? error
        : issue('invalid-state', 'Could not validate native workflow state.'),
  });
  const directory = yield* stateDirectory(config, create);
  return directory === undefined ? undefined : (yield* Path.Path).join(directory, runId + '.json');
});

/** Fixed receipt namespace attached to an existing native run. */
export const nativeCloseoutJournalPath = Effect.fn('workflowAutomation.closeoutJournalPath')(function* (
  config: RuntimeConfig,
  runId: string,
) {
  const file = yield* statePath(config, runId);
  if (file === undefined || !(yield* readNativeWorkflowState(config, runId)))
    return yield* issue('run-not-found', 'This native run does not exist. Start a fresh native run explicitly.');
  return file + '.closeout.json';
});

const stateBytes = Effect.fn('workflowAutomation.stateBytes')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (Option.isSome(yield* fs.readLink(file).pipe(Effect.option)))
    return yield* issue('unsafe-state', 'Native run state cannot be a symbolic link.');
  if (!(yield* fs.exists(file))) return undefined;
  const stat = yield* fs.stat(file);
  if (stat.type !== 'File' || Number(stat.size) > 16 * 1024 * 1024)
    return yield* issue('invalid-state', 'Native run state must be a bounded regular file.');
  const bytes = yield* fs.readFileString(file);
  if (new TextEncoder().encode(bytes).byteLength > 16 * 1024 * 1024)
    return yield* issue('invalid-state', 'Native run state exceeds its stored byte limit.');
  return bytes;
});

/** Check an already validated state image without decoding it a second time. */
export const readNativeWorkflowRevision = Effect.fn('workflowAutomation.readRevision')(function* (
  config: RuntimeConfig,
  runId: string,
) {
  const file = yield* statePath(config, runId);
  const bytes = file === undefined ? undefined : yield* stateBytes(file);
  return bytes === undefined ? undefined : sha256HexSync(bytes);
});

export const readNativeWorkflowState = Effect.fn('workflowAutomation.readState')(function* (
  config: RuntimeConfig,
  runId: string,
) {
  const file = yield* statePath(config, runId);
  if (file === undefined) return undefined;
  const bytes = yield* stateBytes(file);
  if (bytes === undefined) return undefined;
  const cache = yield* CurrentWorkflowReadCache;
  if (cache?.native?.file === file && cache.native.bytes === bytes)
    return {state: cache.native.state, revision: cache.native.revision};
  const state = yield* fromPromiseInterruptible(
    async signal => {
      const parsed: unknown = JSON.parse(bytes);
      const value =
        parsed !== null && typeof parsed === 'object' && 'format' in parsed && parsed.format === STATE_CODEC
          ? JSON.parse(await decodeBoundedWorkflowJson(bytes, STATE_CODEC, signal))
          : parsed;
      return cache ? cache.decodeNative(value) : decodeNativeWorkflowState(value, sha256HexSync);
    },
    error =>
      Schema.is(WorkflowAutomationError)(error)
        ? error
        : issue(
            'invalid-state',
            'Native run state is corrupt. Restore its exact file; no recovery or rebinding was applied.',
          ),
  );
  if (state.runId !== runId) return yield* issue('invalid-state', 'The native state file belongs to another run.');
  const result = {state, revision: sha256HexSync(bytes)};
  if (cache) cache.native = {file, bytes, ...result, state: immutableWorkflowImage(state)};
  return result;
});

interface CorpusNativeOwners {
  readonly uris: ReadonlySet<string>;
  readonly ids: ReadonlySet<string>;
  readonly complete: boolean;
  readonly reason?: string;
}

interface CorpusNativeOwnerSummary {
  readonly signature: string;
  readonly uris: ReadonlySet<string>;
  readonly ids: ReadonlySet<string>;
}

const MAXIMUM_CORPUS_WORKFLOW_STATES = 512;
const MAXIMUM_CORPUS_WORKFLOW_BYTES = 128 * 1024 * 1024;
const MAXIMUM_CORPUS_WORKFLOW_REFERENCES = 131_072;
const corpusNativeOwnerCache = new Map<string, CorpusNativeOwnerSummary>();
let corpusNativeCachedReferences = 0;

const corpusStateStat = Effect.fn('workflowAutomation.corpusStateStat')(function* (file: string) {
  const info = yield* fromPromise('workflowAutomation.corpusStateStat', () => runtimeLstat(file)).pipe(Effect.option);
  if (Option.isNone(info) || !info.value.isFile() || info.value.isSymbolicLink()) return undefined;
  const {dev, ino, size, mtimeNs, ctimeNs, birthtimeNs} = info.value;
  return {bytes: Number(size), signature: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}:${birthtimeNs}`};
});

const CorpusInputReference = NativeCyclePlanSchema.fields.source.fields.root;
const CorpusCyclePlanPins = Schema.Struct({
  featureId: NativeCyclePlanSchema.fields.featureId,
  project: NativeCyclePlanSchema.fields.project,
  source: Schema.Struct({root: CorpusInputReference}),
  spec: Schema.optionalKey(Schema.Struct({root: CorpusInputReference})),
  decisions: Schema.optionalKey(CorpusInputReference),
  completion: Schema.optionalKey(
    Schema.Struct({
      root: Schema.optionalKey(CorpusInputReference),
      specRoot: Schema.optionalKey(CorpusInputReference),
    }),
  ),
});
const CorpusOwnershipState = Schema.Struct({
  format: NativeWorkflowStateSchema.fields.format,
  stateVersion: NativeWorkflowStateSchema.fields.stateVersion,
  executorVersion: NativeWorkflowStateSchema.fields.executorVersion,
  project: NativeWorkflowStateSchema.fields.project,
  runId: NativeWorkflowStateSchema.fields.runId,
  generation: NativeWorkflowStateSchema.fields.generation,
  featureId: NativeWorkflowStateSchema.fields.featureId,
  profile: NativeWorkflowStateSchema.fields.profile,
  bindingId: NativeWorkflowStateSchema.fields.bindingId,
  authoringSave: Schema.optionalKey(Schema.Struct({rootUri: Schema.NullOr(Schema.String)})),
  cycle: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Struct({plan: CorpusCyclePlanPins}),
      plans: Schema.Array(CorpusCyclePlanPins).check(Schema.isBetweenLength(1, 64)),
      historicalAdmissions: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            evidenceRefs: Schema.Array(Schema.String).check(Schema.isMaxLength(32)),
          }),
        ).check(Schema.isMaxLength(128)),
      ),
    }),
  ),
});

function corpusStateOwnership(
  state: typeof CorpusOwnershipState.Type,
  operations: NativeWorkflowState['operations'],
  signature: string,
): CorpusNativeOwnerSummary {
  const uris = new Set<string>();
  const ids = new Set<string>();
  const pinUri = (uri: string) => {
    uris.add(uri);
    const id = memoryIdFromIdentityAlias(uri);
    if (id !== undefined) ids.add(id);
  };
  const pin = (reference: {readonly uri: string; readonly memoryId: string}) => {
    pinUri(reference.uri);
    ids.add(reference.memoryId);
  };
  for (const operation of operations) {
    if (operation.artifact !== undefined) pin(operation.artifact);
    if (operation.intent.uri !== undefined) pinUri(operation.intent.uri);
    for (const reference of operation.intent.evidenceRefs ?? []) pin(reference);
    for (const relation of operation.intent.relations ?? []) {
      if (relation.type === 'depends_on' || relation.type === 'references' || relation.type === 'evidence_for')
        pinUri(relation.uri);
    }
  }
  if (state.authoringSave?.rootUri) pinUri(state.authoringSave.rootUri);
  if (state.cycle !== undefined) {
    for (const plan of [state.cycle.state.plan, ...state.cycle.plans]) {
      pin(plan.source.root);
      if (plan.spec !== undefined) pin(plan.spec.root);
      if (plan.decisions !== undefined) pin(plan.decisions);
      if (plan.completion?.root !== undefined) pin(plan.completion.root);
      if (plan.completion?.specRoot !== undefined) pin(plan.completion.specRoot);
    }
    for (const admission of state.cycle.historicalAdmissions ?? []) {
      for (const uri of admission.evidenceRefs) pinUri(uri);
    }
  }
  return {signature, uris, ids};
}

const readCorpusStateOwnership = Effect.fn('workflowAutomation.readCorpusStateOwnership')(function* (
  config: RuntimeConfig,
  runId: string,
  file: string,
  signature: string,
) {
  const strict = yield* readNativeWorkflowState(config, runId).pipe(Effect.result);
  if (Result.isSuccess(strict)) {
    if (strict.success === undefined) return undefined;
    const {state} = strict.success;
    const projected = yield* Schema.decodeUnknownEffect(CorpusOwnershipState)(state).pipe(Effect.option);
    return Option.isSome(projected) ? corpusStateOwnership(projected.value, state.operations, signature) : undefined;
  }
  if (
    !Schema.is(WorkflowAutomationError)(strict.failure) ||
    (strict.failure.code !== 'invalid-state' && strict.failure.code !== 'invalid-cycle')
  )
    return undefined;

  // Older cycle snapshots can fail today's execution validator. Verify the envelope
  // integrity and ownership fields without interpreting review history.
  const bytes = yield* stateBytes(file).pipe(Effect.orElseSucceed(() => undefined));
  if (bytes === undefined) return undefined;
  const legacy = yield* fromPromiseInterruptible(
    async signal => {
      const envelope: unknown = JSON.parse(bytes);
      const decoded: unknown =
        envelope !== null && typeof envelope === 'object' && 'format' in envelope && envelope.format === STATE_CODEC
          ? JSON.parse(await decodeBoundedWorkflowJson(bytes, STATE_CODEC, signal))
          : envelope;
      const projected = Schema.decodeUnknownSync(CorpusOwnershipState)(decoded);
      if (projected.stateVersion !== 1 || projected.runId !== runId || projected.cycle === undefined) return undefined;
      const {cycle: _legacyCycle, ...nativeFields} = Schema.decodeUnknownSync(
        Schema.Record(Schema.String, Schema.Unknown),
      )(decoded);
      // Only cycle execution history may use the legacy projection. The native decoder still
      // verifies reservations, their authenticated operation prefixes, and the exact root state.
      const validated = decodeNativeWorkflowState(nativeFields, sha256HexSync);
      const plans = [projected.cycle.state.plan, ...projected.cycle.plans];
      if (EffectArray.some(plans, plan => plan.featureId !== validated.featureId || plan.project !== validated.project))
        return undefined;
      return corpusStateOwnership(projected, validated.operations, signature);
    },
    () => undefined,
  ).pipe(Effect.orElseSucceed(() => undefined));
  return legacy;
});

const corpusRunName = (entry: string) => {
  const stem = /^(.*)\.json$/u.exec(entry)?.[1];
  if (stem === undefined || Effect2.pipe(stem, EffectString.endsWith('.closeout'))) return undefined;
  try {
    checkRunId(stem);
    return stem;
  } catch {
    return undefined;
  }
};

/** Verify the whole bounded native registry. Reuse only exact file identity summaries within this process. */
export const readNativeCorpusWorkflowOwners = Effect.fn('workflowAutomation.corpusOwners')(function* (
  config: RuntimeConfig,
) {
  const uris = new Set<string>();
  const ids = new Set<string>();
  const incomplete = (reason: string): CorpusNativeOwners => ({uris, ids, complete: false, reason});
  const directory = yield* stateDirectory(config, false).pipe(Effect.option);
  if (Option.isNone(directory)) return incomplete('native-registry-unavailable');
  if (directory.value === undefined) return {uris, ids, complete: true} satisfies CorpusNativeOwners;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listRuns = fs.readDirectory(directory.value).pipe(
    Effect.option,
    Effect.map(entries =>
      Option.isNone(entries) || entries.value.length > 16_384
        ? undefined
        : EffectArray.flatMap(entries.value, entry => {
            const name = corpusRunName(entry);
            return name === undefined ? [] : [name];
          }).sort(),
    ),
  );
  const runs = yield* listRuns;
  if (runs === undefined) return incomplete('native-registry-unavailable');
  if (runs.length > MAXIMUM_CORPUS_WORKFLOW_STATES) return incomplete('native-state-count-limit');

  const stateFiles = EffectArray.map(runs, runId => path.join(directory.value ?? '', runId + '.json'));
  const initial = yield* Effect.forEach(stateFiles, corpusStateStat, {concurrency: 8});
  let remainingBytes = MAXIMUM_CORPUS_WORKFLOW_BYTES;
  for (const stat of initial) {
    if (stat === undefined) return incomplete('native-state-unreadable');
    if (stat.bytes > 16 * 1024 * 1024) return incomplete('native-state-file-limit');
    if (stat.bytes > remainingBytes) return incomplete('native-state-byte-limit');
    remainingBytes -= stat.bytes;
  }
  for (let index = 0; index < runs.length; index += 1) {
    const file = stateFiles[index];
    const stat = initial[index];
    if (stat === undefined) return incomplete('native-state-unreadable');
    const cached = corpusNativeOwnerCache.get(file);
    let summary = cached?.signature === stat.signature ? cached : undefined;
    if (summary === undefined) {
      const observed = yield* readCorpusStateOwnership(config, runs[index], file, stat.signature);
      const afterRead = yield* corpusStateStat(file);
      if (afterRead?.signature !== stat.signature) return incomplete('native-registry-changed');
      if (observed === undefined) return incomplete('native-state-unreadable');
      summary = observed;
      const references = summary.uris.size + summary.ids.size;
      if (references > MAXIMUM_CORPUS_WORKFLOW_REFERENCES) return incomplete('native-reference-limit');
      const previous = corpusNativeOwnerCache.get(file);
      if (previous !== undefined) corpusNativeCachedReferences -= previous.uris.size + previous.ids.size;
      if (
        corpusNativeCachedReferences + references > MAXIMUM_CORPUS_WORKFLOW_REFERENCES ||
        (corpusNativeOwnerCache.size >= MAXIMUM_CORPUS_WORKFLOW_STATES && previous === undefined)
      ) {
        corpusNativeOwnerCache.clear();
        corpusNativeCachedReferences = 0;
      }
      corpusNativeOwnerCache.set(file, summary);
      corpusNativeCachedReferences += references;
    }
    for (const uri of summary.uris) uris.add(uri);
    for (const id of summary.ids) ids.add(id);
    if (uris.size + ids.size > MAXIMUM_CORPUS_WORKFLOW_REFERENCES) return incomplete('native-reference-limit');
  }
  const final = yield* Effect.forEach(stateFiles, corpusStateStat, {concurrency: 8});
  const currentRuns = yield* listRuns;
  if (
    currentRuns === undefined ||
    EffectArray.join(currentRuns, '\0') !== EffectArray.join(runs, '\0') ||
    EffectArray.some(final, (stat, index) => stat?.signature !== initial[index]?.signature)
  )
    return incomplete('native-registry-changed');
  return {uris, ids, complete: true} satisfies CorpusNativeOwners;
});

/** Pure storage representation used by mutation-free transaction admission. */
export const serializeNativeWorkflowState = (state: NativeWorkflowState, stringify = stableJson): string =>
  encodeBoundedWorkflowJson(stringify(state) + '\n', STATE_CODEC);

/** Validate the complete candidate and encode the exact bounded bytes before any external mutation. */
export const prepareNativeWorkflowStateWrite = Effect.fn('workflowAutomation.prepareStateWrite')(function* (
  state: NativeWorkflowState,
) {
  const cache = yield* CurrentWorkflowReadCache;
  // A run read at an earlier version may now hold fields only this schema knows; declare the schema that wrote it.
  const current = {...state, stateVersion: nativeWorkflowStateVersion};
  const validated = yield* Effect.try({
    try: () => (cache ? cache.decodeNative(current) : decodeNativeWorkflowState(current, sha256HexSync)),
    catch: error =>
      Schema.is(WorkflowAutomationError)(error)
        ? error
        : issue('invalid-state', 'Could not validate native workflow state.'),
  });
  const serialized = yield* Effect.try({
    try: () => serializeNativeWorkflowState(validated, cache?.stringify),
    catch: () =>
      issue('state-capacity', 'Native run state reached its byte limit. Existing receipts remain unchanged.'),
  });
  return Object.freeze({state: immutableWorkflowImage(validated), serialized, revision: sha256HexSync(serialized)});
});
export type PreparedNativeWorkflowStateWrite = Effect.Success<ReturnType<typeof prepareNativeWorkflowStateWrite>>;

/** Call only under the run lock, with the exact image produced by the shared preflight. */
export const writePreparedNativeWorkflowState = Effect.fn('workflowAutomation.writePreparedState')(function* (
  config: RuntimeConfig,
  prepared: PreparedNativeWorkflowStateWrite,
  expectedRevision: string | null,
  beforeCommit?: Effect.Effect<void, WorkflowAutomationError>,
) {
  const {state: validated, serialized, revision} = prepared;
  const cache = yield* CurrentWorkflowReadCache;
  const file = (yield* statePath(config, validated.runId, true))!;
  const fs = yield* FileSystem.FileSystem;
  const temporary = file + '.' + (yield* (yield* SecureRandom.SecureRandom).uuidV4()) + '.tmp';
  return yield* Effect.gen(function* () {
    yield* fs.writeFileString(temporary, serialized, {mode: 0o600, flag: 'wx'});
    // Revalidate parent ownership and destination bytes immediately before commit.
    yield* statePath(config, validated.runId);
    const previous = yield* stateBytes(file);
    if ((previous === undefined ? null : sha256HexSync(previous)) !== expectedRevision)
      return yield* issue(
        'state-conflict',
        'Native run state changed after it was read. Retry from its current receipt.',
      );
    if (beforeCommit) yield* beforeCommit;
    yield* fs.rename(temporary, file);
    const result = {state: validated, revision};
    if (cache) cache.native = {file, bytes: serialized, ...result, state: immutableWorkflowImage(validated)};
    return result;
  }).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
});

/** Call only under the run lock. CAS and rename preserve the old file on every failed preparation. */
export const writeNativeWorkflowState = Effect.fn('workflowAutomation.writeState')(function* (
  config: RuntimeConfig,
  state: NativeWorkflowState,
  expectedRevision: string | null,
  beforeCommit?: Effect.Effect<void, WorkflowAutomationError>,
) {
  const prepared = yield* prepareNativeWorkflowStateWrite(state);
  return yield* writePreparedNativeWorkflowState(config, prepared, expectedRevision, beforeCommit);
});

/** Lock order is native run -> native memory binding -> memory targets. Graph preparation stays outside. */
export function withNativeWorkflowLock<A, E, R>(
  config: RuntimeConfig,
  runId: string,
  initialize: boolean,
  body: Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* statePath(config, runId, initialize);
    if (file === undefined)
      return yield* issue('run-not-found', 'This native run does not exist. Start a fresh native run explicitly.');
    return yield* withExclusiveFileLock(
      fs,
      file + '.lock',
      {
        category: 'native-run',
        createParentDirectory: false,
        retryIntervalMilliseconds: 25,
        staleAfterMilliseconds: 300_000,
        waitTimeoutMilliseconds: 2_000,
      },
      Effect.result(body),
    ).pipe(
      Effect.catchIf(Schema.is(FileLockTimeout), error =>
        Effect.fail(
          WorkflowAutomationError.make({
            code: 'state-busy',
            message: fileLockBusyMessage(error),
            retryable: true,
          }),
        ),
      ),
      Effect.flatMap(Effect.fromResult),
    );
  });
}

/** Serialize a multi-artifact authoring commit without recursively taking the run lock. */
export function withNativeAuthoringLock<A, E, R>(config: RuntimeConfig, runId: string, body: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* statePath(config, runId);
    if (file === undefined) return yield* issue('run-not-found', 'Start the native run before authoring.');
    return yield* withExclusiveFileLock(
      fs,
      file + '.authoring.lock',
      {
        category: 'native-authoring',
        createParentDirectory: false,
        retryIntervalMilliseconds: 25,
        staleAfterMilliseconds: 300_000,
        waitTimeoutMilliseconds: 2_000,
      },
      Effect.result(body),
    ).pipe(
      Effect.catchIf(Schema.is(FileLockTimeout), error =>
        Effect.fail(
          WorkflowAutomationError.make({code: 'state-busy', message: fileLockBusyMessage(error), retryable: true}),
        ),
      ),
      Effect.flatMap(Effect.fromResult),
    );
  });
}
