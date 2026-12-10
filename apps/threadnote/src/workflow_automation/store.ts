import {SecureRandom} from 'effect/crypto';
import {Array as EffectArray, Context, Effect, FileSystem, Option, Path, Result, Schema} from 'effect';
import * as EffectRecord from 'effect/Record';
import {fromPromise, fromPromiseInterruptible} from '@threadnote/platform/errors';
import {runtimeLstat} from '@threadnote/platform/system';
import {memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {FileLockTimeout, fileLockBusyMessage, withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {
  decodeNativeCycleState,
  NativeCyclePlanSchema,
  type NativeCycleState,
} from '@threadnote/workflow-automations/cycle';
import {workflowFamilyStem} from '@threadnote/workflow-automations/naming';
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
import {nativeSpecArtifacts} from './authoring_artifacts.js';
import {decodeCloseoutImage, decodeJournal} from './closeout_journal.js';
import {nativeCycleLatestSnapshot, type NativeCycleRuntime} from '@threadnote/workflow-automations/cycle-runtime';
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
  readonly historicalUris: ReadonlySet<string>;
  readonly historicalIds: ReadonlySet<string>;
  readonly historicalArtifacts: ReadonlyMap<string, readonly CorpusHistoricalArtifact[]>;
  readonly specifications: ReadonlyMap<string, readonly CorpusSpecificationPin[]>;
  readonly activeFamilies: ReadonlyMap<string, ReadonlySet<string>>;
  readonly knownFeatures: ReadonlySet<string>;
  readonly activeRunIds: ReadonlySet<string>;
  /** Every verified run with its name family, close-out state and whether its delivery is proven on the primary. */
  readonly runs: readonly CorpusNativeRun[];
  readonly workflows: {readonly main: number; readonly closed: number; readonly protected: number};
  readonly revision?: string;
  readonly complete: boolean;
  readonly reason?: string;
}

export interface CorpusNativeRun {
  readonly runId: string;
  readonly project: string;
  readonly family?: string;
  readonly bindingId: string;
  /** A save or prepared operation is in flight; the run is in progress whatever its close-out or delivery. */
  readonly pending: boolean;
  readonly closed: boolean;
  readonly onPrimary: boolean;
}

interface CorpusNativeOwnerSummary {
  readonly signature: string;
  readonly project: string;
  readonly feature: string;
  readonly family?: string;
  readonly bindingId: string;
  readonly pending: boolean;
  readonly closed: boolean;
  readonly delivery: readonly CorpusPhaseDelivery[];
  readonly uris: ReadonlySet<string>;
  readonly ids: ReadonlySet<string>;
  readonly retainedUris: ReadonlySet<string>;
  readonly retainedIds: ReadonlySet<string>;
  readonly artifacts: readonly CorpusHistoricalArtifact[];
  readonly specifications: readonly CorpusSpecificationPin[];
}

interface CorpusSpecificationPin {
  readonly uri: string;
  readonly memoryId: string;
  readonly revision: string;
  readonly artifacts?: readonly {readonly uri: string; readonly memoryId: string; readonly revision: string}[];
}

interface CorpusHistoricalArtifact {
  readonly uri: string;
  readonly memoryId: string;
  readonly revision: string;
  readonly sourceSessionId: string;
  readonly feature: string;
  readonly scaffolding: boolean;
}

export interface CorpusPhaseDelivery {
  readonly head: string;
  readonly tree: string;
  readonly pr?: string;
  readonly scopeBase?: string;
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
  naming: NativeWorkflowStateSchema.fields.naming,
  authoringSave: Schema.optionalKey(Schema.Struct({rootUri: Schema.NullOr(Schema.String)})),
  closeoutSave: NativeWorkflowStateSchema.fields.closeoutSave,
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

const hasCorpusCloseout = Effect.fn('workflowAutomation.corpusCloseout')(function* (
  file: string,
  state: typeof CorpusOwnershipState.Type,
  operations: NativeWorkflowState['operations'],
  cycle: NativeCycleState | undefined,
) {
  if (!cycle) return false;
  const bytes = yield* stateBytes(file);
  if (bytes === undefined) return false;
  const stored = yield* fromPromiseInterruptible(
    signal => decodeCloseoutImage(bytes, decodeJournal, signal),
    () => undefined,
  );
  if (
    stored.status !== 'complete' ||
    stored.runId !== state.runId ||
    stored.bindingId !== state.bindingId ||
    stored.generation !== state.generation ||
    stableJson(stored.cycle.plan) !== stableJson(cycle.plan) ||
    stableJson(stored.cycle.phases) !== stableJson(cycle.phases)
  )
    return false;
  const prefix = 'closeout-' + EffectString.slice(0, 24)(stored.transactionId) + '-';
  const documents = new Map<string, {document: (typeof stored.documents)[number]; operationId: string}>();
  for (const document of stored.documents) {
    const operationId = prefix + document.key + (documents.has(document.key) ? '-final' : '');
    documents.set(document.key, {document, operationId});
  }
  if (EffectRecord.keys(stored.outputs).length !== documents.size) return false;
  const operationsById = new Map(
    EffectArray.map(operations, (operation, index) => [operation.intent.operationId, {operation, index}] as const),
  );
  let lastOutput = -1;
  for (const [key, {document, operationId}] of documents) {
    const target = stored.outputs[key];
    const entry = operationsById.get(operationId);
    const operation = entry?.operation;
    const artifact = operation?.artifact;
    if (
      !target ||
      !entry ||
      operation?.status !== 'verified' ||
      operation.intent.artifactKey !== prefix + key ||
      operation.intent.role !== 'closeout-' + key ||
      operation.intent.body !== document.body ||
      target.uri !== document.uri ||
      artifact?.uri !== target.uri ||
      artifact.state !== 'active' ||
      artifact.body !== document.body ||
      artifact.memoryId !== target.memoryId ||
      artifact.revision !== target.revision
    )
      return false;
    lastOutput = Math.max(lastOutput, entry.index);
  }
  return (
    lastOutput >= 0 &&
    !EffectArray.some(operations.slice(lastOutput + 1), operation =>
      /^(?:authoring-|closeout-)/u.test(operation.intent.role),
    )
  );
});

function corpusStateOwnership(
  state: typeof CorpusOwnershipState.Type,
  operations: NativeWorkflowState['operations'],
  signature: string,
  cycle: NativeCycleState | undefined,
  closeoutFile: string | undefined,
  runtime?: NativeCycleRuntime,
) {
  return Effect.gen(function* () {
    const closed =
      closeoutFile === undefined
        ? false
        : yield* hasCorpusCloseout(closeoutFile, state, operations, cycle).pipe(Effect.orElseSucceed(() => false));
    return summarizeCorpusOwnership(
      state,
      operations,
      signature,
      cycle,
      closed,
      closeoutFile !== undefined && !closed,
      runtime,
    );
  });
}

function summarizeCorpusOwnership(
  state: typeof CorpusOwnershipState.Type,
  operations: NativeWorkflowState['operations'],
  signature: string,
  cycle: NativeCycleState | undefined,
  closed: boolean,
  closeoutPending: boolean,
  runtime?: NativeCycleRuntime,
): CorpusNativeOwnerSummary {
  const uris = new Set<string>();
  const ids = new Set<string>();
  const retainedUris = new Set<string>();
  const retainedIds = new Set<string>();
  const specifications = new Map<string, CorpusSpecificationPin>();
  const latestArtifacts = new Map<string, NativeWorkflowState['operations'][number]>();
  const pinUri = (uri: string) => {
    uris.add(uri);
    const id = memoryIdFromIdentityAlias(uri);
    if (id !== undefined) ids.add(id);
  };
  const pin = (reference: {readonly uri: string; readonly memoryId: string}) => {
    pinUri(reference.uri);
    ids.add(reference.memoryId);
  };
  const retainSpecification = ({uri, memoryId, revision, artifacts}: CorpusSpecificationPin) => {
    pin({uri, memoryId});
    retainedUris.add(uri);
    retainedIds.add(memoryId);
    specifications.set(`${uri}\n${revision}`, {
      uri,
      memoryId,
      revision,
      ...(artifacts === undefined ? {} : {artifacts}),
    });
  };
  for (const operation of operations) {
    if (operation.artifact !== undefined) {
      pin(operation.artifact);
      latestArtifacts.set(operation.artifact.uri, operation);
      if (EffectString.startsWith('closeout-')(operation.intent.role)) {
        // Task views verify these outputs against their live canonical receipts.
        retainedUris.add(operation.artifact.uri);
        retainedIds.add(operation.artifact.memoryId);
      }
    }
    if (operation.intent.uri !== undefined) pinUri(operation.intent.uri);
    for (const reference of operation.intent.evidenceRefs ?? []) pin(reference);
    for (const relation of operation.intent.relations ?? []) {
      // Superseded authoring artifacts remain approval history that the history chain reads by URI.
      if (
        relation.type === 'depends_on' ||
        relation.type === 'references' ||
        relation.type === 'evidence_for' ||
        relation.type === 'supersedes'
      )
        pinUri(relation.uri);
    }
  }
  if (state.authoringSave?.rootUri) pinUri(state.authoringSave.rootUri);
  if (state.cycle !== undefined) {
    for (const plan of [state.cycle.state.plan, ...state.cycle.plans]) {
      pin(plan.source.root);
      if (plan.spec !== undefined) retainSpecification(plan.spec.root);
      if (plan.decisions !== undefined) pin(plan.decisions);
      if (plan.completion?.root !== undefined) pin(plan.completion.root);
      if (plan.completion?.specRoot !== undefined) retainSpecification(plan.completion.specRoot);
    }
    for (const admission of state.cycle.historicalAdmissions ?? []) {
      for (const uri of admission.evidenceRefs) pinUri(uri);
    }
  }
  for (const artifact of nativeSpecArtifacts(state.runId, operations)) {
    retainedUris.add(artifact.uri);
    retainedIds.add(artifact.memoryId);
  }
  const latestPlan = EffectArray.findLast(
    operations,
    operation => operation.status === 'verified' && operation.intent.artifactKey === 'author-root-plan',
  );
  const latestSpec = Option.getOrUndefined(
    EffectArray.findLast(
      operations,
      operation => operation.status === 'verified' && operation.intent.artifactKey === 'author-root-spec',
    ),
  )?.artifact;
  if (latestSpec !== undefined) {
    const artifacts = nativeSpecArtifacts(state.runId, operations, latestSpec);
    const {uri, memoryId, revision} = latestSpec;
    retainSpecification({
      uri,
      memoryId,
      revision,
      ...(artifacts.length > 0
        ? {
            artifacts: EffectArray.map(artifacts, ({uri, memoryId, revision}) => ({uri, memoryId, revision})),
          }
        : {}),
    });
  }
  const feature = state.project + '/' + state.featureId;
  const artifacts = EffectArray.flatMap([...latestArtifacts.values()], operation => {
    const {artifact, intent, status} = operation;
    return status === 'verified' && artifact?.state === 'active' && intent.sourceRunId === state.runId
      ? [
          {
            uri: artifact.uri,
            memoryId: artifact.memoryId,
            revision: artifact.revision,
            sourceSessionId: 'native-v1-' + state.runId,
            feature,
            scaffolding:
              artifact.storageKind === 'durable' &&
              /^(?:authoring-child|authoring-context|authoring-history|authoring-root)$/u.test(intent.role),
          },
        ]
      : [];
  });
  const root = cycle?.plan.source.root;
  const plan = Option.getOrUndefined(latestPlan)?.artifact;
  const delivery: CorpusPhaseDelivery[] = [];
  if (cycle && root && plan?.revision === root.revision && plan.memoryId === root.memoryId && plan.uri === root.uri) {
    for (const phase of cycle.plan.phases) {
      const observed = cycle.phases[phase.id];
      if (
        !observed?.head ||
        !observed.tree ||
        observed.validation?.snapshotTree !== observed.tree ||
        !['validated', 'published', 'merged'].includes(observed.status)
      ) {
        delivery.length = 0;
        break;
      }
      const snapshot = runtime && nativeCycleLatestSnapshot(runtime, phase.id, observed.phaseHash)?.snapshot;
      if (snapshot && snapshot.tree !== observed.tree) {
        delivery.length = 0;
        break;
      }
      delivery.push({
        head: observed.head,
        tree: observed.tree,
        pr: observed.delivery?.pr?.url,
        scopeBase: snapshot?.scopeBase,
      });
    }
  }
  return {
    signature,
    project: state.project,
    feature,
    family: state.naming ? workflowFamilyStem(state.naming) : 'workflow-' + state.bindingId,
    bindingId: state.bindingId,
    pending:
      closeoutPending ||
      state.authoringSave !== undefined ||
      state.closeoutSave !== undefined ||
      EffectArray.some(operations, operation => operation.status === 'prepared'),
    closed,
    delivery,
    uris,
    ids,
    retainedUris,
    retainedIds,
    artifacts,
    specifications: [...specifications.values()],
  };
}

const readCorpusStateOwnership = Effect.fn('workflowAutomation.readCorpusStateOwnership')(function* (
  config: RuntimeConfig,
  runId: string,
  file: string,
  signature: string,
  closeoutFile?: string,
) {
  const strict = yield* readNativeWorkflowState(config, runId).pipe(Effect.result);
  if (Result.isSuccess(strict)) {
    if (strict.success === undefined) return undefined;
    const {state} = strict.success;
    const projected = yield* Schema.decodeUnknownEffect(CorpusOwnershipState)(state).pipe(Effect.option);
    return Option.isSome(projected)
      ? yield* corpusStateOwnership(
          projected.value,
          state.operations,
          signature,
          state.cycle?.state,
          closeoutFile,
          state.cycle,
        )
      : undefined;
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
      const rawCycle = Schema.decodeUnknownSync(Schema.Struct({cycle: Schema.Struct({state: Schema.Unknown})}))(
        decoded,
      ).cycle;
      let cycle: NativeCycleState | undefined;
      try {
        cycle = decodeNativeCycleState(rawCycle.state);
      } catch {
        // Legacy cycle evidence that fails validation cannot establish delivery.
      }
      return {projected, operations: validated.operations, cycle};
    },
    () => undefined,
  ).pipe(Effect.orElseSucceed(() => undefined));
  return legacy
    ? yield* corpusStateOwnership(legacy.projected, legacy.operations, signature, legacy.cycle, closeoutFile)
    : undefined;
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
export const readNativeCorpusWorkflowOwners = Effect.fn('workflowAutomation.corpusOwners')(function* <R = never>(
  config: RuntimeConfig,
  policy?: {
    readonly activeFeatures: readonly string[];
    readonly activeRunIds?: readonly string[];
    readonly onPrimary?: (project: string, phases: readonly CorpusPhaseDelivery[]) => Effect.Effect<boolean, never, R>;
  },
) {
  const uris = new Set<string>();
  const ids = new Set<string>();
  const historicalUris = new Set<string>();
  const historicalIds = new Set<string>();
  const historicalArtifacts = new Map<string, CorpusHistoricalArtifact[]>();
  const specifications = new Map<string, CorpusSpecificationPin[]>();
  const activeFamilies = new Map<string, Set<string>>();
  const knownFeatures = new Set<string>();
  const activeRunIds = new Set<string>();
  const verifiedRuns: CorpusNativeRun[] = [];
  const workflows = {main: 0, closed: 0, protected: 0};
  const active = new Set(policy?.activeFeatures);
  const result = (reason?: string, revision?: string): CorpusNativeOwners => ({
    uris,
    ids,
    historicalUris,
    historicalIds,
    historicalArtifacts,
    specifications,
    activeFamilies,
    knownFeatures,
    activeRunIds,
    runs: verifiedRuns,
    workflows,
    revision,
    complete: reason === undefined,
    reason,
  });
  const directory = yield* stateDirectory(config, false).pipe(Effect.option);
  if (Option.isNone(directory)) return result('native-registry-unavailable');
  if (directory.value === undefined)
    return result(policy?.activeRunIds?.length ? 'active-native-run-missing' : undefined);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listFiles = fs.readDirectory(directory.value).pipe(
    Effect.option,
    Effect.map(entries =>
      Option.isNone(entries) || entries.value.length > 16_384
        ? undefined
        : EffectArray.filter(
            entries.value,
            entry => corpusRunName(EffectString.replace(/\.json\.closeout\.json$/u, '.json')(entry)) !== undefined,
          ).sort(),
    ),
  );
  const names = yield* listFiles;
  if (names === undefined) return result('native-registry-unavailable');
  if (names.length > 2 * MAXIMUM_CORPUS_WORKFLOW_STATES) return result('native-state-count-limit');
  const runs = EffectArray.flatMap(names, (name, index) => {
    const id = corpusRunName(name);
    return id === undefined ? [] : [{id, index}];
  });
  if (runs.length > MAXIMUM_CORPUS_WORKFLOW_STATES) return result('native-state-count-limit');
  const nameIndexes = new Map(EffectArray.map(names, (name, index) => [name, index] as const));
  const files = EffectArray.map(names, name => path.join(directory.value ?? '', name));
  const initial = yield* Effect.forEach(files, corpusStateStat, {concurrency: 8});
  let remainingBytes = MAXIMUM_CORPUS_WORKFLOW_BYTES;
  for (const stat of initial) {
    if (stat === undefined) return result('native-state-unreadable');
    if (stat.bytes > 16 * 1024 * 1024) return result('native-state-file-limit');
    if (stat.bytes > remainingBytes) return result('native-state-byte-limit');
    remainingBytes -= stat.bytes;
  }
  for (const {id: runId, index} of runs) {
    const file = files[index];
    const stat = initial[index];
    if (stat === undefined) return result('native-state-unreadable');
    const closeoutIndex = nameIndexes.get(names[index] + '.closeout.json');
    const closeoutFile = closeoutIndex === undefined ? undefined : files[closeoutIndex];
    const signature = stat.signature + '/' + (closeoutIndex === undefined ? '' : initial[closeoutIndex]?.signature);
    const cached = corpusNativeOwnerCache.get(file);
    let summary = cached?.signature === signature ? cached : undefined;
    if (summary === undefined) {
      const observed = yield* readCorpusStateOwnership(config, runId, file, signature, closeoutFile);
      if (observed === undefined) return result('native-state-unreadable');
      const afterRead = yield* corpusStateStat(file);
      if (
        afterRead?.signature !== stat.signature ||
        (closeoutIndex !== undefined &&
          closeoutFile !== undefined &&
          (yield* corpusStateStat(closeoutFile))?.signature !== initial[closeoutIndex]?.signature)
      )
        return result('native-registry-changed');
      summary = observed;
      const references = summary.uris.size + summary.ids.size;
      if (references > MAXIMUM_CORPUS_WORKFLOW_REFERENCES) return result('native-reference-limit');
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
    knownFeatures.add(summary.feature);
    if (summary.specifications.length > 0) {
      const known = specifications.get(summary.feature) ?? [];
      known.push(...summary.specifications);
      specifications.set(summary.feature, known);
    }
    if (active.has(summary.feature)) activeRunIds.add(runId);
    const onMain =
      !active.has(summary.feature) &&
      !summary.pending &&
      !summary.closed &&
      summary.delivery.length > 0 &&
      policy?.onPrimary !== undefined &&
      (yield* policy.onPrimary(summary.project, summary.delivery));
    verifiedRuns.push({
      runId,
      project: summary.project,
      family: summary.family,
      bindingId: summary.bindingId,
      pending: summary.pending,
      closed: summary.closed,
      onPrimary: onMain,
    });
    if (!active.has(summary.feature) && !summary.pending && (summary.closed || onMain)) {
      if (summary.closed) workflows.closed++;
      else workflows.main++;
      for (const uri of summary.uris) historicalUris.add(uri);
      for (const id of summary.ids) historicalIds.add(id);
      for (const artifact of summary.artifacts) {
        const versions = historicalArtifacts.get(artifact.uri) ?? [];
        versions.push(artifact);
        historicalArtifacts.set(artifact.uri, versions);
      }
      for (const uri of summary.retainedUris) uris.add(uri);
      for (const id of summary.retainedIds) ids.add(id);
    } else {
      workflows.protected++;
      for (const uri of summary.uris) uris.add(uri);
      for (const id of summary.ids) ids.add(id);
      if (policy !== undefined && summary.family !== undefined) {
        const families = activeFamilies.get(summary.project) ?? new Set<string>();
        families.add(summary.family);
        activeFamilies.set(summary.project, families);
      }
    }
    if (uris.size + ids.size + historicalUris.size + historicalIds.size > MAXIMUM_CORPUS_WORKFLOW_REFERENCES)
      return result('native-reference-limit');
  }
  const final = yield* Effect.forEach(files, corpusStateStat, {concurrency: 8});
  const currentNames = yield* listFiles;
  if (
    currentNames === undefined ||
    EffectArray.join(currentNames, '\0') !== EffectArray.join(names, '\0') ||
    EffectArray.some(final, (stat, index) => stat?.signature !== initial[index]?.signature)
  )
    return result('native-registry-changed');
  if (EffectArray.some(policy?.activeRunIds ?? [], runId => !activeRunIds.has(runId)))
    return result('active-native-run-missing');
  return result(undefined, sha256HexSync(JSON.stringify([names, EffectArray.map(initial, stat => stat?.signature)])));
});

/** Native run, authoring, job, worker and binding journal locks share this stale window. */
const NATIVE_LOCK_STALE_MILLISECONDS = 300_000;

/**
 * Read-only activity evidence of one native run: the newest modification of its state, close-out and job files (each
 * recorded step rewrites one of them), and whether a run, authoring, job, worker or binding journal lock is still
 * heartbeating (a held lock refreshes its file within the stale window). Evidence that cannot be read is `unreadable`.
 */
export const readNativeRunActivity = Effect.fn('workflowAutomation.runActivity')(function* (
  config: RuntimeConfig,
  run: {readonly runId: string; readonly bindingId: string},
  now: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const unreadable = {lastProgressAt: undefined, locked: false, unreadable: true} as const;
  const directory = yield* stateDirectory(config, false).pipe(Effect.option);
  if (Option.isNone(directory) || directory.value === undefined) return unreadable;
  const list = (folder: string, optional: boolean) =>
    Effect.gen(function* () {
      if (optional && !(yield* fs.exists(folder))) return [];
      return yield* fs.readDirectory(folder);
    }).pipe(Effect.option);
  const jobs = path.join(directory.value, 'jobs', run.runId);
  const journal = path.join(config.agentContextHome, 'workflow-memory', `${run.bindingId}.json.lock`);
  const [states, jobFiles, journalLock] = [
    yield* list(directory.value, false),
    yield* list(jobs, true),
    yield* fs.exists(journal).pipe(Effect.option),
  ];
  if (Option.isNone(states) || Option.isNone(jobFiles) || Option.isNone(journalLock)) return unreadable;
  const files = [
    ...EffectArray.flatMap(states.value, name =>
      EffectString.startsWith(run.runId + '.json')(name) ? [path.join(directory.value!, name)] : [],
    ),
    ...EffectArray.map(jobFiles.value, name => path.join(jobs, name)),
    ...(journalLock.value ? [journal] : []),
  ];
  let lastProgressAt: number | undefined;
  let locked = false;
  for (const file of files) {
    const info = yield* fromPromise('workflowAutomation.runActivityStat', () => runtimeLstat(file)).pipe(Effect.option);
    if (Option.isNone(info)) return unreadable;
    if (!info.value.isFile()) continue;
    const modified = Number(info.value.mtimeNs / 1_000_000n);
    if (EffectString.endsWith('.lock')(file)) locked ||= now - modified <= NATIVE_LOCK_STALE_MILLISECONDS;
    else lastProgressAt = Math.max(lastProgressAt ?? modified, modified);
  }
  return {lastProgressAt, locked, unreadable: false};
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
        staleAfterMilliseconds: NATIVE_LOCK_STALE_MILLISECONDS,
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
        staleAfterMilliseconds: NATIVE_LOCK_STALE_MILLISECONDS,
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
