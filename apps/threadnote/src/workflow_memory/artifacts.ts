import {nativeWorkflowPolicyOf} from '@threadnote/workflow-automations/gates';
import {readNativeWorkflowState} from '../workflow_automation/store.js';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Context, DateTime, Effect, FileSystem, Path, Schema} from 'effect';
import {sha256Hex} from '@threadnote/platform/digest';
import {sha256HexSync} from './native_digest.js';
import {ResourceStore, ResourceNotFound, type ResourceStoreMutation} from '@threadnote/store/resource-store';
import {withCanonicalMutationLock} from '@threadnote/store/resource/mutation_generation';
import {resourceAccountMutationLockPolicy} from '@threadnote/store/resource/lock';
import {makeResourceIdScopeChecker, parseResourceId, resourceIdIsWithin} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/store/resource-segment';
import {
  assertMemoryRecordArchivable,
  formatMemoryDocument,
  memoryArchiveBody,
  memoryArchiveMetadata,
  parseMemoryDocument,
  type MemoryMetadata,
} from '@threadnote/memory/document';
import {memoryIdFromIdentityAlias, memoryIdentityLockKey} from '@threadnote/memory/identity-alias';
import {MemoryPointerNotFound, readMemoryWithRelocations} from '@threadnote/memory/relocation';
import {
  prepareMemoryIdentityAliases,
  resolveMemoryIdentityAliases,
  verifyResolvedMemoryIdentity,
} from '@threadnote/recall/memory/identity';
import {refreshWorkflowRecall, trackPotentialWorkflowMutation} from './recall_refresh.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {preparePersonalMemoryWrite} from '../mcp/server/memory.js';
import {captureMemoryCodeCitationsForMcp} from '../mcp/memory_code_citation.js';
import {readCorpusArchivedWorkflowOriginal} from '../memory/context/corpus_change_journal.js';
import {workflowGraphProjectHint} from './graph_scope.js';
import {
  assertNativeJobLiveSource,
  CurrentNativeJobReadyPromotion,
  CurrentNativeJobSourceView,
  verifiedNativeJobCitations,
} from '../workflow_automation/native_jobs.js';
import {MemoryCodeCitationCaptureError, withLocalMemoryCodeCitations} from '@threadnote/context/citation/capture';
import type {MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import {readWorkflowSharedRoots} from './scopes.js';
import {assertWorkflowEvidenceSnapshot, verifyWorkflowEvidence, withWorkflowEvidenceAdmission} from './evidence.js';
import {
  discardDeferredCodeAnchorIntent,
  discardOtherDeferredCodeAnchorIntents,
  prepareDeferredCodeAnchorIntent,
  persistPreparedDeferredCodeAnchorIntent,
  schedulePreparedDeferredCodeAnchorIntent,
  withDeferredCodeAnchorMutationLocks,
  type DeferredCodeAnchorWriteRequest,
} from '../memory/deferred/code_anchor.js';
import {
  buildAuthorizedOwnedMemoryIdProofs,
  memoryIdentityWriteLockKeys,
  resolveAuthoredMemoryRelations,
  type AuthorizedOwnedMemoryIdProofs,
  type OwnedActiveRelationArtifact,
} from '../memory/relations.js';
import {
  readOptionalResource,
  workflowLocation,
  writeJournalFile,
  prepareWorkflowState,
  persistPreparedWorkflowState,
} from './journal.js';
import {assertWorkflowArtifactIdentity} from './artifact_validation.js';
import {reconcileWorkflowCitationEnrichment} from './citation_recovery.js';
import {workflowOwnedArtifacts} from './journal_validation.js';
import {allocateWorkflowArtifactName, workflowArtifactTopic, workflowArchiveUri} from './naming.js';
import {
  portableKey,
  requiredText,
  stableJson,
  workflowError,
  validateWorkflowInput,
  type WorkflowJournal,
  type WorkflowOperation,
  type WorkflowRequest,
  type WorkflowReadResult,
  type WorkflowEvidenceReference,
} from './protocol.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface ForegroundAuthoringCitationWitness {
  readonly bindingId: string;
  readonly repo: string;
  readonly citationRefs: readonly string[];
  readonly citations: readonly MemoryCodeCitationV1[];
}

export interface ForegroundAuthoringCitationCollector {
  witness?: ForegroundAuthoringCitationWitness;
}

export const CurrentForegroundAuthoringCitations = Context.Reference<ForegroundAuthoringCitationWitness | undefined>(
  'threadnote/CurrentForegroundAuthoringCitations',
  {defaultValue: () => undefined},
);

export const CurrentForegroundAuthoringCitationCollector = Context.Reference<
  ForegroundAuthoringCitationCollector | undefined
>('threadnote/CurrentForegroundAuthoringCitationCollector', {defaultValue: () => undefined});

const prefix = (state: WorkflowJournal) => `workflow-${state.binding.bindingId}-`;
const nativeRoot = (config: RuntimeConfig) => `threadnote://user/${uriSegment(config.user)}/memories`;
const ownedArtifacts = workflowOwnedArtifacts;
const ownedArtifact = (state: WorkflowJournal, uri: string) =>
  EffectOption.getOrUndefined(EffectArray.findFirst(ownedArtifacts(state), artifact => artifact.canonicalUri === uri));

export interface WorkflowOwnedRelationState {
  /** Committed artifacts a relation may name, keyed by canonical URI. */
  readonly artifacts: Readonly<Record<string, OwnedActiveRelationArtifact>>;
  /** Every owned artifact, pending writes included; a direct target's identity must be unique here. */
  readonly owned: readonly {readonly canonicalUri: string; readonly memoryId: string}[];
}

export interface DirectOwnedRelationScope {
  readonly scopes: readonly string[];
  readonly artifacts: Readonly<Record<string, OwnedActiveRelationArtifact>>;
  readonly relationUris: ReadonlySet<string>;
}

/**
 * Relations that name only active, uniquely identified artifacts of this workflow are proven from
 * live bytes instead of the recall identity index. Evidence and configured shares keep the index path.
 */
export const directOwnedRelationScope = <E, R>(
  state: WorkflowOwnedRelationState,
  relationUris: readonly string[],
  evidenceRefs: readonly unknown[] | undefined,
  sharedRoots: Effect.Effect<readonly string[], E, R>,
): Effect.Effect<DirectOwnedRelationScope | undefined, E, R> =>
  Effect.gen(function* () {
    if ((evidenceRefs?.length ?? 0) > 0 || relationUris.length === 0) return undefined;
    const counts = new Map<string, number>();
    for (const artifact of state.owned) counts.set(artifact.memoryId, (counts.get(artifact.memoryId) ?? 0) + 1);
    const canonicalUris = new Set<string>();
    for (const uri of relationUris) {
      const canonical = EffectOption.getOrUndefined(
        EffectOption.liftThrowable(() => parseResourceId(uri).canonicalUri)(),
      );
      const owned = canonical === undefined ? undefined : state.artifacts[canonical];
      if (
        canonical === undefined ||
        memoryIdFromIdentityAlias(canonical) !== undefined ||
        owned?.state !== 'active' ||
        counts.get(owned.memoryId) !== 1
      )
        return undefined;
      canonicalUris.add(canonical);
    }
    if ((yield* sharedRoots).length > 0) return undefined;
    return {
      scopes: EffectArray.map(state.owned, artifact => artifact.canonicalUri),
      artifacts: EffectRecord.map(
        EffectRecord.filter(state.artifacts, artifact => artifact.state === 'active'),
        artifact => ({memoryId: artifact.memoryId, revision: artifact.revision, state: artifact.state}),
      ),
      relationUris: canonicalUris,
    };
  });

function verifyDirectOwnedRelationArtifacts(
  proofs: AuthorizedOwnedMemoryIdProofs,
  artifacts: Readonly<Record<string, OwnedActiveRelationArtifact>>,
  relationUris: Iterable<string>,
): boolean {
  for (const uri of relationUris) {
    const owned = artifacts[uri];
    if (owned === undefined || proofs.get(owned.memoryId) !== uri) return false;
  }
  return true;
}

function admitPrivateCandidate(
  state: WorkflowJournal,
  uri: string,
  sharedRoots: readonly string[],
  evidenceRefs: readonly WorkflowEvidenceReference[] = [],
): void {
  if (
    Effect2.pipe(parseResourceId(uri).segments.at(-1), effectOptionalString =>
      effectOptionalString == null
        ? undefined
        : Effect2.pipe(effectOptionalString, EffectString.startsWith('workflow-')),
    ) &&
    !ownedArtifact(state, uri) &&
    !EffectArray.some(evidenceRefs, ref => ref.uri === uri) &&
    !EffectArray.some(sharedRoots, root => resourceIdIsWithin(uri, root))
  ) {
    throw workflowError('out-of-scope', 'Private artifacts must belong to this workflow.');
  }
}
const allowedScopes = Effect.fn('workflowMemory.allowedScopes')(function* (
  config: RuntimeConfig,
  state: WorkflowJournal,
  readOnly = false,
  evidenceRefs: readonly WorkflowEvidenceReference[] = [],
) {
  const sharedRoots = yield* readWorkflowSharedRoots(config, state.binding);
  const evidenceScopes = yield* verifyWorkflowEvidence(config, state.binding, evidenceRefs, {readyOnly: readOnly});
  const scopes = [
    ...new Set([
      ...sharedRoots,
      ...evidenceScopes,
      ...EffectArray.map(ownedArtifacts(state), artifact => artifact.canonicalUri),
      ...(readOnly && state.binding.profile === 'desktop'
        ? [`${nativeRoot(config)}/durable`, `${nativeRoot(config)}/preferences`, `${nativeRoot(config)}/incidents`]
        : []),
      ...(!readOnly && state.binding.profile === 'desktop'
        ? [`${nativeRoot(config)}/durable`, `${nativeRoot(config)}/preferences`]
        : []),
    ]),
  ];
  return {scopes, sharedRoots};
});
function isExpectedUnwrittenUri(config: RuntimeConfig, state: WorkflowJournal, uri: string): boolean {
  // Readable family prefixes do not grant ownership of similarly named handoffs.
  if (state.binding.naming) return false;
  const roots = [
    `${nativeRoot(config)}/handoffs/active/${uriSegment(state.binding.project)}`,
    ...(state.binding.profile === 'desktop'
      ? [`${nativeRoot(config)}/durable/projects/${uriSegment(state.binding.project)}`]
      : []),
  ];
  return (
    EffectArray.some(roots, root => resourceIdIsWithin(uri, root)) &&
    Effect2.pipe(parseResourceId(uri).segments.at(-1), effectOptionalString =>
      effectOptionalString == null
        ? undefined
        : Effect2.pipe(effectOptionalString, EffectString.startsWith(prefix(state))),
    ) === true
  );
}
const strictRead = Effect.fn('workflowMemory.strictRead')(function* (
  config: RuntimeConfig,
  state: WorkflowJournal,
  input: string,
  evidenceRefs: readonly WorkflowEvidenceReference[] = [],
) {
  const uri = yield* validateWorkflowInput(() => parseResourceId(input).canonicalUri);
  if (
    !ownedArtifact(state, uri) &&
    EffectArray.some(
      EffectRecord.values(state.operations),
      operation => operation.status === 'verified' && operation.artifact.canonicalUri === uri,
    )
  ) {
    // An old receipt permits checking absence, never returning a recreated body
    // or regaining mutation ownership after retirement.
    yield* (yield* ResourceStore).stat(workflowLocation(config), uri);
    return yield* workflowError(
      'out-of-scope',
      'This artifact was retired; historical receipts do not restore ownership.',
    );
  }
  const {scopes, sharedRoots} = yield* allowedScopes(config, state, true, evidenceRefs);
  const expected = isExpectedUnwrittenUri(config, state, uri);
  if (
    !memoryIdFromIdentityAlias(uri) &&
    !EffectArray.some(scopes, scope => resourceIdIsWithin(uri, scope)) &&
    !expected
  )
    return yield* workflowError('out-of-scope', 'Memory is outside this workflow and its configured shares.');
  const [resolved] = yield* resolveMemoryIdentityAliases(config, [uri], expected ? [...scopes, uri] : scopes);
  if (!expected)
    yield* validateWorkflowInput(() => admitPrivateCandidate(state, resolved.canonicalUri, sharedRoots, evidenceRefs));
  const live = yield* readMemoryWithRelocations(config, resolved.canonicalUri, {
    allowedUriScopes: [
      ...sharedRoots,
      ...EffectArray.map(ownedArtifacts(state), artifact => artifact.canonicalUri),
      resolved.canonicalUri,
    ],
  });
  yield* verifyResolvedMemoryIdentity(resolved, live.canonicalUri, live.content);
  const owned = ownedArtifact(state, live.canonicalUri);
  const record = parseMemoryDocument(live.canonicalUri, live.content);
  if (!record) return yield* workflowError('invalid-memory', 'The workflow resource is not a native memory.');
  const evidence = EffectOption.getOrUndefined(
    EffectArray.findFirst(evidenceRefs, ref => ref.uri === live.canonicalUri),
  );
  if (evidence)
    yield* validateWorkflowInput(() =>
      assertWorkflowEvidenceSnapshot(state.binding, evidence, live.canonicalUri, live.content),
    );
  const workflowTopic = Effect2.pipe(record.metadata.topic, effectOptionalString =>
    effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.startsWith('workflow-')),
  );
  if (
    (workflowTopic &&
      !owned &&
      !evidence &&
      !EffectArray.some(sharedRoots, root => resourceIdIsWithin(live.canonicalUri, root))) ||
    (state.binding.profile !== 'desktop' &&
      !owned &&
      !EffectArray.some(sharedRoots, root => resourceIdIsWithin(live.canonicalUri, root)))
  )
    return yield* workflowError('out-of-scope', 'Private artifacts must belong to this workflow.');
  if (owned && owned.memoryId !== record.metadata.memoryId)
    return yield* workflowError('identity-conflict', 'The owned artifact changed memory identity.');
  return {live, record, owned};
});

/** Only closeout may read the immutable original after a corpus archive retires a source. */
export const CurrentHistoricalCloseoutRead = Context.Reference<boolean>('threadnote/HistoricalCloseoutRead', {
  defaultValue: () => false,
});

export const CurrentWorkflowPreserveArchiveSource = Context.Reference<boolean>('threadnote/PreserveArchiveSource', {
  defaultValue: () => false,
});

export const readWorkflowArtifact = Effect.fn('workflowMemory.readArtifact')(function* (
  config: RuntimeConfig,
  state: WorkflowJournal,
  uri: string,
  evidenceRefs: readonly WorkflowEvidenceReference[] = [],
) {
  const current = yield* strictRead(config, state, uri, evidenceRefs).pipe(
    Effect.catchIf(
      error => Schema.is(MemoryPointerNotFound)(error) || Schema.is(ResourceNotFound)(error),
      () => Effect.void,
    ),
  );
  let result:
    | {
        live: {canonicalUri: string; content: string};
        record: NonNullable<ReturnType<typeof parseMemoryDocument>>;
        owned: ReturnType<typeof ownedArtifact>;
      }
    | undefined = current || undefined;
  const original = state.artifacts[uri];
  if (
    result === undefined &&
    original?.state === 'active' &&
    EffectString.startsWith('native-v1-')(state.binding.workflowRunId) &&
    evidenceRefs.length === 0 &&
    (yield* CurrentHistoricalCloseoutRead)
  ) {
    // Read the exact original image for native pins. Mutation admission still requires the live source.
    const content = yield* readCorpusArchivedWorkflowOriginal(config, {
      uri,
      revision: original.revision,
      memoryId: original.memoryId,
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (content !== undefined) {
      const record = parseMemoryDocument(uri, content);
      if (record?.metadata.status === 'active' && record.metadata.memoryId === original.memoryId)
        result = {live: {canonicalUri: uri, content}, record, owned: original};
    }
  }
  if (!result) return {protocolVersion: 1 as const, status: 'not-found' as const, requestedUri: uri};
  const {live, record, owned} = result;
  const archivePreface = 'Archived original Threadnote memory.\n\n';
  const raw =
    record.metadata.status === 'archived' && Effect2.pipe(record.body, EffectString.startsWith(archivePreface))
      ? Effect2.pipe(record.body, EffectString.slice(archivePreface.length))
      : record.body;
  const body = `${Effect2.pipe(raw, EffectString.trim)}\n`;
  return {
    protocolVersion: 1,
    status: 'ok',
    canonicalUri: live.canonicalUri,
    memoryId: record.metadata.memoryId,
    revision: yield* sha256Hex(live.content),
    state: record.metadata.status ?? 'active',
    storageKind: record.metadata.kind ?? 'handoff',
    role: owned?.role,
    artifactKey: owned?.artifactKey,
    sourceRunId: owned?.sourceRunId,
    codeCitations: record.metadata.codeCitations ?? [],
    relations: record.metadata.relations ?? [],
    sourceCommit: record.metadata.sourceCommit,
    body,
    bodySha256: yield* sha256Hex(body),
    verifiedReadback: true,
  } satisfies WorkflowReadResult;
});
export const prepareWorkflowOperation = (config: RuntimeConfig, state: WorkflowJournal, request: WorkflowRequest) =>
  prepareWorkflowOperationWithCapture(config, state, request, () =>
    Effect.gen(function* () {
      return yield* captureMemoryCodeCitationsForMcp(
        config,
        {
          callerCwd: state.binding.repo,
          project: yield* workflowGraphProjectHint(config, state.binding),
          ...(state.binding.graphProject === undefined
            ? {}
            : {
                expectedProjectScope: {kind: 'selected-project' as const, project: state.binding.graphProject},
              }),
          refs: request.codeRefs ?? [],
          ...((yield* standardProfileBinding(config, state.binding.workflowRunId))
            ? {allowStaleGraph: true, omitUnresolved: true}
            : {}),
        },
        'workflow-memory',
      );
    }),
  );
const workflowCitationCaptureError = (failure: unknown) =>
  Schema.is(MemoryCodeCitationCaptureError)(failure) && failure.retryable
    ? workflowError(
        'evidence-busy',
        failure.recovery?.code === 'graph-writer-busy'
          ? 'Code evidence is busy. Preserve this binding and operationId; retry the same intent after the current graph writer finishes.'
          : 'Code evidence capture is temporarily unavailable. Preserve this binding and operationId; retry the same intent.',
      )
    : failure;
type ProjectionPreparation = (
  state: WorkflowJournal,
  request: WorkflowRequest,
) => ReturnType<typeof prepareWorkflowOperation>;
/** Only the pure byte projection may share one local source fence. */
export function withWorkflowProjectionCitations<A, E, R>(
  config: RuntimeConfig,
  binding: WorkflowJournal['binding'],
  refs: readonly string[],
  use: (prepare: ProjectionPreparation) => Effect.Effect<A, E, R>,
) {
  const ordinary: ProjectionPreparation = (state, request) => prepareWorkflowOperation(config, state, request);
  if (!refs.length || EffectArray.some(refs, ref => EffectString.startsWith('cgr_')(EffectString.trim(ref))))
    return use(ordinary);
  return Effect.gen(function* () {
    // An anchored closeout job reuses the citations verified at admission, so it captures nothing live here.
    if ((yield* CurrentNativeJobSourceView)?.anchored) return yield* use(ordinary);
    let active = true;
    return yield* withLocalMemoryCodeCitations(
      config,
      {
        callerCwd: binding.repo,
        project: yield* workflowGraphProjectHint(config, binding),
        refs,
        ...(binding.graphProject === undefined
          ? {}
          : {
              expectedProjectScope: {kind: 'selected-project' as const, project: binding.graphProject},
            }),
        ...((yield* standardProfileBinding(config, binding.workflowRunId)) ? {allowStaleGraph: true} : {}),
      },
      citations =>
        Effect.gen(function* () {
          const owner = yield* Effect.fiberId;
          return yield* use((state, request) =>
            Effect.gen(function* () {
              if (!active || (yield* Effect.fiberId) !== owner)
                return yield* workflowError('invalid-request', 'Projection preparation is outside its source fence.');
              if (
                stableJson(state.binding) !== stableJson(binding) ||
                stableJson(request.codeRefs ?? []) !== stableJson(refs) ||
                request.citationPolicy === 'defer'
              )
                return yield* ordinary(state, request);
              return yield* prepareWorkflowOperationWithCapture(config, state, request, () =>
                Effect.succeed({ok: true as const, citations}),
              );
            }),
          );
        }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          active = false;
        }),
      ),
      Effect.mapError(workflowCitationCaptureError),
    );
  });
}
const prepareWorkflowOperationWithCapture = Effect.fn('workflowMemory.prepareOperation')(function* (
  config: RuntimeConfig,
  state: WorkflowJournal,
  request: WorkflowRequest,
  capture: () => Effect.Effect<
    Effect.Success<ReturnType<typeof captureMemoryCodeCitationsForMcp>>,
    ReturnType<typeof workflowError>,
    Effect.Services<ReturnType<typeof captureMemoryCodeCitationsForMcp>>
  >,
) {
  const resourceIds = makeResourceIdScopeChecker();
  const action = request.action === 'preflight' ? request.mutation : request.action;
  if (action !== 'create' && action !== 'replace' && action !== 'archive')
    return yield* workflowError('invalid-request', 'Specify create, replace or archive.');
  const normalized: WorkflowRequest = {...request, action, mutation: undefined};
  const {artifactKey, sourceRunId, role} = yield* validateWorkflowInput(() => {
    portableKey(request.operationId, 'operationId');
    return {
      artifactKey: portableKey(request.artifactKey, 'artifactKey'),
      sourceRunId: portableKey(request.sourceRunId, 'sourceRunId'),
      role: portableKey(request.role, 'role'),
    };
  });
  let before: string | undefined;
  let sourceUri: string | undefined;
  let previous: ReturnType<typeof parseMemoryDocument>;
  let original: import('./protocol.js').WorkflowArtifact | undefined;
  if (action !== 'create') {
    sourceUri = yield* validateWorkflowInput(() => resourceIds.parse(requiredText(request.uri, 'uri')).canonicalUri);
    const owned = state.artifacts[sourceUri];
    original = owned;
    if (
      !owned ||
      owned.state !== 'active' ||
      owned.artifactKey !== artifactKey ||
      owned.sourceRunId !== sourceRunId ||
      owned.role !== role
    )
      return yield* workflowError(
        'out-of-scope',
        'Only an active artifact owned by this writer and workflow can be replaced or archived.',
      );
    before = yield* (yield* ResourceStore).read(workflowLocation(config), sourceUri);
    previous = parseMemoryDocument(sourceUri, before);
    if (!previous || previous.metadata.memoryId !== owned.memoryId)
      return yield* workflowError('identity-conflict', 'Artifact identity changed before mutation.');
    if (!request.expectedRevision || (yield* sha256Hex(before)) !== request.expectedRevision)
      return yield* workflowError('revision-conflict', 'Artifact changed after review; refresh before mutating it.');
  } else if (request.uri || request.expectedRevision != null)
    return yield* workflowError(
      'invalid-request',
      'Create requires an absent destination, without a replacement URI or revision.',
    );
  const timestamp = DateTime.formatIso(yield* DateTime.now);
  const naming = yield* allocateWorkflowArtifactName(config, state, request, original);
  let desired: string;
  let canonicalUri: string;
  let metadata: MemoryMetadata;
  let relations: WorkflowOperation['relations'] = [];
  let deferredCodeAnchor: DeferredCodeAnchorWriteRequest | undefined;
  if (action === 'archive') {
    yield* Effect.try(() => assertMemoryRecordArchivable(previous!));
    const archiveMetadata = memoryArchiveMetadata(previous!.metadata, {
      archivedFrom: sourceUri!,
      kind: previous!.metadata.kind ?? 'handoff',
      timestamp,
      sourceAgentClient: 'threadnote',
    });
    metadata = archiveMetadata;
    desired = formatMemoryDocument('MEMORY', archiveMetadata, memoryArchiveBody(previous!.body));
    canonicalUri = workflowArchiveUri(state.binding, {...original!, ...(naming ? {naming} : {})}, request.operationId!);
  } else {
    const body = request.body;
    if (
      body === undefined ||
      new TextEncoder().encode(body).byteLength > 60000 ||
      !Effect2.pipe(body, EffectString.trim)
    )
      return yield* workflowError(
        'invalid-body',
        'Workflow artifacts need a nonempty body of at most 60000 UTF-8 bytes.',
      );
    if (request.bodySha256 !== (yield* sha256Hex(body)))
      return yield* workflowError('body-digest-conflict', 'The supplied body digest does not match the artifact.');
    yield* validateWorkflowInput(() => assertWorkflowArtifactIdentity(state.binding, request));
    const storageKind = state.binding.profile === 'desktop' ? (request.storageKind ?? 'handoff') : 'handoff';
    const memoryId =
      previous?.metadata.memoryId ??
      `tn_${Effect2.pipe(yield* sha256Hex(`${state.binding.bindingId}\n${sourceRunId}\n${artifactKey}`), EffectString.slice(0, 20))}`;
    const {scopes: relationScopes, sharedRoots} = yield* allowedScopes(config, state, false, request.evidenceRefs);
    const relationUris = yield* validateWorkflowInput(() =>
      EffectArray.map(request.relations ?? [], relation => resourceIds.parse(relation.uri).canonicalUri),
    );
    for (const uri of relationUris)
      if (
        !memoryIdFromIdentityAlias(uri) &&
        !EffectArray.some(relationScopes, scope => resourceIds.isWithin(uri, scope))
      )
        return yield* workflowError(
          'out-of-scope',
          'Relation targets must belong to this workflow or its configured shares.',
        );
    const candidates = yield* prepareMemoryIdentityAliases(config, relationUris, relationScopes);
    for (const candidate of candidates) {
      if (!EffectArray.some(relationScopes, scope => resourceIds.isWithin(candidate.canonicalUri, scope)))
        return yield* workflowError('out-of-scope', 'The resolved relation target is outside this workflow scope.');
      yield* validateWorkflowInput(() =>
        admitPrivateCandidate(state, candidate.canonicalUri, sharedRoots, request.evidenceRefs),
      );
    }
    const directOwned = yield* directOwnedRelationScope(
      {artifacts: state.artifacts, owned: ownedArtifacts(state)},
      relationUris,
      request.evidenceRefs,
      Effect.succeed(sharedRoots),
    );
    const ownedMemoryIdProofs =
      directOwned === undefined
        ? undefined
        : yield* buildAuthorizedOwnedMemoryIdProofs(config, directOwned.scopes, directOwned.artifacts);
    const resolvedRelations = yield* resolveAuthoredMemoryRelations(config, request.relations ?? [], {
      allowedUriScopes: [
        ...sharedRoots,
        ...EffectArray.map(ownedArtifacts(state), artifact => artifact.canonicalUri),
        ...EffectArray.map(candidates, candidate => candidate.canonicalUri),
      ],
      ...(directOwned === undefined ||
      ownedMemoryIdProofs === undefined ||
      !verifyDirectOwnedRelationArtifacts(ownedMemoryIdProofs, directOwned.artifacts, directOwned.relationUris)
        ? {}
        : {ownedActiveArtifacts: directOwned.artifacts, ownedMemoryIdProofs}),
      sourceMemoryId: memoryId,
      sourceUri,
    });
    for (const target of resolvedRelations.targets) {
      const record = parseMemoryDocument(target.uri, target.content);
      const evidence = EffectOption.getOrUndefined(
        EffectOption.map(EffectOption.fromNullishOr(request.evidenceRefs), __effectArrayReceiver =>
          EffectOption.getOrUndefined(EffectArray.findFirst(__effectArrayReceiver, ref => ref.uri === target.uri)),
        ),
      );
      if (evidence)
        yield* validateWorkflowInput(() =>
          assertWorkflowEvidenceSnapshot(state.binding, evidence, target.uri, target.content),
        );
      if (
        (Effect2.pipe(record?.metadata.topic, effectOptionalString =>
          effectOptionalString == null
            ? undefined
            : Effect2.pipe(effectOptionalString, EffectString.startsWith('workflow-')),
        ) ||
          resourceIds.isWithin(target.uri, `${nativeRoot(config)}/handoffs`)) &&
        !ownedArtifact(state, target.uri) &&
        !evidence &&
        !EffectArray.some(sharedRoots, root => resourceIds.isWithin(target.uri, root))
      )
        return yield* workflowError('out-of-scope', 'Private relation targets must belong to the same workflow.');
    }
    relations = resolvedRelations.targets;
    const admitted = yield* CurrentNativeJobSourceView;
    const foregroundAdmitted = admitted ? undefined : yield* CurrentForegroundAuthoringCitations;
    const foregroundCollector = admitted ? undefined : yield* CurrentForegroundAuthoringCitationCollector;
    const promotion =
      (role === 'authoring-root' && (yield* CurrentNativeJobReadyPromotion)) ||
      Effect2.pipe(role, EffectString.startsWith('closeout-'));
    // Admitted views and collected witnesses record the checkout storage that the bound path names.
    const boundRepo =
      admitted || foregroundAdmitted || foregroundCollector
        ? yield* (yield* FileSystem.FileSystem).realPath(state.binding.repo)
        : undefined;
    if (admitted && admitted.repo !== boundRepo)
      return yield* workflowError(
        'binding-drift',
        'Admitted source view does not belong to the original logical repository.',
      );
    // A merged-PR closeout job reads a delivered commit that the live checkout may not have, so it reuses the
    // citations verified at admission instead of a new capture. Other promotions still capture live evidence.
    const anchoredCloseout = admitted?.anchored === true && Effect2.pipe(role, EffectString.startsWith('closeout-'));
    const reuseAdmitted = admitted !== undefined && (!promotion || anchoredCloseout);
    if (reuseAdmitted && stableJson(request.codeRefs ?? []) !== stableJson(admitted.citationRefs))
      return yield* workflowError('citation-drift', 'Child code references differ from the admitted citation witness.');
    const admittedCitations = reuseAdmitted ? verifiedNativeJobCitations(admitted) : undefined;
    if (reuseAdmitted && admittedCitations === undefined)
      return yield* workflowError('citation-drift', 'The retained source no longer proves the admitted citations.');
    const foregroundReusable =
      foregroundAdmitted !== undefined &&
      role !== 'authoring-root' &&
      !Effect2.pipe(role, EffectString.startsWith('closeout-'));
    if (
      foregroundReusable &&
      (foregroundAdmitted.bindingId !== state.binding.bindingId || foregroundAdmitted.repo !== boundRepo)
    )
      return yield* workflowError(
        'binding-drift',
        'Admitted foreground citation witness does not belong to this workflow binding.',
      );
    if (foregroundReusable && stableJson(request.codeRefs ?? []) !== stableJson(foregroundAdmitted.citationRefs))
      return yield* workflowError('citation-drift', 'Child code references differ from the admitted citation witness.');
    // A standard run never waits for a graph: stale evidence is accepted, and missing evidence or a path that the
    // ready graph does not index leaves the artifact uncited. It queues no deferred anchor, because an outside
    // finalizer would rewrite bytes this run's receipts pin.
    const standardRun = yield* standardProfileBinding(config, state.binding.workflowRunId);
    const captured =
      admittedCitations !== undefined
        ? {ok: true as const, citations: admittedCitations}
        : foregroundReusable
          ? {ok: true as const, citations: foregroundAdmitted.citations}
          : yield* capture();
    if (captured.ok && foregroundCollector && role === 'authoring-validation') {
      foregroundCollector.witness = {
        bindingId: state.binding.bindingId,
        repo: boundRepo ?? state.binding.repo,
        citationRefs: [...(request.codeRefs ?? [])],
        citations: captured.citations,
      };
    }
    if (!captured.ok) {
      if (Schema.is(MemoryCodeCitationCaptureError)(captured.failure) && captured.failure.retryable)
        return yield* Effect.fail(workflowCitationCaptureError(captured.failure));
      if (
        state.binding.graphProject !== undefined ||
        (request.citationPolicy !== 'defer' && !standardRun) ||
        !Schema.is(MemoryCodeCitationCaptureError)(captured.failure) ||
        !captured.failure.recovery
      )
        return yield* captured.failure;
      if (request.citationPolicy === 'defer')
        deferredCodeAnchor = {
          callerCwd: state.binding.repo,
          project: state.binding.project,
          codeRefs: request.codeRefs ?? [],
          recovery: captured.failure.recovery,
        };
    }
    metadata = {
      kind: storageKind,
      status: 'active',
      timestamp,
      project: state.binding.project,
      topic: workflowArtifactTopic(state.binding, artifactKey, naming),
      memoryId,
      sourceAgentClient: 'threadnote',
      sourceSessionId: state.binding.workflowRunId,
      relations: resolvedRelations.relations,
      codeCitations: captured.ok ? captured.citations : [],
    };
    const prepared = yield* preparePersonalMemoryWrite(config, {
      bodyText: body,
      metadata,
      replaceUri: sourceUri,
      expectedReplaceContent: before,
      expectedReplaceMemoryId: previous?.metadata.memoryId,
    });
    canonicalUri = prepared.memoryUri;
    desired = prepared.memory;
    metadata = prepared.finalMetadata;
    if (sourceUri && sourceUri !== canonicalUri)
      return yield* workflowError('destination-conflict', 'A workflow replacement must preserve its owned URI.');
  }
  if (action === 'create' && (yield* readOptionalResource(config, canonicalUri)) !== undefined)
    return yield* workflowError(
      'already-exists',
      'The create destination already exists. Recover the original operation instead.',
    );
  const record = parseMemoryDocument(canonicalUri, desired)!;
  const storageKind =
    metadata.kind === 'handoff' || metadata.kind === 'durable'
      ? metadata.kind
      : yield* workflowError('identity-conflict', 'Workflow artifact storage kind changed during preparation.');
  return {
    request: normalized,
    intentDigest: yield* sha256Hex(stableJson(normalized)),
    desired,
    before,
    sourceUri,
    relations,
    deferredCodeAnchor,
    status: 'prepared',
    artifact: {
      artifactKey,
      sourceRunId,
      role,
      ...(naming ? {naming} : {}),
      canonicalUri,
      memoryId: metadata.memoryId!,
      revision: yield* sha256Hex(desired),
      bodySha256: yield* sha256Hex(
        `${Effect2.pipe(action === 'archive' ? previous!.body : record.body, EffectString.trim)}\n`,
      ),
      storageKind,
      state: action === 'archive' ? 'archived' : 'active',
    },
  } satisfies WorkflowOperation;
});
export const executeWorkflowOperation = Effect.fn('workflowMemory.executeOperation')(function* (
  config: RuntimeConfig,
  initial: WorkflowJournal,
  request: WorkflowRequest,
  precomputed?: WorkflowOperation,
) {
  const operationId = yield* validateWorkflowInput(() => portableKey(request.operationId, 'operationId'));
  const existing = initial.operations[operationId];
  if (request.action === 'recover' && !existing)
    return yield* workflowError(
      'operation-not-found',
      'No native operation was prepared for this identifier. Replay the exact saved request with the same operationId.',
    );
  const intentDigest = yield* sha256Hex(stableJson({...request, mutation: undefined}));
  if (existing && request.action !== 'recover' && existing.intentDigest !== intentDigest)
    return yield* workflowError('operation-intent-conflict', 'This operationId already belongs to different intent.');
  const reusable = !existing && precomputed && precomputed.intentDigest === intentDigest ? precomputed : undefined;
  const original = existing ?? reusable ?? (yield* prepareWorkflowOperation(config, initial, request));
  const prepared = {...initial, operations: {...initial.operations, [operationId]: original}};
  const store = yield* ResourceStore;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (
    original.status === 'verified' &&
    initial.artifacts[original.artifact.canonicalUri]?.revision !== original.artifact.revision
  )
    return yield* workflowError(
      'operation-superseded',
      'A later operation changed or retired this artifact. The earlier operation cannot recreate it.',
    );
  const observed = original.deferredCodeAnchor
    ? yield* readOptionalResource(config, original.artifact.canonicalUri)
    : undefined;
  const enriched = yield* reconcileWorkflowCitationEnrichment(config, initial.binding, original, observed);
  const operation = enriched ? {...enriched, status: 'verified' as const} : original;
  const artifact = operation.artifact;
  const isArchive = operation.request.action === 'archive';
  const artifacts = {...prepared.artifacts, [artifact.canonicalUri]: artifact};
  if (isArchive && operation.sourceUri) delete artifacts[operation.sourceUri];
  const needsReceipt = existing?.status !== 'verified' || enriched !== undefined;
  const receipt =
    needsReceipt || isArchive
      ? yield* prepareWorkflowState(config, prepared, {
          ...prepared,
          artifacts,
          operations: {...prepared.operations, [operationId]: {...operation, status: 'verified'}},
        })
      : undefined;
  // The original intent remains the crash-recovery authority until exact canonical readback succeeds.
  if (!existing) yield* writeJournalFile(config, prepared);
  const expectedFingerprint = operation.before === undefined ? undefined : yield* store.fingerprint(operation.before);
  const deferredMetadata = operation.deferredCodeAnchor
    ? parseMemoryDocument(artifact.canonicalUri, operation.desired)!.metadata
    : undefined;
  const deferred =
    !isArchive && operation.deferredCodeAnchor && !enriched && (deferredMetadata?.codeCitations?.length ?? 0) === 0
      ? yield* prepareDeferredCodeAnchorIntent(config, {
          memoryContent: operation.desired,
          memoryMetadata: deferredMetadata!,
          memoryUri: artifact.canonicalUri,
          request: operation.deferredCodeAnchor,
        })
      : undefined;
  const directOwned =
    !isArchive && operation.relations.length > 0
      ? yield* directOwnedRelationScope(
          {artifacts: prepared.artifacts, owned: ownedArtifacts(prepared)},
          EffectArray.map(operation.request.relations ?? [], relation => relation.uri),
          operation.request.evidenceRefs,
          readWorkflowSharedRoots(config, initial.binding),
        )
      : undefined;
  const directOwnedBypass =
    directOwned !== undefined &&
    EffectArray.every(operation.relations, target => {
      const owned = directOwned.artifacts[target.uri];
      return (
        directOwned.relationUris.has(target.uri) &&
        owned !== undefined &&
        owned.memoryId === target.memoryId &&
        sha256HexSync(target.content) === owned.revision
      );
    });
  let staged: Effect.Success<ReturnType<typeof persistPreparedDeferredCodeAnchorIntent>> | undefined;
  yield* withWorkflowEvidenceAdmission(
    config,
    initial.binding,
    operation.request.evidenceRefs ?? [],
    operation.relations,
    check =>
      withDeferredCodeAnchorMutationLocks(
        fs,
        config,
        [
          artifact.canonicalUri,
          operation.sourceUri,
          ...EffectArray.map(operation.relations, target => target.uri),
          ...EffectArray.flatMap(operation.request.evidenceRefs ?? [], ref => [
            ref.uri,
            memoryIdentityLockKey(ref.memoryId),
          ]),
          ...memoryIdentityWriteLockKeys(artifact.memoryId, operation.relations),
        ],
        Effect.gen(function* () {
          if (directOwnedBypass) {
            const proofs = yield* buildAuthorizedOwnedMemoryIdProofs(config, directOwned.scopes, directOwned.artifacts);
            if (
              !verifyDirectOwnedRelationArtifacts(
                proofs,
                directOwned.artifacts,
                EffectArray.map(operation.relations, target => target.uri),
              )
            )
              return yield* workflowError(
                'identity-conflict',
                'Owned relation targets changed before commit; refresh before mutating.',
              );
          }
          const current = yield* readOptionalResource(config, artifact.canonicalUri);
          if (
            original.deferredCodeAnchor &&
            current !== observed &&
            current !== operation.desired &&
            current !== operation.before
          )
            return yield* workflowError(
              'evidence-busy',
              'Deferred citation state changed during preparation; retry the same operation.',
            );
          if (enriched) {
            yield* trackPotentialWorkflowMutation(config, [enriched.artifact.canonicalUri]);
          }
          if (operation.status === 'verified' && current !== operation.desired)
            return yield* workflowError(
              'revision-conflict',
              'A verified operation no longer matches its stored artifact; replay cannot restore overwritten or removed state.',
            );
          if (
            current !== undefined &&
            current !== operation.desired &&
            current !== (isArchive ? undefined : operation.before)
          )
            return yield* workflowError(
              'revision-conflict',
              'The destination differs from both the pinned preimage and postimage.',
            );
          if (!isArchive && operation.status !== 'verified')
            yield* trackPotentialWorkflowMutation(config, [
              artifact.canonicalUri,
              ...(operation.sourceUri ? [operation.sourceUri] : []),
            ]);
          if (isArchive) {
            const source = yield* readOptionalResource(config, operation.sourceUri!);
            if ((yield* CurrentWorkflowPreserveArchiveSource) && source !== undefined)
              return yield* workflowError('revision-conflict', 'The specification is active. Preserve its original.');
            if (source !== operation.before && !(source === undefined && current === operation.desired))
              return yield* workflowError(
                'revision-conflict',
                'Archive source changed or disappeared without its verified archived copy.',
              );
            if (operation.status !== 'verified' || source !== undefined)
              yield* trackPotentialWorkflowMutation(config, [artifact.canonicalUri, operation.sourceUri!]);
            const mutations: ResourceStoreMutation[] = [];
            if (current === undefined)
              mutations.push({
                type: 'write',
                uri: artifact.canonicalUri,
                content: operation.desired,
                options: {mode: 'create'},
              });
            if (source !== undefined)
              mutations.push({type: 'remove', uri: operation.sourceUri!, options: {expectedFingerprint}});
            const verifyArchive = check.pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  if (
                    current !== undefined &&
                    (yield* readOptionalResource(config, artifact.canonicalUri)) !== operation.desired
                  )
                    return yield* workflowError(
                      'revision-conflict',
                      'The archived copy changed before source retirement.',
                    );
                  if (source === undefined && (yield* readOptionalResource(config, operation.sourceUri!)) !== undefined)
                    return yield* workflowError(
                      'revision-conflict',
                      'The retired source reappeared before recovery admission.',
                    );
                }),
              ),
            );
            if (mutations.length) yield* store.mutateChecked(workflowLocation(config), mutations, verifyArchive);
            else
              yield* withCanonicalMutationLock(
                fs,
                path,
                config.agentContextHome,
                config.account,
                resourceAccountMutationLockPolicy,
                verifyArchive,
              );
          } else if (current !== operation.desired) {
            if (deferred) staged = yield* persistPreparedDeferredCodeAnchorIntent(config, deferred);
            const admitted = yield* CurrentNativeJobSourceView;
            const promotion =
              (operation.request.role === 'authoring-root' && (yield* CurrentNativeJobReadyPromotion)) ||
              Effect2.pipe(operation.request.role ?? '', EffectString.startsWith('closeout-'));
            yield* store.writeChecked(
              workflowLocation(config),
              artifact.canonicalUri,
              operation.desired,
              {
                mode: operation.before === undefined ? 'create' : 'replace',
                ...(expectedFingerprint === undefined ? {} : {expectedFingerprint}),
              },
              // Git status is retained live validation and can scale with the checkout; it captures no source objects.
              (admitted && promotion ? assertNativeJobLiveSource(admitted) : Effect.void).pipe(Effect.andThen(check)),
            );
            if (staged) yield* discardOtherDeferredCodeAnchorIntents(config, artifact.canonicalUri, staged.intentId);
            else yield* discardDeferredCodeAnchorIntent(config, artifact.canonicalUri);
          } else {
            yield* withCanonicalMutationLock(
              fs,
              path,
              config.agentContextHome,
              config.account,
              resourceAccountMutationLockPolicy,
              check.pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    if ((yield* readOptionalResource(config, artifact.canonicalUri)) !== operation.desired)
                      return yield* workflowError(
                        'revision-conflict',
                        'The committed postimage changed before recovery admission.',
                      );
                  }),
                ),
              ),
            );
          }
          if (isArchive) yield* discardDeferredCodeAnchorIntent(config, operation.sourceUri!);
          if ((yield* store.read(workflowLocation(config), artifact.canonicalUri)) !== operation.desired)
            return yield* workflowError(
              'readback-conflict',
              'Artifact readback differs from the exact journaled document.',
            );
        }),
      ),
    {directOwnedBypass},
  );
  if (deferred) yield* schedulePreparedDeferredCodeAnchorIntent(config, deferred.intent);
  if (!needsReceipt) return {...(yield* readWorkflowArtifact(config, prepared, artifact.canonicalUri)), operationId};
  const updated = yield* persistPreparedWorkflowState(config, receipt!);
  yield* refreshWorkflowRecall(config, [artifact.canonicalUri, ...(operation.sourceUri ? [operation.sourceUri] : [])]);
  return {...(yield* readWorkflowArtifact(config, updated, artifact.canonicalUri)), operationId};
});

/** A standard-profile dev-cycle run cites only what it cites: a stale graph elsewhere does not refuse the write. */
const standardProfileBinding = (config: RuntimeConfig, workflowRunId: string) =>
  Effect2.pipe(workflowRunId, EffectString.startsWith('native-v1-'))
    ? readNativeWorkflowState(config, Effect2.pipe(workflowRunId, EffectString.slice('native-v1-'.length))).pipe(
        Effect.map(stored => stored !== undefined && nativeWorkflowPolicyOf(stored.state) === 'standard'),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(false);
