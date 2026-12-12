import {jobResumeHint} from './busy_refusal.js';
import {SecureRandom} from 'effect/crypto';
import {
  Array as EffectArray,
  Clock,
  Cause,
  Context,
  Effect,
  FileSystem,
  Option,
  Path,
  PlatformError,
  Schema,
} from 'effect';
import * as Effect2 from 'effect';
import {
  FileLockTimeout,
  fileLockBusyMessage,
  withExclusiveFileLock,
  withNativeFileLockWaitBudget,
} from '@threadnote/platform/file/lock';
import {runBinaryCommandEffect, runCommandEffect, runDetachedCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {redactCredentialText} from '@threadnote/platform/scrubber';
import {codeGraphFileContentHashMatchesBytes} from '@threadnote/graph/content_identity';
import {assertMemoryCodeCitation, type MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import {decodeNativeAuthoringDocument, validateNativeAuthoring} from '@threadnote/workflow-automations/authoring';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {
  inspectWorkflowJournal,
  readWorkflowProgressBinding,
  resolveExistingWorkflowBinding,
  withWorkflowLock,
} from '../workflow_memory/journal.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {captureMemoryCodeCitationsForMcp} from '../mcp/memory_code_citation.js';
import {MemoryCodeCitationCaptureError, memoryCodeRefIsNeverIndexed} from '@threadnote/context/citation/capture';
import {isMemoryCodeCitationRecovery} from '../memory/deferred/code_anchor_scope.js';
import {shellQuote} from '../utils.js';
import {workflowGraphProjectHint} from '../workflow_memory/graph_scope.js';
import {readNativeCycleTreeEntry, nativeCycleRelativePath} from './cycle_git.js';
import {readNativeWorkflowState} from './store.js';
import {nativeAuthoringRequestSchema} from './authoring_request_schema.js';
import {
  nativeCloseoutRequestSchema,
  readNativeCloseoutJobBasis,
  readNativeCloseoutJobEpoch,
} from './closeout_request_schema.js';
import {
  captureNativeCloseoutSource,
  nativeCloseoutAcceptsSource,
  nativeCloseoutDeliveredHead,
  nativeCloseoutDelivery,
} from './closeout_source.js';
import * as drift from './native_job_drift.js';
import {warmWorkflowCheckoutGraph, warmWorkflowDeliveredCommitGraph} from './graph.js';
import {graphShareCommitIsAncestor} from '@threadnote/graph/sharing/git';
import type {NativeWorkflowState} from '@threadnote/workflow-automations/native';
import * as EffectString from 'effect/String';
import * as EffectRecord from 'effect/Record';
const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const jobFailureTextLimit = 2048;
/**
 * A bounded single-line cause from a foreign error for a job's next action. Job status is local, so local paths stay
 * runnable; only credentials are redacted, before truncation can split one.
 */
const jobFailureText = (message: string) =>
  Effect2.pipe(
    redactCredentialText(message),
    EffectString.replace(/\s+/gu, ' '),
    EffectString.trim,
    EffectString.slice(0, jobFailureTextLimit),
  );
/** The capture recovery that admission answers by preparing the checkout graph. */
const graphPreparationRecovery = (failure: unknown) =>
  Schema.is(MemoryCodeCitationCaptureError)(failure) &&
  isMemoryCodeCitationRecovery(failure.recovery) &&
  failure.recovery.code === 'exact-current-evidence-unavailable' &&
  failure.recovery.recovery === 'prepare-current-graph' &&
  failure.recovery.preparation.action === 'index-current-graph';
const graphPreparationRefusals = new WeakSet<WorkflowAutomationError>();
/** Marks a mapped refusal caused by that recovery, so a job worker prepares the graph as admission does. */
export const markGraphPreparationRefusal = (error: WorkflowAutomationError, cause: unknown) => {
  if (graphPreparationRecovery(cause)) graphPreparationRefusals.add(error);
  return error;
};
const retryableContention = (error: unknown): error is WorkflowAutomationError =>
  Schema.is(WorkflowAutomationError)(error) &&
  error.retryable === true &&
  ['memory-busy', 'admission-busy', 'state-busy', 'job-busy', 'evidence-busy'].includes(error.code);
const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const witnessLimit = 4 * 1024 * 1024;
// Existing authoring source bounds, plus eight citation-only files and the commit/tree.
const maximumSourceFiles = 128;
const maximumCitationFiles = 8;
const sourceFileLimit = 1_000_000;
const maximumRetainedObjects = maximumSourceFiles + maximumCitationFiles + 2;
const maximumRetainedBytes = maximumSourceFiles * sourceFileLimit + (maximumCitationFiles + 2) * witnessLimit;
const receiptLimit = 64 * 1024;
const workerLockOptions = {
  category: 'native-worker',
  createParentDirectory: false,
  retryIntervalMilliseconds: 25,
  staleAfterMilliseconds: 300_000,
  waitTimeoutMilliseconds: 50,
  useCanonicalProcessStartIdentity: true,
} as const;
export const nativeJobRequestSchema = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  executorVersion: Schema.Literal(1),
  action: Schema.Literal('job'),
  command: Schema.Literals(['submit', 'status', 'result', 'cancel', 'resume']),
  runId: id,
  generation: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  jobId: Schema.optionalKey(id),
  work: Schema.optionalKey(Schema.Unknown),
});
type Work = Readonly<Record<string, unknown>> & {
  readonly runId: string;
  readonly generation: string;
} & (
    | {readonly action: 'authoring'; readonly command: 'save'}
    | {readonly action: 'closeout'; readonly command: 'prepare' | 'finish'}
  );

interface RetainedObject {
  readonly id: string;
  readonly type: 'commit' | 'tree' | 'blob';
  readonly sha256: string;
  readonly bytes: string;
}
interface RetainedFile {
  readonly path: string;
  readonly object: RetainedObject;
}
export interface NativeJobSourceView {
  readonly bindingId: string;
  readonly repo: string;
  readonly gitDir: string;
  readonly head: string;
  readonly tree: string;
  readonly objectFormat: 'sha1' | 'sha256';
  readonly commitObject: RetainedObject;
  readonly treeObject: RetainedObject;
  readonly files: readonly RetainedFile[];
  readonly citations: readonly MemoryCodeCitationV1[];
  readonly citationRefs: readonly string[];
  readonly cycleDigest?: string;
  readonly closeoutTransactionId?: string;
  readonly closeoutAdmissionEpoch?: string;
  /** The source is an anchored commit of a merged-PR closeout, not the live checkout. */
  readonly anchored?: true;
  readonly targetRoot?: {readonly kind: 'spec' | 'plan'; readonly uri: string | null; readonly revision: string | null};
}
const RetainedObjectSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(['commit', 'tree', 'blob']),
  sha256: hash,
  bytes: Schema.String,
});
const CitationHashSchema = Schema.Struct({algorithm: Schema.Literal('sha256'), value: Schema.String});
const CitationSpanSchema = Schema.Struct({
  column: Schema.Finite,
  endColumn: Schema.Finite,
  endLine: Schema.Finite,
  line: Schema.Finite,
});
const MemoryCitationSchema = Schema.Struct({
  anchorId: Schema.optionalKey(Schema.String),
  evidenceRetention: Schema.optionalKey(Schema.Literals(['capsule-retained', 'unavailable'])),
  extractorSet: Schema.String,
  fileContentHash: CitationHashSchema,
  id: Schema.String,
  path: Schema.String,
  repositoryId: Schema.String,
  repositoryIdentityKind: Schema.Literals(['local', 'remote']),
  sourceCommit: Schema.String,
  sourceDirty: Schema.Boolean,
  sourceGraphContentId: Schema.optionalKey(Schema.String),
  sourceSnapshotId: Schema.String,
  target: Schema.Union([
    Schema.Struct({kind: Schema.Literal('file')}),
    Schema.Struct({
      fragmentCanonicalization: Schema.Literal('utf8-source-span-v1'),
      fragmentHash: CitationHashSchema,
      kind: Schema.Literal('symbol'),
      language: Schema.String,
      name: Schema.String,
      nodeId: Schema.String,
      qualifiedName: Schema.String,
      signatureHash: Schema.optionalKey(CitationHashSchema),
      span: CitationSpanSchema,
      symbolKind: Schema.String,
    }),
  ]),
  version: Schema.Literal(1),
});
const NativeJobSourceViewSchema = Schema.Struct({
  bindingId: Schema.String,
  repo: Schema.String,
  gitDir: Schema.String,
  head: Schema.String,
  tree: Schema.String,
  objectFormat: Schema.Literals(['sha1', 'sha256']),
  commitObject: RetainedObjectSchema,
  treeObject: RetainedObjectSchema,
  files: Schema.Array(Schema.Struct({path: Schema.String, object: RetainedObjectSchema})),
  citations: Schema.Array(MemoryCitationSchema),
  citationRefs: Schema.Array(Schema.String),
  cycleDigest: Schema.optionalKey(Schema.String),
  closeoutTransactionId: Schema.optionalKey(Schema.String),
  closeoutAdmissionEpoch: Schema.optionalKey(Schema.String),
  anchored: Schema.optionalKey(Schema.Literal(true)),
  targetRoot: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(['spec', 'plan']),
      uri: Schema.NullOr(Schema.String),
      revision: Schema.NullOr(Schema.String),
    }),
  ),
});
const StoredObjectSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literals(['commit', 'tree', 'blob']),
  sha256: hash,
  size: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: witnessLimit})),
});
const StoredWitnessSchema = Schema.Struct({
  ...NativeJobSourceViewSchema.fields,
  commitObject: StoredObjectSchema,
  treeObject: StoredObjectSchema,
  files: Schema.Array(Schema.Struct({path: Schema.String, object: StoredObjectSchema})),
});
const storedInputSchema = Schema.Struct({
  format: Schema.Literal('threadnote-native-job-input'),
  version: Schema.Literal(2),
  jobId: id,
  runId: id,
  generation: Schema.String,
  bindingId: hash,
  work: Schema.Unknown,
  witness: StoredWitnessSchema,
});
type StoredInput = typeof storedInputSchema.Type;
type StoredObject = typeof StoredObjectSchema.Type;
// The canonical hash is unchanged, but never build a second aggregate base64 JSON string.
function sourceWitnessDigest(value: unknown): string {
  const hasher = new Bun.CryptoHasher('sha256');
  const visit = (item: unknown): void => {
    if (EffectArray.isArray(item)) {
      hasher.update('[');
      EffectArray.forEach(item, (entry, index) => {
        if (index) hasher.update(',');
        visit(entry);
      });
      hasher.update(']');
    } else if (item !== null && typeof item === 'object') {
      hasher.update('{');
      const entries = EffectArray.filter(EffectRecord.toEntries(item), ([, entry]) => entry !== undefined).sort(
        ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
      );
      EffectArray.forEach(entries, ([key, entry], index) => {
        if (index) hasher.update(',');
        hasher.update(JSON.stringify(key) + ':');
        visit(entry);
      });
      hasher.update('}');
    } else hasher.update(JSON.stringify(item));
  };
  visit(value);
  return hasher.digest('hex');
}
export const CurrentNativeJobSourceView = Context.Reference<NativeJobSourceView | undefined>(
  'threadnote/NativeJobSourceView',
  {defaultValue: () => undefined},
);
export const CurrentNativeJobReadyPromotion = Context.Reference<boolean>('threadnote/NativeJobReadyPromotion', {
  defaultValue: () => false,
});
export const CurrentNativeJobBoundary = Context.Reference<
  | Effect.Effect<void, WorkflowAutomationError | PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>
  | undefined
>('threadnote/NativeJobBoundary', {defaultValue: () => undefined});
/** Test/embedded runner seam after all worker admission checks and before canonical dispatch. */
export const CurrentNativeJobBeforeDispatch = Context.Reference<Effect.Effect<void> | undefined>(
  'threadnote/NativeJobBeforeDispatch',
  {defaultValue: () => undefined},
);
/** Narrow deterministic test/embedded runner seam; normal CLI submissions launch the same executable. */
export const CurrentNativeJobAutoLaunch = Context.Reference<boolean>('threadnote/NativeJobAutoLaunch', {
  defaultValue: () => true,
});
/** Only verified canonical calls in this worker's dispatch context report progress. */
export const CurrentNativeJobProgress = Context.Reference<
  | ((proof: {
      readonly runId: string;
      readonly generation: string;
      readonly bindingId: string;
      readonly operationId: string;
      readonly rootVerified: boolean;
    }) => Effect.Effect<void>)
  | undefined
>('threadnote/NativeJobProgress', {defaultValue: () => undefined});
const progressSchema = Schema.Struct({
  verifiedOperations: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 4096})),
  rootVerified: Schema.Boolean,
  stage: Schema.Literals(['canonical-work', 'finalizing']),
  lastProgressAt: Schema.Finite,
});
export type NativeJobProgress = typeof progressSchema.Type;
export function advanceNativeJobProgress(
  previous: NativeJobProgress | undefined,
  count: number,
  rootVerified: boolean,
  at: number,
): NativeJobProgress {
  const root = rootVerified || previous?.rootVerified === true;
  return {
    verifiedOperations: Math.max(count, previous?.verifiedOperations ?? 0),
    rootVerified: root,
    stage: root ? 'finalizing' : 'canonical-work',
    lastProgressAt: Math.max(at, previous?.lastProgressAt ?? 0),
  };
}
const failureDetailSchema = Schema.Struct({
  stage: Schema.Literals(['preparation', 'canonical-work', 'source-verification']),
  domainCode: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u)),
  domainCause: Schema.Literals(['workflow', 'memory', 'resource-io', 'citation', 'admission', 'lock', 'unknown']),
  message: Schema.String.check(Schema.isMaxLength(256)),
  operationId: Schema.optionalKey(id),
  operationAction: Schema.optionalKey(
    Schema.Literals(['preflight', 'create', 'replace', 'recover', 'inspect-operation']),
  ),
  nativeReceipt: Schema.Literals(['verified', 'prepared', 'absent', 'unavailable']),
  canonicalOutcome: Schema.Literals(['verified-readback', 'unknown']),
});
type FailureDetail = typeof failureDetailSchema.Type;
/** Attempt-local evidence, bound by error identity to the call that actually fails dispatch. */
export const CurrentNativeJobMemoryFailure = Context.Reference<
  | ((
      error: WorkflowAutomationError,
      detail: Pick<FailureDetail, 'operationId' | 'operationAction' | 'domainCause'> & {
        readonly bindingId: string;
        readonly generation: string;
      },
    ) => void)
  | undefined
>('threadnote/NativeJobMemoryFailure', {defaultValue: () => undefined});
const envelopeSchema = Schema.Struct({
  format: Schema.Literal('threadnote-native-job'),
  version: Schema.Literal(1),
  jobId: id,
  runId: id,
  generation: Schema.String,
  bindingId: hash,
  intentDigest: hash,
  witnessDigest: hash,
  status: Schema.Literals([
    'accepted',
    'running',
    'blocked-with-progress',
    'stopped-with-progress',
    'completed',
    'failed',
  ]),
  stopRequested: Schema.Boolean,
  started: Schema.Boolean,
  result: Schema.optionalKey(Schema.Unknown),
  code: Schema.optionalKey(Schema.String),
  action: Schema.optionalKey(Schema.String),
  updatedAt: Schema.Finite,
  progress: Schema.optionalKey(progressSchema),
  failure: Schema.optionalKey(failureDetailSchema),
});
type Envelope = typeof envelopeSchema.Type;
const inputSchema = Schema.Struct({
  format: Schema.Literal('threadnote-native-job-input'),
  version: Schema.Literal(1),
  jobId: id,
  runId: id,
  generation: Schema.String,
  bindingId: hash,
  work: Schema.Unknown,
  witness: Schema.Unknown,
});
type JobInput = typeof inputSchema.Type;
const closeoutWork = Schema.is(Schema.Struct({action: Schema.Literal('closeout')}));
type Dispatch<R> = (work: unknown) => Effect.Effect<unknown, WorkflowAutomationError, R>;
export function nativeJobId(bindingId: string, work: unknown, admissionEpoch?: string): string {
  return (
    'job-' +
    Effect2.pipe(
      sha256HexSync(stableJson({bindingId, work, ...(admissionEpoch ? {admissionEpoch} : {})})),
      EffectString.slice(0, 48),
    )
  );
}
export function nativeJobStatus(
  envelope: Pick<
    Envelope,
    | 'jobId'
    | 'runId'
    | 'generation'
    | 'status'
    | 'stopRequested'
    | 'updatedAt'
    | 'code'
    | 'action'
    | 'progress'
    | 'failure'
  >,
) {
  return {
    protocolVersion: 1 as const,
    executorVersion: 1 as const,
    action: 'job' as const,
    jobId: envelope.jobId,
    runId: envelope.runId,
    generation: envelope.generation,
    status: envelope.status,
    stopRequested: envelope.stopRequested,
    updatedAt: envelope.updatedAt,
    ...(envelope.progress ? {progress: envelope.progress} : {}),
    ...(envelope.failure ? {failure: envelope.failure} : {}),
    ...(envelope.code ? {code: envelope.code} : {}),
    ...(envelope.action ? {nextAction: envelope.action} : {}),
  };
}
const decode = (value: unknown): Envelope =>
  Schema.decodeUnknownSync(envelopeSchema, {onExcessProperty: 'error'})(value);
const decodeInput = (value: unknown, receipt: Envelope): JobInput => {
  const input = Schema.decodeUnknownSync(inputSchema, {onExcessProperty: 'error'})(value);
  if (
    input.jobId !== receipt.jobId ||
    input.runId !== receipt.runId ||
    input.generation !== receipt.generation ||
    input.bindingId !== receipt.bindingId ||
    sha256HexSync(stableJson(input.work)) !== receipt.intentDigest ||
    sourceWitnessDigest(input.witness) !== receipt.witnessDigest ||
    !validWitness(input.witness, receipt.bindingId)
  )
    throw fail('invalid-job-state', 'The exact private job request or source witness changed.');
  return input;
};
function validWitness(value: unknown, bindingId: string): value is NativeJobSourceView {
  let witness: typeof NativeJobSourceViewSchema.Type;
  try {
    witness = Schema.decodeUnknownSync(NativeJobSourceViewSchema)(value);
  } catch {
    return false;
  }
  if (
    witness.bindingId !== bindingId ||
    !witness.repo ||
    !witness.gitDir ||
    !witness.head ||
    !objectId.test(witness.head) ||
    !witness.tree ||
    !objectId.test(witness.tree) ||
    !['sha1', 'sha256'].includes(witness.objectFormat ?? '')
  )
    return false;
  const objects = [witness.commitObject, witness.treeObject, ...EffectArray.map(witness.files, file => file.object)];
  if (
    EffectArray.some(objects, object => {
      if (
        !object ||
        !objectId.test(object.id) ||
        !/^[a-f0-9]{64}$/u.test(object.sha256) ||
        typeof object.bytes !== 'string'
      )
        return true;
      const bytes = Buffer.from(object.bytes, 'base64');
      return (
        bytes.toString('base64') !== object.bytes ||
        sha256HexSync(bytes) !== object.sha256 ||
        new Bun.CryptoHasher(witness.objectFormat)
          .update(`${object.type} ${bytes.length}\0`)
          .update(bytes)
          .digest('hex') !== object.id
      );
    })
  )
    return false;
  if (
    witness.commitObject.id !== witness.head ||
    witness.commitObject.type !== 'commit' ||
    witness.treeObject.id !== witness.tree ||
    witness.treeObject.type !== 'tree'
  )
    return false;
  if (EffectArray.some(witness.files, file => !nativeCycleRelativePath(file.path) || file.object.type !== 'blob'))
    return false;
  if (witness.cycleDigest !== undefined && !/^[a-f0-9]{64}$/u.test(witness.cycleDigest)) return false;
  if (witness.closeoutTransactionId !== undefined && !/^[a-f0-9]{64}$/u.test(witness.closeoutTransactionId))
    return false;
  if (witness.closeoutAdmissionEpoch !== undefined && !/^[a-f0-9]{64}$/u.test(witness.closeoutAdmissionEpoch))
    return false;
  if (
    witness.targetRoot &&
    (!['spec', 'plan'].includes(witness.targetRoot.kind) ||
      (witness.targetRoot.uri !== null &&
        !Effect2.pipe(witness.targetRoot.uri, EffectString.startsWith('threadnote://'))) ||
      (witness.targetRoot.revision !== null && !/^[a-f0-9]{64}$/u.test(witness.targetRoot.revision)))
  )
    return false;
  if (
    !Effect2.pipe(
      Buffer.from(witness.commitObject.bytes, 'base64').toString('utf8'),
      EffectString.startsWith(`tree ${witness.tree}\n`),
    )
  )
    return false;
  if (
    EffectArray.some(witness.citations, citation => {
      const file = Option.getOrElse(
        EffectArray.findFirst(witness.files, item => item.path === citation.path),
        () => undefined,
      );
      return (
        !file ||
        // As at capture, an anchored witness may cite another commit's snapshot; the content hash proves the bytes.
        (witness.anchored === undefined && citation.sourceCommit !== witness.head) ||
        citation.sourceDirty ||
        !codeGraphFileContentHashMatchesBytes(
          citation.fileContentHash.value,
          witness.objectFormat,
          Buffer.from(file.object.bytes, 'base64'),
        )
      );
    })
  )
    return false;
  try {
    EffectArray.forEach(witness.citations, assertMemoryCodeCitation);
  } catch {
    return false;
  }
  return true;
}
const jobPath = Effect.fn('nativeJobs.path')(function* (
  config: RuntimeConfig,
  runId: string,
  jobId: string,
  create = false,
) {
  if (
    !Schema.is(id)(runId) ||
    !Schema.is(id)(jobId) ||
    Effect2.pipe(runId, EffectString.includes('..')) ||
    Effect2.pipe(jobId, EffectString.includes('..'))
  )
    return yield* fail('invalid-request', 'Use bounded portable native job identifiers.');
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(config.agentContextHome);
  let directory = home;
  for (const part of ['workflow-automations', 'native-v1', 'jobs', runId]) {
    directory = path.join(directory, part);
    if (Option.isSome(yield* fs.readLink(directory).pipe(Effect.option)))
      return yield* fail('unsafe-job-state', 'Job state directories cannot be symbolic links.');
    if (!(yield* fs.exists(directory))) {
      if (!create) return undefined;
      yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
    }
    if ((yield* fs.stat(directory)).type !== 'Directory' || (yield* fs.realPath(directory)) !== directory)
      return yield* fail('unsafe-job-state', 'Job state must remain in its original private directory.');
  }
  return path.join(directory, jobId + '.json');
});
const readAt = Effect.fn('nativeJobs.readAt')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  if (Option.isSome(yield* fs.readLink(file).pipe(Effect.option)))
    return yield* fail('unsafe-job-state', 'Job state cannot be a symbolic link.');
  if (!(yield* fs.exists(file))) return undefined;
  const stat = yield* fs.stat(file);
  if (stat.type !== 'File' || Number(stat.size) > receiptLimit)
    return yield* fail('invalid-job-state', 'Job state exceeds its fixed byte limit.');
  const bytes = yield* fs.readFileString(file);
  if (Buffer.byteLength(bytes) > receiptLimit)
    return yield* fail('invalid-job-state', 'Job state exceeds its fixed byte limit.');
  const state = yield* Effect.try({
    try: () => decode(JSON.parse(bytes) as unknown),
    catch: () => fail('invalid-job-state', 'Job state is corrupt; its bytes were preserved.'),
  });
  return {state, revision: sha256HexSync(bytes)};
});
const read = Effect.fn('nativeJobs.read')(function* (config: RuntimeConfig, runId: string, jobId: string) {
  const file = yield* jobPath(config, runId, jobId);
  return file === undefined ? undefined : yield* readAt(file);
});

/** Read only one canonical run's bounded job directory; used by controlled binding cutover inspection. */
export const inspectNativeJobsForRun = Effect.fn('nativeJobs.inspectRun')(function* (
  config: RuntimeConfig,
  runId: string,
  generation: string,
  bindingId: string,
) {
  if (!Schema.is(id)(runId) || Effect2.pipe(runId, EffectString.includes('..')))
    return yield* fail('invalid-request', 'Use a bounded native run identifier.');
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let directory = yield* fs.realPath(config.agentContextHome);
  for (const part of ['workflow-automations', 'native-v1', 'jobs', runId]) {
    directory = path.join(directory, part);
    if (Option.isSome(yield* fs.readLink(directory).pipe(Effect.option)))
      return yield* fail('unsafe-job-state', 'Job state directories cannot be symbolic links.');
    if (!(yield* fs.exists(directory))) return [];
    if ((yield* fs.stat(directory)).type !== 'Directory' || (yield* fs.realPath(directory)) !== directory)
      return yield* fail('unsafe-job-state', 'Job state must remain in its original private directory.');
  }
  const names = yield* fs.readDirectory(directory);
  const receipts = EffectArray.filter(
    names,
    name => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/u.test(name) && !EffectString.endsWith('.input.json')(name),
  ).sort();
  if (receipts.length > 128)
    return yield* fail(
      'job-inventory-overflow',
      'This run has more job receipts than the bounded cutover inspection can verify.',
    );
  const observed: Array<{
    readonly jobId: string;
    readonly generation: string;
    readonly bindingId: string;
    readonly status: Envelope['status'];
    readonly stopRequested: boolean;
    readonly revision: string;
    readonly settled: boolean;
    readonly resultDigest?: string;
  }> = [];
  for (const name of receipts) {
    const jobId = EffectString.slice(0, -'.json'.length)(name);
    if (!Schema.is(id)(jobId) || Effect2.pipe(jobId, EffectString.includes('..')))
      return yield* fail('invalid-job-state', 'A run-scoped job receipt has an invalid identity.');
    const receipt = yield* read(config, runId, jobId);
    if (!receipt) return yield* fail('invalid-job-state', 'A run-scoped job receipt disappeared during inspection.');
    if (
      receipt.state.runId !== runId ||
      receipt.state.generation !== generation ||
      receipt.state.bindingId !== bindingId
    )
      return yield* fail('binding-drift', 'A run-scoped job belongs to a different immutable run binding.');
    yield* readInput(config, receipt.state);
    observed.push({
      jobId,
      generation: receipt.state.generation,
      bindingId: receipt.state.bindingId,
      status: receipt.state.status,
      stopRequested: receipt.state.stopRequested,
      revision: receipt.revision,
      settled: receipt.state.status === 'completed' && receipt.state.result !== undefined,
      ...(receipt.state.result === undefined ? {} : {resultDigest: sha256HexSync(stableJson(receipt.state.result))}),
    });
  }
  return observed;
});
/** Validate every expanded role and size before opening a retained object. */
function validateStoredInput(input: StoredInput): readonly StoredObject[] {
  const work = parseWork(input.work, input.runId, input.generation);
  const source = work.action === 'authoring' ? decodeNativeAuthoringDocument(work.document).source : undefined;
  const sourceFiles = new Map(EffectArray.map(source?.files ?? [], file => [file.path, file.sha256] as const));
  const witness = input.witness;
  const objects = [witness.commitObject, witness.treeObject, ...EffectArray.map(witness.files, file => file.object)];
  const paths = new Set(EffectArray.map(witness.files, file => file.path));
  const citationPaths = new Set(EffectArray.map(witness.citations, citation => citation.path));
  // An anchored witness also retains cited files that no graph indexes, with no graph citation.
  const refPaths = new Set(witness.anchored ? witness.citationRefs : []);
  let expandedBytes = 0;
  let encodedBytes = 0;
  if (
    witness.bindingId !== input.bindingId ||
    (source && source.head !== witness.head) ||
    objects.length > maximumRetainedObjects ||
    sourceFiles.size > maximumSourceFiles ||
    witness.citations.length > maximumCitationFiles ||
    witness.citationRefs.length > maximumCitationFiles ||
    paths.size !== witness.files.length ||
    citationPaths.size > maximumCitationFiles ||
    witness.commitObject.type !== 'commit' ||
    witness.treeObject.type !== 'tree' ||
    witness.commitObject.id !== witness.head ||
    witness.treeObject.id !== witness.tree ||
    !objectId.test(witness.head) ||
    !objectId.test(witness.tree) ||
    EffectArray.some([...sourceFiles.keys()], path => !paths.has(path)) ||
    EffectArray.some([...citationPaths], path => !paths.has(path)) ||
    EffectArray.some(
      witness.files,
      file =>
        !nativeCycleRelativePath(file.path) ||
        file.object.type !== 'blob' ||
        (!sourceFiles.has(file.path) &&
          !citationPaths.has(file.path) &&
          !(refPaths.has(file.path) && memoryCodeRefIsNeverIndexed(file.path, file.object.size))) ||
        (sourceFiles.has(file.path) &&
          (file.object.size > sourceFileLimit || file.object.sha256 !== sourceFiles.get(file.path))),
    )
  )
    throw fail('invalid-job-state', 'The retained object manifest exceeds its admitted source scope.');
  for (const object of objects) {
    if (
      !objectId.test(object.id) ||
      object.id.length !== (witness.objectFormat === 'sha1' ? 40 : 64) ||
      object.size < 0 ||
      object.size > witnessLimit
    )
      throw fail('invalid-job-state', 'A retained object has an invalid identity or byte bound.');
    expandedBytes += object.size;
    encodedBytes += 4 * Math.ceil(object.size / 3);
  }
  // Bound logical expansion, including repeated references, rather than only deduplicated disk bytes.
  if (
    expandedBytes > maximumRetainedBytes ||
    encodedBytes > 4 * Math.ceil(maximumRetainedBytes / 3) + 4 * maximumRetainedObjects
  )
    throw fail('invalid-job-state', 'The retained source exceeds its expanded byte bounds.');
  return objects;
}
function storedInput(input: JobInput): StoredInput {
  const witness = Schema.decodeUnknownSync(NativeJobSourceViewSchema)(input.witness);
  const object = ({bytes, ...metadata}: RetainedObject): StoredObject => ({
    ...metadata,
    size: Buffer.from(bytes, 'base64').length,
  });
  const stored: StoredInput = {
    ...input,
    version: 2,
    witness: {
      ...witness,
      commitObject: object(witness.commitObject),
      treeObject: object(witness.treeObject),
      files: EffectArray.map(witness.files, file => ({path: file.path, object: object(file.object)})),
    },
  };
  validateStoredInput(stored);
  return stored;
}
const objectDirectory = Effect.fn('nativeJobs.objectDirectory')(function* (file: string, create: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const directory = file + '.objects';
  if (Option.isSome(yield* fs.readLink(directory).pipe(Effect.option)))
    return yield* fail('unsafe-job-state', 'Retained object directories cannot be symbolic links.');
  if (!(yield* fs.exists(directory))) {
    if (!create) return yield* fail('invalid-job-state', 'The retained object directory is missing.');
    yield* fs.makeDirectory(directory, {mode: 0o700});
  }
  if ((yield* fs.stat(directory)).type !== 'Directory' || (yield* fs.realPath(directory)) !== directory)
    return yield* fail('unsafe-job-state', 'Retained objects must remain in their original private directory.');
  return directory;
});
const readObject = Effect.fn('nativeJobs.readObject')(function* (
  directory: string,
  object: StoredObject,
  objectFormat: 'sha1' | 'sha256',
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(directory, object.sha256);
  if (Option.isSome(yield* fs.readLink(file).pipe(Effect.option)) || !(yield* fs.exists(file)))
    return yield* fail('invalid-job-state', 'A retained source object is missing or unsafe.');
  const stat = yield* fs.stat(file);
  if (
    stat.type !== 'File' ||
    Number(stat.size) !== object.size ||
    Number(stat.size) > witnessLimit ||
    (yield* fs.realPath(directory)) !== directory ||
    (yield* fs.realPath(file)) !== file
  )
    return yield* fail('invalid-job-state', 'A retained source object has an unsafe path or size.');
  const bytes = yield* fs.readFile(file);
  if (
    Option.isSome(yield* fs.readLink(file).pipe(Effect.option)) ||
    (yield* fs.realPath(directory)) !== directory ||
    (yield* fs.realPath(file)) !== file ||
    Number((yield* fs.stat(file)).size) !== object.size
  )
    return yield* fail('invalid-job-state', 'A retained source object changed during readback.');
  if (
    bytes.length !== object.size ||
    sha256HexSync(bytes) !== object.sha256 ||
    new Bun.CryptoHasher(objectFormat).update(`${object.type} ${bytes.length}\0`).update(bytes).digest('hex') !==
      object.id
  )
    return yield* fail('invalid-job-state', 'A retained source object failed independent identity verification.');
  return bytes;
});
const readInput = Effect.fn('nativeJobs.readInput')(function* (config: RuntimeConfig, receipt: Envelope) {
  const file = yield* jobPath(config, receipt.runId, receipt.jobId);
  if (!file) return yield* fail('job-not-found', 'The original job input is missing.');
  const fs = yield* FileSystem.FileSystem;
  const inputFile = file + '.input.json';
  if (Option.isSome(yield* fs.readLink(inputFile).pipe(Effect.option)) || !(yield* fs.exists(inputFile)))
    return yield* fail('invalid-job-state', 'The immutable admitted input is missing or unsafe.');
  const stat = yield* fs.stat(inputFile);
  if (stat.type !== 'File' || Number(stat.size) > witnessLimit)
    return yield* fail('invalid-job-state', 'The immutable admitted input exceeds its 4 MiB limit.');
  const bytes = yield* fs.readFileString(inputFile);
  if (Buffer.byteLength(bytes) > witnessLimit)
    return yield* fail('invalid-job-state', 'The immutable admitted input exceeds its 4 MiB limit.');
  const parsed = yield* Effect.try({
    try: () => JSON.parse(bytes) as unknown,
    catch: () => fail('invalid-job-state', 'The admitted input is malformed.'),
  });
  const stored = Schema.is(Schema.Struct({version: Schema.Literal(2)}))(parsed)
    ? yield* Schema.decodeUnknownEffect(storedInputSchema, {onExcessProperty: 'error'})(parsed).pipe(
        Effect.mapError(() => fail('invalid-job-state', 'The retained object manifest is malformed.')),
      )
    : undefined;
  let input = parsed;
  if (stored) {
    yield* Effect.try({
      try: () => {
        if (
          stored.jobId !== receipt.jobId ||
          stored.runId !== receipt.runId ||
          stored.generation !== receipt.generation ||
          stored.bindingId !== receipt.bindingId ||
          sha256HexSync(stableJson(stored.work)) !== receipt.intentDigest
        )
          throw fail('invalid-job-state', 'The retained object manifest changed its admitted request.');
        validateStoredInput(stored);
      },
      catch: () => fail('invalid-job-state', 'The retained object manifest failed scope verification.'),
    });
    const directory = yield* objectDirectory(file, false);
    const materialize = (object: StoredObject) =>
      readObject(directory, object, stored.witness.objectFormat).pipe(
        Effect.map(bytes => ({
          id: object.id,
          type: object.type,
          sha256: object.sha256,
          bytes: Buffer.from(bytes).toString('base64'),
        })),
      );
    const commitObject = yield* materialize(stored.witness.commitObject);
    const treeObject = yield* materialize(stored.witness.treeObject);
    const files: RetainedFile[] = [];
    for (const entry of stored.witness.files) files.push({path: entry.path, object: yield* materialize(entry.object)});
    input = {...stored, version: 1, witness: {...stored.witness, commitObject, treeObject, files}};
  }
  return yield* Effect.try({
    try: () => decodeInput(input, receipt),
    catch: () => fail('invalid-job-state', 'The exact admitted input failed independent readback.'),
  });
});

/** Return the immutable proposal for the task adapter's exact prepare continuation. */
export const readNativeCloseoutJobProposal = Effect.fn('nativeJobs.readCloseoutJobProposal')(function* (
  config: RuntimeConfig,
  run: Pick<NativeWorkflowState, 'runId' | 'generation' | 'bindingId'>,
  jobId: string,
) {
  const receipt = yield* read(config, run.runId, jobId);
  if (receipt?.state.bindingId !== run.bindingId || receipt.state.generation !== run.generation)
    return yield* fail('closeout-intent-conflict', 'The prepare job is outside the current workflow binding.');
  const input = yield* readInput(config, receipt.state);
  const work = yield* Schema.decodeUnknownEffect(nativeCloseoutRequestSchema, {onExcessProperty: 'error'})(
    input.work,
  ).pipe(Effect.mapError(() => fail('invalid-job-state', 'The admitted closeout proposal could not be verified.')));
  if (work.runId !== run.runId || work.generation !== run.generation || work.command !== 'prepare' || !work.proposal)
    return yield* fail('closeout-intent-conflict', 'The admitted job does not prepare this closeout.');
  return work.proposal;
});

const witnessRefusalMessage =
  'The captured source witness failed independent verification. A repeat of the same request is refused the same way. No job was accepted.';
/** The admission refusal of a captured source witness that fails its own independent verification. */
export const isNativeJobWitnessRefusal = (error: unknown): error is WorkflowAutomationError =>
  Schema.is(WorkflowAutomationError)(error) &&
  error.code === 'job-capability' &&
  error.message === witnessRefusalMessage;

const writeInput = Effect.fn('nativeJobs.writeInput')(function* (
  config: RuntimeConfig,
  receipt: Envelope,
  input: JobInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = (yield* jobPath(config, receipt.runId, receipt.jobId, true))!;
  const inputFile = file + '.input.json';
  // Both refusals are deterministic for the same request and source; neither is a busy retry.
  const verified = yield* Effect.try({
    try: () => decodeInput(input, receipt),
    catch: () => fail('job-capability', witnessRefusalMessage),
  });
  const manifest = yield* Effect.try({
    try: () => storedInput(verified),
    catch: () =>
      fail(
        'job-capability',
        'The exact request and source exceed the bounded background object contract. A repeat of the same request is refused the same way. No job was accepted.',
      ),
  });
  const serialized = stableJson(manifest) + '\n';
  if (Buffer.byteLength(serialized) > witnessLimit)
    return yield* fail('job-capability', 'The exact request and source manifest exceed the 4 MiB background limit.');
  if (yield* fs.exists(inputFile)) {
    yield* readInput(config, receipt);
    return;
  }
  const directory = yield* objectDirectory(file, true);
  const view = yield* Schema.decodeUnknownEffect(NativeJobSourceViewSchema)(input.witness).pipe(
    Effect.mapError(() => fail('invalid-job-state', 'The source view is malformed.')),
  );
  for (const object of [view.commitObject, view.treeObject, ...EffectArray.map(view.files, entry => entry.object)]) {
    const destination = path.join(directory, object.sha256);
    const metadata: StoredObject = {
      id: object.id,
      type: object.type,
      sha256: object.sha256,
      size: Buffer.from(object.bytes, 'base64').length,
    };
    if (!(yield* fs.exists(destination)) && Option.isNone(yield* fs.readLink(destination).pipe(Effect.option))) {
      const temporary = destination + '.' + (yield* (yield* SecureRandom.SecureRandom).uuidV4()) + '.tmp';
      yield* Effect.gen(function* () {
        yield* fs.writeFile(temporary, Buffer.from(object.bytes, 'base64'), {mode: 0o600, flag: 'wx'});
        if (
          (yield* jobPath(config, receipt.runId, receipt.jobId)) !== file ||
          (yield* objectDirectory(file, false)) !== directory ||
          (yield* fs.exists(destination)) ||
          Option.isSome(yield* fs.readLink(destination).pipe(Effect.option))
        )
          return yield* fail('job-conflict', 'Retained source path changed before durable admission.');
        yield* fs.rename(temporary, destination);
      }).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
    }
    yield* readObject(directory, metadata, view.objectFormat);
  }
  const temporary = inputFile + '.' + (yield* (yield* SecureRandom.SecureRandom).uuidV4()) + '.tmp';
  yield* Effect.gen(function* () {
    yield* fs.writeFileString(temporary, serialized, {mode: 0o600, flag: 'wx'});
    if ((yield* jobPath(config, receipt.runId, receipt.jobId)) !== file || (yield* fs.exists(inputFile)))
      return yield* fail('job-conflict', 'Job input path changed before durable admission.');
    yield* fs.rename(temporary, inputFile);
  }).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
  yield* readInput(config, receipt);
});
const write = Effect.fn('nativeJobs.write')(function* (
  config: RuntimeConfig,
  state: Envelope,
  expected: string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = (yield* jobPath(config, state.runId, state.jobId, true))!;
  const serialized = stableJson(decode(state)) + '\n';
  if (Buffer.byteLength(serialized) > receiptLimit)
    return yield* fail('job-capacity', 'Job receipt exceeds its fixed byte limit.');
  const temporary = file + '.' + (yield* (yield* SecureRandom.SecureRandom).uuidV4()) + '.tmp';
  return yield* Effect.gen(function* () {
    yield* fs.writeFileString(temporary, serialized, {mode: 0o600, flag: 'wx'});
    const previous = yield* readAt(file);
    if ((previous?.revision ?? null) !== expected)
      return yield* fail('job-conflict', 'Job receipt changed; retry from current status.');
    if ((yield* jobPath(config, state.runId, state.jobId)) !== file)
      return yield* fail('unsafe-job-state', 'Job receipt path changed before commit.');
    yield* fs.rename(temporary, file);
    return {state, revision: sha256HexSync(serialized)};
  }).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
});
const withJobLock = <A, E, R>(
  config: RuntimeConfig,
  runId: string,
  jobId: string,
  create: boolean,
  program: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* jobPath(config, runId, jobId, create);
    if (!file) return yield* fail('job-not-found', 'No accepted job has this identity.');
    return yield* withExclusiveFileLock(
      fs,
      file + '.lock',
      {
        category: 'native-job',
        createParentDirectory: false,
        retryIntervalMilliseconds: 25,
        staleAfterMilliseconds: 300_000,
        waitTimeoutMilliseconds: 2_000,
        useCanonicalProcessStartIdentity: true,
      },
      program,
    ).pipe(
      Effect.catchIf(Schema.is(FileLockTimeout), error =>
        Effect.fail(
          WorkflowAutomationError.make({
            code: 'job-busy',
            message: `${fileLockBusyMessage(error)} ${jobResumeHint(runId, jobId)}`,
            retryable: true,
          }),
        ),
      ),
    );
  });
const gitSucceeds = (repo: string, args: readonly string[]) =>
  runCommandEffect('git', ['--no-optional-locks', '-C', repo, ...args], {
    timeoutMs: 30_000,
    maxOutputBytes: 4096,
    allowFailure: true,
  }).pipe(Effect.map(result => result.exitCode === 0));
const graphIndexCommand = (project: string | undefined) =>
  `threadnote graph index --no-vectors${project === undefined ? '' : ` --project ${shellQuote(project)}`}`;
/**
 * The refusal when no ready snapshot has the cited source of a commit: a delivered closeout at admission, or the
 * admitted source of a job whose capture needs the checkout graph. It is a busy refusal only while a background index
 * of the clean checkout HEAD can make one: HEAD is that commit, or (for a delivery) contains it with the same cited
 * files, and no ready clean snapshot at HEAD exists yet. Otherwise a delivery indexes the source commit in a separate
 * detached worktree, which a checkout that switches branches does not disturb, or names the commands that do so; a live
 * job names the index to run in its checkout. A failed or absent build never gives a busy refusal, so a job does not
 * loop. Each message names the delivered commit.
 */
const graphEvidenceRefusal = Effect.fn('nativeJobs.graphEvidenceRefusal')(function* (
  config: RuntimeConfig,
  root: string,
  project: string | undefined,
  anchored: string,
  delivery: {readonly head: string; readonly mergeCommit?: string | undefined} | undefined,
  paths: readonly string[],
  job?: {readonly runId: string; readonly jobId: string; readonly delivered: boolean; readonly closeout: boolean},
) {
  const live = job !== undefined && !job.delivered;
  const mergeCommit = delivery?.mergeCommit;
  const head = yield* gitText(root, ['rev-parse', '--verify', 'HEAD']);
  const dirty = (yield* gitText(root, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none'])).length > 0;
  // A live job reads its exact admitted HEAD, so only that HEAD can make its evidence.
  const contains =
    !live &&
    ((yield* graphShareCommitIsAncestor(root, anchored, head)) ||
      (mergeCommit !== undefined && (yield* graphShareCommitIsAncestor(root, mergeCommit, head))));
  const sameFiles =
    head === anchored || (contains && (yield* gitSucceeds(root, ['diff', '--quiet', anchored, head, '--', ...paths])));
  const build = !dirty && sameFiles ? yield* warmWorkflowCheckoutGraph(config, root, project, head) : undefined;
  const missing = `No ready graph snapshot has the cited source of ${
    live
      ? `admitted commit ${anchored}`
      : delivery && delivery.head !== anchored
        ? `closeout source commit ${anchored}, which contains delivered commit ${delivery.head}`
        : `delivered commit ${anchored}`
  }.`;
  const resume = job ? `resume job ${job.jobId} in run ${job.runId}` : undefined;
  const retry = resume ? `Then ${resume}.` : 'Then retry the same request. No job was accepted.';
  // Only a build that runs or waits for another build makes the snapshot; a failed or absent one needs the user.
  if (build?.state === 'live' || build?.state === 'repository' || build?.state === 'started')
    return yield* WorkflowAutomationError.make({
      code: 'evidence-not-ready',
      message: `${missing} The checkout ${root} has that source at HEAD ${head}. ${build.sentence} ${
        !job
          ? 'Retry after retryAfterMilliseconds. No job was accepted.'
          : job.closeout
            ? 'The same workflow_task_finish resumes the job after retryAfterMilliseconds.'
            : `After about ${Math.ceil(build.retryAfterMilliseconds / 1000)} seconds, ${resume}.`
      }`,
      retryable: true,
      retryAfterMilliseconds: build.retryAfterMilliseconds,
    });
  if (build && live)
    return yield* WorkflowAutomationError.make({
      code: 'job-capability',
      message: `${missing} The checkout ${root} has that source at HEAD ${head}, but no background index will make it ready. ${build.sentence} ${retry}`,
    });
  if (live)
    return yield* WorkflowAutomationError.make({
      code: 'job-capability',
      message: `${missing} The checkout ${root} ${
        dirty
          ? 'has uncommitted changes'
          : head !== anchored
            ? `is at HEAD ${head}`
            : `already has a ready snapshot at HEAD ${head} without the cited source`
      }. With ${anchored} checked out there and no uncommitted changes, run \`${graphIndexCommand(project)}\` in ${root}. ${retry}`,
    });
  // A checkout index that does not run falls back to the detached index of the source commit below.
  const reason = build
    ? `has that source at HEAD ${head}, but its own index will not make it ready (${build.sentence})`
    : dirty
      ? 'has uncommitted changes'
      : !contains
        ? `is at HEAD ${head}, which does not contain the delivery`
        : !sameFiles
          ? `has other cited file content at HEAD ${head}`
          : `already has a ready snapshot at HEAD ${head} without the delivered source`;
  const repo = shellQuote(root);
  const fetch = (yield* gitSucceeds(root, ['cat-file', '-e', `${anchored}^{commit}`]))
    ? ''
    : `git -C ${repo} fetch origin ${anchored} && `;
  // A delivered commit present here is indexed by one detached job in its own temporary worktree.
  const background =
    fetch === '' ? yield* warmWorkflowDeliveredCommitGraph(config, root, project, anchored) : undefined;
  if (background?.state === 'started' || background?.state === 'live')
    return yield* WorkflowAutomationError.make({
      code: 'evidence-not-ready',
      message: `${missing} The checkout ${root} ${reason}, so a background job indexes the delivered commit in a temporary detached worktree and then removes that worktree. Its log is ${background.statusPath}. ${
        !job
          ? 'Retry after retryAfterMilliseconds. No job was accepted.'
          : job.closeout
            ? 'The same workflow_task_finish resumes the job after retryAfterMilliseconds.'
            : `After about ${Math.ceil(background.retryAfterMilliseconds / 1000)} seconds, ${resume}.`
      }`,
      retryable: true,
      retryAfterMilliseconds: background.retryAfterMilliseconds,
    });
  const failed =
    background?.state === 'failed'
      ? ` The background index of the delivered commit did not make it ready: ${background.reason} (log: ${background.statusPath}).`
      : background?.state === 'done'
        ? ` The background index of the delivered commit finished, but no ready snapshot has the cited source (log: ${background.statusPath}).`
        : '';
  // The snapshot stays in the graph store after the temporary worktree is removed.
  const command = `${fetch}tmp=$(mktemp -d) && git -C ${repo} worktree add --detach "$tmp" ${anchored} && (cd "$tmp" && ${graphIndexCommand(project)}); git -C ${repo} worktree remove --force "$tmp"`;
  return yield* WorkflowAutomationError.make({
    code: 'job-capability',
    message: `${missing} The checkout ${root} ${reason}, so no index was started there.${failed} This command indexes the delivered commit in a temporary detached worktree and then removes that worktree; the checkout stays as it is: \`${command}\`. ${retry}`,
  });
});
const gitText = (repo: string, args: readonly string[]) =>
  runCommandEffect('git', ['--no-optional-locks', '-C', repo, ...args], {timeoutMs: 30_000, maxOutputBytes: 4096}).pipe(
    Effect.map(result => EffectString.trim(result.stdout)),
  );
const retainObject = Effect.fn('nativeJobs.retainObject')(function* (
  repo: string,
  type: RetainedObject['type'],
  id: string,
  maximumBytes = witnessLimit,
) {
  const binary = yield* runBinaryCommandEffect('git', ['--no-optional-locks', '-C', repo, 'cat-file', type, id], {
    timeoutMs: 30_000,
    maxOutputBytes: maximumBytes,
  });
  const actual = yield* runBinaryCommandEffect(
    'git',
    ['--no-optional-locks', '-C', repo, 'hash-object', '-t', type, '--stdin'],
    {input: binary.stdout, timeoutMs: 30_000, maxOutputBytes: 4096},
  );
  if (EffectString.trim(new TextDecoder().decode(actual.stdout)) !== id)
    return yield* fail('source-drift', 'A retained Git object changed during admission.');
  return {id, type, sha256: sha256HexSync(binary.stdout), bytes: Buffer.from(binary.stdout).toString('base64')};
});
const parseWork = (value: unknown, runId: string, generation: string): Work => {
  if (!value || typeof value !== 'object')
    throw fail('invalid-request', 'Submit one exact authoring save or closeout prepare/finish request.');
  const candidate = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(value);
  if (candidate.runId !== runId || candidate.generation !== generation)
    throw fail('job-capability', 'Nested work must preserve the admitted run and generation.');
  if (candidate.action === 'authoring' && candidate.command === 'save') {
    const work = Schema.decodeUnknownSync(nativeAuthoringRequestSchema, {onExcessProperty: 'error'})(value);
    if (!work.document) throw fail('invalid-request', 'Authoring save requires its exact document.');
    const document = decodeNativeAuthoringDocument(work.document);
    if (work.ready && !validateNativeAuthoring(document, work).ready)
      throw fail('job-capability', 'Ready background authoring requires the exact reviewed and confirmed document.');
    return {...work, action: 'authoring', command: 'save', runId, generation};
  }
  if (candidate.action === 'closeout' && (candidate.command === 'prepare' || candidate.command === 'finish')) {
    const work = Schema.decodeUnknownSync(nativeCloseoutRequestSchema, {onExcessProperty: 'error'})(value);
    if (work.command === 'prepare' && !work.proposal)
      throw fail('invalid-request', 'Closeout prepare requires its exact proposal.');
    if (work.command === 'finish' && work.proposal !== undefined)
      throw fail('job-capability', 'Background finish uses the already prepared transaction without a new proposal.');
    return {
      ...work,
      action: 'closeout',
      command: candidate.command === 'prepare' ? 'prepare' : 'finish',
      runId,
      generation,
    };
  }
  throw fail('job-capability', 'Background jobs support exact authoring save or closeout prepare/finish only.');
};
const captureWitness = Effect.fn('nativeJobs.captureWitness')(function* (
  config: RuntimeConfig,
  state: NativeWorkflowState,
  repo: string,
  project: string,
  work: Work,
  admissionEpoch?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(repo);
  const cycle = work.action === 'closeout' ? state.cycle?.state : undefined;
  const delivery = cycle ? nativeCloseoutDelivery(cycle) : undefined;
  const delivered = delivery?.head;
  // A merged-PR closeout anchors on a commit: finish keeps the prepared source, prepare selects it like closeout does.
  const anchored =
    !cycle || !delivered
      ? undefined
      : work.action === 'closeout' && work.command === 'finish'
        ? (yield* readNativeCloseoutJobBasis(config, work.runId, work.generation)).source.head
        : (yield* captureNativeCloseoutSource(root, delivered, nativeCloseoutAcceptsSource(cycle))).head;
  const firstHead = yield* gitText(root, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${anchored ?? 'HEAD'}^{commit}`,
  ]);
  const tree = yield* gitText(root, ['rev-parse', '--verify', '--end-of-options', `${firstHead}^{tree}`]);
  const objectFormat = yield* gitText(root, ['rev-parse', '--show-object-format']);
  const gitDir = yield* gitText(root, ['rev-parse', '--absolute-git-dir']);
  // An anchored closeout reads only committed objects, so the live worktree may have moved on.
  const dirty = anchored ? '' : yield* gitText(root, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none']);
  if (
    dirty.length ||
    !objectId.test(firstHead) ||
    !objectId.test(tree) ||
    (objectFormat !== 'sha1' && objectFormat !== 'sha256')
  )
    return yield* fail(
      'job-capability',
      'Background admission requires a clean committed original checkout. Use synchronous workflow execution for unsupported source.',
    );
  const document =
    work.action === 'authoring'
      ? yield* Effect.try({
          try: () => decodeNativeAuthoringDocument(work.document),
          catch: () => fail('invalid-request', 'The submitted authoring document is malformed.'),
        })
      : undefined;
  const closeout =
    work.action === 'closeout' && work.command === 'finish'
      ? yield* readNativeCloseoutJobBasis(config, work.runId, work.generation)
      : undefined;
  if (document?.source && document.source.head !== firstHead)
    return yield* fail('source-drift', 'The authoring document names a different original committed HEAD.');
  if (
    closeout &&
    (closeout.bindingId !== state.bindingId ||
      closeout.source.repo !== root ||
      closeout.source.head !== firstHead ||
      closeout.source.tree !== tree)
  )
    return yield* fail(
      'job-source-drift',
      `The prepared closeout transaction names source ${closeout.source.head} in ${closeout.source.repo}, but the job source is ${firstHead} in ${root}. Check out ${closeout.source.head} in ${closeout.source.repo} with no uncommitted changes, then retry the same finish. No job was accepted.`,
    );
  const proposal = work.proposal;
  const proposalCodeRefs = Schema.is(
    Schema.Struct({
      architecture: Schema.optionalKey(Schema.Struct({codeRefs: Schema.optionalKey(Schema.Array(Schema.String))})),
    }),
  )(proposal)
    ? proposal.architecture?.codeRefs
    : undefined;
  const codeRefs =
    work.action === 'authoring' ? document!.context.codeRefs : (closeout?.codeRefs ?? proposalCodeRefs ?? []);
  if (codeRefs.length > maximumCitationFiles)
    return yield* fail('job-capability', 'Background admission supports at most eight local citation references.');
  if (EffectArray.some(codeRefs, ref => Effect2.pipe(ref, EffectString.startsWith('cgr_'))))
    return yield* fail(
      'job-capability',
      'Qualified or cross-repository citations are unsupported for background admission.',
    );
  // A merged delivery may cite a file no graph indexes; its blob retained below at the delivered commit is the proof.
  const unindexed = new Set<string>();
  for (const ref of anchored ? codeRefs : []) {
    const entry = nativeCycleRelativePath(ref) ? yield* readNativeCycleTreeEntry(root, tree, ref) : undefined;
    if (!entry || !['100644', '100755'].includes(entry.mode)) continue;
    const size = Number(yield* gitText(root, ['cat-file', '-s', entry.blob]));
    if (!memoryCodeRefIsNeverIndexed(ref, size)) continue;
    if (size > witnessLimit)
      return yield* fail(
        'job-capability',
        `The cited file ${ref} has ${size} bytes at delivered commit ${firstHead}, but a background closeout retains at most ${witnessLimit} bytes per cited file. Remove it from codeRefs or cite a smaller file. No job was accepted.`,
      );
    unindexed.add(ref);
  }
  const graphRefs = EffectArray.filter(codeRefs, ref => !unindexed.has(ref));
  const captured = yield* captureMemoryCodeCitationsForMcp(
    config,
    {
      callerCwd: root,
      project,
      ...(state.graphProject === undefined
        ? {}
        : {expectedProjectScope: {kind: 'selected-project' as const, project: state.graphProject}}),
      // A delivered closeout cites the delivered commit from any snapshot with the same cited content.
      ...(anchored === undefined ? {} : {deliveredCommit: firstHead, deliveredMergeCommit: delivery?.mergeCommit}),
      refs: graphRefs,
    },
    'workflow-job',
  );
  if (!captured.ok && graphPreparationRecovery(captured.failure)) {
    if (!anchored)
      return yield* fail(
        'job-capability',
        `Exact current citation evidence is unavailable. Run \`${graphIndexCommand(state.graphProject)}\` from the original checkout, then retry the same save unchanged. No job was accepted.`,
      );
    return yield* graphEvidenceRefusal(config, root, state.graphProject, anchored, delivery, graphRefs);
  }
  if (!captured.ok)
    return yield* fail('job-capability', 'Exact current citation evidence could not be retained before acceptance.');
  const citations = captured.citations;
  // The witness retains each cited blob and checks its hash below, so a citation needs no capsule (a large file has none).
  if (
    EffectArray.some(
      citations,
      citation =>
        // A delivered closeout may cite another commit's snapshot; the blob check below proves the same bytes.
        (anchored === undefined && citation.sourceCommit !== firstHead) || citation.sourceDirty,
    )
  )
    return yield* fail(
      'job-capability',
      `Background citations require clean committed source evidence at ${firstHead}. Commit or remove uncommitted changes to the cited files, index the graph, then retry. No job was accepted.`,
    );
  const paths = [
    ...new Set([
      ...(document?.source ? EffectArray.map(document.source.files, file => file.path) : []),
      ...EffectArray.map(citations, citation => citation.path),
      ...unindexed,
    ]),
  ];
  if (
    paths.length > maximumSourceFiles + maximumCitationFiles ||
    citations.length > maximumCitationFiles ||
    codeRefs.length > maximumCitationFiles
  )
    return yield* fail('job-capability', 'The retained source exceeds its admitted object count.');
  const files: RetainedFile[] = [];
  for (const path of paths) {
    if (!nativeCycleRelativePath(path))
      return yield* fail('job-capability', 'Unsupported source path in background witness.');
    const entry = yield* readNativeCycleTreeEntry(root, tree, path);
    if (!['100644', '100755'].includes(entry.mode) || !objectId.test(entry.blob))
      return yield* fail('job-capability', 'Background source requires committed regular files.');
    const expected = document?.source
      ? Option.getOrElse(
          EffectArray.findFirst(document.source.files, file => file.path === path),
          () => undefined,
        )
      : undefined;
    const object = yield* retainObject(root, 'blob', entry.blob, expected ? sourceFileLimit : witnessLimit);
    const bytes = Buffer.from(object.bytes, 'base64');
    if (
      (expected && expected.sha256 !== sha256HexSync(bytes)) ||
      EffectArray.some(
        citations,
        citation =>
          citation.path === path &&
          !codeGraphFileContentHashMatchesBytes(citation.fileContentHash.value, objectFormat, bytes),
      )
    )
      return yield* fail('source-drift', 'Committed source differs from its original authoring or citation proof.');
    files.push({path, object});
  }
  const witness: NativeJobSourceView = {
    bindingId: state.bindingId,
    repo: root,
    gitDir,
    head: firstHead,
    tree,
    objectFormat,
    commitObject: yield* retainObject(root, 'commit', firstHead),
    treeObject: yield* retainObject(root, 'tree', tree),
    files,
    citations,
    citationRefs: codeRefs,
    ...(state.cycle ? {cycleDigest: sha256HexSync(stableJson(state.cycle.state))} : {}),
    ...(closeout ? {closeoutTransactionId: closeout.transactionId} : {}),
    ...(admissionEpoch ? {closeoutAdmissionEpoch: admissionEpoch} : {}),
    ...(anchored ? {anchored: true as const} : {}),
    ...(document
      ? {
          targetRoot: (() => {
            const root = Option.getOrElse(
              EffectArray.findFirst(
                [...state.operations].reverse(),
                item => item.status === 'verified' && item.intent.artifactKey === 'author-root-' + document.kind,
              ),
              () => undefined,
            )?.artifact;
            return {kind: document.kind, uri: root?.uri ?? null, revision: root?.revision ?? null};
          })(),
        }
      : {}),
  };
  yield* assertNativeJobLiveSource(witness);
  return witness;
});
export const assertNativeJobLiveSource = Effect.fn('nativeJobs.assertLiveSource')(function* (
  view: NativeJobSourceView,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(view.repo);
  const gitDir = yield* gitText(root, ['rev-parse', '--absolute-git-dir']);
  // An anchored view checks only that its commit still resolves; a live view checks the checkout HEAD and worktree.
  const head = view.anchored
    ? yield* gitText(root, ['rev-parse', '--verify', '--end-of-options', `${view.head}^{commit}`]).pipe(
        Effect.orElseSucceed(() => ''),
      )
    : yield* gitText(root, ['rev-parse', '--verify', 'HEAD']);
  const tree = head ? yield* gitText(root, ['rev-parse', '--verify', '--end-of-options', `${head}^{tree}`]) : '';
  const dirty = view.anchored
    ? ''
    : yield* gitText(root, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none']);
  const drifted = EffectArray.filter(
    [
      root !== view.repo ? 'repository' : '',
      gitDir !== view.gitDir ? 'git dir' : '',
      head !== view.head ? (view.anchored ? 'source commit missing' : 'HEAD') : '',
      head && tree !== view.tree ? 'tree' : '',
      dirty.length ? 'uncommitted changes' : '',
    ],
    Boolean,
  );
  if (drifted.length)
    return yield* fail(
      'job-source-drift',
      `Job source drifted: ${EffectArray.join(drifted, ', ')}. ${drift.nativeJobSourceDriftAction(view)}`,
    );
});
const launch = Effect.fn('nativeJobs.launch')(function* (config: RuntimeConfig, runId: string, jobId: string) {
  const accepted = yield* read(config, runId, jobId);
  if (!accepted) return yield* fail('job-not-found', 'No accepted job has this identity.');
  const input = yield* readInput(config, accepted.state);
  const witness = yield* Schema.decodeUnknownEffect(NativeJobSourceViewSchema)(input.witness);
  const system = yield* SystemInfo;
  const executable = system.executablePath;
  const name = EffectString.toLowerCase(
    Effect2.pipe(executable, EffectString.replaceAll('\\', '/'), EffectString.split('/')).at(-1) ?? '',
  );
  const args = [
    ...(name === 'bun' || name === 'bun.exe' ? [system.developmentEntrypoint] : []),
    'workflow-automation',
    'job-worker',
    '--run-id',
    runId,
    '--job-id',
    jobId,
  ];
  const started = yield* runDetachedCommandEffect(executable, args, {
    cwd: witness.repo,
    env: {
      ...system.environment(),
      THREADNOTE_HOME: config.agentContextHome,
      THREADNOTE_MANIFEST: config.manifestPath,
      THREADNOTE_ACCOUNT: config.account,
      THREADNOTE_USER: config.user,
      THREADNOTE_AGENT_ID: config.agentId,
    },
  });
  if (!started)
    return yield* fail(
      'job-startup-failed',
      'The admitted job remains durable; resume it after the worker is available.',
    );
});
const launchOrReport = Effect.fn('nativeJobs.launchOrReport')(function* (
  config: RuntimeConfig,
  runId: string,
  jobId: string,
  accepted: Envelope,
) {
  if (!(yield* CurrentNativeJobAutoLaunch)) return nativeJobStatus(accepted);
  const started = yield* Effect.result(launch(config, runId, jobId));
  if (started._tag === 'Success') return nativeJobStatus(accepted);
  const failed = yield* transition(config, runId, jobId, state => ({
    ...state,
    status: 'failed',
    code: 'job-startup-failed',
    action: 'The exact job remains accepted; resume this same identity after the worker is available.',
    updatedAt: Date.now(),
  }));
  return nativeJobStatus(failed.state);
});
const transition = Effect.fn('nativeJobs.transition')(function* (
  config: RuntimeConfig,
  runId: string,
  jobId: string,
  change: (state: Envelope) => Envelope,
) {
  return yield* withJobLock(
    config,
    runId,
    jobId,
    false,
    Effect.gen(function* () {
      const current = yield* read(config, runId, jobId);
      if (!current) return yield* fail('job-not-found', 'No accepted job has this identity.');
      const next = change(current.state);
      if (next === current.state) return current;
      return yield* write(config, next, current.revision);
    }),
  );
});
export const runNativeJobWorker = Effect.fn('nativeJobs.worker')(function* <R>(
  config: RuntimeConfig,
  runId: string,
  jobId: string,
  dispatch: Dispatch<R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* jobPath(config, runId, jobId);
  if (!file) return yield* fail('job-not-found', 'No accepted job has this identity.');
  return yield* withExclusiveFileLock(
    fs,
    file + '.worker.lock',
    workerLockOptions,
    Effect.gen(function* () {
      let current = yield* read(config, runId, jobId);
      if (!current) return yield* fail('job-not-found', 'No accepted job has this identity.');
      if (current.state.status === 'completed') return nativeJobStatus(current.state);
      if (current.state.stopRequested) {
        current = yield* transition(config, runId, jobId, state => ({...state, status: 'stopped-with-progress'}));
        return nativeJobStatus(current.state);
      }
      const loaded = yield* Effect.result(readInput(config, current.state));
      if (loaded._tag === 'Failure') {
        current = yield* transition(config, runId, jobId, state => {
          const {failure: _failure, ...rest} = state;
          return {
            ...rest,
            status: 'failed',
            code: 'invalid-job-state',
            action: 'Restore the exact immutable admitted input before resuming this job.',
            updatedAt: Date.now(),
          };
        });
        return nativeJobStatus(current.state);
      }
      const input = loaded.success;
      const admitted = yield* Schema.decodeUnknownEffect(NativeJobSourceViewSchema)(input.witness);
      // Upgrade for merged-PR closeout jobs admitted before source anchoring; remove once those jobs have drained.
      const run =
        admitted.anchored || !closeoutWork(input.work) ? undefined : yield* readNativeWorkflowState(config, runId);
      const view =
        run?.state.cycle && nativeCloseoutDeliveredHead(run.state.cycle.state)
          ? {...admitted, anchored: true as const}
          : admitted;
      const firstStart = !current.state.started;
      // A running job keeps no code or next action of an earlier block.
      current = yield* transition(config, runId, jobId, state => {
        const {failure: _failure, code: _code, action: _action, ...rest} = state;
        return {...rest, status: 'running', started: true, updatedAt: Date.now()};
      });
      const boundary = Effect.gen(function* () {
        const latest = yield* read(config, runId, jobId);
        if (!latest || latest.state.stopRequested)
          return yield* fail('job-stopped', 'Cancellation was requested at a canonical child boundary.');
      });
      const generation = current.state.generation;
      const verifiedThisAttempt = new Set<string>();
      const progressContext = yield* Effect.context<Effect.Services<ReturnType<typeof transition>>>();
      let reported = current.state.progress;
      const reportProgress = (proof: {
        readonly runId: string;
        readonly generation: string;
        readonly bindingId: string;
        readonly operationId: string;
        readonly rootVerified: boolean;
      }) =>
        Effect.gen(function* () {
          if (
            proof.runId !== runId ||
            proof.generation !== generation ||
            proof.bindingId !== view.bindingId ||
            verifiedThisAttempt.has(proof.operationId)
          )
            return;
          verifiedThisAttempt.add(proof.operationId);
          const count = Math.max(reported?.verifiedOperations ?? 0, verifiedThisAttempt.size);
          const root = proof.rootVerified || reported?.rootVerified === true;
          if (count === reported?.verifiedOperations && root === reported.rootVerified) return;
          const now = yield* Clock.currentTimeMillis;
          const updated = yield* transition(config, runId, jobId, state => ({
            ...state,
            progress: advanceNativeJobProgress(state.progress, count, root, now),
          }));
          reported = updated.state.progress;
        }).pipe(
          Effect.provideContext(progressContext),
          Effect.catchCauseIf(
            cause => !Cause.hasInterrupts(cause),
            () => Effect.void,
          ),
        );

      let workAction: Work['action'] | undefined;
      let stage: FailureDetail['stage'] = 'preparation';
      let memoryFailure:
        | {
            error: WorkflowAutomationError;
            detail: Pick<FailureDetail, 'operationId' | 'operationAction' | 'domainCause'>;
          }
        | undefined;
      const execute = Effect.gen(function* () {
        const work = yield* Effect.try({
          try: () => parseWork(input.work, runId, generation),
          catch: error =>
            Schema.is(WorkflowAutomationError)(error)
              ? error
              : fail('invalid-job-state', 'The admitted nested request is invalid.'),
        });
        workAction = work.action;
        const controller = yield* readNativeWorkflowState(config, runId);
        if (
          !controller ||
          controller.state.bindingId !== view.bindingId ||
          controller.state.generation !== generation ||
          (view.cycleDigest && sha256HexSync(stableJson(controller.state.cycle?.state)) !== view.cycleDigest)
        )
          return yield* fail('job-controller-drift', 'The admitted run binding, generation or pinned cycle changed.');
        if (view.targetRoot && firstStart) {
          const root = Option.getOrElse(
            EffectArray.findFirst(
              [...controller.state.operations].reverse(),
              item => item.status === 'verified' && item.intent.artifactKey === 'author-root-' + view.targetRoot!.kind,
            ),
            () => undefined,
          )?.artifact;
          if ((root?.uri ?? null) !== view.targetRoot.uri || (root?.revision ?? null) !== view.targetRoot.revision)
            return yield* fail('job-target-drift', 'The authoring target changed before this job began.');
        }
        yield* boundary;
        if (work.action === 'closeout' && work.command === 'finish') {
          const basis = yield* readNativeCloseoutJobBasis(config, runId, generation);
          if (
            basis.transactionId !== view.closeoutTransactionId ||
            basis.admissionEpoch !== view.closeoutAdmissionEpoch ||
            basis.bindingId !== view.bindingId ||
            basis.source.repo !== view.repo ||
            basis.source.head !== view.head ||
            basis.source.tree !== view.tree ||
            stableJson(basis.codeRefs) !== stableJson(view.citationRefs)
          )
            return yield* fail('job-closeout-drift', 'The prepared closeout transaction changed since admission.');
        }
        if (work.action === 'closeout') {
          const epoch = yield* readNativeCloseoutJobEpoch(config, runId, generation, work.command);
          if (epoch !== view.closeoutAdmissionEpoch)
            return yield* fail('job-closeout-drift', 'The closeout admission changed since this job was accepted.');
        }
        const beforeDispatch = yield* CurrentNativeJobBeforeDispatch;
        if (beforeDispatch) yield* beforeDispatch;
        stage = 'canonical-work';
        const prepared = yield* dispatch(work);
        stage = 'source-verification';
        // A historical draft may materialize from the admitted witness, but
        // changed live source never makes the overall job completed in v1.
        yield* assertNativeJobLiveSource(view);
        return prepared;
      }).pipe(
        Effect.provideService(CurrentNativeJobSourceView, view),
        Effect.provideService(CurrentNativeJobBoundary, boundary),
        Effect.provideService(CurrentNativeJobProgress, reportProgress),
        Effect.provideService(CurrentNativeJobMemoryFailure, (error, detail) => {
          if (
            detail.bindingId === view.bindingId &&
            detail.generation === generation &&
            Schema.is(id)(detail.operationId)
          )
            memoryFailure = {error, detail};
        }),
      );
      const result = yield* Effect.result(execute);
      if (result._tag === 'Success') {
        const serialized = stableJson(result.success);
        if (Buffer.byteLength(serialized) > 32_768) {
          current = yield* transition(config, runId, jobId, state => {
            const {code: _code, failure: _failure, ...rest} = state;
            return {
              ...rest,
              status: 'completed',
              stopRequested: false,
              result: {status: 'ok', resultOmitted: true},
              action:
                workAction === 'closeout'
                  ? 'The exact closeout command completed; inspect its original transaction and canonical outputs.'
                  : 'The canonical authoring work completed; load its verified root to read the complete document.',
              updatedAt: Date.now(),
            };
          });
          return nativeJobStatus(current.state);
        }
        current = yield* transition(config, runId, jobId, state => {
          const {code: _code, action: _action, failure: _failure, ...rest} = state;
          return {...rest, status: 'completed', stopRequested: false, result: result.success, updatedAt: Date.now()};
        });
      } else {
        const error = result.failure;
        const code = Schema.is(WorkflowAutomationError)(error) ? error.code : 'job-failed';
        const call = memoryFailure?.error === error ? memoryFailure.detail : undefined;
        const observed = yield* readNativeWorkflowState(config, runId).pipe(Effect.result);
        const controller = observed._tag === 'Success' ? observed.success : undefined;
        const operation =
          controller?.state.bindingId === view.bindingId &&
          controller.state.generation === generation &&
          call?.operationId
            ? Option.getOrUndefined(
                EffectArray.findFirst(
                  controller.state.operations,
                  item => item.intent.operationId === call.operationId,
                ),
              )
            : undefined;
        const nativeReceipt: FailureDetail['nativeReceipt'] =
          !call?.operationId ||
          !controller ||
          controller.state.bindingId !== view.bindingId ||
          controller.state.generation !== generation
            ? 'unavailable'
            : (operation?.status ?? 'absent');
        const failure: FailureDetail = {
          stage,
          domainCode: /^[a-z][a-z0-9-]{0,63}$/u.test(code) ? code : 'job-failed',
          domainCause: call?.domainCause ?? 'unknown',
          ...(call?.operationId ? {operationId: call.operationId} : {}),
          ...(call?.operationAction ? {operationAction: call.operationAction} : {}),
          nativeReceipt,
          canonicalOutcome: nativeReceipt === 'verified' ? 'verified-readback' : 'unknown',
          message:
            nativeReceipt === 'verified'
              ? 'The native receipt records verified canonical readback. Job completion still failed; inspect this exact operation before same-job resume.'
              : 'No verified canonical outcome is established for the failed call. Preserve the exact job and operation; inspect receipts before same-job resume.',
        };
        // A capture that needs the checkout graph warms it like admission; only a build that can finish is busy.
        const evidence =
          Schema.is(WorkflowAutomationError)(error) && graphPreparationRefusals.has(error)
            ? yield* graphEvidenceRefusal(
                config,
                view.repo,
                controller?.state.graphProject,
                view.head,
                view.anchored && controller?.state.cycle
                  ? nativeCloseoutDelivery(controller.state.cycle.state)
                  : undefined,
                view.citationRefs,
                {runId, jobId, delivered: view.anchored === true, closeout: closeoutWork(input.work)},
              ).pipe(
                Effect.flip,
                Effect.map(refusal => (Schema.is(WorkflowAutomationError)(refusal) ? refusal : undefined)),
              )
            : undefined;
        const blockedCode = evidence?.code ?? code;
        const stop = blockedCode === 'job-stopped';
        const contended = retryableContention(error);
        const blocked =
          evidence !== undefined || /drift|conflict|approval|source|evidence|publication|busy/u.test(code);
        // Our own refusal names local commands to run, so it keeps its paths; a foreign message is bounded.
        const cause = evidence ? redactCredentialText(evidence.message) : jobFailureText(error.message);
        current = yield* transition(config, runId, jobId, state => ({
          ...state,
          failure,
          status: stop ? 'stopped-with-progress' : blocked ? 'blocked-with-progress' : 'failed',
          code: blockedCode,
          action: stop
            ? 'Resume this exact job after reviewing partial receipts.'
            : evidence
              ? cause
              : contended
                ? `${error.code === 'evidence-busy' ? 'Evidence admission is busy.' : cause} ${jobResumeHint(runId, jobId)}`
                : code === 'job-source-drift'
                  ? cause
                  : blocked
                    ? `${cause} Reconcile the original source, authority and canonical receipts; re-review before same-intent resume.`
                    : 'Inspect canonical receipts and retry this exact job only after resolving the failure.',
          updatedAt: Date.now(),
        }));
      }
      return nativeJobStatus(current.state);
    }),
  ).pipe(
    Effect.catchIf(Schema.is(FileLockTimeout), error =>
      Effect.fail(
        WorkflowAutomationError.make({
          code: 'job-busy',
          message: `${fileLockBusyMessage(error)} ${jobResumeHint(runId, jobId)}`,
          retryable: true,
        }),
      ),
    ),
  );
}, withNativeFileLockWaitBudget);
export const runNativeJob = Effect.fn('nativeJobs.dispatch')(function* <R>(
  config: RuntimeConfig,
  input: unknown,
  dispatch: Dispatch<R>,
) {
  const request = yield* Schema.decodeUnknownEffect(nativeJobRequestSchema, {onExcessProperty: 'error'})(input).pipe(
    Effect.mapError(() => fail('invalid-request', 'Provide a bounded native job request.')),
  );
  if (request.command === 'submit') {
    const work = yield* Effect.try({
      try: () => parseWork(request.work, request.runId, request.generation),
      catch: error =>
        Schema.is(WorkflowAutomationError)(error)
          ? error
          : fail('invalid-request', 'Nested work must be one exact supported canonical request.'),
    });
    yield* dispatch({
      protocolVersion: 1,
      executorVersion: 1,
      action: 'inspect',
      runId: request.runId,
      generation: request.generation,
    });
    const stored = yield* readNativeWorkflowState(config, request.runId);
    if (!stored || stored.state.generation !== request.generation)
      return yield* fail('binding-drift', 'The original native run or generation changed.');
    const admissionEpoch =
      work.action === 'closeout'
        ? yield* readNativeCloseoutJobEpoch(config, request.runId, request.generation, work.command)
        : undefined;
    let jobId = nativeJobId(stored.state.bindingId, work, admissionEpoch);
    if (request.jobId !== undefined && request.jobId !== jobId)
      return yield* fail('job-identity-conflict', 'Submit must use the one derived identity for this exact work.');
    let existing = yield* read(config, request.runId, jobId);
    const digest = sha256HexSync(stableJson(work));
    // A preparation blocked by source drift gets a successor for the current source, not the same blocked job.
    for (let replaced = 0; existing && drift.replaceableNativeJobSourceDrift(existing.state, work); replaced++) {
      if (replaced >= drift.maximumNativeJobDriftSuccessors)
        return yield* fail(
          'job-capability',
          `The closeout source moved ${drift.maximumNativeJobDriftSuccessors} times during preparation. Keep the checkout at one commit, then resume job ${jobId} in run ${request.runId}.`,
        );
      jobId = nativeJobId(stored.state.bindingId, {work, supersedes: jobId}, admissionEpoch);
      existing = yield* read(config, request.runId, jobId);
    }
    if (existing) {
      if (existing.state.intentDigest !== digest)
        return yield* fail('job-intent-conflict', 'This job identity belongs to a different exact request.');
      yield* readInput(config, existing.state);
      return nativeJobStatus(existing.state);
    }
    const journal = yield* withWorkflowLock(
      config,
      stored.state.bindingId,
      inspectWorkflowJournal(config, stored.state.bindingId),
    );
    if (
      journal.state.binding.bindingId !== stored.state.bindingId ||
      journal.state.binding.graphProject !== stored.state.graphProject
    )
      return yield* fail('binding-drift', 'The original logical repository binding changed.');
    const witness = yield* captureWitness(
      config,
      stored.state,
      journal.state.binding.repo,
      yield* workflowGraphProjectHint(config, journal.state.binding),
      work,
      admissionEpoch,
    );
    const now = yield* Clock.currentTimeMillis;
    const envelope: Envelope = {
      format: 'threadnote-native-job',
      version: 1,
      jobId,
      runId: request.runId,
      generation: request.generation,
      bindingId: stored.state.bindingId,
      intentDigest: digest,
      witnessDigest: sourceWitnessDigest(witness),
      status: 'accepted',
      stopRequested: false,
      started: false,
      updatedAt: now,
    };
    const jobInput: JobInput = {
      format: 'threadnote-native-job-input',
      version: 1,
      jobId,
      runId: request.runId,
      generation: request.generation,
      bindingId: stored.state.bindingId,
      work,
      witness,
    };
    const accepted = yield* withJobLock(
      config,
      request.runId,
      jobId,
      true,
      Effect.gen(function* () {
        const raced = yield* read(config, request.runId, jobId);
        if (raced) {
          if (raced.state.intentDigest !== digest)
            return yield* fail('job-intent-conflict', 'This job identity belongs to another exact request.');
          yield* readInput(config, raced.state);
          return raced;
        }
        yield* writeInput(config, envelope, jobInput);
        yield* assertNativeJobLiveSource(witness);
        const written = yield* write(config, envelope, null);
        const readback = yield* read(config, request.runId, jobId);
        if (!readback || readback.revision !== written.revision)
          return yield* fail('job-readback', 'Accepted receipt failed independent readback.');
        yield* readInput(config, readback.state);
        return readback;
      }),
    );
    return yield* launchOrReport(config, request.runId, jobId, accepted.state);
  }
  if (!request.jobId) return yield* fail('invalid-request', 'Provide the accepted jobId.');
  const run = yield* readNativeWorkflowState(config, request.runId);
  if (!run || run.state.generation !== request.generation)
    return yield* fail('job-not-found', 'No accepted job has this run and generation.');
  const runId = run.state.runId;
  const stored = yield* read(config, runId, request.jobId);
  if (
    !stored ||
    stored.state.runId !== runId ||
    stored.state.generation !== run.state.generation ||
    stored.state.bindingId !== run.state.bindingId
  )
    return yield* fail('job-not-found', 'No accepted job has this run and generation.');
  const progressRead =
    request.command === 'status' || (request.command === 'result' && stored.state.status !== 'completed');
  // Progress observes retained receipts without waiting for a publisher. Completed results
  // still require canonical external-manifest inspection before exposing artifact results.
  const journalBinding = progressRead
    ? yield* readWorkflowProgressBinding(config, run.state.bindingId)
    : request.command === 'result'
      ? (yield* withWorkflowLock(config, run.state.bindingId, inspectWorkflowJournal(config, run.state.bindingId)))
          .state.binding
      : undefined;
  const callerBinding = journalBinding
    ? journalBinding
    : yield* resolveExistingWorkflowBinding(
        config,
        {
          protocolVersion: 1,
          action: 'bind',
          workflowRunId: 'native-v1-' + runId,
          project: run.state.project,
          ...(run.state.graphProject === undefined ? {} : {graphProject: run.state.graphProject}),
          featureId: run.state.featureId,
          generation: run.state.generation,
          profile: run.state.profile ?? 'desktop',
          ...(run.state.team === undefined ? {} : {team: run.state.team}),
          ...(run.state.naming === undefined ? {} : {naming: run.state.naming}),
        },
        run.state.graphProject,
        run.state.bindingId,
      );
  if (callerBinding.bindingId !== run.state.bindingId)
    return yield* fail('binding-drift', 'Use the original checkout and workflow binding for this job.');
  if (journalBinding && journalBinding.graphProject !== run.state.graphProject)
    return yield* fail('binding-drift', 'Use the original checkout and workflow binding for this job.');
  const admitted = yield* readInput(config, stored.state);
  if (
    admitted.runId !== runId ||
    admitted.generation !== run.state.generation ||
    admitted.bindingId !== run.state.bindingId
  )
    return yield* fail('invalid-job-state', 'The immutable job input is outside its canonical run binding.');
  const witness = yield* Schema.decodeUnknownEffect(NativeJobSourceViewSchema)(admitted.witness);
  // The witness records the checkout storage the bound path named at admission.
  if (
    witness.bindingId !== callerBinding.bindingId ||
    witness.repo !== (yield* (yield* FileSystem.FileSystem).realPath(callerBinding.repo))
  )
    return yield* fail('binding-drift', 'Use the original checkout and workflow binding for this job.');
  if (request.command === 'status') return nativeJobStatus(stored.state);
  if (request.command === 'result') {
    return {
      ...nativeJobStatus(stored.state),
      ...(stored.state.status === 'completed' ? {result: stored.state.result} : {}),
    };
  }
  if (request.command === 'cancel') {
    const changed = yield* transition(config, runId, request.jobId, state =>
      state.status === 'completed' ? state : {...state, stopRequested: true, updatedAt: Date.now()},
    );
    return nativeJobStatus(changed.state);
  }
  if (request.work !== undefined)
    return yield* fail('invalid-request', 'Resume uses the original durably admitted request.');
  const jobId = request.jobId;
  const file = yield* jobPath(config, runId, jobId);
  if (!file) return yield* fail('job-not-found', 'No accepted job has this identity.');
  const fs = yield* FileSystem.FileSystem;
  const resumed = yield* withExclusiveFileLock(
    fs,
    file + '.worker.lock',
    workerLockOptions,
    transition(config, runId, jobId, state => {
      if (state.status === 'completed') return state;
      const {failure: _failure, code: _code, action: _action, ...rest} = state;
      return {...rest, stopRequested: false, status: 'accepted', updatedAt: Date.now()};
    }).pipe(Effect.map(reopened => ({reopened, active: false}))),
  ).pipe(
    Effect.catchIf(Schema.is(FileLockTimeout), () =>
      read(config, runId, jobId).pipe(
        Effect.flatMap(current =>
          current
            ? Effect.succeed({reopened: current, active: true})
            : Effect.fail(fail('job-not-found', 'No accepted job has this identity.')),
        ),
      ),
    ),
  );
  const reopened = resumed.reopened;
  if (resumed.active || reopened.state.status === 'completed') return nativeJobStatus(reopened.state);
  return yield* launchOrReport(config, runId, jobId, reopened.state);
});
