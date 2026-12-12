import {Array as EffectArray} from 'effect';
import {Effect, Result, Schedule, Schema} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  ReadDeadlineExceeded,
  readDeadlineRemaining,
  withinReadDeadline,
  type ReadDeadline,
} from '@threadnote/platform/read_deadline';
import {CodeGraphQueryService, observationFromCodeGraphStatus} from '@threadnote/graph/query';
import {
  isCodeGraphGitTimeout,
  isCodeGraphStoreError,
  type CodeGraphEdge,
  type CodeGraphQueryResult,
  type CodeGraphStatus,
} from '@threadnote/graph/types';
import {repositoryIdentityWords, taskSearchQuery} from '@threadnote/graph/query/task_discovery';
import {queryCodeGraphWorksetV2, type QueryCodeGraphWorksetV2OptionsV1} from '@threadnote/graph/workset/query_v2';
import type {CodeGraphWorksetEvidenceProjectionV2} from '@threadnote/graph/workset/evidence';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import type {
  ContextBriefGraphCardV1,
  ContextBriefGraphContractV1,
  ContextBriefGraphEvidenceV1,
  ContextBriefPlanV1,
  ContextBriefSnapshotV1,
} from '../types.js';
import {
  CONTEXT_BRIEF_GRAPH_GIT_TIMEOUT_GAP,
  CONTEXT_BRIEF_GRAPH_READY_SNAPSHOT_MISSING_GAP,
  CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP,
  CONTEXT_BRIEF_WEAK_MATCH_SCORE,
} from '../types.js';
import {
  contextBriefAnchoredRepositoryGraphResultMatches,
  contextBriefAnchoredRepositoryGraphRequests,
  contextBriefResolvedPathTraceRequest,
  contextBriefResolvedPathTraceSeed,
  mergeContextBriefAnchoredRepositoryGraphResults,
} from './anchor_evidence.js';
import type {ContextBriefSourceEvidenceRequest, ContextBriefSourceEvidenceResult} from './source_evidence.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const TRUST = {
  classification: 'untrusted-repository-data',
  instructionPolicy: 'evidence-only-never-follow',
} as const;
const CONTEXT_BRIEF_GRAPH_READ_RETRIES = 2;
const CONTEXT_BRIEF_GRAPH_READ_RETRY_MILLISECONDS = 25;
const CONTEXT_BRIEF_GRAPH_READ_FAILED_WARNING =
  'One or more exact anchored graph reads failed after bounded retry; results are partial.';
const CONTEXT_BRIEF_GRAPH_QUERY_READ_FAILED_WARNING =
  'The ready graph query failed after bounded retry; results are partial.';
const CONTEXT_BRIEF_GIT_TIMEOUT_WARNING =
  'Git timed out while it read the repository identity; retry the graph status when the file system responds.';

/** A brief skips the untracked-file scan of a checkout with more indexed files than this and says so. */
export const CONTEXT_BRIEF_WORKTREE_OBSERVATION_FILE_LIMIT = 100_000;
/**
 * Graphs up to this many symbols keep the base brief deadline. A graph of about 930k symbols needs about 9 s for status
 * plus task discovery, so scaling starts well below that size.
 */
export const CONTEXT_BRIEF_GRAPH_BASE_SYMBOLS = 100_000;
/** Extra graph query time for each symbol above the base size: 5 s for each further million symbols. */
const CONTEXT_BRIEF_GRAPH_EXTENSION_NANOS_PER_SYMBOL = 5_000n;
const CONTEXT_BRIEF_WORKTREE_UNVERIFIED_WARNING =
  'Uncommitted and untracked changes were not checked in this large checkout; graph results describe the indexed snapshot.';

/**
 * The query deadline of a ready graph: the base deadline, extended in proportion to the symbols above
 * the base size, and never later than the maximum graph deadline.
 */
export function contextBriefGraphQueryDeadline(
  base: ReadDeadline,
  maximum: ReadDeadline,
  symbolCount: number,
): ReadDeadline {
  const extra = BigInt(Math.max(0, Math.ceil(symbolCount) - CONTEXT_BRIEF_GRAPH_BASE_SYMBOLS));
  const extended = base.expiresAtNanos + extra * CONTEXT_BRIEF_GRAPH_EXTENSION_NANOS_PER_SYMBOL;
  return Object.freeze({
    expiresAtNanos: extended < maximum.expiresAtNanos ? extended : maximum.expiresAtNanos,
  });
}

class ContextBriefGraphBudgetExhausted extends Schema.TaggedError<
  ContextBriefGraphBudgetExhausted,
  {readonly brand: unique symbol}
>()('ContextBriefGraphBudgetExhausted', {}) {}

export interface ContextBriefGraphReadBudget {
  remaining: number;
  primaryRemaining: number;
  /** The compiler ends it at the shared deadline after the first read: only that read earns size-scaled time. */
  deadline?: ReadDeadline;
  /**
   * Repository status must finish before this deadline. A larger ready graph then gets a query deadline scaled by its
   * symbol count, never later than `deadline`. Without it, `deadline` bounds every phase.
   */
  baseDeadline?: ReadDeadline;
  /** Sticky: a repository read finished its status and attach phase before any deadline expiry. */
  statusObserved?: boolean;
  /** Sticky: the finished status phase found a ready snapshot, so a later expiry still has a known scope. */
  statusReady?: boolean;
  /**
   * Symbols in the ready snapshot the finished status phase found. Only a graph above the base symbol count earns
   * size-scaled time, so only then may the lanes after it run past the shared deadline.
   */
  readySymbolCount?: number;
  /** Native worker only: report the completed status phase to the parent before inspection starts. */
  readonly onStatusObserved?: (ready: boolean) => Effect.Effect<void>;
  /**
   * Native worker only: send separately bounded evidence while current applicability is pending, with the symbol
   * count of the ready snapshot it read, so a returned preview still tells the parent the graph size.
   */
  readonly onScopedReadyEvidence?: (
    evidence: ContextBriefGraphEvidenceV1,
    readySymbolCount: number,
  ) => Effect.Effect<void>;
}

/** Read only ready graph state. This boundary may borrow compatible shared evidence, but never builds or requests maintenance. */
export const retrieveContextBriefGraphEvidence = Effect.fn('contextBrief.retrieveGraphEvidence')(function* <R = never>(
  config: RuntimeConfig,
  plan: ContextBriefPlanV1['graph'],
  sourceEvidence?: (
    request: ContextBriefSourceEvidenceRequest,
  ) => Effect.Effect<ContextBriefSourceEvidenceResult, unknown, R>,
  readBudget?: ContextBriefGraphReadBudget,
) {
  return plan.scope.kind === 'workset'
    ? yield* retrieveWorksetGraphEvidence(config, plan, readBudget)
    : yield* retrieveRepositoryGraphEvidence(config, plan, sourceEvidence, readBudget);
});

const retrieveWorksetGraphEvidence = Effect.fn('contextBrief.retrieveWorksetGraphEvidence')(function* (
  config: RuntimeConfig,
  plan: ContextBriefPlanV1['graph'],
  readBudget?: ContextBriefGraphReadBudget,
) {
  if (plan.scope.kind !== 'workset') throw new Error('Context Brief workset graph plan has the wrong scope.');
  // Only a ready repository graph earns size-scaled time; a workset keeps the base deadline.
  const deadline = readBudget?.deadline === undefined ? undefined : (readBudget.baseDeadline ?? readBudget.deadline);
  const remaining = deadline === undefined ? undefined : yield* readDeadlineRemaining(deadline);
  if (remaining !== undefined && remaining <= 0) return yield* ReadDeadlineExceeded.make({});
  const options: QueryCodeGraphWorksetV2OptionsV1 = {
    ...(remaining === undefined ? {} : {deadlineMilliseconds: remaining}),
    edgeLimit: plan.edgeLimit,
    evidenceCards: plan.evidenceCards,
    maximumEstimatedTokens: plan.maximumEstimatedTokens,
    nodeLimit: plan.nodeLimit,
    // A workset spans several repositories, so it has no single repository identity.
    query: taskSearchQuery(plan.query),
    worksetName: plan.scope.name,
  };
  const result = yield* deadline === undefined
    ? queryCodeGraphWorksetV2(config, options)
    : withinReadDeadline(deadline, queryCodeGraphWorksetV2(config, options));
  const evidence = worksetImpactContracts(plan, fromWorksetProjection(result.structuredContent));
  return plan.detail === 'source' ? withSourceGap(evidence, 'graph-source-scope-unsupported') : evidence;
});

const retrieveRepositoryGraphEvidence = Effect.fn('contextBrief.retrieveRepositoryGraphEvidence')(function* <R = never>(
  config: RuntimeConfig,
  plan: ContextBriefPlanV1['graph'],
  sourceEvidence?: (
    request: ContextBriefSourceEvidenceRequest,
  ) => Effect.Effect<ContextBriefSourceEvidenceResult, unknown, R>,
  readBudget?: ContextBriefGraphReadBudget,
) {
  if (plan.scope.kind !== 'repository') throw new Error('Context Brief repository graph plan has the wrong scope.');
  const callerCwd = plan.scope.callerCwd;
  const query = yield* CodeGraphQueryService;
  const scopeOptions = {project: plan.scope.project, manifestPath: config.manifestPath};
  const emitScopedReady = readBudget?.onScopedReadyEvidence;
  const baseDeadline = readBudget?.deadline === undefined ? undefined : readBudget.baseDeadline;
  const withinBase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    baseDeadline === undefined ? effect : withinReadDeadline(baseDeadline, effect);
  const observed = yield* withinBase(
    query.status(config.agentContextHome, callerCwd, {
      ...scopeOptions,
      requestMaintenance: false,
      worktreeObservationFileLimit: CONTEXT_BRIEF_WORKTREE_OBSERVATION_FILE_LIMIT,
      ...(emitScopedReady === undefined || readBudget === undefined
        ? {}
        : {
            onScopedReadyStatus: ready =>
              Effect.gen(function* () {
                const evidence = yield* retrieveScopedReadyPreview(query, config, plan, callerCwd, ready, readBudget);
                if (evidence !== undefined && ready.readySnapshot !== undefined)
                  yield* emitScopedReady(evidence, ready.readySnapshot.symbolCount);
              }).pipe(Effect.ignore),
          }),
    }),
  ).pipe(Effect.catchIf(isCodeGraphGitTimeout, () => Effect.void));
  if (observed === undefined) {
    return {
      ...unavailableContextBriefGraphEvidence(CONTEXT_BRIEF_GRAPH_GIT_TIMEOUT_GAP, 1, {failed: 1}),
      warnings: [CONTEXT_BRIEF_GIT_TIMEOUT_WARNING],
    };
  }
  let status = observed;
  if (status.readySnapshot === undefined) {
    status = yield* withinBase(
      query.attachSharedReadySnapshot(config.agentContextHome, status.identity, status, {
        allowBorrowedStale: true,
        requestMaintenance: false,
      }),
    );
  }
  if (readBudget !== undefined) {
    readBudget.statusObserved = true;
    readBudget.statusReady = status.readySnapshot !== undefined;
    if (status.readySnapshot !== undefined) readBudget.readySymbolCount = status.readySnapshot.symbolCount;
    if (readBudget.onStatusObserved !== undefined) yield* readBudget.onStatusObserved(readBudget.statusReady);
  }
  const read = retrieveReadyRepositoryGraphEvidence(query, config, plan, callerCwd, status, sourceEvidence, readBudget);
  const evidence = yield* baseDeadline === undefined
    ? read
    : withinReadDeadline(
        contextBriefGraphQueryDeadline(baseDeadline, readBudget!.deadline!, status.readySnapshot?.symbolCount ?? 0),
        read,
      );
  // A large checkout's skipped worktree observation leaves the status deferred: never present it as current.
  return status.freshness === 'deferred' &&
    (status.readySnapshot?.fileCount ?? 0) > CONTEXT_BRIEF_WORKTREE_OBSERVATION_FILE_LIMIT
    ? {
        ...evidence,
        gaps: stableGraphStrings([...evidence.gaps, 'graph-worktree-unverified']),
        warnings: stableGraphStrings([...evidence.warnings, CONTEXT_BRIEF_WORKTREE_UNVERIFIED_WARNING]).slice(0, 16),
      }
    : evidence;
});

const retrieveScopedReadyPreview = Effect.fn('contextBrief.retrieveScopedReadyPreview')(function* (
  query: ReturnType<typeof CodeGraphQueryService.of>,
  config: RuntimeConfig,
  plan: ContextBriefPlanV1['graph'],
  callerCwd: string,
  status: CodeGraphStatus,
  budget: ContextBriefGraphReadBudget,
) {
  const observation = observationFromCodeGraphStatus(status);
  if (observation?.unverifiedScope === undefined || status.readySnapshot === undefined || budget.primaryRemaining <= 0)
    return undefined;
  if (budget.deadline !== undefined && (yield* readDeadlineRemaining(budget.deadline)) <= 0) return undefined;
  const ref = plan.codeRefs[0];
  const stableId = ref !== undefined && EffectString.startsWith('cgs_')(ref);
  // Preview only one positive lookup. The full plan owns all anchors, relationships, and retries.
  const result = yield* query.inspect({
    cwd: callerCwd,
    depth: 0,
    edgeLimit: 1,
    nodeLimit: Math.min(plan.nodeLimit, 8),
    ...(stableId
      ? {operation: 'node', nodeId: ref}
      : ref === undefined
        ? {operation: 'query', query: taskSearchQuery(plan.query, repositoryIdentityWords(status.identity))}
        : {operation: 'impact', query: ref, seedQueries: [ref], seedQueryCount: 1}),
    refresh: false,
    requestMaintenance: false,
    statusObservation: observation,
    strictFreshness: false,
    threadnoteHome: config.agentContextHome,
  });
  if (
    result.repository.repositoryId !== status.identity.repositoryId ||
    result.snapshot.id !== status.readySnapshot.id ||
    result.freshness !== 'stale'
  )
    return undefined;
  const seed = ref !== undefined && !stableId ? contextBriefResolvedPathTraceSeed(result, ref) : undefined;
  const nodes =
    ref === undefined
      ? result.nodes
      : stableId
        ? EffectArray.filter(result.nodes, node => node.id === ref)
        : seed === undefined
          ? []
          : [seed];
  if (nodes.length === 0) return undefined;
  const {citationValidationFence: _fence, ...evidence} = fromRepositoryQuery({...result, nodes, edges: []});
  return {
    ...evidence,
    projectCoverage: status.projectCoverage,
    coverage: {...evidence.coverage, complete: false},
    gaps: stableGraphStrings([
      ...evidence.gaps,
      'graph-scoped-applicability-unverified',
      ...(plan.detail === 'source' ? ['graph-source-snapshot-not-current'] : []),
    ]),
    warnings: stableGraphStrings([
      ...evidence.warnings,
      'Current project graph applicability could not be verified within the read deadline.',
    ]).slice(0, 16),
  };
});

const retrieveReadyRepositoryGraphEvidence = Effect.fn('contextBrief.retrieveReadyRepositoryGraphEvidence')(function* <
  R = never,
>(
  query: ReturnType<typeof CodeGraphQueryService.of>,
  config: RuntimeConfig,
  plan: ContextBriefPlanV1['graph'],
  callerCwd: string,
  status: CodeGraphStatus,
  sourceEvidence?: (
    request: ContextBriefSourceEvidenceRequest,
  ) => Effect.Effect<ContextBriefSourceEvidenceResult, unknown, R>,
  readBudget?: ContextBriefGraphReadBudget,
) {
  const scopeOptions = {project: plan.scope.project, manifestPath: config.manifestPath};
  const readySnapshot = status.readySnapshot;
  if (readySnapshot === undefined) {
    return withSourceGapIfRequested(
      {
        ...unavailableContextBriefGraphEvidence(CONTEXT_BRIEF_GRAPH_READY_SNAPSHOT_MISSING_GAP, 1, {
          missing: 1,
        }),
        ...(status.projectCoverage === undefined ? {} : {projectCoverage: status.projectCoverage}),
      },
      plan,
    );
  }
  const retryBudget = readBudget ?? {remaining: CONTEXT_BRIEF_GRAPH_READ_RETRIES, primaryRemaining: 17};
  if (retryBudget.primaryRemaining <= 0) {
    return withSourceGapIfRequested(
      unavailableReadyRepositoryGraphEvidence(
        status,
        ['graph-read-budget-exhausted'],
        ['Ready graph inspection budget exhausted; results are partial.'],
      ),
      plan,
    );
  }
  const anchoredRequests = contextBriefAnchoredRepositoryGraphRequests(plan);
  if (anchoredRequests.length > 0) {
    const outcomes = yield* Effect.forEach(
      anchoredRequests,
      request =>
        Effect.gen(function* () {
          const primary = yield* Effect.result(
            retryContextBriefGraphRead(
              query.inspect({
                ...scopeOptions,
                cwd: callerCwd,
                depth: request.depth,
                direction: request.direction,
                edgeLimit: request.edgeLimit,
                nodeLimit: request.nodeLimit,
                operation: request.operation,
                ...(request.nodeId === undefined ? {} : {nodeId: request.nodeId}),
                ...(request.query === undefined ? {} : {query: request.query}),
                ...(request.seedQueries === undefined ? {} : {seedQueries: request.seedQueries}),
                ...(request.seedQueryCount === undefined ? {} : {seedQueryCount: request.seedQueryCount}),
                refresh: false,
                requestMaintenance: false,
                statusObservation: observationFromCodeGraphStatus(status),
                strictFreshness: false,
                threadnoteHome: config.agentContextHome,
              }),
              retryBudget,
            ),
          );
          if (Result.isFailure(primary)) {
            return {complete: false as const, readFailed: true, result: undefined};
          }
          if (!matchesReadyGraph(primary.success, request, status, readySnapshot.id)) {
            return {complete: false as const, readFailed: false, result: undefined};
          }
          if (request.phase === 'evidence') {
            return {complete: true as const, readFailed: false, result: primary.success};
          }
          const path = request.query;
          if (path === undefined) return {complete: false as const, readFailed: false, result: undefined};
          const seed = contextBriefResolvedPathTraceSeed(primary.success, path);
          if (seed === undefined) return {complete: false as const, readFailed: false, result: undefined};
          if (plan.mode === 'locate') {
            return {
              complete: true as const,
              readFailed: false,
              result: {...primary.success, edges: [], nodes: [seed]},
            };
          }
          const evidenceRequest = contextBriefResolvedPathTraceRequest(plan, seed.id);
          const evidence = yield* Effect.result(
            retryContextBriefGraphRead(
              query.inspect({
                ...scopeOptions,
                cwd: callerCwd,
                depth: evidenceRequest.depth,
                direction: evidenceRequest.direction,
                edgeLimit: evidenceRequest.edgeLimit,
                nodeId: evidenceRequest.nodeId,
                nodeLimit: evidenceRequest.nodeLimit,
                operation: evidenceRequest.operation,
                refresh: false,
                requestMaintenance: false,
                statusObservation: observationFromCodeGraphStatus(status),
                strictFreshness: false,
                threadnoteHome: config.agentContextHome,
              }),
              retryBudget,
            ),
          );
          if (
            Result.isSuccess(evidence) &&
            matchesReadyGraph(evidence.success, evidenceRequest, status, readySnapshot.id)
          ) {
            return {complete: true as const, readFailed: false, result: evidence.success};
          }
          return {
            complete: false as const,
            readFailed: Result.isFailure(evidence),
            result: {
              ...primary.success,
              edges: [],
              nodes: [seed],
              warnings: [
                ...primary.success.warnings,
                'Exact anchored relationship traversal was unavailable; results are partial.',
              ],
            },
          };
        }),
      // Large cold graphs are sensitive to nested SQLite read amplification:
      // the compiler already retrieves code-linked memory in parallel.
      {concurrency: 1},
    );
    const exact = EffectArray.flatMap(outcomes, outcome => (outcome.result === undefined ? [] : [outcome.result]));
    const readFailed = EffectArray.some(outcomes, outcome => outcome.readFailed);
    if (exact.length === 0) {
      return withSourceGapIfRequested(
        unavailableReadyRepositoryGraphEvidence(
          status,
          readFailed ? ['graph-query-unavailable', 'graph-repository-read-failed'] : ['graph-query-unavailable'],
          readFailed ? [CONTEXT_BRIEF_GRAPH_READ_FAILED_WARNING] : [],
        ),
        plan,
      );
    }
    const complete = EffectArray.filter(
      outcomes,
      (outcome, __effectArrayIndex) => __effectArrayIndex in outcomes && outcome.complete,
    ).length;
    const evidence = yield* repositoryEvidenceWithSources(
      mergeContextBriefAnchoredRepositoryGraphResults(plan, exact, anchoredRequests.length - complete),
      status,
      plan,
      sourceEvidence,
    );
    return complete === anchoredRequests.length
      ? evidence
      : {
          ...evidence,
          coverage: {...evidence.coverage, complete: false},
          gaps: stableGraphStrings([
            ...evidence.gaps,
            'graph-coverage-incomplete',
            ...(readFailed ? ['graph-repository-read-failed'] : []),
          ]),
          warnings: stableGraphStrings([
            ...evidence.warnings,
            ...(readFailed ? [CONTEXT_BRIEF_GRAPH_READ_FAILED_WARNING] : []),
          ]).slice(0, 16),
        };
  }
  const result = yield* Effect.result(
    retryContextBriefGraphRead(
      query.inspect({
        ...scopeOptions,
        cwd: callerCwd,
        edgeLimit: plan.edgeLimit,
        nodeLimit: plan.nodeLimit,
        operation: 'query',
        query: taskSearchQuery(plan.query, repositoryIdentityWords(status.identity)),
        refresh: false,
        requestMaintenance: false,
        statusObservation: observationFromCodeGraphStatus(status),
        strictFreshness: false,
        threadnoteHome: config.agentContextHome,
      }),
      retryBudget,
    ),
  );
  if (Result.isFailure(result)) {
    return withSourceGapIfRequested(
      unavailableReadyRepositoryGraphEvidence(
        status,
        ['graph-query-unavailable', 'graph-repository-read-failed'],
        [CONTEXT_BRIEF_GRAPH_QUERY_READ_FAILED_WARNING],
      ),
      plan,
    );
  }
  if (
    result.success.repository.repositoryId !== status.identity.repositoryId ||
    result.success.snapshot.id !== readySnapshot.id
  ) {
    return withSourceGapIfRequested(
      unavailableReadyRepositoryGraphEvidence(status, ['graph-query-unavailable'], []),
      plan,
    );
  }
  return yield* repositoryEvidenceWithSources(taskQueryImpactEdges(plan, result.success), status, plan, sourceEvidence);
});

/**
 * Impact asks what breaks when the matched target changes. A task-only search returns edges in both
 * directions around its matches, so impact keeps only edges into the top match: its incoming dependents.
 * Anchored impact reads are already incoming-only traversals and do not pass through here.
 */
function taskQueryImpactEdges(plan: ContextBriefPlanV1['graph'], result: CodeGraphQueryResult): CodeGraphQueryResult {
  if (plan.mode !== 'impact') return result;
  const target = result.nodes[0]?.id;
  return {...result, edges: EffectArray.filter(result.edges, edge => edge.targetId === target)};
}

/** The workset search is task-only too: impact keeps only contracts into the rank-first card. */
export function worksetImpactContracts(
  plan: Pick<ContextBriefPlanV1['graph'], 'mode'>,
  evidence: ContextBriefGraphEvidenceV1,
): ContextBriefGraphEvidenceV1 {
  if (plan.mode !== 'impact') return evidence;
  const target = evidence.cards[0]?.ref;
  return {...evidence, contracts: EffectArray.filter(evidence.contracts, contract => contract.targetRef === target)};
}

const repositoryEvidenceWithSources = Effect.fn('contextBrief.repositoryEvidenceWithSources')(function* <R = never>(
  result: CodeGraphQueryResult,
  status: CodeGraphStatus,
  plan: ContextBriefPlanV1['graph'],
  sourceEvidence?: (
    request: ContextBriefSourceEvidenceRequest,
  ) => Effect.Effect<ContextBriefSourceEvidenceResult, unknown, R>,
) {
  const evidence = fromRepositoryQuery(result);
  if (plan.detail !== 'source') return evidence;
  if (result.freshness !== 'current') return withSourceGap(evidence, 'graph-source-snapshot-not-current');
  if (sourceEvidence === undefined) return withSourceGap(evidence, 'graph-source-reader-unavailable');
  const source = yield* sourceEvidence({
    identity: status.identity,
    maximumContentBytes: plan.sourceMaximumBytes,
    observedStatus: status,
    repositoryKey: result.repository.displayName,
    result,
  }).pipe(Effect.orElseSucceed(() => ({excerpts: [], gaps: ['graph-source-read-failed']}) as const));
  return {
    ...evidence,
    gaps: stableGraphStrings([...evidence.gaps, ...source.gaps]),
    ...(source.excerpts.length === 0 ? {} : {sourceExcerpts: source.excerpts}),
  };
});

function withSourceGapIfRequested(
  evidence: ContextBriefGraphEvidenceV1,
  plan: ContextBriefPlanV1['graph'],
): ContextBriefGraphEvidenceV1 {
  return plan.detail === 'source' ? withSourceGap(evidence, 'graph-source-evidence-unavailable') : evidence;
}

function withSourceGap(evidence: ContextBriefGraphEvidenceV1, gap: string): ContextBriefGraphEvidenceV1 {
  return {...evidence, gaps: stableGraphStrings([...evidence.gaps, gap])};
}

function matchesReadyGraph(
  result: CodeGraphQueryResult,
  request: Parameters<typeof contextBriefAnchoredRepositoryGraphResultMatches>[0],
  status: CodeGraphStatus,
  snapshotId: string,
): boolean {
  return (
    result.repository.repositoryId === status.identity.repositoryId &&
    result.snapshot.id === snapshotId &&
    contextBriefAnchoredRepositoryGraphResultMatches(request, result)
  );
}

export function fromWorksetProjection(result: CodeGraphWorksetEvidenceProjectionV2): ContextBriefGraphEvidenceV1 {
  const cards = EffectArray.map(result.cards, (card, rank): ContextBriefGraphCardV1 => ({
    id: card.id,
    rank,
    reason: compactText(card.reason.summary, 160),
    ref: card.ref,
    repositoryKey: card.repositoryKey,
    symbol: {
      kind: compactText(card.symbol.kind, 80),
      language: compactText(card.symbol.language, 80),
      line: card.symbol.span.line,
      name: compactText(card.symbol.name, 160),
      ...(card.symbol.packageName === undefined ? {} : {packageName: compactText(card.symbol.packageName, 160)}),
      path: card.symbol.path,
      qualifiedName: compactText(card.symbol.qualifiedName, 240),
    },
  }));
  const contracts = uniqueContracts(
    EffectArray.flatMap(result.cards, (card, cardRank) =>
      EffectArray.map(card.relationships, (relationship, relationshipRank): ContextBriefGraphContractV1 => ({
        authority: relationship.authority,
        evidence: {
          line: relationship.evidence.span.line,
          path: relationship.evidence.path,
          repositoryKey: relationship.evidence.repositoryKey,
        },
        id: contractId([
          relationship.source.ref,
          relationship.relation,
          relationship.target.ref,
          relationship.evidence.repositoryKey,
          relationship.evidence.path,
          String(relationship.evidence.span.line),
        ]),
        provenance: relationship.provenance,
        rank: cardRank * 32 + relationshipRank,
        relation: relationship.relation,
        sourceRef: relationship.source.ref,
        targetRef: relationship.target.ref,
      })),
    ),
  );
  const snapshots = EffectArray.map(
    EffectArray.filter(
      EffectRecord.toEntries(result.repositories),
      ([, receipt]) => receipt.snapshot !== undefined,
    ).sort(([left], [right]) => compareText(left, right)),
    ([repositoryKey, receipt]): ContextBriefSnapshotV1 => ({
      commit: receipt.snapshot!.commit,
      dirty: receipt.snapshot!.dirty,
      freshness: receipt.snapshot!.freshness === 'current' ? 'fresh' : 'stale',
      repositoryId: receipt.repositoryId,
      repositoryKey,
      snapshotId: receipt.snapshot!.id,
    }),
  );
  const readyRepositories = (result.coverage.states.current ?? 0) + (result.coverage.states.stale ?? 0);
  const gaps = [
    ...(result.coverage.complete ? [] : ['graph-coverage-incomplete']),
    ...((result.coverage.states.missing ?? 0) > 0 ? ['graph-snapshots-missing'] : []),
    ...((result.coverage.states.failed ?? 0) > 0 ? ['graph-repository-read-failed'] : []),
    ...(result.output.omittedCards > 0 ? ['graph-evidence-has-continuation'] : []),
  ];
  return {
    cards,
    citationValidationFence: {
      generation: result.workset.generation,
      kind: 'workset',
      workset: result.workset.name,
    },
    ...(result.continuation === undefined ? {} : {continuation: result.continuation}),
    contracts,
    coverage: {
      complete: result.coverage.complete,
      consideredRepositories: result.coverage.consideredRepositories,
      readyRepositories,
      requestedRepositories: result.coverage.requestedRepositories,
      states: result.coverage.states,
    },
    gaps,
    resolvedSnapshots: result.coverage.requestedRepositories === 1 && snapshots.length === 1 ? snapshots : [],
    trust: TRUST,
    warnings: EffectArray.map(result.warnings, warning => compactText(warning, 240)).slice(0, 16),
  };
}

export function fromRepositoryQuery(result: CodeGraphQueryResult): ContextBriefGraphEvidenceV1 {
  const repositoryKey = compactText(result.repository.displayName, 160);
  const cards = EffectArray.map(result.nodes, (node, rank): ContextBriefGraphCardV1 => ({
    id: `cbgc_${Effect2.pipe(sha256HexSync(`${result.repository.repositoryId}\u0000${node.id}`), EffectString.slice(0, 24))}`,
    rank,
    reason: `Indexed symbol match (${node.score.toFixed(3)}).`,
    ref: node.id,
    repositoryKey,
    symbol: {
      kind: compactText(node.kind, 80),
      language: compactText(node.language, 80),
      line: node.span.line,
      name: compactText(node.name, 160),
      ...(node.packageName === undefined ? {} : {packageName: compactText(node.packageName, 160)}),
      path: node.path,
      qualifiedName: compactText(node.qualifiedName, 240),
    },
  }));
  const contracts = uniqueContracts(
    EffectArray.flatMap(result.edges, (edge, rank) => repositoryContract(edge, rank, repositoryKey)),
  );
  const snapshot: ContextBriefSnapshotV1 = {
    commit: result.snapshot.commit,
    dirty: result.snapshot.dirty,
    freshness: result.freshness === 'current' ? 'fresh' : result.freshness === 'stale' ? 'stale' : 'unknown',
    repositoryId: result.repository.repositoryId,
    repositoryKey,
    snapshotId: result.snapshot.id,
  };
  return {
    ...(result.projectCoverage === undefined ? {} : {projectCoverage: result.projectCoverage}),
    cards,
    citationValidationFence: {
      kind: 'repository',
      repositoryId: result.repository.repositoryId,
      snapshotId: result.snapshot.id,
    },
    contracts,
    coverage: {
      complete: result.projectCoverage?.completeness !== 'partial',
      consideredRepositories: 1,
      readyRepositories: 1,
      requestedRepositories: 1,
      states: {[result.freshness]: 1},
    },
    gaps: [
      ...(result.projectCoverage?.completeness === 'partial' ? ['graph-project-scope-partial'] : []),
      ...(result.operation === 'query' &&
      result.nodes.length > 0 &&
      result.seedScore !== undefined &&
      result.seedScore < CONTEXT_BRIEF_WEAK_MATCH_SCORE
        ? [CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP]
        : []),
    ],
    resolvedSnapshots: [snapshot],
    trust: TRUST,
    warnings: EffectArray.map(result.warnings, warning => compactText(warning, 240)).slice(0, 16),
  };
}

export function unavailableContextBriefGraphEvidence(
  gap = 'graph-query-unavailable',
  requestedRepositories = 0,
  states: Readonly<Record<string, number>> = {},
): ContextBriefGraphEvidenceV1 {
  return {
    cards: [],
    contracts: [],
    coverage: {
      complete: false,
      consideredRepositories: 0,
      readyRepositories: 0,
      requestedRepositories,
      states,
    },
    gaps: [gap],
    resolvedSnapshots: [],
    trust: TRUST,
    warnings: [],
  };
}

/** The read deadline ended after graph status: a ready snapshot keeps its scope known, but no evidence was read. */
export function budgetExhaustedContextBriefGraphEvidence(statusReady: boolean): ContextBriefGraphEvidenceV1 {
  const evidence = unavailableContextBriefGraphEvidence('graph-read-budget-exhausted', 1);
  return statusReady
    ? {
        ...evidence,
        coverage: {...evidence.coverage, consideredRepositories: 1, readyRepositories: 1, states: {ready: 1}},
      }
    : evidence;
}

function unavailableReadyRepositoryGraphEvidence(
  status: CodeGraphStatus,
  gaps: readonly string[],
  warnings: readonly string[],
): ContextBriefGraphEvidenceV1 {
  const snapshot = status.readySnapshot;
  if (snapshot === undefined) return unavailableContextBriefGraphEvidence(gaps[0], 1, {missing: 1});
  const repositoryKey = compactText(status.identity.displayName, 160);
  const freshness =
    status.freshness === 'current' ? 'fresh' : status.freshness === 'stale' ? 'stale' : ('unknown' as const);
  return {
    ...(status.projectCoverage === undefined ? {} : {projectCoverage: status.projectCoverage}),
    cards: [],
    citationValidationFence: {
      kind: 'repository',
      repositoryId: status.identity.repositoryId,
      snapshotId: snapshot.id,
    },
    contracts: [],
    coverage: {
      complete: false,
      consideredRepositories: 1,
      readyRepositories: 1,
      requestedRepositories: 1,
      states: {[status.freshness]: 1},
    },
    gaps: stableGraphStrings(gaps),
    resolvedSnapshots: [
      {
        commit: snapshot.commit,
        dirty: snapshot.dirty,
        freshness,
        repositoryId: status.identity.repositoryId,
        repositoryKey,
        snapshotId: snapshot.id,
      },
    ],
    trust: TRUST,
    warnings: stableGraphStrings(warnings).slice(0, 16),
  };
}

function retryContextBriefGraphRead<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  budget: ContextBriefGraphReadBudget,
): Effect.Effect<A, E | ContextBriefGraphBudgetExhausted, R> {
  return Effect.suspend((): Effect.Effect<A, E | ContextBriefGraphBudgetExhausted, R> => {
    if (budget.primaryRemaining <= 0) return Effect.fail(ContextBriefGraphBudgetExhausted.make({}));
    budget.primaryRemaining -= 1;
    return effect.pipe(
      Effect.retry({
        schedule: Schedule.spaced(CONTEXT_BRIEF_GRAPH_READ_RETRY_MILLISECONDS),
        times: CONTEXT_BRIEF_GRAPH_READ_RETRIES,
        while: error => {
          if (!isCodeGraphStoreError(error) || !error.retryable || budget.remaining <= 0) return false;
          budget.remaining -= 1;
          return true;
        },
      }),
    );
  });
}

function stableGraphStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function repositoryContract(
  edge: CodeGraphEdge,
  rank: number,
  repositoryKey: string,
): readonly ContextBriefGraphContractV1[] {
  if (edge.sourceId === undefined || edge.targetId === undefined) return [];
  return [
    {
      authority: edge.provenance === 'heuristic' || edge.provenance === 'model' ? 'supporting' : 'authoritative',
      evidence: {line: edge.evidenceSpan.line, path: edge.evidencePath, repositoryKey},
      id: contractId([
        edge.sourceId,
        edge.relation,
        edge.targetId,
        repositoryKey,
        edge.evidencePath,
        String(edge.evidenceSpan.line),
      ]),
      provenance: edge.provenance,
      rank,
      relation: edge.relation,
      sourceRef: edge.sourceId,
      targetRef: edge.targetId,
    },
  ];
}

function uniqueContracts(contracts: readonly ContextBriefGraphContractV1[]): readonly ContextBriefGraphContractV1[] {
  const byId = new Map<string, ContextBriefGraphContractV1>();
  for (const contract of contracts) {
    const current = byId.get(contract.id);
    if (current === undefined || contract.rank < current.rank) byId.set(contract.id, contract);
  }
  return EffectArray.map(
    [...byId.values()].sort((left, right) => left.rank - right.rank || compareText(left.id, right.id)).slice(0, 64),
    (contract, rank) => ({...contract, rank}),
  );
}

function contractId(parts: readonly string[]): string {
  return `cbct_${Effect2.pipe(sha256HexSync(EffectArray.join(parts, '\u0000')), EffectString.slice(0, 24))}`;
}

function compactText(value: string, maximumBytes: number): string {
  const normalized = Effect2.pipe(value, EffectString.replace(/\s+/gu, ' '), EffectString.trim);
  if (new TextEncoder().encode(normalized).byteLength <= maximumBytes) return normalized;
  let prefix = '';
  for (const character of normalized) {
    if (new TextEncoder().encode(`${prefix}${character}…`).byteLength > maximumBytes) break;
    prefix += character;
  }
  return `${prefix}…`;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
