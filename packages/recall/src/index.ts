import {pipe as EffectArrayPipe} from 'effect';
import {hasReadCleanupUnconfirmed} from '@threadnote/platform/read_deadline';
import {recallLexicalScopeIsValid} from './background/lexical-demand.js';
import {Array as EffectArray} from 'effect';
import {Cause, Clock, Effect, FileSystem, Option, Path, Predicate, Schema} from 'effect';
import {
  recallCodeLinkMatchesResult,
  recallExactMatchesResult,
  recallIndexDataBatchResult,
  recallIndexDataResult,
  recallMemoryLinkMatchesResult,
} from './index/result.js';
import * as SqlClient from 'effect/sql/SqlClient';
import {SqlError} from 'effect/sql/SqlError';
import {FileLockTimeout} from '@threadnote/platform/file/lock';
import {
  readRecallPublishedMetadataHint,
  readyRecallSelectionPolicy,
  useRecallDatabaseReadOnly,
  observeRecallReadyGeneration,
  RecallReadyWorkerScope,
  RECALL_READY_READ_MMAP_LIMIT_BYTES,
  recallSelectionDefersExternalAuthorization,
  DEFAULT_RECALL_QUERY_RESULT_LIMIT as DEFAULT_QUERY_RESULT_LIMIT,
  MAX_READY_RECALL_SOURCE_CHECKS,
  normalizeRecallExactTerms,
  RecallReadyReadIncomplete,
  type RecallReadyExactWindow,
  loadRecallMetadata,
  numericMetadata,
  chunkRecallValues,
} from './index/read_policy.js';
import {useRecallDatabase} from './index/database.js';
export {withRecallDatabaseSession} from './index/database.js';
import {
  isExternalResourceUri,
  loadExternalResourceAccess,
  externalResourceAccess,
} from '@threadnote/store/external-resource';
import {
  readCanonicalMutationGeneration,
  type CanonicalMutationGenerationTransition,
} from '@threadnote/store/resource/mutation_generation';
import {SystemInfo} from '@threadnote/platform/system';
import {errorMessage} from '@threadnote/platform/errors';
import {indexTerms, postingLexicalScore, selectQueryTerms, stripRecallAnchor} from './index/lexical.js';
import {deduplicateLogicalRecallCandidates, type RecallCandidate, type RecallCorpusStatistics} from './rank.js';
import {normalizeRecallSearchText} from './tokenize.js';
import {recallIndexCandidateIsEligible} from './index/candidate.js';
import {removeLegacyRecallIndexArtifacts} from './index/cleanup.js';
import {recallEligibilityPolicyRestrictsCandidates, type RecallEligibilityPolicy} from './eligibility.js';
import {recallCandidateIsValid} from './candidate_validation.js';
import {recallEligibilityPredicate} from './index/eligibility.js';
import {
  boundedRecallPhysicalCandidateLimit,
  RECALL_RECENCY_CANDIDATE_RESERVE,
  RECALL_RECENCY_RETRIEVAL_LIMIT,
  recallStatisticTerms,
} from './index/query.js';
import {selectRecallCodeLinks, type RecallCodeLinkQueryOptions} from './code_links.js';
import {selectRecallMemoryLinks, type RecallMemoryLinkQueryOptions} from './memory/links.js';
import * as RecallIndexIdentity from './index/identity.js';
import {
  withCanonicalResourceMutationLock,
  withRecallCommitFence,
  withRecallIndexLock,
  withVerifiedRecallIndexActivation,
  type RecallIndexActivation,
} from './index/locks.js';
import {
  failFastIdentityPreparation,
  normalizeRecallIdentityPreparation,
  readRecallIdentityAdmissionCut,
  RecallIdentityAdmissionBusy,
  withPreparedRecallIdentityAdmission,
} from './index/admission.js';
import {
  RECALL_LOGICAL_SCOPE_CHANGED_REASON,
  RECALL_INVENTORY_POLICY_CHANGED_REASON,
  recallInventoryPolicyIsCurrent,
  recallLogicalScope,
  recallScopeIsCurrent,
  recallIndexForegroundRefreshRequired,
} from './index/freshness.js';
import {
  clearRecallStaleMarkerInvalidations as clearStaleMarkerInvalidations,
  readRecallStaleMarker as readStaleMarker,
  type RecallStaleMarker,
  writeRecallStaleGeneration as writeStaleGeneration,
} from './index/stale_marker.js';
import {
  combineRecallSqlPredicates,
  recallUriMatchesScopes,
  recallUriScopePredicate,
  recallWorkspaceScopeMatches,
  type RecallWorkspaceScopeMode,
} from './index/scope.js';
import {
  recallProjectMatches,
  recallQuerySelectionIsExhaustive,
  recallSelectionHasDocuments,
  selectRecallDocumentRows,
  selectRecallDocumentRowsByMemoryIds,
  selectRecallDocumentSample,
  selectRecallQueryTermStatistics,
  selectRecallRecentTopicalDocuments,
  selectTopRecallPostingsByTerms,
} from './index/selection.js';
import {dropRecallSourceScan} from './index/refresh.js';
import {prepareRecallDatabase, publishPreparedRecallDatabase} from './index/refresh_database.js';
import {
  initializeRecallDatabase,
  RECALL_INDEX_DATABASE_VERSION,
  RecallIndexSchemaIncompatible,
} from './index/schema.js';
import {
  recallIncrementalRefreshBlockers,
  recallPublishedRefreshOutcome,
  recallRefreshForceReasons,
} from './index/refresh_decision.js';
import {emitRecallDiagnostic, emitRecallLexicalRefresh, recallDiagnosticScope} from './diagnostics.js';
import {
  captureRecallRefreshCut,
  recallMetadataCut,
  recallRefreshSuperseded,
  RecallIndexSourceChanged,
  verifyRecallSourceInputs,
} from './index/refresh_cut.js';
export {RecallIndexSourceChanged} from './index/refresh_cut.js';
import {validateRecallReadyResult} from './index/ready_result.js';
import {
  makeReadyRecallMaintenance,
  retainReadyRecallMaintenance,
  withReadyRecallMaintenanceScope,
} from './index/maintenance.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {recallResourcePolicyInputProof} from './index/canonical_resource.js';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {
  RecallReadyReadBoundary,
  recallReadyReadRequestSchema,
  recallIndexStatusReadSchema,
  type RecallReadyReadRequest,
  type RecallReadyReadResponse,
} from './read_boundary.js';

export {recallUriMatchesScopes} from './index/scope.js';

class RecallIndexOperationError extends Schema.TaggedError<
  RecallIndexOperationError,
  {readonly brand: unique symbol}
>()('RecallIndexOperationError', {
  reason: Schema.optionalKey(
    Schema.Literals(['input-limit', 'output-limit', 'invalid-protocol', 'worker-failed', 'cleanup-unconfirmed']),
  ),
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

export {makeRecallReadyWorkerScope, observeRecallReadyGeneration, RecallReadyWorkerScope} from './index/read_policy.js';

/** Expected readiness gaps, distinct from unexpected storage or query failures. */
export class RecallReadyReadUnavailable extends Schema.TaggedError<
  RecallReadyReadUnavailable,
  {readonly brand: unique symbol}
>()('RecallReadyReadUnavailable', {
  reason: Schema.optionalKey(Schema.Literal('budget-exhausted')),
  message: Schema.String,
}) {}

export interface RecallIndexConfig {
  readonly account: string;
  readonly agentContextHome: string;
  readonly manifestPath?: string;
  readonly user: string;
}

export interface RecallIndexData {
  readonly candidates: readonly RecallCandidate[];
  readonly corpusStatistics: RecallCorpusStatistics;
  readonly generation: string;
  /** True only when the query selection proves that no matching candidate was truncated. */
  readonly queryExhaustive: boolean;
  readonly readState?: RecallReadyReadState;
  /** Independent canonical-timestamp lane; callers must still apply normal topical ranking. */
  readonly recentCandidates?: readonly RecallCandidate[];
}

export interface RecallExactMatch {
  readonly terms: readonly string[];
  readonly uri: string;
}

export interface RecallIndexStatus {
  readonly databasePath?: string;
  readonly documentCount: number;
  readonly generation?: string;
  readonly ready: boolean;
  readonly reason?: string;
  readonly skippedOversizedDocumentCount?: number;
}

export type RecallIndexProgress =
  | {
      readonly completed: number;
      readonly phase: 'indexing';
      readonly scanned: number;
      readonly total: number;
    }
  | {
      readonly completed: number;
      readonly phase: 'writing';
      readonly removed: number;
      readonly total: number;
    }
  | {
      readonly documentCount: number;
      readonly phase: 'activating';
    };

export interface RecallIndexQueryDiagnostics {
  readonly postingRows: number;
  readonly postingStatements: number;
  readonly queryTerms: number;
}

interface RecallDocumentRow {
  readonly candidate_json: string;
  readonly id: number;
  readonly uri: string;
}

interface RecallTermStatisticRow {
  readonly document_frequency: number;
  readonly term: string;
}

const RECALL_INDEX_POINTER_VERSION = 1;
const ACTIVE_DATABASE_FILENAME = `active-v${RECALL_INDEX_DATABASE_VERSION}.sqlite`;
const INACTIVE_DATABASE_FILENAME = `with-inactive-v${RECALL_INDEX_DATABASE_VERSION}.sqlite`;
const QUERY_POSTING_POOL_MULTIPLIER = 5;
const MINIMUM_QUERY_POSTING_POOL = 500;
let staleGenerationCounter = 0;

interface RecallIndexPointer {
  readonly database: string;
  readonly version: typeof RECALL_INDEX_POINTER_VERSION;
}

export class RecallIndexCorrupt extends Schema.TaggedError<RecallIndexCorrupt, {readonly brand: unique symbol}>()(
  'RecallIndexCorrupt',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    message: Schema.String,
  },
) {}

export interface RecallReadyReadState {
  readonly freshness: 'current' | 'stale';
  readonly maintenance: 'unneeded' | 'queued' | 'unavailable';
}

interface RecallReadOptions {
  /** Internal: never initialize, recover, or refresh the shared database. */
  readonly readyOnly?: boolean;
  readonly onReadState?: (state: RecallReadyReadState) => void;
}

interface LoadRecallIndexOptions extends RecallReadOptions {
  readonly allowedUriScopes?: readonly string[];
  readonly eligibility?: RecallEligibilityPolicy;
  readonly forceRefresh?: boolean;
  readonly includeInactive: boolean;
  readonly limit?: number;
  readonly memoryIds?: readonly string[];
  readonly onQueryDiagnostics?: (diagnostics: RecallIndexQueryDiagnostics) => Effect.Effect<void, unknown>;
  readonly onProgress?: (progress: RecallIndexProgress) => Effect.Effect<void, unknown>;
  readonly project?: string;
  readonly query?: string;
  /** Enabled only from explicit recency wording in the original user query. */
  readonly recencyIntent?: boolean;
  readonly requiredUris?: readonly string[];
  /** Bypass the short freshness cache, but reindex only sources whose live metadata changed. */
  readonly validateNow?: boolean;
  readonly workspaceScope?: string;
  /** Select the protected hierarchy by default, or only scopes outside it for the bounded challenger lane. */
  readonly workspaceScopeMode?: RecallWorkspaceScopeMode;
}

interface LoadRecallIndexBatchOptions extends RecallReadOptions {
  readonly forceRefresh?: boolean;
  readonly includeInactive: boolean;
  readonly onProgress?: (progress: RecallIndexProgress) => Effect.Effect<void, unknown>;
  readonly selections: readonly Omit<LoadRecallIndexOptions, 'forceRefresh' | 'includeInactive' | 'validateNow'>[];
}

interface LoadRecallExactMatchesOptions extends RecallReadOptions {
  readonly eligibility?: RecallEligibilityPolicy;
  readonly forceRefresh?: boolean;
  readonly includeInactive: boolean;
  readonly limitPerTerm?: number;
  readonly onProgress?: (progress: RecallIndexProgress) => Effect.Effect<void, unknown>;
  readonly terms: readonly string[];
  readonly uriScopes: readonly string[];
}

export interface LoadRecallCodeLinksOptions extends RecallCodeLinkQueryOptions, RecallReadOptions {
  readonly forceRefresh?: boolean;
  readonly includeInactive: boolean;
  readonly onProgress?: (progress: RecallIndexProgress) => Effect.Effect<void, unknown>;
}

export interface LoadRecallMemoryLinksOptions extends RecallMemoryLinkQueryOptions, RecallReadOptions {
  readonly forceRefresh?: boolean;
  readonly includeInactive: boolean;
  readonly onProgress?: (progress: RecallIndexProgress) => Effect.Effect<void, unknown>;
  /** @internal Reports the single forced-refresh repair initiated by this load. */
  readonly onRefreshRepair?: () => void;
}

export type RecallIndexReadQuery =
  | LoadRecallCodeLinksOptions
  | LoadRecallMemoryLinksOptions
  | LoadRecallIndexOptions
  | LoadRecallIndexBatchOptions
  | LoadRecallExactMatchesOptions;
export type RecallIndexSelection = LoadRecallIndexOptions;

const loadRecallIndexDataInternal = Effect.fn('recall.loadIndexDataInternal')(function* (
  config: RecallIndexConfig,
  options: RecallIndexReadQuery,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  if (!options.readyOnly)
    yield* fs.makeDirectory(
      pathService.dirname(recallIndexDatabasePath(pathService, config.agentContextHome, options.includeInactive)),
      {recursive: true, mode: 0o700},
    );
  config = {...config, agentContextHome: yield* fs.realPath(config.agentContextHome)};
  const fixedDatabasePath = recallIndexDatabasePath(pathService, config.agentContextHome, options.includeInactive);
  const databasePath = yield* resolveActiveRecallDatabasePath(
    fs,
    pathService,
    config.agentContextHome,
    options.includeInactive,
  );
  if (options.readyOnly) {
    const maintenance = makeReadyRecallMaintenance({...config, includeInactive: options.includeInactive});
    return yield* Effect.gen(function* () {
      if (!(yield* fs.exists(databasePath))) {
        yield* maintenance.missing(databasePath, RECALL_INDEX_DATABASE_VERSION);
        return yield* RecallReadyReadUnavailable.make({message: 'No readable ready lexical snapshot is available.'});
      }
      return yield* executeRecallIndexQuery(databasePath, fixedDatabasePath, config, options, undefined, maintenance);
    }).pipe(
      Effect.onError(maintenance.onError),
      Effect.catchCauseIf(
        cause => !Cause.hasInterrupts(cause),
        cause => {
          if (hasReadCleanupUnconfirmed(cause)) return Effect.failCause(cause);
          const error = Cause.squash(cause);
          return Effect.fail(
            Schema.is(RecallReadyReadUnavailable)(error) ||
              Schema.is(RecallReadyReadIncomplete)(error) ||
              isRecoverableRecallIndexCause(cause)
              ? RecallReadyReadUnavailable.make({message: 'No readable ready lexical snapshot is available.'})
              : RecallIndexOperationError.make({
                  cause,
                  message: 'No readable ready lexical snapshot is available.',
                }),
          );
        },
      ),
    );
  }
  return yield* executeRecallIndexQuery(databasePath, fixedDatabasePath, config, options).pipe(
    Effect.catchCauseIf(isRecoverableRecallIndexCause, firstCause =>
      recoverRecallIndex(fs, pathService, databasePath, fixedDatabasePath, config, options, firstCause),
    ),
  );
});

const executeRecallIndexQuery = Effect.fn('recall.executeIndexQuery')(function* (
  databasePath: string,
  staleMarkerBasePath: string,
  config: RecallIndexConfig,
  options: RecallIndexReadQuery,
  activation: RecallIndexActivation | undefined = undefined,
  readyMaintenance: ReturnType<typeof makeReadyRecallMaintenance> = makeReadyRecallMaintenance({
    ...config,
    includeInactive: options.includeInactive,
  }),
) {
  let metadataStale = false;
  let selectorCanonicalMismatch = false;
  const query = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (!options.readyOnly) yield* initializeRecallDatabase(sql);
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    let readState: RecallReadyReadState | undefined;
    let readyContentGeneration: string | undefined;
    const exactWindows: RecallReadyExactWindow[] = [];
    if (options.readyOnly) {
      yield* sql.unsafe('PRAGMA busy_timeout = 50');
      const metadata = yield* loadRecallMetadata(sql);
      readyContentGeneration = metadata.get('content_generation');
      const worker = yield* RecallReadyWorkerScope;
      if (worker !== undefined && readyContentGeneration)
        observeRecallReadyGeneration(worker, staleMarkerBasePath, readyContentGeneration);
      if (
        metadata.get('schema_version') !== String(RECALL_INDEX_DATABASE_VERSION) ||
        metadata.get('initialized') !== 'true' ||
        !metadata.get('content_generation') ||
        !recallScopeIsCurrent(metadata, config, options.includeInactive) ||
        !RecallIndexIdentity.recallIndexMetadataIsCurrent(metadata)
      )
        return yield* RecallIndexCorrupt.make({message: 'No compatible ready lexical snapshot is available.'});
      const marker = yield* readStaleMarker(fs, staleMarkerBasePath);
      const canonical = yield* readCanonicalMutationGeneration(
        fs,
        pathService,
        config.agentContextHome,
        config.account,
      );
      const stale =
        !recallInventoryPolicyIsCurrent(metadata) ||
        recallIndexForegroundRefreshRequired(recallIndexForegroundFreshness(metadata, marker, canonical, {}));
      metadataStale = stale;
      readState = {freshness: stale ? 'stale' : 'current', maintenance: 'unneeded'};
    } else {
      yield* fs.chmod(databasePath, 0o600);
      yield* ensureRecallDatabaseFresh(
        sql,
        fs,
        pathService,
        databasePath,
        staleMarkerBasePath,
        config,
        {
          forceRefresh: options.forceRefresh,
          includeInactive: options.includeInactive,
          onProgress: options.onProgress,
          validateNow: 'validateNow' in options ? options.validateNow : undefined,
        },
        activation,
      );
    }
    const externalResources =
      options.readyOnly || ('memoryIds' in options && options.memoryIds?.length === 0)
        ? {}
        : yield* loadExternalResourceAccess({
            home: config.agentContextHome,
            account: config.account,
            user: config.user,
          });
    const externalLocation = {home: config.agentContextHome, account: config.account, user: config.user};
    const allowedExternalCandidate = (candidate: RecallCandidate) =>
      !isExternalResourceUri(candidate.uri)
        ? Effect.succeed(true)
        : externalResourceAccess(externalLocation, candidate.uri, undefined, candidate.contentHash).pipe(
            Effect.map(access => access && candidate.authority === 'external' && candidate.trust === 'untrusted'),
          );
    const filterUriMatches = <A>(matches: readonly A[]) =>
      options.readyOnly
        ? Effect.succeed(matches)
        : filterExternalUriMatches(matches, externalLocation, externalResources);
    const filterData = (data: RecallIndexData) =>
      options.readyOnly ? Effect.succeed(data) : filterExternalRecallData(data, allowedExternalCandidate);
    const accessEligibility = (policy: RecallEligibilityPolicy | undefined): RecallEligibilityPolicy =>
      options.readyOnly
        ? readyRecallSelectionPolicy(policy)
        : {
            ...(policy ?? {kind: 'candidate-policy', authority: 'any', projects: {mode: 'unrestricted'}}),
            externalResources,
          };
    const scopedOptions =
      'selections' in options
        ? {
            ...options,
            selections: EffectArray.map(options.selections, selection => ({
              ...selection,
              eligibility: accessEligibility(selection.eligibility),
            })),
          }
        : {...options, eligibility: accessEligibility(options.eligibility)};
    const effectiveOptions =
      'memorySeeds' in scopedOptions
        ? {
            ...scopedOptions,
            onCanonicalMismatch: (count: number) => {
              selectorCanonicalMismatch ||= count > 0;
              scopedOptions.onCanonicalMismatch?.(count);
            },
          }
        : scopedOptions;
    let result: unknown = yield* 'anchors' in effectiveOptions
      ? selectRecallCodeLinks(sql, effectiveOptions).pipe(Effect.flatMap(filterUriMatches))
      : 'memorySeeds' in effectiveOptions
        ? selectRecallMemoryLinks(sql, effectiveOptions).pipe(Effect.flatMap(filterUriMatches))
        : 'terms' in effectiveOptions
          ? selectRecallExactMatches(sql, effectiveOptions, options.readyOnly ? exactWindows : undefined).pipe(
              Effect.flatMap(filterUriMatches),
            )
          : Effect.gen(function* () {
              const metadata = yield* loadRecallMetadata(sql);
              const generation = metadata.get('content_generation') ?? '';
              const corpusStatistics = yield* loadRecallCorpusStatistics(sql, recallStatisticTerms(effectiveOptions));
              const loadIdentityConflicts = RecallIndexIdentity.createRecallIdentityConflictLoader(sql);
              const selectData = (selection: LoadRecallIndexOptions) =>
                selectRecallIndexData(
                  sql,
                  corpusStatistics,
                  generation,
                  selection,
                  loadIdentityConflicts,
                  metadata.has('document_count') ? Number(metadata.get('document_count')) : undefined,
                );
              if (!('selections' in effectiveOptions))
                return yield* selectData(effectiveOptions).pipe(Effect.flatMap(filterData));
              const selections = effectiveOptions.selections;
              const reads: {readonly data: RecallIndexData; readonly diagnostics?: RecallIndexQueryDiagnostics}[] = [];
              for (const [index, selection] of selections.entries()) {
                const covering = options.readyOnly
                  ? yield* coveringScopedRecallSelection(sql, selections, index)
                  : undefined;
                if (covering !== undefined) {
                  // Every indexed document is inside the scoped selection, so the global selection is the same read.
                  const twin = reads[covering];
                  if (twin.diagnostics !== undefined)
                    yield* selection.onQueryDiagnostics?.({...twin.diagnostics, postingStatements: 0}) ?? Effect.void;
                  reads.push(twin);
                  continue;
                }
                let diagnostics: RecallIndexQueryDiagnostics | undefined;
                const data = yield* selectData({
                  ...selection,
                  includeInactive: effectiveOptions.includeInactive,
                  onQueryDiagnostics: value => {
                    diagnostics = value;
                    return selection.onQueryDiagnostics?.(value) ?? Effect.void;
                  },
                }).pipe(Effect.flatMap(filterData));
                reads.push({data, diagnostics});
              }
              return EffectArray.map(reads, read => read.data);
            });
    if (options.readyOnly) {
      const validated = yield* validateRecallReadyResult(
        sql,
        config,
        options,
        result,
        decodeCandidateRow,
        exactWindows,
        readyContentGeneration,
      );
      result = validated.result;
      if (validated.staleUris.length > 0 || selectorCanonicalMismatch || metadataStale) {
        // Named stale documents get a targeted refresh. A canonical mismatch names none, so it reconciles.
        const maintenance = yield* readyMaintenance.request(selectorCanonicalMismatch, undefined, validated.staleUris);
        readState = {freshness: 'stale', maintenance};
      } else if (validated.unverified) readState = {freshness: 'stale', maintenance: 'unavailable'};
      if (readState) options.onReadState?.(readState);
    }
    const withState = (data: RecallIndexData) => (readState ? {...data, readState} : data);
    const finalResult =
      'selections' in options
        ? EffectArray.map(recallIndexDataBatchResult(result), withState)
        : 'terms' in options || 'anchors' in options || 'memorySeeds' in options
          ? result
          : withState(recallIndexDataResult(result));
    return finalResult;
  });
  const runQuery = (
    options.readyOnly
      ? Effect.gen(function* () {
          const worker = yield* RecallReadyWorkerScope;
          return yield* useRecallDatabaseReadOnly(
            databasePath,
            query,
            worker === undefined ? {} : {mmapBytes: RECALL_READY_READ_MMAP_LIMIT_BYTES},
          );
        })
      : useRecallDatabase(databasePath, query, activation === undefined)
  ).pipe(
    Effect.onError(cause =>
      options.readyOnly && selectorCanonicalMismatch && !Cause.hasInterrupts(cause)
        ? readyMaintenance.request(true).pipe(Effect.asVoid)
        : Effect.void,
    ),
    Effect.mapError(error =>
      Schema.is(RecallReadyReadIncomplete)(error) ? retainReadyRecallMaintenance(error, metadataStale) : error,
    ),
  );
  const result = yield* runQuery;
  if (!activation) return result;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const publication = activation.publication;
  if (!publication) return yield* recallRefreshSuperseded();
  yield* withVerifiedRecallIndexActivation(
    fs,
    path,
    config,
    options.includeInactive,
    {
      lockPath: recallIndexLockPath(path, config.agentContextHome, options.includeInactive),
      databasePath,
      activeDatabasePath: activation.expectedActiveDatabasePath,
      staleMarkerBasePath,
      pointerPath: recallIndexPointerPath(path, config.agentContextHome, options.includeInactive),
    },
    publication,
    writeActiveRecallDatabasePointer(
      fs,
      path,
      config.agentContextHome,
      options.includeInactive,
      activation.relativeDatabasePath,
    ).pipe(
      Effect.tap(() => Effect.sync(activation.markPublished)),
      Effect.uninterruptible,
    ),
  );
  yield* publication.finish;
  return result;
});

const recoverRecallIndex = Effect.fn('recall.recoverIndex')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  failedDatabasePath: string,
  staleMarkerBasePath: string,
  config: RecallIndexConfig,
  options: RecallIndexReadQuery,
  firstCause: Cause.Cause<unknown>,
) {
  const activePath = yield* withRecallIndexLock(
    fs,
    recallIndexLockPath(path, config.agentContextHome, options.includeInactive),
    () => resolveActiveRecallDatabasePath(fs, path, config.agentContextHome, options.includeInactive),
  );
  if (activePath !== failedDatabasePath)
    return yield* executeRecallIndexQuery(activePath, staleMarkerBasePath, config, options);
  const system = yield* SystemInfo;
  const generation = `${yield* Clock.currentTimeMillis}-${system.processId}-${nextRecallGenerationCounter()}`;
  const relativeDatabasePath = path.join(
    'generations',
    `${options.includeInactive ? 'with-inactive' : 'active'}-${generation}.sqlite`,
  );
  const replacementPath = path.join(recallIndexRoot(path, config.agentContextHome), relativeDatabasePath);
  let published = false;
  yield* fs.makeDirectory(path.dirname(replacementPath), {recursive: true, mode: 0o700});
  return yield* executeRecallIndexQuery(
    replacementPath,
    staleMarkerBasePath,
    config,
    {...options, forceRefresh: true},
    {
      expectedActiveDatabasePath: failedDatabasePath,
      relativeDatabasePath,
      markPublished: () => {
        published = true;
      },
    },
  ).pipe(
    normalizeRecallIdentityPreparation,
    Effect.catchCauseIf(
      secondCause =>
        !Cause.hasInterrupts(secondCause) &&
        !Schema.is(RecallIdentityAdmissionBusy)(Cause.squash(secondCause)) &&
        !Schema.is(RecallIndexSourceChanged)(Cause.squash(secondCause)),
      secondCause =>
        Effect.fail(
          RecallIndexOperationError.make({
            message: `Lexical recall index recovery failed: ${Cause.pretty(firstCause)}; replacement failed: ${Cause.pretty(secondCause)}`,
          }),
        ),
    ),
    Effect.ensuring(
      Effect.suspend(() =>
        published
          ? Effect.void
          : removeRecallDatabaseAuxiliaryFiles(fs, replacementPath).pipe(
              Effect.ignore,
              Effect.andThen(fs.remove(replacementPath, {force: true}).pipe(Effect.ignore)),
            ),
      ),
    ),
  );
});

export const loadRecallIndexData = Effect.fn('recall.loadIndexData')(function* (
  config: RecallIndexConfig,
  options: LoadRecallIndexOptions,
) {
  return recallIndexDataResult(yield* loadRecallIndexDataInternal(config, options));
});

export const loadRecallIndexDataBatch = Effect.fn('recall.loadIndexDataBatch')(function* (
  config: RecallIndexConfig,
  options: LoadRecallIndexBatchOptions,
) {
  return recallIndexDataBatchResult(yield* loadRecallIndexDataInternal(config, options));
});

export const loadRecallIndex = Effect.fn('recall.loadIndex')(function* (
  config: RecallIndexConfig,
  options: LoadRecallIndexOptions,
) {
  return (yield* loadRecallIndexData(config, options)).candidates;
});

export const loadRecallMemoryIdentities = Effect.fn('recall.loadMemoryIdentities')(function* (
  config: RecallIndexConfig,
  options: {
    readonly allowedUriScopes: readonly string[];
    readonly memoryIds: readonly string[];
    readonly validateNow?: boolean;
  },
) {
  const data = yield* loadRecallIndexData(config, {
    allowedUriScopes: options.allowedUriScopes,
    includeInactive: false,
    memoryIds: options.memoryIds,
    validateNow: options.validateNow,
  }).pipe(normalizeRecallIdentityPreparation);
  return data.candidates;
});

export {RecallIdentityAdmissionBusy, withRecallIdentityPreparation} from './index/admission.js';

/** Prepare outside memory locks; consume the check once under the canonical account mutation fence. */
export function withRecallIdentityAdmission<A, E, R, E2, R2>(
  config: RecallIndexConfig,
  prepare: Effect.Effect<void, E, R>,
  use: (check: Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path>) => Effect.Effect<A, E2, R2>,
) {
  const location = {...config};
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* withPreparedRecallIdentityAdmission(
      loadRecallMemoryIdentities(location, {allowedUriScopes: [], memoryIds: []}).pipe(Effect.asVoid),
      readRecallIdentityAdmissionCut({
        account: location.account,
        home: location.agentContextHome,
        databasePath: resolveActiveRecallDatabasePath(fs, path, location.agentContextHome, false),
        pointerPath: recallIndexPointerPath(path, location.agentContextHome, false),
        fixedDatabasePath: recallIndexDatabasePath(path, location.agentContextHome, false),
        schemaVersion: RECALL_INDEX_DATABASE_VERSION,
        logicalScope: recallLogicalScope(location, false),
      }),
      prepare,
      check =>
        withRecallIndexLock(
          fs,
          recallIndexLockPath(path, location.agentContextHome, false),
          () => use(check),
          location.account,
        ),
    );
  });
}

export const loadRecallExactMatches = Effect.fn('recall.loadExactMatches')(function* (
  config: RecallIndexConfig,
  options: LoadRecallExactMatchesOptions,
) {
  return recallExactMatchesResult(yield* loadRecallIndexDataInternal(config, options));
});

export const loadRecallCodeLinks = Effect.fn('recall.loadCodeLinks')(function* (
  config: RecallIndexConfig,
  options: LoadRecallCodeLinksOptions,
) {
  let canonicalMismatchCount = 0;
  let truncatedSelectorCount = 0;
  const first = recallCodeLinkMatchesResult(
    yield* loadRecallIndexDataInternal(config, {
      ...options,
      onCanonicalMismatch: (count: number) => {
        canonicalMismatchCount += count;
        options.onCanonicalMismatch?.(count);
      },
      onSearchTruncated: (count: number) => {
        truncatedSelectorCount += count;
      },
    }),
  );
  if (options.readyOnly || options.forceRefresh === true || canonicalMismatchCount === 0) {
    if (truncatedSelectorCount > 0) options.onSearchTruncated?.(truncatedSelectorCount);
    return first;
  }
  let refreshedTruncatedSelectorCount = 0;
  const refreshed = recallCodeLinkMatchesResult(
    yield* loadRecallIndexDataInternal(config, {
      ...options,
      forceRefresh: true,
      onSearchTruncated: (count: number) => {
        refreshedTruncatedSelectorCount += count;
      },
    }),
  );
  if (refreshedTruncatedSelectorCount > 0) options.onSearchTruncated?.(refreshedTruncatedSelectorCount);
  return refreshed;
});

export const loadRecallMemoryLinks = Effect.fn('recall.loadMemoryLinks')(function* (
  config: RecallIndexConfig,
  options: LoadRecallMemoryLinksOptions,
) {
  let canonicalMismatchCount = 0;
  let truncatedSeedOrdinals: readonly number[] = [];
  const first = recallMemoryLinkMatchesResult(
    yield* loadRecallIndexDataInternal(config, {
      ...options,
      onCanonicalMismatch: (count: number) => {
        canonicalMismatchCount += count;
        options.onCanonicalMismatch?.(count);
      },
      onSearchTruncated: (ordinals: readonly number[]) => {
        truncatedSeedOrdinals = [...new Set([...truncatedSeedOrdinals, ...ordinals])].sort((a, b) => a - b);
      },
    }),
  );
  if (options.readyOnly || options.forceRefresh === true || canonicalMismatchCount === 0) {
    if (truncatedSeedOrdinals.length > 0) options.onSearchTruncated?.(truncatedSeedOrdinals);
    return first;
  }
  options.onRefreshRepair?.();
  let refreshedTruncatedSeedOrdinals: readonly number[] = [];
  const refreshed = recallMemoryLinkMatchesResult(
    yield* loadRecallIndexDataInternal(config, {
      ...options,
      forceRefresh: true,
      onSearchTruncated: (ordinals: readonly number[]) => {
        refreshedTruncatedSeedOrdinals = [...new Set([...refreshedTruncatedSeedOrdinals, ...ordinals])].sort(
          (a, b) => a - b,
        );
      },
    }),
  );
  if (refreshedTruncatedSeedOrdinals.length > 0) {
    options.onSearchTruncated?.(refreshedTruncatedSeedOrdinals);
  }
  return refreshed;
});

/** Ordinary recall must use these readers. Legacy loaders are maintenance boundaries. */
export const readRecallIndexData = (
  config: RecallIndexConfig,
  options: Omit<LoadRecallIndexOptions, 'forceRefresh' | 'readyOnly'>,
) =>
  throughReadyReadBoundary(
    'data',
    config,
    options,
    loadRecallIndexData(config, {...options, readyOnly: true}),
    readyBoundaryData,
  );

/** An absent lexical directory cannot contain either a fixed or a published ready snapshot. */
export const requestMissingRecallReadyDirectory = Effect.fn('recall.requestMissingReadyDirectory')(
  function* (config: RecallIndexConfig, includeInactive: boolean) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = {...config, includeInactive};
    if (!path.isAbsolute(config.agentContextHome) || !recallLexicalScopeIsValid(path, scope)) return false;
    const home = yield* fs.realPath(config.agentContextHome).pipe(Effect.option);
    if (Option.isNone(home) || (yield* fs.stat(home.value)).type !== 'Directory') return false;
    const directory = recallIndexRoot(path, home.value);
    const absent = yield* fs.stat(directory).pipe(
      Effect.as(false),
      Effect.catchTag('PlatformError', error =>
        error.reason._tag !== 'NotFound'
          ? Effect.succeed(false)
          : fs.lstat(directory).pipe(
              // stat follows a dangling symlink. Only a missing entry qualifies;
              // every existing entry and unknown observation uses the native reader.
              Effect.as(false),
              Effect.catchTag('PlatformError', entryError => Effect.succeed(entryError.reason._tag === 'NotFound')),
            ),
      ),
    );
    if (!absent) return false;
    yield* makeReadyRecallMaintenance({...scope, agentContextHome: home.value}).missing(
      recallIndexDatabasePath(path, home.value, includeInactive),
      RECALL_INDEX_DATABASE_VERSION,
    );
    return true;
  },
  effect =>
    effect.pipe(
      withReadyRecallMaintenanceScope,
      Effect.catchCause(cause => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(false))),
    ),
);

export const readRecallIndexDataBatch = (
  config: RecallIndexConfig,
  options: Omit<LoadRecallIndexBatchOptions, 'forceRefresh' | 'readyOnly'>,
) =>
  options.selections.length === 0
    ? Effect.succeed([])
    : throughReadyReadBoundary(
        'batch',
        config,
        options,
        loadRecallIndexDataBatch(config, {...options, readyOnly: true}),
        value => EffectArray.map(recallIndexDataBatchResult(value), readyBoundaryData),
      );
export const readRecallExactMatches = (
  config: RecallIndexConfig,
  options: Omit<LoadRecallExactMatchesOptions, 'forceRefresh' | 'readyOnly'>,
) =>
  throughReadyReadBoundary(
    'exact',
    config,
    options,
    loadRecallExactMatches(config, {...options, readyOnly: true}),
    recallExactMatchesResult,
  );
export const readRecallCodeLinks = (
  config: RecallIndexConfig,
  options: Omit<LoadRecallCodeLinksOptions, 'forceRefresh' | 'readyOnly'>,
) =>
  throughReadyReadBoundary(
    'code-links',
    config,
    options,
    loadRecallCodeLinks(config, {...options, readyOnly: true}),
    recallCodeLinkMatchesResult,
  );
export const readRecallMemoryLinks = (
  config: RecallIndexConfig,
  options: Omit<LoadRecallMemoryLinksOptions, 'forceRefresh' | 'readyOnly'>,
) =>
  throughReadyReadBoundary(
    'memory-links',
    config,
    options,
    loadRecallMemoryLinks(config, {...options, readyOnly: true}),
    recallMemoryLinkMatchesResult,
  );
export const readRecallMemoryIdentities = (
  config: RecallIndexConfig,
  options: Parameters<typeof loadRecallMemoryIdentities>[1],
) =>
  readRecallIndexData(config, {...options, includeInactive: false}).pipe(
    Effect.flatMap(data =>
      data.readState?.freshness === 'stale'
        ? Effect.fail(
            RecallReadyReadUnavailable.make({
              message: 'Stable identity resolution requires a current lexical snapshot.',
            }),
          )
        : Effect.succeed(data.candidates),
    ),
  );

function readyBoundaryData(value: unknown): RecallIndexData {
  const data = recallIndexDataResult(value);
  if (
    data.readState === undefined ||
    !['current', 'stale'].includes(data.readState.freshness) ||
    !['unneeded', 'queued', 'unavailable'].includes(data.readState.maintenance) ||
    !EffectArray.every([...data.candidates, ...(data.recentCandidates ?? [])], recallCandidateIsValid) ||
    !EffectArray.every(
      [
        data.corpusStatistics.averageDocumentLength,
        data.corpusStatistics.documentCount,
        data.corpusStatistics.totalDocumentLength,
      ],
      value => typeof value === 'number' && Number.isFinite(value) && value >= 0,
    ) ||
    !Predicate.isObject(data.corpusStatistics.documentFrequency) ||
    !EffectArray.every(
      EffectRecord.values(data.corpusStatistics.documentFrequency),
      value => typeof value === 'number' && Number.isFinite(value) && value >= 0,
    )
  )
    throw RecallIndexOperationError.make({message: 'Ready lexical worker returned an invalid data result.'});
  return data;
}

/** A worker returns only fully authorized ready results, then the original callback boundary is replayed. */
function throughReadyReadBoundary<A, E, R>(
  operation: RecallReadyReadRequest['operation'],
  config: RecallIndexConfig,
  options: RecallIndexReadQuery,
  direct: Effect.Effect<A, E, R>,
  decode: (value: unknown) => A,
) {
  return Effect.gen(function* () {
    const boundary = yield* Effect.serviceOption(RecallReadyReadBoundary);
    if (Option.isNone(boundary)) return yield* direct;
    const invalid = () =>
      RecallIndexOperationError.make({
        reason: 'invalid-protocol',
        message: 'Ready lexical worker protocol is invalid.',
      });
    const wireValue = yield* Effect.try({
      try: () =>
        JSON.parse(
          JSON.stringify({
            operation,
            config: {
              account: config.account,
              agentContextHome: config.agentContextHome,
              manifestPath: config.manifestPath,
              user: config.user,
            },
            options,
          }),
        ),
      catch: invalid,
    });
    const request = yield* Schema.decodeUnknownEffect(recallReadyReadRequestSchema, {onExcessProperty: 'error'})(
      wireValue,
    ).pipe(Effect.mapError(invalid));
    const response = yield* boundary.value.read(request).pipe(
      Effect.mapError(error =>
        error.reason === 'budget-exhausted'
          ? RecallReadyReadUnavailable.make({
              reason: 'budget-exhausted',
              message: 'The lexical read budget is exhausted.',
            })
          : RecallIndexOperationError.make({reason: error.reason, message: 'The ready lexical worker failed.'}),
      ),
    );
    if (response.operation !== operation) return yield* invalid();
    yield* replayReadyReadObservations(response, options);
    if (response.outcome === 'unavailable')
      return yield* RecallReadyReadUnavailable.make({message: 'No readable ready lexical snapshot is available.'});
    if (response.outcome !== 'success')
      return yield* RecallIndexOperationError.make({
        reason: 'worker-failed',
        message: 'The ready lexical worker read failed.',
      });
    return yield* Effect.try({try: () => decode(response.value), catch: invalid});
  });
}

const replayReadyReadObservations = Effect.fn('recall.replayReadyReadObservations')(function* (
  response: RecallReadyReadResponse,
  options: RecallIndexReadQuery,
) {
  for (const observation of response.observations) {
    switch (observation.kind) {
      case 'state':
        options.onReadState?.(observation.value);
        break;
      case 'query': {
        const selected =
          'selections' in options && observation.selectionOrdinal !== undefined
            ? options.selections[observation.selectionOrdinal]
            : options;
        if (selected && 'onQueryDiagnostics' in selected && selected.onQueryDiagnostics)
          yield* selected.onQueryDiagnostics(observation.value);
        break;
      }
      case 'mismatch':
        if ('onCanonicalMismatch' in options) options.onCanonicalMismatch?.(observation.value);
        break;
      case 'code-truncated':
        if ('anchors' in options) options.onSearchTruncated?.(observation.value);
        break;
      case 'memory-truncated':
        if ('memorySeeds' in options) options.onSearchTruncated?.(observation.value);
        break;
      case 'reread':
        if ('memorySeeds' in options) options.onCanonicalReread?.(observation.value);
        break;
      case 'rows':
        if ('memorySeeds' in options) options.onRawRows?.(observation.value);
        break;
      case 'records':
        if ('memorySeeds' in options && options.onCanonicalRecords) {
          const records = EffectArray.map(observation.value, value => {
            const record = parseMemoryDocument(value.uri, value.content);
            if (!record)
              throw RecallIndexOperationError.make({
                message: 'Ready lexical worker returned an invalid canonical record.',
              });
            return record;
          });
          options.onCanonicalRecords(records);
        }
        break;
    }
  }
});

/** Negative optional-inference hint only; this is never a ready/content/permission proof. */
export const readRecallPublishedGenerationHint = Effect.fn('recall.publishedGenerationHint')(function* (
  config: RecallIndexConfig,
) {
  const path = yield* Path.Path;
  return yield* readRecallPublishedMetadataHint({
    root: recallIndexRoot(path, config.agentContextHome),
    pointer: recallIndexPointerPath(path, config.agentContextHome, false),
    fixed: recallIndexDatabasePath(path, config.agentContextHome, false),
    pointerVersion: RECALL_INDEX_POINTER_VERSION,
    schemaVersion: RECALL_INDEX_DATABASE_VERSION,
  });
});

const directRecallIndexStatus = Effect.fn('recall.indexStatus')(function* (
  config: RecallIndexConfig,
  includeInactive = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fixedDatabasePath = recallIndexDatabasePath(path, config.agentContextHome, includeInactive);
  const databasePath = yield* resolveActiveRecallDatabasePath(fs, path, config.agentContextHome, includeInactive);
  if (!(yield* fs.exists(databasePath))) {
    return {
      databasePath,
      documentCount: 0,
      ready: false,
      reason: 'not built; run `threadnote repair`',
    } satisfies RecallIndexStatus;
  }
  return yield* useRecallDatabaseReadOnly(
    databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const metadata = yield* loadRecallMetadata(sql);
      if (metadata.get('schema_version') !== String(RECALL_INDEX_DATABASE_VERSION)) {
        return {
          databasePath,
          documentCount: 0,
          ready: false,
          reason: `unsupported schema ${metadata.get('schema_version') ?? 'unknown'}; run \`threadnote repair\``,
        } satisfies RecallIndexStatus;
      }
      if (metadata.get('initialized') !== 'true') {
        return {
          databasePath,
          documentCount: 0,
          ready: false,
          reason: 'not initialized; run `threadnote repair`',
        } satisfies RecallIndexStatus;
      }
      if (!RecallIndexIdentity.recallIndexMetadataIsCurrent(metadata)) {
        return {
          databasePath,
          documentCount: numericMetadata(metadata, 'document_count'),
          ready: false,
          reason: 'integrity sequence mismatch; run `threadnote repair`',
        } satisfies RecallIndexStatus;
      }
      if (!recallScopeIsCurrent(metadata, config, includeInactive))
        return {
          databasePath,
          documentCount: 0,
          ready: false,
          reason: RECALL_LOGICAL_SCOPE_CHANGED_REASON,
        } satisfies RecallIndexStatus;
      if (!recallInventoryPolicyIsCurrent(metadata))
        return {
          databasePath,
          documentCount: numericMetadata(metadata, 'document_count'),
          generation: metadata.get('content_generation'),
          ready: false,
          reason: RECALL_INVENTORY_POLICY_CHANGED_REASON,
        } satisfies RecallIndexStatus;
      const canonicalMutationGeneration = yield* readCanonicalMutationGeneration(
        fs,
        path,
        config.agentContextHome,
        config.account,
      );
      if ((metadata.get('canonical_mutation_generation') ?? '') !== canonicalMutationGeneration) {
        return {
          databasePath,
          documentCount: numericMetadata(metadata, 'document_count'),
          generation: metadata.get('content_generation'),
          ready: false,
          reason: 'canonical documents changed; run `threadnote repair`',
        } satisfies RecallIndexStatus;
      }
      const staleMarker = yield* readStaleMarker(fs, fixedDatabasePath);
      if (metadata.get('stale_generation') !== (staleMarker?.generation ?? '')) {
        return {
          databasePath,
          documentCount: numericMetadata(metadata, 'document_count'),
          generation: metadata.get('content_generation'),
          ready: false,
          reason: 'canonical documents changed; run `threadnote repair`',
        } satisfies RecallIndexStatus;
      }
      const rows = yield* sql<{
        readonly document_count: number;
      }>`SELECT COUNT(*) AS document_count FROM documents`;
      const documentCount = Number(rows[0]?.document_count ?? 0);
      if (!Number.isSafeInteger(documentCount) || documentCount < 0) {
        return {
          databasePath,
          documentCount: 0,
          ready: false,
          reason: 'invalid document count; run `threadnote repair`',
        } satisfies RecallIndexStatus;
      }
      if (numericMetadata(metadata, 'document_count') !== documentCount) {
        return {
          databasePath,
          documentCount,
          ready: false,
          reason: 'document count metadata mismatch; run `threadnote repair`',
        } satisfies RecallIndexStatus;
      }
      const generation = metadata.get('content_generation');
      if (!generation) {
        return {
          databasePath,
          documentCount,
          ready: false,
          reason: 'missing content generation; run `threadnote repair`',
        } satisfies RecallIndexStatus;
      }
      return {
        databasePath,
        documentCount,
        generation,
        ready: true,
        skippedOversizedDocumentCount: numericMetadata(metadata, 'oversized_document_count'),
      } satisfies RecallIndexStatus;
    }),
  ).pipe(
    Effect.catch(cause =>
      Effect.succeed({
        databasePath,
        documentCount: 0,
        ready: false,
        reason: `unreadable: ${errorMessage(cause)}; run \`threadnote repair\``,
      } satisfies RecallIndexStatus),
    ),
  );
});

/** Ordinary read admission also owns metadata/status SQLite work used by optional query inference. */
export const recallIndexStatus = (config: RecallIndexConfig, includeInactive = false) =>
  throughReadyReadBoundary(
    'status',
    config,
    {includeInactive},
    directRecallIndexStatus(config, includeInactive),
    value => Schema.decodeUnknownSync(recallIndexStatusReadSchema)(value),
  );

const directCurrentRecallCorpusGeneration = Effect.fn('recall.currentCorpusGeneration')(function* (
  config: RecallIndexConfig,
) {
  const status = yield* recallIndexStatus(config, false);
  return status.ready ? Option.fromUndefinedOr(status.generation) : Option.none<string>();
});

export const currentRecallCorpusGeneration = (config: RecallIndexConfig) =>
  throughReadyReadBoundary(
    'generation',
    config,
    {includeInactive: false},
    directCurrentRecallCorpusGeneration(config),
    value => Option.fromNullishOr(Schema.decodeUnknownSync(Schema.NullOr(Schema.String))(value)),
  );

export const clearRecallIndexMemoryCache = Effect.fn('recall.clearMemoryCache')(function* () {
  // SQLite owns its page cache and every operation uses a scoped connection.
  yield* Effect.void;
});

export const expireRecallIndexValidation = Effect.fn('recall.expireValidation')(function* (
  agentContextHome: string,
  includeInactive: boolean,
  invalidatedUris?: readonly string[],
  canonicalMutationGeneration?: CanonicalMutationGenerationTransition,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const databasePath = recallIndexDatabasePath(pathService, agentContextHome, includeInactive);
  yield* fs.makeDirectory(pathService.dirname(databasePath), {recursive: true, mode: 0o700});
  yield* writeStaleGeneration(fs, databasePath, invalidatedUris, canonicalMutationGeneration);
});

const selectRecallIndexData = Effect.fn('recall.selectIndexData')(function* (
  sql: SqlClient.SqlClient,
  corpusStatistics: RecallCorpusStatistics,
  generation: string,
  options: LoadRecallIndexOptions,
  loadIdentityConflicts: ReturnType<typeof RecallIndexIdentity.createRecallIdentityConflictLoader>,
  physicalDocumentCount?: number,
) {
  const readySelection = recallSelectionDefersExternalAuthorization(options.eligibility);
  if (options.query === undefined) {
    const rows =
      options.memoryIds !== undefined
        ? yield* selectRecallDocumentRowsByMemoryIds(
            sql,
            [...new Set(options.memoryIds)].sort(),
            options.allowedUriScopes,
            options.eligibility,
            readySelection ? MAX_READY_RECALL_SOURCE_CHECKS + 1 : undefined,
          )
        : readySelection ||
            options.allowedUriScopes?.length ||
            recallEligibilityPolicyRestrictsCandidates(options.eligibility) ||
            options.limit !== undefined ||
            options.project !== undefined ||
            options.workspaceScope !== undefined
          ? yield* selectRecallDocumentSample(
              sql,
              readySelection ? {...options, limit: options.limit ?? DEFAULT_QUERY_RESULT_LIMIT} : options,
            )
          : yield* sql<RecallDocumentRow>`SELECT id, uri, candidate_json FROM documents ORDER BY uri`;
    if (readySelection && rows.length > MAX_READY_RECALL_SOURCE_CHECKS)
      return yield* RecallReadyReadIncomplete.make({message: 'Ready identity selection exceeds its bounded window.'});
    const selected = EffectArray.filter(EffectArray.map(rows, decodeCandidateRow), candidate =>
      recallIndexCandidateIsEligible(options.eligibility, candidate),
    );
    const logicalCandidates = readySelection ? selected : deduplicateLogicalRecallCandidates(selected);
    const candidates =
      readySelection || options.limit === undefined ? logicalCandidates : logicalCandidates.slice(0, options.limit);
    const identityConflicts = yield* loadIdentityConflicts(
      options.allowedUriScopes,
      options.eligibility,
      EffectArray.flatMap(candidates, candidate => (candidate.memoryId ? [candidate.memoryId] : [])),
    );
    return {
      candidates: RecallIndexIdentity.markRecallIdentityConflicts(candidates, identityConflicts),
      corpusStatistics,
      generation,
      queryExhaustive:
        options.memoryIds !== undefined ||
        (readySelection
          ? rows.length < boundedRecallPhysicalCandidateLimit(options.limit ?? DEFAULT_QUERY_RESULT_LIMIT)
          : options.limit === undefined),
    } satisfies RecallIndexData;
  }
  const selected: RecallCandidate[] = [];
  const selectedIds = new Set<number>();
  const requiredUris = [...new Set(EffectArray.map(options.requiredUris ?? [], stripRecallAnchor))];
  if (requiredUris.length > 0) {
    const requiredRows = yield* selectRecallDocumentRows(sql, 'uri', requiredUris);
    const rowByUri = new Map(EffectArray.map(requiredRows, row => [row.uri, row]));
    for (const uri of requiredUris) {
      const row = rowByUri.get(uri);
      if (!row || selectedIds.has(row.id) || !recallUriMatchesScopes(row.uri, options.allowedUriScopes)) continue;
      const candidate = decodeCandidateRow(row);
      if (
        recallIndexCandidateIsEligible(options.eligibility, candidate) &&
        recallProjectMatches(options.project, candidate.fields?.project) &&
        recallWorkspaceScopeMatches(
          options.workspaceScope,
          candidate.fields?.workspaceScope,
          options.workspaceScopeMode,
        )
      ) {
        selectedIds.add(row.id);
        selected.push(candidate);
      }
    }
  }
  const resultLimit = options.limit ?? DEFAULT_QUERY_RESULT_LIMIT;
  const postingPoolLimit = Math.max(MINIMUM_QUERY_POSTING_POOL, resultLimit * QUERY_POSTING_POOL_MULTIPLIER);
  const indexedQueryTerms = [...new Set(indexTerms(options.query))];
  const siblingWorkspaceSelection = options.workspaceScopeMode === 'sibling' && options.workspaceScope !== undefined;
  if (siblingWorkspaceSelection && !(yield* recallSelectionHasDocuments(sql, options))) {
    return {
      candidates: [],
      corpusStatistics,
      generation,
      queryExhaustive: true,
    } satisfies RecallIndexData;
  }
  const queryCorpusStatistics = siblingWorkspaceSelection
    ? corpusStatistics
    : yield* selectRecallQueryTermStatistics(sql, indexedQueryTerms, corpusStatistics, options);
  const queryTerms = selectQueryTerms(indexedQueryTerms, queryCorpusStatistics);
  const recentRows = options.recencyIntent
    ? yield* selectRecallRecentTopicalDocuments(sql, queryTerms, {
        ...options,
        limit: RECALL_RECENCY_RETRIEVAL_LIMIT,
        minimumLogicalCandidates: RECALL_RECENCY_CANDIDATE_RESERVE,
      })
    : [];
  const postingCorpusStatistics =
    options.workspaceScope === undefined &&
    options.project === undefined &&
    !recallEligibilityPolicyRestrictsCandidates(options.eligibility)
      ? corpusStatistics
      : siblingWorkspaceSelection
        ? corpusStatistics
        : queryCorpusStatistics;
  const postingRows = yield* selectTopRecallPostingsByTerms(
    sql,
    queryTerms,
    options.allowedUriScopes,
    options.eligibility,
    options.project,
    options.workspaceScope,
    options.workspaceScopeMode,
    postingPoolLimit,
    postingCorpusStatistics,
    physicalDocumentCount === undefined ? undefined : {...corpusStatistics, physicalDocumentCount},
  );
  yield* options.onQueryDiagnostics?.({
    postingRows: postingRows.length,
    postingStatements: queryTerms.length === 0 ? 0 : 1,
    queryTerms: queryTerms.length,
  }) ?? Effect.void;
  const scores = new Map<number, number>();
  for (const posting of postingRows) {
    const score = postingLexicalScore(
      {
        documentLength: posting.document_length,
        fieldWeight: posting.field_weight,
        termFrequency: posting.term_frequency,
      },
      posting.term,
      postingCorpusStatistics,
    );
    scores.set(posting.document_id, (scores.get(posting.document_id) ?? 0) + score);
  }
  const uriByDocumentId = new Map(EffectArray.map(postingRows, posting => [posting.document_id, posting.uri]));
  const rankedIds = EffectArray.map(
    [...scores].sort(
      ([leftId, leftScore], [rightId, rightScore]) =>
        rightScore - leftScore ||
        Effect2.pipe(uriByDocumentId.get(leftId) ?? '', EffectString.localeCompare(uriByDocumentId.get(rightId) ?? '')),
    ),
    ([documentId]) => documentId,
  );
  const candidateDecodeLimit = boundedRecallPhysicalCandidateLimit(resultLimit);
  const boundedRankedIds = rankedIds.slice(0, candidateDecodeLimit);
  const rankedRows = yield* selectRecallDocumentRows(sql, 'id', boundedRankedIds);
  const rowById = new Map(EffectArray.map(rankedRows, row => [row.id, row]));
  for (const documentId of boundedRankedIds) {
    const row = rowById.get(documentId);
    if (row && !selectedIds.has(documentId)) {
      selectedIds.add(documentId);
      const candidate = decodeCandidateRow(row);
      if (recallIndexCandidateIsEligible(options.eligibility, candidate)) {
        selected.push(candidate);
      }
    }
  }
  const deduplicated = readySelection ? selected : deduplicateLogicalRecallCandidates(selected);
  const requiredUriSet = new Set(requiredUris);
  const requiredCandidates = EffectArray.filter(
    deduplicated,
    (candidate, __effectArrayIndex) =>
      __effectArrayIndex in deduplicated &&
      EffectArray.some([candidate.uri, ...(candidate.equivalentUris ?? [])], uri =>
        requiredUriSet.has(stripRecallAnchor(uri)),
      ),
  );
  const rankedCandidates = EffectArray.filter(deduplicated, candidate => !requiredCandidates.includes(candidate)).slice(
    0,
    readySelection ? candidateDecodeLimit : resultLimit,
  );
  const candidates = [...requiredCandidates, ...rankedCandidates];
  const recentCandidates = EffectArrayPipe(
    readySelection
      ? EffectArray.map(recentRows, decodeCandidateRow)
      : deduplicateLogicalRecallCandidates(EffectArray.map(recentRows, decodeCandidateRow)),
    __effectArrayValues =>
      EffectArray.filter(
        __effectArrayValues,
        (candidate, __effectArrayIndex) =>
          __effectArrayIndex in __effectArrayValues &&
          recallUriMatchesScopes(candidate.uri, options.allowedUriScopes) &&
          recallIndexCandidateIsEligible(options.eligibility, candidate) &&
          recallProjectMatches(options.project, candidate.fields?.project) &&
          recallWorkspaceScopeMatches(
            options.workspaceScope,
            candidate.fields?.workspaceScope,
            options.workspaceScopeMode,
          ),
      ),
  );
  const queryExhaustive = recallQuerySelectionIsExhaustive({
    candidateDecodeLimit,
    deduplicatedCandidateCount: deduplicated.length,
    documentFrequency: queryCorpusStatistics.documentFrequency,
    indexedQueryTerms,
    postingPoolLimit,
    postingTerms: EffectArray.map(postingRows, posting => posting.term),
    queryTerms,
    rankedDocumentCount: rankedIds.length,
    resultLimit: readySelection ? candidateDecodeLimit : resultLimit,
  });
  const identityConflicts = yield* loadIdentityConflicts(
    options.allowedUriScopes,
    options.eligibility,
    EffectArray.flatMap([...candidates, ...recentCandidates], candidate =>
      candidate.memoryId ? [candidate.memoryId] : [],
    ),
  );
  return {
    candidates: RecallIndexIdentity.markRecallIdentityConflicts(candidates, identityConflicts),
    corpusStatistics: postingCorpusStatistics,
    generation,
    queryExhaustive,
    recentCandidates: RecallIndexIdentity.markRecallIdentityConflicts(recentCandidates, identityConflicts),
  } satisfies RecallIndexData;
});

/**
 * Find an earlier selection that differs from this one only by URI scopes, when this one is global. The two reads
 * are equal when no indexed document lies outside the earlier scopes: they select from the same documents with the
 * same statistics. The SQL scope test is not wider than the in-memory one, so an unclear case runs the query.
 */
const coveringScopedRecallSelection = Effect.fn('recall.coveringScopedSelection')(function* (
  sql: SqlClient.SqlClient,
  selections: readonly {readonly allowedUriScopes?: readonly string[]}[],
  index: number,
) {
  const selection = selections[index];
  if (selection === undefined || (selection.allowedUriScopes?.length ?? 0) > 0) return undefined;
  const comparable = (value: (typeof selections)[number]) =>
    JSON.stringify({...value, allowedUriScopes: undefined, onQueryDiagnostics: undefined});
  const target = comparable(selection);
  for (let earlier = 0; earlier < index; earlier += 1) {
    const candidate = selections[earlier];
    if (!candidate.allowedUriScopes?.length || comparable(candidate) !== target) continue;
    const scope = recallUriScopePredicate('d', candidate.allowedUriScopes);
    const rows = yield* sql.unsafe<{readonly outside: number}>(
      `SELECT EXISTS(SELECT 1 FROM documents AS d WHERE (${scope.sql}) IS NOT 1) AS outside`,
      [...scope.params],
    );
    if (rows[0]?.outside === 0) return earlier;
  }
  return undefined;
});

const selectRecallExactMatches = Effect.fn('recall.selectExactMatches')(function* (
  sql: SqlClient.SqlClient,
  options: LoadRecallExactMatchesOptions,
  readyWindows?: RecallReadyExactWindow[],
) {
  const terms = normalizeRecallExactTerms(options.terms);
  const scopes = [...new Set(EffectArray.map(options.uriScopes, stripRecallAnchor))];
  const limitPerTerm = Math.max(0, Math.floor(options.limitPerTerm ?? 25));
  if (terms.length === 0 || scopes.length === 0 || limitPerTerm === 0) {
    return [] satisfies readonly RecallExactMatch[];
  }
  const matchedTermsByUri = new Map<string, Set<string>>();
  let remaining = MAX_READY_RECALL_SOURCE_CHECKS;
  for (const scopeUri of scopes) {
    const scope = combineRecallSqlPredicates(
      recallUriScopePredicate('d', [scopeUri]),
      recallEligibilityPredicate('d', options.eligibility),
    );
    for (const term of terms) {
      if (options.readyOnly && --remaining < 0)
        return yield* RecallReadyReadIncomplete.make({
          message: 'Ready exact selection exceeds its bounded work window.',
        });
      const phrase = `"${Effect2.pipe(normalizeRecallSearchText(term), EffectString.replaceAll('"', '""'))}"`;
      const rows = yield* sql.unsafe<{readonly uri: string}>(
        `SELECT d.uri
         FROM exact_search
         INNER JOIN documents AS d ON d.id = exact_search.rowid
         WHERE exact_search MATCH ?
           AND ${scope.sql}
         ORDER BY d.uri
         LIMIT ?`,
        [phrase, ...scope.params, options.readyOnly ? boundedRecallPhysicalCandidateLimit(limitPerTerm) : limitPerTerm],
      );
      for (const row of rows) {
        if (options.readyOnly && --remaining < 0)
          return yield* RecallReadyReadIncomplete.make({
            message: 'Ready exact selection exceeds its bounded work window.',
          });
        const matched = matchedTermsByUri.get(row.uri) ?? new Set<string>();
        matched.add(term);
        matchedTermsByUri.set(row.uri, matched);
      }
      readyWindows?.push({
        scope: scopeUri,
        term,
        uris: EffectArray.map(rows, row => row.uri),
        complete: rows.length < boundedRecallPhysicalCandidateLimit(limitPerTerm),
      });
    }
  }
  return EffectArray.map(
    [...matchedTermsByUri].sort(([left], [right]) => Effect2.pipe(left, EffectString.localeCompare(right))),
    ([uri, matched]) => ({
      terms: EffectArray.filter(terms, term => matched.has(term)),
      uri,
    }),
  ) satisfies readonly RecallExactMatch[];
});

export function recallIndexDatabaseFilename(includeInactive: boolean): string {
  return includeInactive ? INACTIVE_DATABASE_FILENAME : ACTIVE_DATABASE_FILENAME;
}

function recallIndexDatabasePath(path: Path.Path, home: string, includeInactive: boolean): string {
  return path.join(recallIndexRoot(path, home), recallIndexDatabaseFilename(includeInactive));
}

function recallIndexRoot(path: Path.Path, home: string): string {
  return path.join(home, 'indexes', 'lexical');
}

function recallIndexPointerPath(path: Path.Path, home: string, includeInactive: boolean): string {
  const databaseName = Effect2.pipe(
    recallIndexDatabaseFilename(includeInactive),
    EffectString.replace(/\.sqlite$/, ''),
  );
  return path.join(recallIndexRoot(path, home), `${databaseName}.pointer.json`);
}

const resolveActiveRecallDatabasePath = Effect.fn('recall.resolveActiveDatabasePath')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
  includeInactive: boolean,
) {
  const fixedPath = recallIndexDatabasePath(path, home, includeInactive);
  const pointerPath = recallIndexPointerPath(path, home, includeInactive);
  if (!(yield* fs.exists(pointerPath))) {
    return fixedPath;
  }
  const raw = yield* fs.readFileString(pointerPath);
  const parsed = yield* Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: cause => RecallIndexCorrupt.make({message: `Lexical index pointer is invalid: ${String(cause)}`}),
  }).pipe(Effect.option);
  if (Option.isNone(parsed)) {
    return fixedPath;
  }
  if (!Predicate.isObject(parsed.value)) return fixedPath;
  const pointer = parsed.value;
  const relative =
    typeof pointer.database === 'string'
      ? Effect2.pipe(pointer.database, EffectString.replaceAll('\\', '/'))
      : undefined;
  if (
    pointer.version !== RECALL_INDEX_POINTER_VERSION ||
    !relative ||
    !Effect2.pipe(relative, EffectString.startsWith('generations/')) ||
    EffectArray.some(
      Effect2.pipe(relative, EffectString.split('/')),
      segment => segment === '' || segment === '.' || segment === '..',
    ) ||
    !Effect2.pipe(relative, EffectString.endsWith('.sqlite'))
  ) {
    return fixedPath;
  }
  const databasePath = path.join(recallIndexRoot(path, home), ...Effect2.pipe(relative, EffectString.split('/')));
  if (!(yield* fs.exists(databasePath))) {
    return fixedPath;
  }
  return databasePath;
});

const writeActiveRecallDatabasePointer = Effect.fn('recall.writeActiveDatabasePointer')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
  includeInactive: boolean,
  database: string,
) {
  const system = yield* SystemInfo;
  const pointerPath = recallIndexPointerPath(path, home, includeInactive);
  const temporaryPath = `${pointerPath}.${system.processId}.${nextRecallGenerationCounter()}.tmp`;
  const pointer: RecallIndexPointer = {
    database: Effect2.pipe(database, EffectString.replaceAll('\\', '/')),
    version: RECALL_INDEX_POINTER_VERSION,
  };
  yield* fs.writeFileString(temporaryPath, `${JSON.stringify(pointer, undefined, 2)}\n`, {mode: 0o600});
  yield* fs
    .rename(temporaryPath, pointerPath)
    .pipe(Effect.ensuring(fs.remove(temporaryPath, {force: true}).pipe(Effect.ignore)));
});

const ensureRecallDatabaseFresh = Effect.fn('recall.ensureDatabaseFresh')(function* (
  sql: SqlClient.SqlClient,
  fs: FileSystem.FileSystem,
  path: Path.Path,
  databasePath: string,
  staleMarkerBasePath: string,
  config: RecallIndexConfig,
  options: {
    readonly forceRefresh?: boolean;
    readonly includeInactive: boolean;
    readonly onProgress?: (progress: RecallIndexProgress) => Effect.Effect<void, unknown>;
    readonly validateNow?: boolean;
  },
  activation?: RecallIndexActivation,
) {
  const required = (metadata: ReadonlyMap<string, string>, marker: RecallStaleMarker | undefined, canonical: string) =>
    !recallScopeIsCurrent(metadata, config, options.includeInactive) ||
    !recallInventoryPolicyIsCurrent(metadata) ||
    recallIndexForegroundRefreshRequired(recallIndexForegroundFreshness(metadata, marker, canonical, options));
  const startedAt = yield* Clock.currentTimeMillis;
  const skipped = emitRecallLexicalRefresh(config.agentContextHome, options.includeInactive, startedAt, {
    decision: 'skipped',
    reasons: [],
    invalidatedUriCount: 0,
  });
  const metadata = yield* loadRecallMetadata(sql);
  const marker = yield* readStaleMarker(fs, staleMarkerBasePath);
  const canonical = yield* readCanonicalMutationGeneration(fs, path, config.agentContextHome, config.account);
  if (!activation && !required(metadata, marker, canonical)) return yield* skipped;
  const deferContention = !(yield* failFastIdentityPreparation);
  const publicationFence = <A, E, R>(effect: Effect.Effect<A, E, R>, waitForRecallLock = false) =>
    withRecallIndexLock(
      fs,
      recallIndexLockPath(path, config.agentContextHome, options.includeInactive),
      () => withCanonicalResourceMutationLock(fs, path, config.agentContextHome, config.account, effect),
      undefined,
      waitForRecallLock,
    ).pipe(
      Effect.catchIf(
        error => deferContention && Schema.is(FileLockTimeout)(error),
        () => Effect.fail(recallRefreshSuperseded()),
      ),
    );
  const capture = () =>
    Effect.gen(function* () {
      const activeDatabasePath = yield* resolveActiveRecallDatabasePath(
        fs,
        path,
        config.agentContextHome,
        options.includeInactive,
      );
      if (activeDatabasePath !== (activation?.expectedActiveDatabasePath ?? databasePath))
        return yield* recallRefreshSuperseded();
      return yield* captureRecallRefreshCut(fs, path, config, options.includeInactive, {
        databasePath,
        activeDatabasePath,
        staleMarkerBasePath,
        pointerPath: recallIndexPointerPath(path, config.agentContextHome, options.includeInactive),
      });
    });
  // Wait for the recall lock only before opening a SQLite transaction.
  // The prewrite metadata check protects the SQLite observation.
  const base = {...(yield* publicationFence(capture(), true)), metadata};
  if (!activation && !required(base.metadata, base.staleMarker, base.canonicalMutationGeneration))
    return yield* skipped;
  const forceReasons = recallRefreshForceReasons(options.forceRefresh === true, base.metadata);
  const force = forceReasons.length > 0;
  yield* Effect.gen(function* () {
    // End this read snapshot before acquiring the publication transaction. TEMP survives COMMIT.
    const {blockers, prepared} = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (
            recallMetadataCut(yield* loadRecallMetadata(sql)) !== recallMetadataCut(base.metadata) ||
            (yield* recallResourcePolicyInputProof(config)) !== base.policyInputProof
          )
            return yield* recallRefreshSuperseded();
          const external = yield* sql<{
            readonly present: number;
          }>`SELECT EXISTS(SELECT 1 FROM documents WHERE uri LIKE 'threadnote://resources/external/%') AS present`;
          const blockers = recallIncrementalRefreshBlockers({
            forceReasons,
            scopeCurrent: recallScopeIsCurrent(base.metadata, config, options.includeInactive),
            sourcePolicyCurrent:
              base.policyInputProof !== undefined &&
              base.metadata.get('source_policy_inputs') === base.policyInputProof,
            externalDocuments: external[0]?.present !== 0,
            marker: base.staleMarker,
            metadata: base.metadata,
            observedCanonicalMutationGeneration: base.canonicalMutationGeneration,
          });
          const prepared = yield* prepareRecallDatabase(
            sql,
            fs,
            path,
            config,
            options.includeInactive,
            force,
            base,
            blockers.length === 0
              ? {kind: 'touched', contentGeneration: base.metadata.get('content_generation')!}
              : {kind: 'full'},
            options.onProgress,
          );
          return {blockers, prepared};
        }),
      )
      .pipe(Effect.provideService(SqlClient.BeginTransaction, 'BEGIN DEFERRED'));
    yield* options.onProgress?.({
      phase: 'writing',
      completed: 0,
      removed: prepared.refreshCounts.removedSourceCount,
      total: prepared.refreshCounts.changedSourceCount,
    }) ?? Effect.void;
    const apply = Effect.gen(function* () {
      if (recallMetadataCut(yield* loadRecallMetadata(sql)) !== recallMetadataCut(base.metadata))
        return yield* recallRefreshSuperseded();
      return yield* publishPreparedRecallDatabase(sql, config, options.includeInactive, prepared);
    });
    // A canonical mutation after the cut does not invalidate this preparation: every input it
    // read is verified unchanged, and the publication records the cut's own canonical and marker
    // generations, so the index stays stale and the next pass indexes only the later changes.
    // Rejecting it instead lets a steady stream of writers supersede every pass indefinitely.
    const checkFileCut = Effect.gen(function* () {
      if ((yield* capture()).structuralSeal !== base.structuralSeal) return yield* recallRefreshSuperseded();
    });
    // Checkpoint I/O must not run as part of the final COMMIT while both file locks are held.
    yield* sql.unsafe('PRAGMA wal_autocheckpoint = 0');
    const documentCount = yield* (
      activation
        ? sql.withTransaction(apply)
        : withRecallCommitFence(publicationFence, enter =>
            sql.withTransaction(
              Effect.gen(function* () {
                const count = yield* apply;
                yield* verifyRecallSourceInputs(prepared.sourceInputs);
                yield* enter;
                yield* checkFileCut;
                return count;
              }),
            ),
          )
    ).pipe(
      Effect.catchIf(
        error => deferContention && Schema.is(SqlError)(error) && error.reason._tag === 'LockTimeoutError',
        () => Effect.fail(recallRefreshSuperseded()),
      ),
    );
    const observedMarker = base.staleMarker;
    const finish = Effect.gen(function* () {
      if (observedMarker && base.metadata.get('stale_generation') !== observedMarker.generation)
        yield* clearStaleMarkerInvalidations(
          fs,
          staleMarkerBasePath,
          observedMarker,
          base.canonicalMutationGeneration,
        ).pipe(
          Effect.catch(error =>
            emitRecallDiagnostic(config.agentContextHome, {
              event: 'recall.invalidation-failed',
              scope: recallDiagnosticScope(options.includeInactive),
              stage: 'marker-clear',
              invalidatedUriCount: observedMarker.invalidatedUris.length,
              error,
            }),
          ),
        );
      yield* removeLegacyRecallIndexArtifacts(fs, path, config.agentContextHome, RECALL_INDEX_DATABASE_VERSION);
      yield* emitRecallLexicalRefresh(
        config.agentContextHome,
        options.includeInactive,
        startedAt,
        recallPublishedRefreshOutcome(blockers, activation !== undefined, observedMarker, prepared, documentCount),
      );
      yield* options.onProgress?.({
        phase: 'writing',
        completed: prepared.refreshCounts.changedSourceCount,
        removed: prepared.refreshCounts.removedSourceCount,
        total: prepared.refreshCounts.changedSourceCount,
      }) ?? Effect.void;
      yield* options.onProgress?.({phase: 'activating', documentCount}) ?? Effect.void;
    });
    if (activation) {
      yield* sql.unsafe('PRAGMA wal_checkpoint(TRUNCATE)');
      yield* sql.unsafe('PRAGMA journal_mode = DELETE');
      yield* removeRecallDatabaseAuxiliaryFiles(fs, databasePath);
      // Like the normal path, a later canonical write does not supersede recovery: the cut publishes
      // behind and the next pass catches up incrementally. Otherwise steady writers block repair forever.
      activation.publication = {
        structuralSeal: base.structuralSeal,
        metadataCut: recallMetadataCut(yield* loadRecallMetadata(sql)),
        sourceInputs: prepared.sourceInputs,
        finish,
      };
    } else {
      yield* sql.unsafe('PRAGMA wal_checkpoint(PASSIVE)').pipe(Effect.ignore);
      yield* finish;
    }
  }).pipe(Effect.withSpan('recall.refreshDatabase'), Effect.ensuring(dropRecallSourceScan(sql).pipe(Effect.ignore)));
});

function recallIndexForegroundFreshness(
  metadata: ReadonlyMap<string, string>,
  staleMarker: RecallStaleMarker | undefined,
  canonicalMutationGeneration: string,
  options: Pick<LoadRecallIndexOptions, 'forceRefresh'>,
) {
  return {
    forceRefresh: options.forceRefresh === true,
    initialized: metadata.get('initialized') === 'true',
    integrityCurrent: RecallIndexIdentity.recallIndexMetadataIsCurrent(metadata),
    observedCanonicalMutationGeneration: canonicalMutationGeneration,
    observedStaleGeneration: staleMarker?.generation ?? '',
    persistedCanonicalMutationGeneration: metadata.get('canonical_mutation_generation') ?? '',
    persistedStaleGeneration: metadata.get('stale_generation') ?? '',
  };
}

const loadRecallCorpusStatistics = Effect.fn('recall.loadCorpusStatistics')(function* (
  sql: SqlClient.SqlClient,
  terms: readonly string[],
) {
  const [metadata, rows] = yield* Effect.all(
    [
      loadRecallMetadata(sql),
      terms.length === 0
        ? Effect.succeed<readonly RecallTermStatisticRow[]>([])
        : Effect.gen(function* () {
            const selected: RecallTermStatisticRow[] = [];
            for (const batch of chunkRecallValues(terms, 400)) {
              selected.push(
                ...(yield* sql<RecallTermStatisticRow>`
                  SELECT term, document_frequency FROM term_statistics WHERE ${sql.in('term', batch)}
                `),
              );
            }
            return selected;
          }),
    ],
    {concurrency: 2},
  );
  const documentCount = numericMetadata(metadata, 'logical_document_count');
  const totalDocumentLength = numericMetadata(metadata, 'logical_total_document_length');
  return {
    averageDocumentLength: documentCount === 0 ? 1 : totalDocumentLength / documentCount,
    documentCount,
    documentFrequency: Object.assign(
      EffectRecord.fromEntries(EffectArray.map(rows, row => [row.term, row.document_frequency])),
    ),
    totalDocumentLength,
  } satisfies RecallCorpusStatistics;
});

function decodeCandidateRow(row: RecallDocumentRow): RecallCandidate {
  let value: unknown;
  try {
    value = JSON.parse(row.candidate_json);
  } catch (cause) {
    throw RecallIndexCorrupt.make({message: `Lexical index candidate ${row.uri} is invalid: ${String(cause)}`});
  }
  if (!recallCandidateIsValid(value) || stripRecallAnchor(value.uri) !== row.uri) {
    throw RecallIndexCorrupt.make({message: `Lexical index candidate ${row.uri} is invalid.`});
  }
  return value;
}

function recallIndexLockPath(path: Path.Path, home: string, includeInactive: boolean) {
  return path.join(home, 'locks', 'indexes', 'lexical', `${recallIndexDatabaseFilename(includeInactive)}.lock`);
}

function removeRecallDatabaseAuxiliaryFiles(fs: FileSystem.FileSystem, databasePath: string) {
  return Effect.forEach([`${databasePath}-shm`, `${databasePath}-wal`], target => fs.remove(target, {force: true}), {
    concurrency: 1,
    discard: true,
  });
}

function isRecoverableRecallIndexCause(cause: Cause.Cause<unknown>): boolean {
  const squashed = Cause.squash(cause);
  if (Schema.is(RecallIndexCorrupt)(squashed) || Schema.is(RecallIndexSchemaIncompatible)(squashed)) {
    return true;
  }
  return /database disk image is malformed|file is not a database|database schema is corrupt|malformed database schema/i.test(
    Cause.pretty(cause),
  );
}

function nextRecallGenerationCounter(): number {
  staleGenerationCounter += 1;
  return staleGenerationCounter;
}

function filterExternalUriMatches<A>(
  matches: readonly A[],
  location: {readonly home: string; readonly account: string; readonly user: string},
  externalResources: Readonly<Record<string, string>>,
): Effect.Effect<readonly A[], never, FileSystem.FileSystem | Path.Path> {
  return Effect.forEach(matches, value => {
    const uri =
      typeof value === 'object' && value !== null && 'uri' in value && typeof value.uri === 'string'
        ? value.uri
        : undefined;
    return uri !== undefined && isExternalResourceUri(uri)
      ? externalResourceAccess(location, uri, undefined, externalResources[uri]).pipe(
          Effect.map(access => (access ? value : undefined)),
        )
      : Effect.succeed(value);
  }).pipe(Effect.map(values => EffectArray.filter(values, (value): value is A => value !== undefined)));
}

function filterExternalRecallData(
  data: RecallIndexData,
  allowed: (candidate: RecallCandidate) => Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>,
): Effect.Effect<RecallIndexData, never, FileSystem.FileSystem | Path.Path> {
  return Effect.gen(function* () {
    const candidates = yield* Effect.filter(data.candidates, allowed);
    const recentCandidates =
      data.recentCandidates === undefined ? undefined : yield* Effect.filter(data.recentCandidates, allowed);
    return {...data, candidates, ...(recentCandidates === undefined ? {} : {recentCandidates})};
  });
}
