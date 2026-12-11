import {
  readReadyRecallSections,
  requireRecallRefinementRead,
  warmRecallRerankerWindow,
} from '@threadnote/recall/sections_read';
import {readLocalMemoryRecordsByUri} from '@threadnote/memory/local-path';
import {isReadCleanupUnconfirmed} from '@threadnote/platform/read_deadline';
import {optionalReadyRecallRead, withReadyRecallReadBoundary} from '../recall/ready_read_boundary.js';
import {deferRecallReadMaintenance} from '../recall/read_maintenance.js';
import {referencedContextSection, printRecallHygieneNudges} from './recall_followups.js';
import {SecureRandom} from 'effect/crypto';
import {parseThreadnotePack, canonicalPackRoot, packTargetForCurrentUser} from './pack.js';
import {pipe as EffectArrayPipe} from 'effect';
import {Array as EffectArray} from 'effect';
import {memoryCodeCitationContentSharingBlocker} from '@threadnote/memory/code/citation-policy';
import {assertImportedMemoryAssociation, validateImportedMemory} from './pack_validation.js';
import {normalizeReferenceUris} from '@threadnote/memory/references';
import {resolveMemoryProject} from './project_default.js';
import {Console, DateTime, Effect, FileSystem, Option, Path, Result, Schema} from 'effect';
import {
  expandWeakRecallQueryEffect,
  limitRecallRewritesForConfidence,
  mergeRecallRewritesForConfidence,
  recallHybridMinimumScore,
  recallRewriteLimitForConfidence,
  selectConfiguredRecallCandidatesEffect,
  shouldExpandRecall,
} from '../effect/ai/recall.js';
import {resolveEffectAiConfiguration} from '../effect/ai/consolidator.js';
import {enrichMemoryMetadataWithConfiguredLocalAi} from '../effect/ai/enrichment.js';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {writeFinalCliOutput} from '../effect/cli/output.js';
import {syncSharedReposBeforeAgentRead} from '../effect/share.js';
import {withSharedRepositoryLock} from '../effect/share/lock.js';
import {SystemInfo} from '@threadnote/platform/system';
import {ResourceStore, type ResourceStoreMutation} from '@threadnote/store/resource-store';
import {withAnonymousTelemetryPhase} from '../effect/telemetry.js';
import {
  recordReadyReadSessionHold,
  recordReadyReadSubPhases,
  withProductionPhaseTiming,
} from '../effect/production_log.js';
import {withCodeAnchorFinalizationAnonymousTelemetry} from '../telemetry/code_anchor_finalization.js';
import {recordRecallVectorRefreshAnonymousTelemetry} from '../telemetry/recall_vector_refresh.js';
import {parseResourceId, resourceIdIsManagedMemoryNamespace} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/workspace/manifest';
import {resolveRecallScope} from './recall_scope.js';
import {
  buildCompactPlan,
  type CompactableMemoryKind,
  DEFAULT_HANDOFF_NEXT_STEP,
  formatCompactPlan,
  handoffTopicForBranch,
  parseMemoryDocument,
  topicForRecord,
  type MemoryRecord,
} from '@threadnote/memory/hygiene';
import {applyCliCompactKeepUpdates} from './hygiene/apply.js';
import {
  assertMemoryDocumentSchemaWritable,
  formatMemoryDocument,
  type MemoryMetadata,
} from '@threadnote/memory/document';
import {captureMemoryCodeCitations, MemoryCodeCitationCaptureError} from '@threadnote/context/citation/capture';
import {logKeywordReplaceReceipt, resolveReplaceKeywordPlan, shouldEnrichForKeywordPlan} from './keywords.js';
import {deferredCodeAnchorStoredMessage} from './code/citation_messages.js';
import {
  discardDeferredCodeAnchorIntent,
  discardDeferredCodeAnchorIntentsWithin,
  discardOtherDeferredCodeAnchorIntents,
  stageDeferredCodeAnchorIntent,
  type DeferredCodeAnchorWriteRequest,
  withDeferredCodeAnchorMutationLocks,
} from './deferred/code_anchor.js';
import {finalizeDeferredCodeAnchorsWithDerivedIndexes} from './deferred/code_anchor_finalization.js';
import {
  assertCurrentReplacementRawContent,
  assertCurrentReplacementWritable,
  assertPersonalMemoryDestinationWritable,
} from './destination_guard.js';
import {MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {
  memoryCodeCitationSharingBlocker,
  memoryCodeCitationSharingBlockerMessage,
} from '@threadnote/memory/code/citation-policy';
import {
  memoryIdentityWriteLockKeys,
  parseMemoryRelationOption,
  resolveAuthoredMemoryRelations,
  verifyAuthoredMemoryRelationTargetIdentities,
} from './relations.js';
import {
  discardMemoryRelocation,
  isMemoryRelocationUri,
  readMemoryWithRelocations,
  recordMemoryRelocation,
} from '@threadnote/memory/relocation';
import {memoryReadRecoveryForError, memoryReadRecoveryText} from '@threadnote/memory/read/recovery';
import {resolveLocalMemoryReplacementTarget, resolveStoreMemoryReplacementOptions} from './replacement_target.js';
import type {StoreMemoryOptions} from './store_contract.js';
import {consolidationRevision} from '@threadnote/memory/consolidation';
import {topicMaintenanceReplacementError} from '@threadnote/memory/topic-maintenance';
import {runArchive} from './archive.js';
export {runArchive} from './archive.js';
import {
  attemptSync,
  ensureMemoryDirectory,
  localUserMemoriesRoot,
  memoryDirectoryUri,
  MemoryOperationError,
  NATIVE_RESOURCE_BACKEND,
  normalizeOptionalMetadata,
  readTextIfExists,
  removeResourceWithRetry,
  resourceExists,
  resourceStoreLocation,
} from './migrations.js';
import {
  buildRecallIndexSelectionCandidates,
  buildRecallSelectionCandidates,
  createRecallRerankerCache,
  prepareRecallSemanticPreflight,
  warmRecallReranker,
  loadRecallExpansionVocabulary,
  recallSelectionQueries,
  recallSelectionAnchorIds,
  selectedRecallCandidateUris,
} from '@threadnote/recall/runtime';
import {
  emptyRecallSemanticScoresResult,
  loadRecallSemanticScoresResult,
  type RecallSemanticScoresResult,
} from '@threadnote/recall/semantic_scores';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import {resolveMemoryIdentityAliases, verifyResolvedMemoryIdentity} from '@threadnote/recall/memory/identity';
import {
  recallReadPhaseClassification,
  recallReadPhaseOutcome,
  mergeRecallOperationalWarnings,
  renderRecallOperationalWarning,
  type RecallOperationalWarning,
} from '@threadnote/recall/warning';
import {recallOrderingVersion, type RecallConfidence, type RecallRankerVersion} from '@threadnote/recall/rank';
import {parseRecallCliInput, projectRecallCliResponse} from '../recall/cli_response.js';
import type {RecallMemoryConnectionsResult} from '@threadnote/recall/memory/connections';
import type {
  CompactOptions,
  FinalizeCodeRefsOptions,
  ForgetOptions,
  HandoffOptions,
  ListOptions,
  PackOptions,
  ReadOptions,
  RecallOptions,
  RememberOptions,
} from '../types.js';
import type {MemoryKind} from '@threadnote/memory/types';
import type {ResolvedWorkset, RuntimeConfig} from '@threadnote/workspace/config';
export {parseCompactKind, parseMemoryStatus} from './parse.js';
import {
  assertResourceUri,
  getInputText,
  gitValue,
  parsePositiveInteger,
  recallQueryRequestsBranchContext,
  resolveRepoName,
  resolveWorkspaceComponentContext,
  resolveWorkspaceBranch,
  safeTimestamp,
  sha256,
  trimTrailingSlash,
} from '../utils.js';
import {
  InvalidRecallScoreThreshold,
  recallScoreThresholdPolicy,
  validatedRecallScoreThreshold,
} from '@threadnote/recall/threshold';
import {errorMessage} from '@threadnote/platform/errors';
import {
  exactMemoryScopeUris,
  exactRecallScopeIntents,
  exactRecallTerms,
  type RecallHit,
} from '@threadnote/recall/results';
import {expandPath, getInvocationCwd} from '@threadnote/platform/paths';
import {
  applyScrubber,
  assertSharedWorktreeFileReady,
  ensureSharedDirectoryChain,
  isInSharedNamespace,
  publishShareGitChange,
  resolveTeam,
  sharedMemoryUriParts,
  sharedTeamNameForUri,
  stripPersonalProvenanceForSharedPublication,
  resourceUriToWorktreeRelative,
  writeMemoryFileChecked,
  writeSharedWorktreeFile,
} from '../share/index.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export {
  hasLegacyLifecycleHandoffCandidates,
  hasProjectNameMigrationCandidates,
  runMigrateLifecycle,
  runMigrateMemories,
  runMigrateProjectNames,
} from './migrations.js';

export {runEnrichMemories} from './enrichment.js';

/** Stable ranked recall data for product surfaces that should not parse CLI rendering. */
export interface RecallResult {
  readonly confidence?: RecallConfidence;
  readonly memoryConnections?: RecallMemoryConnectionsResult;
  readonly project?: string;
  readonly queryExpansions: readonly string[];
  readonly ranked: readonly RecallHit[];
  readonly rankerVersion?: RecallRankerVersion;
  readonly totalRanked: number;
  readonly warnings: readonly RecallOperationalWarning[];
}

export function parseMemoryKind(value: string): MemoryKind {
  if (isMemoryKind(value)) return value;
  throw MemoryOperationError.make({
    message: `Unsupported memory kind "${value}". Expected durable, handoff, incident, preference, or smoke.`,
  });
}

const requireValue = <A>(value: A | undefined, message: string): Effect.Effect<A, Error> =>
  value === undefined ? Effect.fail(MemoryOperationError.make({message: message})) : Effect.succeed(value);

/** CLI entry: the invocation directory is the caller workspace unless --caller-cwd names another one. */
export const runRememberFromCli = (config: RuntimeConfig, options: RememberOptions) =>
  Effect.flatMap(getInvocationCwd(), cwd => runRemember(config, {...options, callerCwd: options.callerCwd ?? cwd}));

export const runRemember = Effect.fn('runRemember')(function* (config: RuntimeConfig, options: RememberOptions) {
  const text = yield* getInputText(options.text, options.stdin === true);
  if (!Effect2.pipe(text, EffectString.trim)) {
    return yield* MemoryOperationError.make({
      message: 'Provide memory text as an argument, or with --text or --stdin.',
    });
  }
  const timestamp = DateTime.formatIso(yield* DateTime.now);
  const memoryStatus = options.status ?? 'active';
  if (options.deferCodeRefs === true && memoryStatus !== 'active') {
    return yield* MemoryOperationError.make({
      message: '--defer-code-refs can be used only when storing an active memory.',
    });
  }
  const replacement = options.replace
    ? yield* resolveLocalMemoryReplacementTarget(config, options.replace, {prepare: true})
    : undefined;
  const {canonicalUri: replaceUri, record: replaced} = replacement ?? {};
  if (replaced) yield* attemptSync(() => assertMemoryDocumentSchemaWritable(replaced.content));
  const callerCwd = options.callerCwd ?? (yield* getInvocationCwd());
  const sharedTarget = replaceUri !== undefined && isInSharedNamespace(config, replaceUri);
  const keywordPlan = yield* attemptSync(() => resolveReplaceKeywordPlan(options, replaced, sharedTarget));
  const citationCapture = yield* captureMemoryCodeCitationsForWrite(config, {
    callerCwd,
    project: options.project,
    defer: yield* attemptSync(() =>
      resolveCliCodeCitationDeferPolicy(options, !sharedTarget && memoryStatus === 'active'),
    ),
    refs: options.codeRefs,
  });
  if (citationCapture.deferred && sharedTarget) {
    return yield* MemoryOperationError.make({
      message: 'Deferred code anchors are private-local and cannot replace shared memory.',
    });
  }
  const codeCitations = citationCapture.citations;
  const citationSourceCommit = commonMemoryCodeCitationCommit(codeCitations);
  const workspaceComponent = yield* resolveWorkspaceComponentContext({cwd: callerCwd, includeProcessCwd: false});
  const crypto = yield* SecureRandom.SecureRandom;
  const memoryId =
    replacement?.memoryId ?? `tn_${Effect2.pipe(yield* crypto.uuidV4(), EffectString.replaceAll('-', ''))}`;
  const sharedTeam = replaceUri ? sharedTeamNameForUri(config, replaceUri) : undefined;
  const relationScope = sharedTeam
    ? `threadnote://user/${uriSegment(config.user)}/memories/shared/${uriSegment(sharedTeam)}`
    : `threadnote://user/${uriSegment(config.user)}/memories`;
  const relationInputs = yield* attemptSync(() => EffectArray.map(options.relations ?? [], parseMemoryRelationOption));
  const authoredRelations = yield* resolveAuthoredMemoryRelations(config, relationInputs, {
    allowedUriScopes: [relationScope],
    sourceMemoryId: memoryId,
    sourceUri: replaceUri,
  });
  // Projection computes source_hash from canonical content. Keeping the
  // high-entropy digest out of Threadnote's indexed memory preserves semantic
  // retrieval quality while the stable identity and lifecycle fields remain
  // part of the authoritative record.
  const baseMetadata: MemoryMetadata = {
    createdAt: replaced?.metadata.createdAt ?? replaced?.metadata.timestamp ?? timestamp,
    ...(codeCitations.length === 0 ? {} : {codeCitations}),
    kind: options.kind ?? 'durable',
    ...('keywords' in keywordPlan ? {keywords: keywordPlan.keywords} : {}),
    memoryId,
    project: yield* resolveMemoryProject(options),
    relations: authoredRelations.relations,
    schemaVersion: MEMORY_SCHEMA_VERSION,
    sourceAgentClient: options.sourceAgentClient ?? 'codex',
    ...(citationSourceCommit === undefined ? {} : {sourceCommit: citationSourceCommit, sourceObservedAt: timestamp}),
    status: memoryStatus,
    timestamp,
    topic: normalizeOptionalMetadata(options.topic),
    updatedAt: timestamp,
    visibility: replaceUri && isInSharedNamespace(config, replaceUri) ? 'shared' : 'personal',
    // Replacement updates preserve the memory's established engineering
    // scope. The caller's cwd is context for a new memory, not authorization
    // to silently migrate an existing repo-wide/package-local contract.
    workspaceScope: replaced ? replaced.metadata.workspaceScope : workspaceComponent?.scope,
  };
  const metadata =
    options.dryRun === true || sharedTarget || !shouldEnrichForKeywordPlan(keywordPlan)
      ? baseMetadata
      : yield* enrichMemoryMetadataWithConfiguredLocalAi(
          config,
          baseMetadata,
          Effect2.pipe(text, EffectString.trim),
        ).pipe(
          Effect.catch(error =>
            Console.log(
              `Local AI memory enrichment skipped: ${error instanceof Error ? error.message : String(error)}`,
            ).pipe(Effect.as(baseMetadata)),
          ),
        );
  const memoryUri = yield* storeMemory(config, {
    bodyText: Effect2.pipe(text, EffectString.trim),
    deferredCodeAnchor: citationCapture.deferred,
    dryRun: options.dryRun === true,
    expectedReplaceContent: replaced?.content,
    expectedReplaceMemoryId: replacement?.memoryId,
    expectedSourceContent: authoredRelations.targets,
    metadata,
    replaceUri,
    title: 'MEMORY',
  });
  if (citationCapture.deferred && options.dryRun !== true) {
    yield* Console.log(deferredCodeAnchorStoredMessage(memoryUri, citationCapture.deferred));
  }
  if (replaced?.metadata.codeCitations?.length && codeCitations.length === 0 && !citationCapture.deferred) {
    yield* Console.log(
      `Cleared ${replaced.metadata.codeCitations.length} prior code citation(s); pass --code-ref to recapture them.`,
    );
  }
  if (
    options.dryRun !== true &&
    replaced?.metadata.relations?.length &&
    (authoredRelations.relations?.length ?? 0) === 0
  ) {
    yield* Console.log(
      `Cleared ${replaced.metadata.relations.length} prior memory relation(s); pass --relation to author the replacement edges.`,
    );
  }
  yield* logKeywordReplaceReceipt(keywordPlan, replaced?.metadata.keywords, {dryRun: options.dryRun});
});

function commonMemoryCodeCitationCommit(citations: readonly {readonly sourceCommit: string}[]): string | undefined {
  const commits = new Set(EffectArray.map(citations, citation => citation.sourceCommit));
  return commits.size === 1 ? citations[0]?.sourceCommit : undefined;
}

const captureMemoryCodeCitationsForWrite = Effect.fn('memory.captureCodeCitationsForWrite')(function* (
  config: RuntimeConfig,
  input: {
    readonly callerCwd: string;
    readonly project?: string;
    readonly defer: boolean;
    readonly refs?: readonly string[];
  },
) {
  if (input.defer && (input.refs?.length ?? 0) === 0) {
    return yield* MemoryOperationError.make({message: '--defer-code-refs requires at least one --code-ref.'});
  }
  const captured = yield* captureMemoryCodeCitations(config, {
    callerCwd: input.callerCwd,
    project: input.project,
    refs: input.refs,
    writerWaitTimeoutMilliseconds: 0,
  }).pipe(Effect.result);
  if (Result.isSuccess(captured)) {
    return {citations: captured.success, deferred: undefined};
  }
  if (
    input.defer &&
    Schema.is(MemoryCodeCitationCaptureError)(captured.failure) &&
    captured.failure.recovery !== undefined
  ) {
    return {
      citations: [] as const,
      deferred: {
        callerCwd: input.callerCwd,
        codeRefs: input.refs ?? [],
        ...(input.project === undefined ? {} : {project: input.project}),
        recovery: captured.failure.recovery,
      } satisfies DeferredCodeAnchorWriteRequest,
    };
  }
  return yield* captured.failure;
});

function resolveCliCodeCitationDeferPolicy(
  options: Pick<RememberOptions | HandoffOptions, 'codeRefs' | 'deferCodeRefs' | 'requireCurrentCodeRefs'>,
  privateTarget: boolean,
): boolean {
  if (options.deferCodeRefs === true && options.requireCurrentCodeRefs === true) {
    throw MemoryOperationError.make({message: 'Choose only one of --defer-code-refs or --require-current-code-refs.'});
  }
  if (options.deferCodeRefs === true) return true;
  return options.requireCurrentCodeRefs !== true && privateTarget && (options.codeRefs?.length ?? 0) > 0;
}

const runRecallProgram = Effect.fn('runRecall')(function* (config: RuntimeConfig, options: RecallOptions) {
  const {memoryConnections, query} = yield* attemptSync(() => parseRecallCliInput(options));
  const navigationOnly = query.length === 0;
  const includeWorkspaceComponent = !navigationOnly && options.inferScope !== false && !options.uri && !options.workset;
  const workspaceOptions = options.callerCwd
    ? {cwd: options.callerCwd, includeProcessCwd: false}
    : {includeProcessCwd: true};
  const workspaceComponent = includeWorkspaceComponent
    ? yield* resolveWorkspaceComponentContext(workspaceOptions)
    : undefined;
  const workspaceBranch =
    includeWorkspaceComponent && recallQueryRequestsBranchContext(query)
      ? yield* resolveWorkspaceBranch(workspaceOptions)
      : undefined;
  const dryRun = options.dryRun === true;
  const explicitUri = options.uri ? parseResourceId(options.uri).canonicalUri : undefined;
  const scope = yield* resolveRecallScope(config, {
    callerCwd: options.callerCwd ?? (yield* getInvocationCwd()),
    inferScope: options.inferScope,
    pinnedUri: explicitUri,
    project: options.project,
    query,
    workset: options.workset,
  });
  const project = scope.preferredManifestProject;
  const recallProjectName = scope.preferredProject;
  const inferredUri =
    explicitUri ??
    (navigationOnly || options.inferScope === false ? undefined : inferredRecallSkillUri(query, recallProjectName));
  yield* Console.log(`Project boundary: ${JSON.stringify(scope.provenance)}`);
  const nodeLimit = options.nodeLimit
    ? yield* attemptSync(() => parsePositiveInteger(options.nodeLimit!, 'node limit'))
    : undefined;
  const explicitThreshold = options.threshold;
  const thresholdPolicy =
    explicitThreshold === undefined
      ? yield* recallScoreThresholdPolicy()
      : {
          source: 'call' as const,
          value: yield* Effect.try({
            try: () => validatedRecallScoreThreshold(explicitThreshold, '--threshold'),
            catch: error =>
              Schema.is(InvalidRecallScoreThreshold)(error)
                ? error
                : InvalidRecallScoreThreshold.make({
                    message: '--threshold must be a number from 0 to 1.',
                    cause: error,
                  }),
          }),
        };
  const recallThreshold = thresholdPolicy.value;
  const thresholdConfigured = thresholdPolicy.source !== 'default';
  // Scope selection feeds the native postings/vector indexes directly; no
  // background process or HTTP service is queried.
  if (inferredUri) {
    yield* Console.log(`Recall scope: ${inferredUri}`);
  }
  const includeArchived = options.includeArchived === true;
  if (dryRun) {
    yield* Console.log(
      navigationOnly
        ? `Would expand ${memoryConnections?.memoryRefs.length ?? 0} explicit memory premise(s) by one hop.`
        : `Would search native recall index for ${JSON.stringify(query)}${inferredUri ? ` under ${inferredUri}` : ''}.`,
    );
  }
  const scopedRecallUris = new Set(EffectArray.filter([inferredUri], (uri): uri is string => uri !== undefined));
  if (options.project && project) {
    const projectMemoryUri = `threadnote://user/${uriSegment(config.user)}/memories/durable/projects/${uriSegment(project.name)}`;
    if (!scopedRecallUris.has(projectMemoryUri)) {
      scopedRecallUris.add(projectMemoryUri);
    }
  }
  for (const scope of projectMemoryScopeUris(config, recallProjectName, includeArchived)) {
    if (!scopedRecallUris.has(scope)) {
      scopedRecallUris.add(scope);
    }
  }
  const seededUri = project ? trimTrailingSlash(project.uri) : undefined;
  if (
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native optional-chain guard narrows `seededUri` for insertion.
    seededUri?.startsWith('threadnote://') &&
    seededUri !== inferredUri &&
    !options.uri &&
    options.inferScope !== false
  ) {
    scopedRecallUris.add(seededUri);
  }

  const workset = scope.workset;
  if (workset && workset.projects.length > 0) {
    yield* Console.log(
      `Workset scope: ${workset.name} (${EffectArray.join(
        EffectArray.map(workset.projects, member => member.name),
        ', ',
      )})`,
    );
    const alreadyScoped = new Set(
      EffectArray.filter([inferredUri, seededUri, ...scopedRecallUris], (uri): uri is string => uri !== undefined),
    );
    const worksetScopes = EffectArrayPipe(worksetScopeUris(config, workset), __effectArrayValues =>
      EffectArray.filter(
        __effectArrayValues,
        (uri, __effectArrayIndex3) => __effectArrayIndex3 in __effectArrayValues && !alreadyScoped.has(uri),
      ),
    ).slice(0, MAX_WORKSET_PASSES);
    for (const scope of worksetScopes) {
      scopedRecallUris.add(scope);
    }
  }
  if (dryRun) {
    for (const scope of scopedRecallUris) {
      yield* Console.log(`Would search native recall index --uri ${scope}`);
    }
  }

  const eligibility = scope.eligibility;

  const exactRead =
    dryRun || navigationOnly
      ? undefined
      : {
          terms: exactRecallTerms(query),
          uriScopes: explicitUri ? [explicitUri] : exactMemoryScopes(config, includeArchived, query),
          limitPerTerm: 25,
        };
  let operationalWarnings: readonly RecallOperationalWarning[] = [];
  let hybridMinimumScore = recallHybridMinimumScore(Number(recallThreshold));
  const expansionQueries: string[] = [];
  const recallLimit = nodeLimit ?? 12;
  let semanticResult = Option.some(emptyRecallSemanticScoresResult());
  const surfacedSemanticWarnings = new Set<string>();
  const surfacedOperationalWarningCodes = new Set<RecallOperationalWarning['code']>();
  const surfaceOperationalWarnings = (warnings: readonly RecallOperationalWarning[]) =>
    Effect.forEach(
      EffectArray.filter(
        warnings,
        (warning, __effectArrayIndex2) =>
          __effectArrayIndex2 in warnings && !surfacedOperationalWarningCodes.has(warning.code),
      ),
      warning =>
        Effect.sync(() => surfacedOperationalWarningCodes.add(warning.code)).pipe(
          Effect.andThen(Console.warn(renderRecallOperationalWarning(warning))),
        ),
      {discard: true},
    );
  const surfaceSemanticWarning = (result: RecallSemanticScoresResult) =>
    Option.match(result.warning, {
      onNone: () => Effect.void,
      onSome: warning =>
        surfacedSemanticWarnings.has(warning)
          ? Effect.void
          : Effect.sync(() => surfacedSemanticWarnings.add(warning)).pipe(Effect.andThen(Console.warn(warning))),
    });
  if (Option.isSome(semanticResult)) yield* surfaceSemanticWarning(semanticResult.value);
  const rerankerCache = createRecallRerankerCache();
  const semanticPreflightModel = dryRun || navigationOnly ? undefined : yield* prepareRecallSemanticPreflight(config);
  // Rejected admission performs no optional work, so its completed lexical proof can stand.
  let refinementStarted = false;
  const prepareSections = (candidateUris?: readonly string[], closingRead = false) =>
    withAnonymousTelemetryPhase(
      'recall.lexical-ranking',
      withProductionPhaseTiming(
        'recall.lexical-ranking',
        Effect.gen(function* () {
          const prepared = yield* readReadyRecallSections(config, {
            ...(closingRead || refinementStarted || semanticPreflightModel === undefined
              ? {}
              : {semanticPreflightModel}),
            allowExactRescue: !thresholdConfigured,
            allowSemanticRescue: !thresholdConfigured,
            allowedUriScopes: explicitUri ? [explicitUri] : undefined,
            candidateUris,
            closingCandidateUris: closingRead ? candidateUris : undefined,
            exact: closingRead ? undefined : exactRead,
            eligibility,
            feedbackQuery: query,
            includeInactive: includeArchived,
            limit: recallLimit,
            memoryRefs: memoryConnections?.memoryRefs,
            minimumScore: hybridMinimumScore,
            preferredUriScopes: explicitUri ? undefined : [...scopedRecallUris],
            project: recallProjectName,
            query,
            queryVariants: expansionQueries,
            relationTypes: memoryConnections?.relationTypes,
            rerankerCache,
            seedUris: EffectArray.filter([inferredUri, seededUri], (uri): uri is string => uri !== undefined),
            semanticResult,
            workspaceBranch,
            workspaceScope: workspaceComponent?.scope,
          });
          yield* recordReadyReadSubPhases(prepared.readTiming);
          semanticResult = Option.some(prepared.semanticResult);
          operationalWarnings = mergeRecallOperationalWarnings(operationalWarnings, prepared.operationalWarnings);
          yield* surfaceOperationalWarnings(prepared.operationalWarnings);
          yield* surfaceSemanticWarning(prepared.semanticResult);
          return prepared;
        }),
        prepared => recallReadPhaseClassification(prepared.operationalWarnings),
      ),
      prepared => recallReadPhaseOutcome(prepared.operationalWarnings),
    );
  const refineSections = (candidateUris?: readonly string[]) =>
    prepareSections(candidateUris).pipe(Effect.flatMap(requireRecallRefinementRead));
  let recallSections = yield* prepareSections();
  // Finish and retain the useful lexical baseline before querying optional models.
  const baselineSections = recallSections;
  let observedReadState: RecallSemanticScoresResult['readState'];
  const refined = yield* optionalReadyRecallRead(
    Effect.gen(function* () {
      if (navigationOnly) return recallSections;
      refinementStarted = true;
      const effectAi =
        dryRun || navigationOnly
          ? undefined
          : yield* resolveEffectAiConfiguration(config, (yield* SystemInfo).environment());
      semanticResult =
        dryRun || navigationOnly
          ? Option.some(emptyRecallSemanticScoresResult())
          : Option.some(
              yield* withAnonymousTelemetryPhase(
                'recall.semantic-retrieval',
                withProductionPhaseTiming(
                  'recall.semantic-retrieval',
                  loadRecallSemanticScoresResult(
                    config,
                    query,
                    recallLimit,
                    eligibility,
                    explicitUri ? [explicitUri] : undefined,
                    baselineSections.semanticPreflight,
                  ),
                  result =>
                    Option.isSome(result.warning)
                      ? 'failure'
                      : Option.isSome(result.scores)
                        ? 'success'
                        : 'unavailable',
                ),
                result =>
                  Option.isSome(result.warning) ? 'failure' : Option.isSome(result.scores) ? 'success' : 'unavailable',
              ),
            );
      observedReadState = Option.getOrUndefined(semanticResult)?.readState;
      yield* warmRecallReranker(config.agentContextHome, query, baselineSections.expansionCandidates, rerankerCache);
      if (
        (Option.isSome(semanticResult) && Option.isSome(semanticResult.value.scores)) ||
        rerankerCache.scores.size > 0
      ) {
        recallSections = yield* refineSections();
        // Semantic-only hits enter with refinement; score them once before they compete for the window.
        const scoredCandidates = rerankerCache.scores.size;
        yield* warmRecallReranker(config.agentContextHome, query, recallSections.expansionCandidates, rerankerCache);
        if (rerankerCache.scores.size > scoredCandidates) recallSections = yield* refineSections();
      }
      const shouldAttemptAiExpansion = !dryRun && !navigationOnly && shouldExpandRecall(recallSections.confidence);
      const indexSelectionCandidates = shouldAttemptAiExpansion
        ? buildRecallIndexSelectionCandidates(recallSections.expansionCandidates, recallProjectName, 24, eligibility)
        : [];
      const indexSelectionIds =
        indexSelectionCandidates.length > 0
          ? yield* withAnonymousTelemetryPhase(
              'model.inference',
              selectConfiguredRecallCandidatesEffect({candidates: indexSelectionCandidates, query}, config, effectAi),
            )
          : undefined;
      const groundedExpansionQueries =
        indexSelectionIds && indexSelectionIds.length > 0
          ? limitRecallRewritesForConfidence(
              recallSections.confidence,
              recallSelectionQueries(
                indexSelectionCandidates,
                recallSections.expansionCandidates,
                indexSelectionIds,
                query,
                2,
              ),
            )
          : [];
      const needsFallbackExpansion =
        shouldAttemptAiExpansion &&
        groundedExpansionQueries.length < recallRewriteLimitForConfidence(recallSections.confidence);
      const expansionVocabulary =
        needsFallbackExpansion && shouldExpandRecall(recallSections.confidence)
          ? yield* loadRecallExpansionVocabulary(config, {
              allowedUriScopes: explicitUri ? [explicitUri] : undefined,
              eligibility,
              includeInactive: includeArchived,
              project: recallProjectName,
              rankedCandidates: recallSections.expansionCandidates,
            }).pipe(
              Effect.catchIf(
                error => !isReadCleanupUnconfirmed(error),
                () => Effect.succeed([]),
              ),
            )
          : [];
      const fallbackExpansionQueries =
        dryRun || !needsFallbackExpansion
          ? []
          : yield* withAnonymousTelemetryPhase(
              'model.inference',
              expandWeakRecallQueryEffect(
                {
                  confidence: recallSections.confidence,
                  project: recallProjectName,
                  query,
                  vocabulary: expansionVocabulary,
                },
                config,
                effectAi,
              ),
            );
      const proposedExpansionQueries = mergeRecallRewritesForConfidence(
        recallSections.confidence,
        groundedExpansionQueries,
        fallbackExpansionQueries,
      );
      for (const expansionQuery of proposedExpansionQueries) {
        expansionQueries.push(expansionQuery);
        hybridMinimumScore = recallHybridMinimumScore(Number(recallThreshold));
        recallSections = yield* refineSections();
      }
      if (expansionQueries.length > 0) {
        yield* Console.log(`Recall query expansion: evaluated ${expansionQueries.length} model rewrite(s).`);
        const selectionCandidates = buildRecallSelectionCandidates(
          recallSections.ranked,
          recallSections.expansionCandidates,
          Math.max(nodeLimit ?? 12, 12) * 2,
        );
        const selectedIds = yield* withAnonymousTelemetryPhase(
          'model.inference',
          selectConfiguredRecallCandidatesEffect({candidates: selectionCandidates, query}, config, effectAi),
        );
        if (selectedIds !== undefined) {
          const selectedUris = selectedRecallCandidateUris(
            selectionCandidates,
            selectedIds,
            recallSelectionAnchorIds(selectionCandidates, recallSections.ranked),
          );
          recallSections = yield* refineSections(selectedUris);
          yield* Console.log(
            `Recall local AI post-filter: kept ${selectedUris.length} of ${selectionCandidates.length} candidate(s).`,
          );
        }
      }
      return recallSections;
    }),
  );
  if (refinementStarted) {
    const selectedSections = Option.getOrElse(refined, () => baselineSections);
    if (Option.isNone(refined)) {
      semanticResult = Option.some(emptyRecallSemanticScoresResult());
      hybridMinimumScore = recallHybridMinimumScore(Number(recallThreshold));
      expansionQueries.length = 0;
      rerankerCache.scores.clear();
    } else {
      // A warm-up that does not finish leaves fewer cached scores for closing; the refined window stands.
      yield* optionalReadyRecallRead(
        warmRecallRerankerWindow(config, query, refined.value, recallLimit, rerankerCache),
      );
    }
    recallSections = yield* prepareSections(
      EffectArray.map(selectedSections.ranked.slice(0, recallLimit), hit => hit.uri),
      true,
    );
    if (recallReadPhaseOutcome(recallSections.operationalWarnings) !== 'success')
      recallSections = {
        ...recallSections,
        confidence: undefined,
        ranked: [],
        expansionCandidates: [],
        semanticSection: undefined,
        exactTail: undefined,
        memoryConnections: undefined,
      };
  }
  yield* recordRecallVectorRefreshAnonymousTelemetry(config.agentContextHome, observedReadState);
  const cliProjection = projectRecallCliResponse(recallSections, navigationOnly);
  for (const section of cliProjection.sections) {
    yield* Console.log(`\n${section}`);
  }
  const referencedSection = Option.getOrUndefined(
    yield* optionalReadyRecallRead(
      referencedContextSection(config.user, cliProjection.rankedContext, uris => readMemoryRecordsByUri(config, uris)),
    ),
  );
  if (referencedSection) {
    yield* Console.log(`\n${referencedSection}`);
  }
  yield* optionalReadyRecallRead(
    printRecallHygieneNudges(config.user, cliProjection.rankedContext, uris => readMemoryRecordsByUri(config, uris)),
  );
  const result: RecallResult = {
    ...(cliProjection.confidence === undefined ? {} : {confidence: cliProjection.confidence}),
    ...(recallSections.memoryConnections ? {memoryConnections: recallSections.memoryConnections} : {}),
    ...(recallProjectName === undefined ? {} : {project: recallProjectName}),
    queryExpansions: expansionQueries,
    ranked: recallSections.ranked.slice(0, recallLimit),
    rankerVersion: recallOrderingVersion(recallSections.ranked[0]),
    totalRanked: recallSections.ranked.length,
    warnings: operationalWarnings,
  };
  return result;
});

/** Foreground recall waits for its caller while every owned read proves currentness. */
export const runRecall = (config: RuntimeConfig, options: RecallOptions) =>
  Effect.gen(function* () {
    if (options.dryRun !== true) {
      const deferred = yield* deferRecallReadMaintenance(config, {kind: 'synchronize', sources: true});
      if (deferred !== 'current')
        yield* Console.warn(
          deferred === 'queued'
            ? 'Automatic synchronization is queued in the background; recall uses ready local data.'
            : 'Automatic synchronization enqueue was not confirmed; recall uses ready local data.',
        );
    }
    return yield* withReadyRecallReadBoundary(runRecallProgram(config, options), {
      boundProgram: true,
      callerCancellation: true,
      session: {onSessionHold: recordReadyReadSessionHold},
    });
  });

export function stripAdvancedSearchFlags(args: readonly string[]): readonly string[] {
  const stripped: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--threshold' || args[index] === '--level') {
      index += 1;
      continue;
    }
    stripped.push(args[index]);
  }
  return stripped;
}

const runReadProgram = Effect.fn('runRead')(function* (config: RuntimeConfig, uri: string, options: ReadOptions) {
  yield* attemptSync(() => assertResourceUri(uri));
  if (options.dryRun === true) {
    yield* Console.log(`Would read native resource: ${uri}`);
    return;
  }
  const store = yield* ResourceStore;
  const [identity] = yield* resolveMemoryIdentityAliases(
    config,
    [uri],
    [`threadnote://user/${uriSegment(config.user)}/memories`],
  );
  const canonicalUri = identity.canonicalUri;
  if (isMemoryRelocationUri(config, canonicalUri)) {
    const resolved = yield* readMemoryWithRelocations(config, canonicalUri).pipe(
      Effect.tapError(error => {
        const recovery = memoryReadRecoveryForError(config, error);
        return recovery === undefined ? Effect.void : Console.error(memoryReadRecoveryText(recovery));
      }),
    );
    yield* verifyResolvedMemoryIdentity(identity, resolved.canonicalUri, resolved.content);
    if (identity.requestedUri !== resolved.canonicalUri) {
      yield* Console.error(`Resolved memory: ${identity.requestedUri} -> ${resolved.canonicalUri}`);
    }
    yield* writeFinalCliOutput(resolved.content);
    return;
  }
  const content = yield* store.read(resourceStoreLocation(config), canonicalUri);
  yield* verifyResolvedMemoryIdentity(identity, canonicalUri, content);
  yield* writeFinalCliOutput(content);
});

export const runRead = (config: RuntimeConfig, uri: string, options: ReadOptions) =>
  Effect.gen(function* () {
    if (options.dryRun !== true) yield* deferRecallReadMaintenance(config, {kind: 'synchronize', sources: true});
    return yield* withReadyRecallReadBoundary(runReadProgram(config, uri, options), {boundProgram: true});
  });

const syncSharedReposAndLog = Effect.fn('memory.syncSharedReposAndLog')(function* (config: RuntimeConfig) {
  const syncResult = yield* syncSharedReposBeforeAgentRead(config).pipe(
    Effect.catch(error =>
      Effect.succeed({
        syncedTeams: [] as readonly string[],
        warnings: [error instanceof Error ? error.message : String(error)] as readonly string[],
      }),
    ),
  );
  if (syncResult.syncedTeams.length > 0) {
    yield* Console.error(`Auto-synced shared memories: ${EffectArray.join(syncResult.syncedTeams, ', ')}`);
  }
  for (const warning of syncResult.warnings) {
    yield* Console.error(`Auto-sync warning: ${warning}`);
  }
  return syncResult;
});

function formatSharedCompactAudit(audit: {
  readonly syncedTeams: readonly string[];
  readonly warnings: readonly string[];
}): string {
  return EffectArray.join(
    [
      'Shared audit source:',
      '- bounded auto-sync attempted before scanning local canonical mirrors',
      audit.syncedTeams.length > 0
        ? `- refreshed teams: ${EffectArray.join(audit.syncedTeams, ', ')}`
        : '- refreshed teams: none',
      '- freshness note: repository contention may defer refresh; hygiene actions never mutate shared memories',
      ...EffectArray.map(audit.warnings, warning => `- warning: ${warning}`),
    ],
    '\n',
  );
}

export const runCompact = Effect.fn('runCompact')(function* (config: RuntimeConfig, options: CompactOptions) {
  const project = yield* requireValue(
    normalizeOptionalMetadata(options.project),
    'Provide --project for scoped memory hygiene.',
  );
  if (options.apply === true && options.dryRun === true) {
    return yield* MemoryOperationError.make({message: 'Cannot combine --apply with --dry-run.'});
  }
  const apply = options.apply === true;
  const sharedAudit = yield* syncSharedReposAndLog(config);
  const records = yield* scopedCompactRecords(config, {
    kind: options.kind,
    project,
  });
  const plan = buildCompactPlan(records, {
    kind: options.kind,
    project,
    topic: normalizeOptionalMetadata(options.topic),
  });
  yield* Console.log(
    EffectArray.join([formatCompactPlan(plan, {apply}), '', formatSharedCompactAudit(sharedAudit)], '\n'),
  );
  if (!apply) {
    return;
  }

  const plannedActions = [...plan.keepUpdates, ...plan.archives, ...plan.forgets];
  const currentByUri = new Map(
    EffectArray.map(
      yield* readMemoryRecordsByUri(
        config,
        EffectArray.map(plannedActions, action => action.uri),
      ),
      record => [record.uri, record.content],
    ),
  );
  for (const action of plannedActions) {
    if (currentByUri.get(action.uri) !== action.expectedContent) {
      return yield* MemoryOperationError.make({
        message: `Memory ${action.uri} changed after the hygiene plan. Re-run compact before apply.`,
      });
    }
  }

  const invalidatedUris = EffectArray.map(plannedActions, action => action.uri);
  yield* Effect.gen(function* () {
    yield* applyCliCompactKeepUpdates(config, plan, records);
    for (const action of plan.archives) {
      yield* runArchive(config, action.uri, {
        deferRecallIndexRefresh: true,
        dryRun: false,
        expectedContent: action.expectedContent,
        invalidatedUris,
        kind: action.kind,
        project: action.project,
        topic: action.topic,
      });
    }
  }).pipe(
    Effect.ensuring(refreshRecallDerivedIndexesAfterCanonicalMutation(config, invalidatedUris).pipe(Effect.asVoid)),
  );
});

export const runCompactDiagnostics = Effect.fn('memory.runCompactDiagnostics')(function* (
  config: RuntimeConfig,
  options: CompactOptions,
) {
  const project = normalizeOptionalMetadata(options.project);
  if (!project) {
    return yield* MemoryOperationError.make({message: 'Provide --project for scoped memory hygiene.'});
  }
  const topic = normalizeOptionalMetadata(options.topic);
  yield* syncSharedReposAndLog(config);
  const records = yield* scopedCompactRecords(config, {
    kind: options.kind,
    project,
  });
  const activeRecords = EffectArray.filter(
    records,
    (record, __effectArrayIndex) => __effectArrayIndex in records && record.metadata.status === 'active',
  );
  const matchingRecords = EffectArray.filter(
    activeRecords,
    record => topic === undefined || topicForRecord(record) === topic,
  );
  const counts = new Map<CompactableMemoryKind, number>();
  for (const record of matchingRecords) {
    const kind = record.metadata.kind;
    if (kind === 'durable' || kind === 'handoff' || kind === 'incident') {
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
  }
  yield* Console.log(
    EffectArray.join(
      [
        'Scope summary:',
        `- project: ${project}`,
        `- topic: ${topic ?? '(all)'}`,
        `- kind: ${options.kind ?? '(handoff, durable, incident)'}`,
        `- stable records read: ${records.length}`,
        `- active records in project: ${activeRecords.length}`,
        `- active records matching topic: ${matchingRecords.length}`,
        `- matching by kind: ${formatKindCounts(counts)}`,
        '- shared memories: audited read-only for conflicts/merge review; never mutated by compact',
        '- skipped by design: archived memories, preferences, smoke records, seeded resources, and non-stable timestamped/global paths',
        '',
      ],
      '\n',
    ),
  );
});

const scopedCompactRecords = Effect.fn('memory.scopedCompactRecords')(function* (
  config: RuntimeConfig,
  options: {readonly kind?: CompactableMemoryKind; readonly project: string},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const kinds: readonly CompactableMemoryKind[] = options.kind ? [options.kind] : ['handoff', 'durable', 'incident'];
  const records: MemoryRecord[] = [];
  for (const kind of kinds) {
    const directories = [
      {
        directory: yield* localMemoryDirectoryForCompact(config, kind, options.project),
        uriDirectory: memoryUriDirectoryForCompact(config, kind, options.project),
      },
      ...(yield* sharedMemoryDirectoriesForCompact(config, kind, options.project)),
    ];
    for (const {directory, uriDirectory} of directories) {
      const entries = yield* fs.readDirectory(directory).pipe(Effect.option);
      if (entries._tag === 'None') {
        continue;
      }
      for (const entry of entries.value) {
        if (Effect2.pipe(entry, EffectString.startsWith('.')) || !Effect2.pipe(entry, EffectString.endsWith('.md'))) {
          continue;
        }
        const entryPath = path.join(directory, entry);
        const info = yield* fs.stat(entryPath).pipe(Effect.option);
        if (info._tag === 'None' || info.value.type !== 'File') {
          continue;
        }
        const content = yield* readTextIfExists(entryPath);
        if (!content) {
          continue;
        }
        const record = parseMemoryDocument(`${uriDirectory}/${entry}`, content);
        if (record) {
          records.push(record);
        }
      }
    }
  }
  return records;
});

const sharedMemoryDirectoriesForCompact = Effect.fn('memory.sharedMemoryDirectoriesForCompact')(function* (
  config: RuntimeConfig,
  kind: CompactableMemoryKind,
  project: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sharedRoot = path.join(yield* localUserMemoriesRoot(config), 'shared');
  const teamEntries = yield* fs.readDirectory(sharedRoot).pipe(Effect.option);
  if (teamEntries._tag === 'None') return [];
  const projectSegment = uriSegment(project);
  const relativeParts = compactMemoryDirectoryParts(kind, projectSegment);
  const baseUri = `threadnote://user/${uriSegment(config.user)}/memories/shared`;
  const directories: Array<{readonly directory: string; readonly uriDirectory: string}> = [];
  for (const team of [...teamEntries.value].sort()) {
    if (Effect2.pipe(team, EffectString.startsWith('.'))) continue;
    const teamRoot = path.join(sharedRoot, team);
    const teamInfo = yield* fs.stat(teamRoot).pipe(Effect.option);
    if (teamInfo._tag === 'None' || teamInfo.value.type !== 'Directory') continue;
    directories.push({
      directory: path.join(teamRoot, ...relativeParts),
      uriDirectory: `${baseUri}/${team}/${EffectArray.join(relativeParts, '/')}`,
    });
  }
  return directories;
});

function formatKindCounts(counts: ReadonlyMap<CompactableMemoryKind, number>): string {
  return EffectArray.join(
    EffectArray.map(['handoff', 'durable', 'incident'] as const, kind => `${kind} ${counts.get(kind) ?? 0}`),
    ', ',
  );
}

export const readMemoryRecordsByUri = (config: RuntimeConfig, uris: readonly string[]) =>
  readLocalMemoryRecordsByUri(config, uris);

const localMemoryDirectoryForCompact = Effect.fn('memory.localMemoryDirectoryForCompact')(function* (
  config: RuntimeConfig,
  kind: CompactableMemoryKind,
  project: string,
) {
  const path = yield* Path.Path;
  const root = yield* localUserMemoriesRoot(config);
  const projectSegment = uriSegment(project);
  return path.join(root, ...compactMemoryDirectoryParts(kind, projectSegment));
});

function memoryUriDirectoryForCompact(config: RuntimeConfig, kind: CompactableMemoryKind, project: string): string {
  const base = `threadnote://user/${uriSegment(config.user)}/memories`;
  const projectSegment = uriSegment(project);
  return `${base}/${EffectArray.join(compactMemoryDirectoryParts(kind, projectSegment), '/')}`;
}

function compactMemoryDirectoryParts(kind: CompactableMemoryKind, projectSegment: string): readonly string[] {
  switch (kind) {
    case 'durable':
      return ['durable', 'projects', projectSegment];
    case 'handoff':
      return ['handoffs', 'active', projectSegment];
    case 'incident':
      return ['incidents', 'active', projectSegment];
  }
}

export const runList = Effect.fn('runList')(function* (config: RuntimeConfig, uri: string, options: ListOptions) {
  yield* attemptSync(() => assertResourceUri(uri));
  const nodeLimit = options.nodeLimit
    ? yield* attemptSync(() => parsePositiveInteger(options.nodeLimit!, 'node limit'))
    : undefined;
  if (options.dryRun === true) {
    yield* Console.log(`Would list native resource: ${uri}${options.recursive ? ' recursively' : ''}`);
    return;
  }
  const store = yield* ResourceStore;
  const allEntries = yield* store.list(resourceStoreLocation(config), uri, {
    recursive: options.recursive === true,
  });
  const entries = nodeLimit === undefined ? allEntries : allEntries.slice(0, nodeLimit);
  if (options.simple === true) {
    yield* writeFinalCliOutput(
      EffectArray.join(
        EffectArray.map(entries, entry => entry.uri),
        '\n',
      ),
    );
    return;
  }
  yield* writeFinalCliOutput(JSON.stringify(entries, null, 2));
});

export const runHandoff = Effect.fn('runHandoff')(function* (config: RuntimeConfig, options: HandoffOptions) {
  const replacement = options.replace
    ? yield* resolveLocalMemoryReplacementTarget(config, options.replace, {prepare: true})
    : undefined;
  const {canonicalUri: replaceUri, record: replaced} = replacement ?? {};
  if (replaced) yield* attemptSync(() => assertMemoryDocumentSchemaWritable(replaced.content));
  const {bodyText, metadata: baseMetadata} = yield* buildHandoff(options, replacement?.memoryId);
  const sharedTarget = replaceUri !== undefined && isInSharedNamespace(config, replaceUri);
  const keywordPlan = yield* attemptSync(() =>
    resolveReplaceKeywordPlan({...options, kind: 'handoff' as const}, replaced, sharedTarget),
  );
  const citationCapture = yield* captureMemoryCodeCitationsForWrite(config, {
    callerCwd: yield* getInvocationCwd(),
    project: options.project,
    defer: yield* attemptSync(() => resolveCliCodeCitationDeferPolicy(options, !sharedTarget)),
    refs: options.codeRefs,
  });
  if (citationCapture.deferred && sharedTarget) {
    return yield* MemoryOperationError.make({
      message: 'Deferred code anchors are private-local and cannot replace shared memory.',
    });
  }
  const codeCitations = citationCapture.citations;
  const citationMetadata: MemoryMetadata = {
    ...baseMetadata,
    ...(codeCitations.length === 0 ? {} : {codeCitations}),
    ...('keywords' in keywordPlan ? {keywords: keywordPlan.keywords} : {}),
  };
  const metadata =
    options.dryRun === true || sharedTarget || !shouldEnrichForKeywordPlan(keywordPlan)
      ? citationMetadata
      : yield* enrichMemoryMetadataWithConfiguredLocalAi(config, citationMetadata, bodyText).pipe(
          Effect.catch(error =>
            Console.log(
              `Local AI memory enrichment skipped: ${error instanceof Error ? error.message : String(error)}`,
            ).pipe(Effect.as(citationMetadata)),
          ),
        );
  const memoryUri = yield* storeMemory(config, {
    bodyText,
    deferredCodeAnchor: citationCapture.deferred,
    dryRun: options.dryRun === true,
    expectedReplaceContent: replaced?.content,
    expectedReplaceMemoryId: replacement?.memoryId,
    metadata,
    replaceUri,
    title: 'HANDOFF',
  });
  if (citationCapture.deferred && options.dryRun !== true) {
    yield* Console.log(deferredCodeAnchorStoredMessage(memoryUri, citationCapture.deferred));
  }
  if (replaced?.metadata.codeCitations?.length && codeCitations.length === 0 && !citationCapture.deferred) {
    yield* Console.log(
      `Cleared ${replaced.metadata.codeCitations.length} prior code citation(s); pass --code-ref to recapture them.`,
    );
  }
  yield* logKeywordReplaceReceipt(keywordPlan, replaced?.metadata.keywords, {dryRun: options.dryRun});
});

export const runForget = Effect.fn('runForget')(function* (config: RuntimeConfig, uri: string, options: ForgetOptions) {
  const id = yield* attemptSync(() => {
    assertResourceUri(uri);
    const parsed = parseResourceId(uri);
    assertSafeForgetTarget(parsed);
    return parsed;
  });
  const canonicalUri = id.canonicalUri;
  if (options.dryRun === true) {
    const store = yield* ResourceStore;
    const entry = yield* store.stat(resourceStoreLocation(config), canonicalUri);
    yield* Console.log(
      entry.type === 'directory'
        ? `Would remove native resource subtree: ${canonicalUri}`
        : `Would remove native resource: ${canonicalUri}`,
    );
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  yield* withDeferredCodeAnchorMutationLocks(
    fs,
    config,
    [canonicalUri],
    Effect.gen(function* () {
      const store = yield* ResourceStore;
      const entry = yield* store.stat(resourceStoreLocation(config), canonicalUri);
      let expectedFingerprint: string | undefined;
      if (options.expectedRevision !== undefined) {
        const current = yield* store.read(resourceStoreLocation(config), canonicalUri);
        if (entry.type === 'directory' || consolidationRevision(current) !== options.expectedRevision)
          return yield* MemoryOperationError.make({
            message: `Memory ${canonicalUri} changed after consolidation review. Source cleanup was refused.`,
          });
        expectedFingerprint = yield* store.fingerprint(current);
      }
      const removed = yield* removeResourceWithRetry(NATIVE_RESOURCE_BACKEND, config, canonicalUri, {
        alreadyLocked: true,
        recursive: entry.type === 'directory',
        expectedFingerprint,
      });
      if (!removed) {
        return yield* MemoryOperationError.make({message: `Resource does not exist: ${canonicalUri}`});
      }
      yield* discardDeferredCodeAnchorIntentsWithin(config, canonicalUri);
    }),
  );
});

export const runFinalizeCodeRefs = Effect.fn('runFinalizeCodeRefs')(function* (
  config: RuntimeConfig,
  options: FinalizeCodeRefsOptions,
) {
  const limit = options.limit
    ? parsePositiveInteger(options.limit, 'deferred code-anchor finalization limit')
    : undefined;
  const receipt = yield* withCodeAnchorFinalizationAnonymousTelemetry(
    'explicit',
    finalizeDeferredCodeAnchorsWithDerivedIndexes(config, {limit, uris: options.uris}),
  );
  yield* writeFinalCliOutput(JSON.stringify(receipt, undefined, 2));
});

function assertSafeForgetTarget(id: ReturnType<typeof parseResourceId>): void {
  if (id.anchor) {
    throw MemoryOperationError.make({
      message: 'Refusing to forget an anchored resource; address the containing resource URI instead.',
    });
  }
  if (id.namespace === 'resources' && id.segments.length < 2) {
    throw MemoryOperationError.make({
      message: 'Refusing to forget a resources collection root. Address a narrower resource subtree.',
    });
  }
  if (id.namespace === 'user' && id.segments.length <= 3) {
    throw MemoryOperationError.make({
      message: 'Refusing to forget a user or memory collection root. Address a narrower resource subtree.',
    });
  }
}

export const runExportPack = Effect.fn('runExportPack')(function* (config: RuntimeConfig, options: PackOptions) {
  const path = yield* Path.Path;
  const defaultPath = path.join(config.agentContextHome, `threadnote-${safeTimestamp()}.threadnote-pack.json`);
  const outputPath = yield* expandPath(options.path ?? defaultPath);
  const sourceUri = canonicalPackRoot(options.uri ?? `threadnote://user/${uriSegment(config.user)}/memories`);
  if (options.dryRun === true) {
    yield* Console.log(`Would export native resources under ${sourceUri} to ${outputPath}.`);
    return;
  }
  const store = yield* ResourceStore;
  const entries = yield* store.list(resourceStoreLocation(config), sourceUri, {recursive: true});
  const resources = yield* Effect.forEach(
    EffectArray.filter(entries, (entry, __effectArrayIndex) => __effectArrayIndex in entries && entry.type === 'file'),
    entry =>
      store.read(resourceStoreLocation(config), entry.uri).pipe(
        Effect.flatMap(content => {
          const blocker = memoryCodeCitationContentSharingBlocker(entry.uri, content);
          if (
            blocker === 'private-obsidian-evidence' ||
            blocker === 'private-source-evidence' ||
            blocker === 'malformed-citation'
          )
            return Effect.fail(
              MemoryOperationError.make({message: 'Private imported source evidence cannot be exported.'}),
            );
          return Effect.succeed({
            content,
            relativeUri: Effect2.pipe(entry.uri, __effectPipeInput => {
              const __effectPipeStage0 = Effect2.pipe(
                __effectPipeInput,
                EffectString.slice(Effect2.pipe(sourceUri, EffectString.replace(/\/+$/, '')).length),
              );
              const __effectPipeStage1 = Effect2.pipe(__effectPipeStage0, EffectString.replace(/^\/+/, ''));
              return __effectPipeStage1;
            }),
          });
        }),
      ),
    {concurrency: 8},
  );
  const fs = yield* FileSystem.FileSystem;
  const temporary = `${outputPath}.${(yield* SystemInfo).processId}.tmp`;
  yield* fs.makeDirectory(path.dirname(outputPath), {recursive: true, mode: 0o700});
  yield* fs.writeFileString(temporary, `${JSON.stringify({resources, sourceUri, version: 1}, undefined, 2)}\n`, {
    mode: 0o600,
  });
  yield* fs.rename(temporary, outputPath);
  yield* Console.log(`Exported ${resources.length} resource(s) to ${outputPath}.`);
});

export const runImportPack = Effect.fn('runImportPack')(function* (config: RuntimeConfig, options: PackOptions) {
  if (!options.path) {
    return yield* MemoryOperationError.make({message: 'Provide --path for import-pack.'});
  }
  const inputPath = yield* expandPath(options.path);
  const fs = yield* FileSystem.FileSystem;
  const rawPack = yield* fs.readFileString(inputPath);
  const pack = yield* Effect.try({
    try: () => parseThreadnotePack(rawPack),
    catch: cause =>
      MemoryOperationError.make({message: `Invalid Threadnote pack ${inputPath}: ${errorMessage(cause)}`, cause}),
  });
  const targetUri = options.targetUri
    ? canonicalPackRoot(options.targetUri)
    : packTargetForCurrentUser(pack.sourceUri, config.user);
  const planned = EffectArray.map(pack.resources, resource => ({
    content: resource.content,
    uri: canonicalPackRoot(`${Effect2.pipe(targetUri, EffectString.replace(/\/+$/, ''))}/${resource.relativeUri}`),
  }));
  const destinations = new Set<string>();
  for (const resource of planned) {
    const collisionKey = Effect2.pipe(resource.uri, EffectString.normalize('NFC'), EffectString.toLocaleLowerCase());
    if (destinations.has(collisionKey)) {
      return yield* MemoryOperationError.make({
        message: `Threadnote pack contains colliding destination URIs: ${resource.uri}.`,
      });
    }
    destinations.add(collisionKey);
  }
  const managed = EffectArray.filter(
    planned,
    (resource, __effectArrayIndex) => __effectArrayIndex in planned && resourceIdIsManagedMemoryNamespace(resource.uri),
  );
  const incoming = new Map(
    yield* Effect.forEach(managed, resource =>
      attemptSync(() => [resource.uri, validateImportedMemory(resource.uri, resource.content)] as const),
    ),
  );
  const store = yield* ResourceStore;
  const mutations: ResourceStoreMutation[] = [];
  for (const resource of planned) {
    if (options.dryRun === true) {
      yield* Console.log(`Would import native resource: ${resource.uri}`);
      continue;
    }
    mutations.push({
      content: resource.content,
      options: {mode: 'upsert'},
      type: 'write',
      uri: resource.uri,
    });
  }
  if (options.dryRun !== true) {
    const mutation = store.mutate(resourceStoreLocation(config), mutations);
    const managedMemoryUris = EffectArray.map(managed, resource => resource.uri);
    if (managedMemoryUris.length === 0) {
      yield* mutation;
    } else {
      yield* withMemoryUriLocks(
        fs,
        config.agentContextHome,
        managedMemoryUris,
        Effect.forEach(managed, resource =>
          store.read(resourceStoreLocation(config), resource.uri).pipe(
            Effect.catchTag('ResourceNotFound', () => Effect.void),
            Effect.flatMap(existing =>
              existing === undefined
                ? Effect.void
                : attemptSync(() =>
                    assertImportedMemoryAssociation(resource.uri, existing, incoming.get(resource.uri)),
                  ),
            ),
          ),
        ).pipe(
          Effect.andThen(mutation),
          Effect.andThen(
            Effect.forEach(
              managedMemoryUris,
              uri =>
                discardDeferredCodeAnchorIntent(config, uri).pipe(Effect.andThen(discardMemoryRelocation(config, uri))),
              {concurrency: 4},
            ),
          ),
        ),
      );
    }
  }
  yield* Console.log(
    `${options.dryRun === true ? 'Would import' : 'Imported'} ${pack.resources.length} resource(s) from ${inputPath}.`,
  );
});

function inferredRecallSkillUri(query: string, projectName: string | undefined): string | undefined {
  if (!hasAgentSkillCatalogIntent(query)) return undefined;
  return projectName
    ? `threadnote://resources/agent-skills/repo-local-${uriSegment(projectName)}`
    : 'threadnote://resources/agent-skills';
}

export function hasAgentSkillCatalogIntent(query: string): boolean {
  const normalized = Effect2.pipe(query, EffectString.toLowerCase);
  if (!/\bskills?\b/.test(normalized)) {
    return false;
  }
  if (/\bseed[- ]skills?\b/.test(normalized) || /\bskills?\s+seed(?:ing)?\b/.test(normalized)) {
    return false;
  }
  if (/^\s*skills?\s*$/.test(normalized)) {
    return true;
  }
  return (
    /\b(find|list|show|search|recall|use|choose|select)\b.{0,48}\bskills?\b/.test(normalized) ||
    /\bskills?\b.{0,48}\b(for|to|that|which|about)\b/.test(normalized)
  );
}

export const storeMemory = Effect.fn('storeMemory')(function* (config: RuntimeConfig, input: StoreMemoryOptions) {
  if (input.replaceUri) {
    yield* attemptSync(() => assertResourceUri(input.replaceUri!));
  }
  const options = yield* resolveStoreMemoryReplacementOptions(config, input);
  const replaceUri = options.replaceUri;
  if (replaceUri) {
    const current = yield* resolveLocalMemoryReplacementTarget(config, replaceUri, {prepare: true});
    const maintenanceError = topicMaintenanceReplacementError(current.record, {
      body: Effect2.pipe(options.bodyText, EffectString.trim),
      metadata: options.metadata,
    });
    if (maintenanceError) return yield* MemoryOperationError.make({message: maintenanceError});
    if (
      current.record?.metadata.obsidianEvidence &&
      JSON.stringify(current.record.metadata.obsidianEvidence) !== JSON.stringify(options.metadata.obsidianEvidence)
    ) {
      return yield* MemoryOperationError.make({
        message:
          'Replacement would discard or change pinned Obsidian evidence. Derive a new memory from the exact synced note revision.',
      });
    }
    if (
      current.record?.metadata.sourceEvidence &&
      JSON.stringify(current.record.metadata.sourceEvidence) !== JSON.stringify(options.metadata.sourceEvidence)
    ) {
      return yield* MemoryOperationError.make({
        message:
          'Replacement would discard or change pinned source evidence. Derive a new memory from the exact synced source revision.',
      });
    }
  }
  const ov = NATIVE_RESOURCE_BACKEND;
  if (replaceUri && isInSharedNamespace(config, replaceUri)) {
    if (options.deferredCodeAnchor) {
      return yield* MemoryOperationError.make({
        message: 'Deferred code anchors are private-local and cannot update shared memory.',
      });
    }
    if (options.dryRun) {
      yield* storeSharedMemoryReplacement(config, ov, options, replaceUri);
      return replaceUri;
    }
    const fs = yield* FileSystem.FileSystem;
    const sharedWrite = verifyAuthoredMemoryRelationTargetIdentities(config, options.expectedSourceContent ?? []).pipe(
      Effect.andThen(storeSharedMemoryReplacement(config, ov, options, replaceUri)),
    );
    yield* withSharedRepositoryLock(
      config,
      withMemoryUriLocks(
        fs,
        config.agentContextHome,
        [
          replaceUri,
          ...EffectArray.map(options.expectedSourceContent ?? [], source => source.uri),
          ...(options.skipMemoryIdentityLock === true
            ? []
            : memoryIdentityWriteLockKeys(options.metadata.memoryId, options.expectedSourceContent ?? [])),
        ],
        sharedWrite,
      ),
    );
    if (!options.deferRecallIndexRefresh) {
      yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, [replaceUri]);
    }
    return replaceUri;
  }
  // Two-pass formatting: assume the caller's replaceUri is a true supersede,
  // compute the destination URI, then drop the supersedes line if it points
  // at the URI we are about to write to (an in-place update). Without this,
  // `--replace <self>` would bake a self-supersedes line into the body that
  // also leaks to teammates when the memory is later published.
  const candidateMetadata: MemoryMetadata =
    replaceUri === undefined ? options.metadata : {...options.metadata, supersedes: replaceUri};
  const candidateMemory = formatMemoryDocument(options.title, candidateMetadata, options.bodyText);
  if (
    options.consolidationArchiveKey &&
    (!/^[a-f0-9]{64}$/.test(options.consolidationArchiveKey) || candidateMetadata.status !== 'archived')
  )
    return yield* MemoryOperationError.make({message: 'Invalid consolidation archive identity.'});
  const memoryUri = options.consolidationArchiveKey
    ? `${memoryDirectoryUri(config, candidateMetadata)}/consolidation-${options.consolidationArchiveKey}.md`
    : yield* memoryUriFor(config, candidateMemory, candidateMetadata);
  const isInPlaceUpdate = replaceUri !== undefined && replaceUri === memoryUri;
  const finalMetadata: MemoryMetadata = isInPlaceUpdate
    ? {...options.metadata, supersedes: undefined}
    : candidateMetadata;
  const memory = isInPlaceUpdate
    ? formatMemoryDocument(options.title, finalMetadata, options.bodyText)
    : candidateMemory;
  if (options.dryRun) {
    yield* assertPersonalMemoryDestinationWritable(config, memoryUri, replaceUri);
    const writeMode =
      options.createOnly || options.consolidationArchiveKey
        ? 'create'
        : yield* memoryWriteMode(ov, config, memoryUri, finalMetadata);
    yield* Console.log(memory);
    yield* Console.log(`\nWould ${writeMode} native resource: ${memoryUri}`);
    if (replaceUri && !isInPlaceUpdate) {
      yield* Console.log(`Would remove superseded native resource: ${replaceUri}`);
    }
    if (options.deferredCodeAnchor) {
      yield* Console.log(
        `Would stage ${options.deferredCodeAnchor.codeRefs.length} code reference(s) in the private deferred-anchor outbox.`,
      );
    }
    return memoryUri;
  }
  const fs = yield* FileSystem.FileSystem;
  const write = Effect.gen(function* () {
    const store = yield* ResourceStore;
    if (options.consolidationArchiveKey) {
      const existing = yield* store
        .read(resourceStoreLocation(config), memoryUri)
        .pipe(Effect.catchTag('ResourceNotFound', () => Effect.void));
      if (existing !== undefined) {
        if (Effect2.pipe(existing, EffectString.trim) !== Effect2.pipe(memory, EffectString.trim))
          return yield* MemoryOperationError.make({
            message: `Consolidation archive ${memoryUri} changed. Source cleanup was refused.`,
          });
        yield* Console.log(`Reused verified consolidation archive: ${memoryUri}`);
        return;
      }
    }
    const destination = yield* assertPersonalMemoryDestinationWritable(config, memoryUri, replaceUri);
    yield* verifyAuthoredMemoryRelationTargetIdentities(config, options.expectedSourceContent ?? []);
    if (replaceUri) {
      if (options.expectedReplaceRawContent !== undefined) {
        yield* assertCurrentReplacementRawContent(config, replaceUri, options.expectedReplaceRawContent);
      }
      const currentReplacement = yield* assertCurrentReplacementWritable(
        config,
        replaceUri,
        options.expectedReplaceContent,
        replaceUri === memoryUri ? destination : undefined,
      );
      const maintenanceError = topicMaintenanceReplacementError(currentReplacement, {
        body: Effect2.pipe(options.bodyText, EffectString.trim),
        metadata: finalMetadata,
      });
      if (maintenanceError) return yield* MemoryOperationError.make({message: maintenanceError});
    }
    const relocationSourceContent =
      replaceUri && !isInPlaceUpdate ? yield* store.read(resourceStoreLocation(config), replaceUri) : undefined;
    const writeMode =
      options.createOnly || options.consolidationArchiveKey
        ? 'create'
        : yield* memoryWriteMode(ov, config, memoryUri, finalMetadata);
    yield* ensureMemoryDirectory(ov, config, memoryDirectoryUri(config, finalMetadata));
    const stagedDeferredCodeAnchor = options.deferredCodeAnchor
      ? yield* stageDeferredCodeAnchorIntent(config, {
          memoryContent: memory,
          memoryMetadata: finalMetadata,
          memoryUri,
          request: options.deferredCodeAnchor,
        })
      : undefined;
    const relationCheck = verifyAuthoredMemoryRelationTargetIdentities(config, options.expectedSourceContent ?? []);
    yield* writeMemoryFileChecked(config, ov, memoryUri, memory, writeMode, false, relationCheck);
    if (replaceUri && relocationSourceContent !== undefined && !isInPlaceUpdate) {
      yield* recordMemoryRelocation(config, {
        fromContent: relocationSourceContent,
        fromUri: replaceUri,
        toContent: memory,
        toUri: memoryUri,
      });
    }
    yield* Console.log(`Stored memory: ${memoryUri}`);
    if (stagedDeferredCodeAnchor) {
      yield* discardOtherDeferredCodeAnchorIntents(config, memoryUri, stagedDeferredCodeAnchor.intentId);
      if (replaceUri && replaceUri !== memoryUri) {
        yield* discardDeferredCodeAnchorIntent(config, replaceUri);
      }
    } else {
      yield* discardDeferredCodeAnchorIntent(config, memoryUri);
      if (replaceUri && replaceUri !== memoryUri) {
        yield* discardDeferredCodeAnchorIntent(config, replaceUri);
      }
    }
    if (replaceUri && !isInPlaceUpdate) {
      const removedReplacedMemory = yield* removeResourceWithRetry(ov, config, replaceUri, {
        alreadyLocked: true,
      });
      if (removedReplacedMemory) {
        yield* Console.log(`Forgot replaced memory: ${replaceUri}`);
      } else {
        yield* Console.error(
          `Replacement stored, but the superseded memory is still processing. Retry later: threadnote forget ${replaceUri}`,
        );
      }
    } else if (isInPlaceUpdate) {
      yield* Console.log(`Updated existing memory in place: ${memoryUri}`);
    }
  });
  yield* options.deferredCodeAnchor
    ? withDeferredCodeAnchorMutationLocks(
        fs,
        config,
        [
          replaceUri,
          memoryUri,
          ...EffectArray.map(options.expectedSourceContent ?? [], source => source.uri),
          ...(options.skipMemoryIdentityLock === true
            ? []
            : memoryIdentityWriteLockKeys(finalMetadata.memoryId, options.expectedSourceContent ?? [])),
        ],
        write,
      )
    : withMemoryUriLocks(
        fs,
        config.agentContextHome,
        [
          replaceUri,
          memoryUri,
          ...EffectArray.map(options.expectedSourceContent ?? [], source => source.uri),
          ...(options.skipMemoryIdentityLock === true
            ? []
            : memoryIdentityWriteLockKeys(finalMetadata.memoryId, options.expectedSourceContent ?? [])),
        ],
        write,
      );
  if (!options.deferRecallIndexRefresh) {
    yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, [memoryUri, ...(replaceUri ? [replaceUri] : [])]);
  }
  return memoryUri;
});

function isMemoryKind(value: string): value is MemoryKind {
  return (
    value === 'durable' || value === 'handoff' || value === 'incident' || value === 'preference' || value === 'smoke'
  );
}

/**
 * Warn when an in-place shared replacement was asked to change the memory's
 * project — that is fixed by the storage path, so the request is ignored to keep
 * frontmatter and path consistent (the divergence the doctor check flags). The
 * caller's value is normalized via `uriSegment` to match how the path segment
 * was produced. Topic is left to the existing caller-wins behavior: it is not a
 * consistency-checked field and the path-derived topic can be a raw multi-segment
 * value (`a/b`) that must not be slugged into or persisted from here.
 */
const warnOnSharedProjectDrift = Effect.fn('memory.warnOnSharedProjectDrift')(function* (
  metadata: MemoryMetadata,
  inferred: {readonly project?: string} | undefined,
) {
  if (inferred?.project && metadata.project && uriSegment(metadata.project) !== inferred.project) {
    yield* Console.log(
      `WARN keeping shared memory project "${inferred.project}" from its storage path; ignoring requested "${metadata.project}". ` +
        `To change a shared memory's project, forget it and store a new one under the new project.`,
    );
  }
});

const storeSharedMemoryReplacement = Effect.fn('memory.storeSharedMemoryReplacement')(function* (
  config: RuntimeConfig,
  ov: string,
  options: StoreMemoryOptions,
  targetUri: string,
) {
  if (options.metadata.kind !== 'durable') {
    return yield* MemoryOperationError.make({message: 'Shared memory replacement only supports durable memories.'});
  }
  const teamName = sharedTeamNameForUri(config, targetUri);
  if (!teamName) {
    return yield* MemoryOperationError.make({message: `Memory ${targetUri} is not in the shared namespace.`});
  }
  const team = yield* resolveTeam(config, teamName);
  const inferred = sharedMemoryUriParts(config, targetUri);
  // The file is updated in place at targetUri, so its frontmatter project must
  // match the path it lives under; otherwise recall's project scoping and the
  // doctor consistency check disagree with the file's real location. Prefer the
  // path's project over a differing caller value and warn — changing a shared
  // memory's project means relocating it (forget + store anew), not editing the
  // frontmatter of the file at the old path. Topic keeps caller-wins semantics.
  yield* warnOnSharedProjectDrift(options.metadata, inferred);
  const metadata: MemoryMetadata = {
    ...options.metadata,
    project: inferred?.project ?? options.metadata.project,
    topic: options.metadata.topic ?? inferred?.topic,
  };
  const rawMemory = formatMemoryDocument(options.title, metadata, options.bodyText);
  const citationBlocker = memoryCodeCitationSharingBlocker(metadata);
  if (citationBlocker) {
    return yield* MemoryOperationError.make({
      message: `Refusing to update shared memory ${targetUri}: ${memoryCodeCitationSharingBlockerMessage(citationBlocker)}.`,
    });
  }
  const scrub = applyScrubber(stripPersonalProvenanceForSharedPublication(rawMemory), {
    redact: false,
  });
  if (scrub.blocker) {
    return yield* MemoryOperationError.make({
      message: `Refusing to update shared memory ${targetUri}: possible ${scrub.blocker}. Strip the sensitive value first.`,
    });
  }
  const memory = scrub.cleaned;
  const projected = parseMemoryDocument(targetUri, memory);
  if (!projected || projected.metadata.topicMaintenanceError) {
    return yield* MemoryOperationError.make({message: 'Topic maintenance shared projection is malformed or stale.'});
  }
  const relativePath = resourceUriToWorktreeRelative(config, targetUri, team.name);

  if (options.dryRun) {
    yield* Console.log(memory);
    yield* Console.log('\nWould run:');
  }
  const [existingTarget] = options.dryRun ? [] : yield* readMemoryRecordsByUri(config, [targetUri]);
  if (!options.dryRun && !existingTarget) {
    return yield* MemoryOperationError.make({message: `Shared memory ${targetUri} no longer exists.`});
  }
  const maintenanceError = topicMaintenanceReplacementError(existingTarget, projected);
  if (maintenanceError) return yield* MemoryOperationError.make({message: maintenanceError});
  if (!options.dryRun) {
    yield* assertCurrentReplacementWritable(config, targetUri, options.expectedReplaceContent, existingTarget);
  }
  const previousContent = existingTarget?.content;
  yield* assertSharedWorktreeFileReady(team.config.worktree, relativePath, previousContent, options.dryRun);
  yield* ensureSharedDirectoryChain(config, ov, targetUri, options.dryRun);
  const relationCheck = verifyAuthoredMemoryRelationTargetIdentities(config, options.expectedSourceContent ?? []);
  yield* writeMemoryFileChecked(config, ov, targetUri, memory, 'replace', options.dryRun, relationCheck);
  yield* writeSharedWorktreeFile(team.config.worktree, relativePath, memory, options.dryRun);

  const gitMessages = yield* publishShareGitChange(
    team.config.worktree,
    relativePath,
    `share: update ${relativePath}`,
    {
      dryRun: options.dryRun,
    },
  );
  for (const message of gitMessages) {
    yield* Console.log(message);
  }

  for (const redaction of scrub.redactions) {
    yield* Console.log(`Redacted ${redaction.count}× ${redaction.name} before shared update.`);
  }
  yield* Console.log(`Updated shared memory: ${targetUri}`);
});

const MAX_WORKSET_PASSES = 12;

/**
 * Durable + seeded recall scopes for every member of a workset, in member
 * order. Callers dedupe against the already-scoped passes and cap the result;
 * the recall merge dedupes any overlapping hits.
 */
function worksetScopeUris(config: RuntimeConfig, workset: ResolvedWorkset): readonly string[] {
  const scopes: string[] = [];
  for (const member of workset.projects) {
    scopes.push(`threadnote://user/${uriSegment(config.user)}/memories/durable/projects/${uriSegment(member.name)}`);
    const seeded = trimTrailingSlash(member.uri);
    if (Effect2.pipe(seeded, EffectString.startsWith('threadnote://'))) {
      scopes.push(seeded);
    }
  }
  return [...new Set(scopes)];
}

function projectMemoryScopeUris(
  config: RuntimeConfig,
  projectName: string | undefined,
  includeArchived: boolean,
): readonly string[] {
  if (!projectName) {
    return [];
  }
  const base = `threadnote://user/${uriSegment(config.user)}/memories`;
  const projectSegment = uriSegment(projectName);
  const scopes = [
    `${base}/durable/projects/${projectSegment}`,
    `${base}/handoffs/active/${projectSegment}`,
    `${base}/incidents/active/${projectSegment}`,
  ];
  return includeArchived
    ? [
        ...scopes,
        `${base}/durable/archived/${projectSegment}`,
        `${base}/handoffs/archived/${projectSegment}`,
        `${base}/incidents/archived/${projectSegment}`,
      ]
    : scopes;
}

function exactMemoryScopes(config: RuntimeConfig, includeArchived: boolean, query: string): readonly string[] {
  return exactMemoryScopeUris({
    agentMemoriesUri: `threadnote://agent/${uriSegment(config.agentId)}/memories`,
    includeArchived,
    intents: exactRecallScopeIntents(query),
    userBase: `threadnote://user/${uriSegment(config.user)}/memories`,
  });
}

const memoryUriFor = Effect.fn('memory.memoryUriFor')(function* (
  config: RuntimeConfig,
  memory: string,
  metadata: MemoryMetadata,
) {
  const filename = shouldUseStableMemoryUri(metadata)
    ? `${uriSegment(metadata.topic ?? 'current')}.md`
    : `threadnote-${safeTimestamp()}-${Effect2.pipe(yield* sha256(memory), EffectString.slice(0, 12))}.md`;
  return `${memoryDirectoryUri(config, metadata)}/${filename}`;
});

function shouldUseStableMemoryUri(metadata: MemoryMetadata): boolean {
  return metadata.status === 'active' && metadata.topic !== undefined && metadata.kind !== 'smoke';
}

const memoryWriteMode = Effect.fn('memory.memoryWriteMode')(function* (
  _ov: string,
  config: RuntimeConfig,
  memoryUri: string,
  metadata: MemoryMetadata,
) {
  if (!shouldUseStableMemoryUri(metadata)) {
    return 'create';
  }
  return (yield* resourceExists(NATIVE_RESOURCE_BACKEND, config, memoryUri)) ? 'replace' : 'create';
});

const buildHandoff = Effect.fn('memory.buildHandoff')(function* (options: HandoffOptions, existingMemoryId?: string) {
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const repoRoot = (yield* gitValue(['rev-parse', '--show-toplevel'])) ?? (yield* getInvocationCwd());
  const branch = (yield* gitValue(['branch', '--show-current'], repoRoot)) ?? 'unknown';
  const commit = (yield* gitValue(['rev-parse', 'HEAD'], repoRoot)) ?? 'unknown';
  const status = (yield* gitValue(['status', '--short'], repoRoot)) ?? '';
  const diffStat = (yield* gitValue(['diff', '--stat', 'HEAD'], repoRoot)) ?? '';
  const touchedFiles = yield* gitTouchedFiles(repoRoot);
  const repoName = (yield* resolveRepoName(repoRoot)) ?? path.basename(repoRoot);
  const topicBranch = branch && branch !== 'unknown' ? branch : 'current';
  const workspaceComponent = yield* resolveWorkspaceComponentContext({includeProcessCwd: true});
  const metadata: MemoryMetadata = {
    kind: 'handoff',
    memoryId: existingMemoryId ?? `tn_${Effect2.pipe(yield* crypto.uuidV4(), EffectString.replaceAll('-', ''))}`,
    project: normalizeOptionalMetadata(options.project) ?? repoName,
    references: normalizeReferenceUris(options.references),
    sourceAgentClient: options.sourceAgentClient ?? 'codex',
    schemaVersion: MEMORY_SCHEMA_VERSION,
    ...(commit === 'unknown' ? {} : {sourceCommit: commit}),
    sourceObservedAt: DateTime.formatIso(yield* DateTime.now),
    status: 'active',
    timestamp: DateTime.formatIso(yield* DateTime.now),
    topic: handoffTopicForBranch(topicBranch, {timestamped: options.timestamped, topic: options.topic}),
    workspaceScope: workspaceComponent?.scope,
  };
  // Caller-supplied review-state snapshot (pr/issue/ci). Threadnote has no
  // GitHub client, so these are captured strings paired with the exact commit,
  // never a live status board.
  const reviewState = EffectArray.filter(
    [
      options.pr ? `pr: ${options.pr}` : undefined,
      options.issue ? `issue: ${options.issue}` : undefined,
      options.ci ? `ci: ${options.ci}` : undefined,
    ],
    (line): line is string => line !== undefined,
  );
  const bodyText = EffectArray.join(
    [
      `repo: ${repoName}`,
      `repo_path: ${repoRoot}`,
      `branch: ${branch || 'unknown'}`,
      `commit: ${commit}`,
      `task: ${options.task ?? 'unspecified'}`,
      ...reviewState,
      '',
      'files_touched:',
      formatBlock(touchedFiles, '- none'),
      '',
      'git_status:',
      formatBlock(status, '- clean'),
      '',
      'diff_stat:',
      formatBlock(diffStat, '- none'),
      '',
      'tests:',
      options.tests ?? '- not recorded',
      '',
      'blockers:',
      options.blockers ?? '- none recorded',
      '',
      'next_step:',
      options.nextStep ?? `- ${DEFAULT_HANDOFF_NEXT_STEP}`,
      ...(options.sessionId ? ['', `session_id: ${options.sessionId}`] : []),
      ...(options.trace ? ['', 'trace (auto-captured, heuristic):', options.trace] : []),
    ],
    '\n',
  );
  return {bodyText, metadata};
});

const gitTouchedFiles = Effect.fn('memory.gitTouchedFiles')(function* (cwd: string) {
  const changedFiles = yield* gitValue(['diff', '--name-only', 'HEAD'], cwd);
  const untrackedFiles = yield* gitValue(['ls-files', '--others', '--exclude-standard'], cwd);
  const files = new Set<string>();
  for (const value of [changedFiles, untrackedFiles]) {
    for (const line of Effect2.pipe(value ?? '', EffectString.split('\n'))) {
      const trimmed = Effect2.pipe(line, EffectString.trim);
      if (trimmed) {
        files.add(trimmed);
      }
    }
  }
  return EffectArray.join([...files].sort(), '\n');
});

function formatBlock(value: string, emptyValue: string): string {
  const trimmed = Effect2.pipe(value, EffectString.trim);
  if (!trimmed) {
    return emptyValue;
  }
  return EffectArray.join(
    EffectArray.map(Effect2.pipe(trimmed, EffectString.split('\n')), line => `- ${line}`),
    '\n',
  );
}
