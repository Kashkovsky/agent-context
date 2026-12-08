import {RecallReadyReadBoundary, recallSemanticPreflightSchema, type RecallVectorReadModel} from './read_boundary.js';
import {
  CallerReadCancellation,
  hasReadCleanupUnconfirmed,
  isReadCleanupUnconfirmed,
  ReadDeadlineContext,
  readDeadlineRemaining,
} from '@threadnote/platform/read_deadline';
import {pipe as EffectArrayPipe} from 'effect';
import {Array as EffectArray} from 'effect';
import {Cause, DateTime, Effect, FileSystem, Option, Path, Result, Schema} from 'effect';
import {stripFragment} from '@threadnote/platform/string-boundaries';
import {MAX_RECALL_SELECTION_CANDIDATES, type RecallSelectionCandidate} from '@threadnote/recall/selection';
import {uriSegment} from '@threadnote/workspace/manifest';
import type {MemoryRecord, MemoryRelationType} from '@threadnote/memory/document';
import {
  buildRecallSections,
  exactRecallTerms,
  memoryUriProjectSegment,
  recallIndexPreselectionLimit,
  type ExactMatch,
  type RecallHit,
} from '@threadnote/recall/results';
import {rerankWithSelectedLocalModel} from '@threadnote/inference/models/inference';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {parseModelSelection, selectedEmbeddingModelId} from '@threadnote/inference/models/selection';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {loadRecallFeedback} from './feedback.js';
import {
  readRecallIndexData,
  readRecallIndexDataBatch,
  readRecallExactMatches,
  readRecallMemoryLinks,
  recallUriMatchesScopes,
} from './index.js';
import {recallWorkspaceScopeMatches} from './index/scope.js';
import {RECALL_RECENCY_CANDIDATE_RESERVE} from './index/query.js';
import {recallRankCandidateIsEligible, type RecallEligibilityPolicy} from './eligibility.js';
import {
  deduplicateLogicalRecallCandidates,
  originalQueryRequestsRecency,
  recallCandidateLogicalCorpusKey,
  rankRecallCandidates,
  recallCandidateMatchesWorkspaceBranch,
  type RecallCandidate,
  type RecallRankContext,
} from './rank.js';
import {recallLexicalTerms, recallTokens} from './tokenize.js';
import {normalizeRecallRerankerScore} from './reranker-score.js';
import {
  lexicalReadFailureWarning,
  lexicalIndexUnavailableWarning,
  recallReadStateWarnings,
  mergeRecallOperationalWarnings,
  type RecallOperationalWarning,
} from './warning.js';
import {
  emptyRecallSemanticScoresResult,
  loadRecallSemanticScoresResult,
  SEMANTIC_GENERATION_RETRY_LIMIT,
  semanticResultMatchesLexicalSnapshot,
  type RecallSemanticScoresResult,
} from './semantic_scores.js';
import {
  retrieveRecallMemoryConnections,
  type RecallMemoryConnectionsResult,
  type RetrieveRecallMemoryConnectionsInput,
} from './memory/connections.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface RecallRuntimeConfig {
  readonly account: string;
  readonly agentContextHome: string;
  readonly manifestPath?: string;
  readonly user: string;
}

export interface PrepareRecallSectionsInput<R> {
  readonly semanticPreflightModel?: RecallVectorReadModel;
  readonly allowExactRescue: boolean;
  readonly allowSemanticRescue?: boolean;
  readonly allowedUriScopes?: readonly string[];
  readonly candidateUris?: readonly string[];
  /** Closing a completed result needs current proof of only its shown URI window. */
  readonly closingCandidateUris?: readonly string[];
  readonly exactMatches: readonly ExactMatch[];
  readonly eligibility?: RecallEligibilityPolicy;
  readonly feedbackQuery: string;
  readonly includeInactive: boolean;
  readonly limit: number;
  readonly minimumScore?: number;
  readonly memoryRefs?: readonly string[];
  readonly passes: ReadonlyArray<readonly RecallHit[]>;
  readonly preferredUriScopes?: readonly string[];
  readonly project?: string;
  readonly query: string;
  readonly queryVariants?: readonly string[];
  readonly relationTypes?: readonly MemoryRelationType[];
  readonly readMemoryConnections?: (
    input: Omit<RetrieveRecallMemoryConnectionsInput<never>, 'readRecords'>,
  ) => Effect.Effect<RecallMemoryConnectionsResult, unknown, R>;
  readonly readRecords: (uris: readonly string[]) => Effect.Effect<readonly MemoryRecord[], unknown, R>;
  readonly rerankerCache?: RecallRerankerCache;
  readonly seedUris?: readonly string[];
  readonly semanticResult?: Option.Option<RecallSemanticScoresResult>;
  readonly semanticGenerationMismatchPolicy?: 'fallback' | 'reload';
  /** Current Git branch for explicit current-branch intent; structural rank context, never topical query text. */
  readonly workspaceBranch?: string;
  /** Structured, repo-relative component scope used for candidate sourcing and ranking, never as topical query text. */
  readonly workspaceScope?: string;
}

/** Bounded consumers keep a metadata allowance; foreground recall waits for metadata or its caller. */
export const RECALL_PREFLIGHT_METADATA_MILLISECONDS = 25;
export const prepareRecallSemanticPreflight = Effect.fn('recall.prepareSemanticPreflight')(function* (
  config: RecallRuntimeConfig,
) {
  if (Option.isNone(yield* Effect.serviceOption(RecallReadyReadBoundary))) return undefined;
  const deadline = yield* Effect.serviceOption(ReadDeadlineContext);
  const callerCancelled = yield* CallerReadCancellation;
  if (!callerCancelled && Option.isNone(deadline)) return undefined;
  const allowance =
    callerCancelled || Option.isNone(deadline)
      ? undefined
      : Math.min(RECALL_PREFLIGHT_METADATA_MILLISECONDS, yield* readDeadlineRemaining(deadline.value, 1100));
  if (allowance !== undefined && allowance <= 0) return undefined;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = yield* fs.open(path.join(config.agentContextHome, 'models', 'selection.json'));
      const info = yield* file.stat;
      if (info.type !== 'File' || info.size > 8192n) return undefined;
      const bytes = yield* file.readAlloc(8193);
      if (Option.isNone(bytes) || bytes.value.length !== Number(info.size) || bytes.value.length > 8192)
        return undefined;
      const raw = yield* Effect.try(() => new TextDecoder('utf-8', {fatal: true}).decode(bytes.value));
      const selected = parseModelSelection(raw);
      if (selected.status !== 'valid') return undefined;
      const id = selectedEmbeddingModelId(selected.selection, 'recall');
      if (id === undefined) return undefined;
      const catalog = yield* LocalModelCatalog;
      const manifest = yield* catalog.get(id);
      if (manifest.role !== 'embedding' || !manifest.dimensions) return undefined;
      const store = yield* LocalModelStore;
      if (!(yield* store.status(config.agentContextHome, manifest)).installed) return undefined;
      const model = {
        id: manifest.id,
        sha256: manifest.sha256,
        dimensions: manifest.dimensions,
        ...(manifest.promptPrefixes === undefined ? {} : {promptPrefixes: manifest.promptPrefixes}),
      } satisfies RecallVectorReadModel;
      return (yield* Schema.decodeEffect(recallSemanticPreflightSchema, {onExcessProperty: 'error'})({
        model,
        readiness: 'unknown',
      })).model;
    }),
  ).pipe(
    Effect.catchCauseIf(
      cause => !Cause.hasInterrupts(cause) && !hasReadCleanupUnconfirmed(cause),
      () => Effect.void,
    ),
    work =>
      allowance === undefined
        ? work
        : work.pipe(Effect.timeoutOrElse({duration: allowance, orElse: () => Effect.void})),
  );
});

const EXPANSION_VOCABULARY_LIMIT = 50;
const EXPANSION_VOCABULARY_INDEX_SAMPLE_LIMIT = 200;
const EXPANSION_VOCABULARY_RANKED_RESERVE = 25;
const EXPANSION_DESCRIPTION_TERM_LIMIT = 6;
const EXPANSION_DESCRIPTION_LENGTH_LIMIT = 80;
const EXPANSION_DESCRIPTION_SEPARATOR = ' :: ';
const MAX_DETERMINISTIC_QUERY_VARIANTS = 3;
const MINIMUM_QUERY_VARIANT_TERMS = 2;
const NATIVE_RERANK_CANDIDATE_LIMIT = 32;
const NATIVE_RERANK_DOCUMENT_LIMIT = 4_000;
const WORKSPACE_CANDIDATE_RESERVE_MAXIMUM = 16;
const WORKSPACE_CANDIDATE_RESERVE_MULTIPLIER = 2;
const CROSS_SCOPE_CANDIDATE_RESERVE_MAXIMUM = 4;
const CROSS_SCOPE_CANDIDATE_SELECTION_MAXIMUM = 16;
const SEMANTIC_CANDIDATE_RESERVE_MAXIMUM = 8;

export interface RecallCrossScopeLaneBudgets {
  readonly admissionLimit: number;
  readonly crossScopeReserve: number;
  readonly crossSelectionLimit: number;
  readonly protectedReserve: number;
}

/** Shared production/benchmark budgets for the bounded workspace candidate lanes. */
export function recallCrossScopeLaneBudgets(resultLimit: number): RecallCrossScopeLaneBudgets {
  const limit = Math.max(0, Math.floor(resultLimit));
  return {
    admissionLimit: limit === 0 ? 0 : recallIndexPreselectionLimit(limit),
    crossScopeReserve:
      limit === 0 ? 0 : Math.min(CROSS_SCOPE_CANDIDATE_RESERVE_MAXIMUM, Math.max(2, Math.ceil(limit / 2))),
    crossSelectionLimit: limit === 0 ? 0 : Math.min(CROSS_SCOPE_CANDIDATE_SELECTION_MAXIMUM, Math.max(4, limit * 2)),
    protectedReserve:
      limit === 0
        ? 0
        : Math.min(WORKSPACE_CANDIDATE_RESERVE_MAXIMUM, Math.max(1, limit * WORKSPACE_CANDIDATE_RESERVE_MULTIPLIER)),
  };
}

/** Query the dedicated sibling lane unless the broad topical query proved it returned every match. */
export function recallCrossScopeFallbackRequired(queryExhaustive: boolean | undefined): boolean {
  return queryExhaustive !== true;
}

export interface RecallRerankerCache {
  readonly scores: Map<string, number>;
  unavailable: boolean;
}

export function createRecallRerankerCache(): RecallRerankerCache {
  return {scores: new Map(), unavailable: false};
}

export function deterministicRecallQueryVariants(query: string): readonly string[] {
  const clauses = splitRecallQueryClauses(query);
  if (
    clauses.length < 2 ||
    EffectArray.some(clauses, clause => recallTokens(clause).length < MINIMUM_QUERY_VARIANT_TERMS)
  ) {
    return [];
  }
  return clauses.slice(0, MAX_DETERMINISTIC_QUERY_VARIANTS);
}

function splitRecallQueryClauses(query: string): readonly string[] {
  const clauses: string[] = [];
  for (const segment of Effect2.pipe(query, EffectString.replaceAll(',', ';'), EffectString.split(';'))) {
    const trimmed = Effect2.pipe(segment, EffectString.trim);
    if (!trimmed) continue;
    const segmentWords = Effect2.pipe(trimmed, EffectString.split(/\s+/u));
    const leadingWhitespace = segment[0] !== trimmed[0];
    const trailingWhitespace =
      Effect2.pipe(
        segment,
        EffectString.at(-1),
        Effect2.Option.getOrElse(() => undefined),
      ) !==
      Effect2.pipe(
        trimmed,
        EffectString.at(-1),
        Effect2.Option.getOrElse(() => undefined),
      );
    let words: string[] = [];
    const flush = (): void => {
      if (words.length > 0) clauses.push(EffectArray.join(words, ' '));
      words = [];
    };
    for (const [index, word] of segmentWords.entries()) {
      const normalized = Effect2.pipe(word, EffectString.toLowerCase);
      const surroundedByWhitespace =
        (index > 0 || leadingWhitespace) && (index < segmentWords.length - 1 || trailingWhitespace);
      if ((normalized === 'and' || normalized === 'or') && surroundedByWhitespace) flush();
      else if (word) words.push(word);
    }
    flush();
  }
  return clauses;
}

function recallQueryVariants(query: string, supplied: readonly string[] | undefined): readonly string[] {
  const seen = new Set([Effect2.pipe(query, EffectString.trim, EffectString.toLowerCase)]);
  const variants: string[] = [];
  for (const variant of [...deterministicRecallQueryVariants(query), ...(supplied ?? [])]) {
    const normalized = Effect2.pipe(variant, EffectString.trim);
    const key = Effect2.pipe(normalized, EffectString.toLowerCase);
    if (!normalized || seen.has(key)) continue;
    seen.add(key);
    variants.push(normalized);
  }
  return variants;
}

/**
 * Shared Effect orchestration for CLI and MCP recall. The entry points remain
 * responsible for their search passes and rendering, while record hydration,
 * feedback, local-index loading, and hybrid ranking follow one implementation.
 */
export const prepareRecallSections = Effect.fn('recall.prepareSections')(function* <R>(
  config: RecallRuntimeConfig,
  input: PrepareRecallSectionsInput<R>,
) {
  let operationalWarnings: readonly RecallOperationalWarning[] = [];
  const rerank = (candidates: readonly RecallCandidate[]) =>
    input.closingCandidateUris !== undefined
      ? Effect.succeed(applyCachedRerankerScores(candidates, input.rerankerCache))
      : applySelectedNativeReranker(config.agentContextHome, input.query, candidates, input.rerankerCache).pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              if (input.rerankerCache) input.rerankerCache.unavailable = true;
              return applyCachedRerankerScores(candidates, input.rerankerCache);
            }),
          ),
        );
  let semanticResult =
    input.semanticResult === undefined
      ? yield* loadRecallSemanticScoresResult(
          config,
          input.query,
          input.limit,
          input.eligibility,
          input.allowedUriScopes,
        )
      : Option.getOrElse(input.semanticResult, emptyRecallSemanticScoresResult);
  for (let retry = 0; ; retry += 1) {
    const prepared = yield* prepareRecallSectionsAttempt(config, input, semanticResult, rerank);
    operationalWarnings = mergeRecallOperationalWarnings(operationalWarnings, prepared.operationalWarnings);
    if (yield* semanticResultMatchesLexicalSnapshot(config, semanticResult, prepared.generations)) {
      return {...prepared.sections, operationalWarnings, semanticResult};
    }
    if (input.semanticGenerationMismatchPolicy === 'fallback' || retry >= SEMANTIC_GENERATION_RETRY_LIMIT) {
      const lexicalOnly = yield* prepareRecallSectionsAttempt(
        config,
        input,
        emptyRecallSemanticScoresResult(semanticResult.warning),
        rerank,
      );
      return {
        ...lexicalOnly.sections,
        operationalWarnings: mergeRecallOperationalWarnings(operationalWarnings, lexicalOnly.operationalWarnings),
        semanticResult: emptyRecallSemanticScoresResult(semanticResult.warning),
      };
    }
    semanticResult = yield* loadRecallSemanticScoresResult(
      config,
      input.query,
      input.limit,
      input.eligibility,
      input.allowedUriScopes,
    );
  }
});

/** Complete model-free preparation; the final semantic fence remains after hydration and ranking. */
export const prepareRecallSectionsWithoutInference = Effect.fn('recall.prepareSectionsWithoutInference')(function* <R>(
  config: RecallRuntimeConfig,
  input: PrepareRecallSectionsInput<R>,
  semanticResult: RecallSemanticScoresResult,
  cachedScores: (candidates: readonly RecallCandidate[]) => readonly RecallCandidate[],
) {
  const prepared = yield* prepareRecallSectionsAttempt(config, input, semanticResult, candidates =>
    Effect.succeed(cachedScores(candidates)),
  );
  if (yield* semanticResultMatchesLexicalSnapshot(config, semanticResult, prepared.generations))
    return {...prepared.sections, operationalWarnings: prepared.operationalWarnings, semanticResult};
  const lexical = emptyRecallSemanticScoresResult(semanticResult.warning);
  const fallback = yield* prepareRecallSectionsAttempt(config, input, lexical, candidates =>
    Effect.succeed(cachedScores(candidates)),
  );
  return {
    ...fallback.sections,
    operationalWarnings: mergeRecallOperationalWarnings(prepared.operationalWarnings, fallback.operationalWarnings),
    semanticResult: lexical,
  };
});

const prepareRecallSectionsAttempt = Effect.fn('recall.prepareSectionsAttempt')(function* <R, R2>(
  config: RecallRuntimeConfig,
  input: PrepareRecallSectionsInput<R>,
  semanticResult: RecallSemanticScoresResult,
  rerank: (candidates: readonly RecallCandidate[]) => Effect.Effect<readonly RecallCandidate[], never, R2>,
) {
  const memoryConnections: RecallMemoryConnectionsResult | undefined = input.memoryRefs?.length
    ? yield* (
        input.readMemoryConnections ??
        (options => retrieveRecallMemoryConnections(config, {...options, readRecords: input.readRecords}))
      )({
        allowedUriScopes: input.allowedUriScopes?.length
          ? [...input.allowedUriScopes]
          : [`threadnote://user/${uriSegment(config.user)}/memories`],
        eligibility: input.eligibility,
        includeHistorical: input.includeInactive,
        limit: input.limit,
        memoryRefs: input.memoryRefs,
        relationTypes: input.relationTypes,
      })
    : undefined;
  const navigationOnly = Effect2.pipe(input.query, EffectString.trim).length === 0 && memoryConnections !== undefined;
  const semanticScores = Option.getOrUndefined(semanticResult.scores);
  const rankingUris = [
    ...new Set([
      ...EffectArrayPipe(input.passes, __effectArrayValues =>
        EffectArray.flatMap(__effectArrayValues, (pass, __effectArrayIndex) =>
          __effectArrayIndex in __effectArrayValues
            ? EffectArray.map(pass, hit => Effect2.pipe(hit.uri, EffectString.replace(/#.*$/, '')))
            : [],
        ),
      ),
      ...EffectArray.map(input.exactMatches, match => Effect2.pipe(match.uri, EffectString.replace(/#.*$/, ''))),
      ...(input.closingCandidateUris ?? []),
      ...(!navigationOnly && input.closingCandidateUris === undefined ? (semanticScores?.keys() ?? []) : []),
      ...Option.getOrElse(
        Option.map(Option.fromNullishOr(memoryConnections?.candidates), candidates =>
          EffectArray.map(candidates, candidate => candidate.uri),
        ),
        () => [],
      ),
    ]),
  ];
  const records = yield* input.readRecords(rankingUris);
  const now = yield* DateTime.nowAsDate;
  const queryVariants = recallQueryVariants(input.query, input.queryVariants);
  const closingRead = input.closingCandidateUris !== undefined;
  const indexQueries = navigationOnly ? [] : closingRead ? [''] : [input.query, ...queryVariants];
  const scopeSets: ReadonlyArray<readonly string[] | undefined> = closingRead
    ? [input.allowedUriScopes]
    : input.allowedUriScopes?.length
      ? [input.allowedUriScopes]
      : input.preferredUriScopes?.length
        ? [input.preferredUriScopes, undefined]
        : [undefined];
  const indexCandidateLimit = closingRead ? 0 : recallIndexPreselectionLimit(input.limit);
  const recencyIntent = !closingRead && originalQueryRequestsRecency(input.query);
  const laneBudgets = recallCrossScopeLaneBudgets(input.limit);
  const topicalIndexSelections = EffectArray.flatMap(indexQueries, (indexQuery, __effectArrayIndex) =>
    __effectArrayIndex in indexQueries
      ? EffectArray.map(scopeSets, allowedUriScopes => ({
          allowedUriScopes,
          eligibility: input.eligibility,
          limit: indexCandidateLimit,
          query: indexQuery,
          recencyIntent,
          requiredUris: rankingUris,
        }))
      : [],
  );
  const workspaceScope = navigationOnly
    ? undefined
    : Effect2.pipe(input.workspaceScope, effectOptionalString =>
        effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
      );
  const workspaceIndexSelections =
    workspaceScope && !closingRead
      ? EffectArray.map(scopeSets, allowedUriScopes => ({
          allowedUriScopes,
          eligibility: input.eligibility,
          limit: indexCandidateLimit,
          query: input.query,
          requiredUris: rankingUris,
          workspaceScope,
        }))
      : [];
  const workspaceBranch = navigationOnly
    ? undefined
    : Effect2.pipe(input.workspaceBranch, effectOptionalString =>
        effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
      );
  const branchIndexSelections =
    workspaceBranch && !closingRead
      ? EffectArray.map(scopeSets, allowedUriScopes => ({
          allowedUriScopes,
          eligibility: input.eligibility,
          limit: indexCandidateLimit,
          query: `${input.query} ${workspaceBranch}`,
          requiredUris: rankingUris,
        }))
      : [];
  const closingExactTerms = closingRead ? exactRecallTerms(input.query) : [];
  const closingExactUris = EffectArray.map(
    EffectArray.filter(input.closingCandidateUris ?? [], uri => recallUriMatchesScopes(uri, input.allowedUriScopes)),
    stripFragment,
  );
  const [feedbackByUri, recallIndexResult, exactResult] = yield* Effect.all(
    [
      loadRecallFeedback(config.agentContextHome, {
        now,
        project: input.project,
        query: input.feedbackQuery,
      }),
      readRecallIndexDataBatch(config, {
        includeInactive: input.includeInactive,
        selections: [...topicalIndexSelections, ...workspaceIndexSelections, ...branchIndexSelections],
      }).pipe(Effect.result),
      closingExactTerms.length > 0 && closingExactUris.length > 0
        ? readRecallExactMatches(config, {
            eligibility: input.eligibility,
            includeInactive: input.includeInactive,
            limitPerTerm: 25,
            terms: closingExactTerms,
            uriScopes: closingExactUris,
          }).pipe(Effect.result)
        : Effect.succeed(closingRead ? [] : input.exactMatches).pipe(Effect.result),
    ],
    {concurrency: 3},
  );
  if (Result.isFailure(recallIndexResult) && isReadCleanupUnconfirmed(recallIndexResult.failure))
    return yield* Effect.fail(recallIndexResult.failure);
  if (Result.isFailure(exactResult) && isReadCleanupUnconfirmed(exactResult.failure))
    return yield* Effect.fail(exactResult.failure);
  const recallIndexes = Result.isSuccess(recallIndexResult) ? recallIndexResult.success : [];
  const operationalWarnings = [
    ...mergeRecallOperationalWarnings(
      Result.isFailure(recallIndexResult) ? [lexicalReadFailureWarning(recallIndexResult.failure)] : [],
      ...EffectArray.map(recallIndexes, index => recallReadStateWarnings(index.readState)),
      recallReadStateWarnings(memoryConnections?.readState),
    ),
  ];
  if (Result.isFailure(exactResult)) operationalWarnings.push(lexicalReadFailureWarning(exactResult.failure));
  const flattenedRecallIndexes = recallIndexes;
  const generations = [
    ...new Set(
      EffectArray.flatMap(flattenedRecallIndexes, (index, effectFlatMapIndex) =>
        effectFlatMapIndex in flattenedRecallIndexes ? (index?.generation ? [index.generation] : []) : [],
      ),
    ),
  ];
  const topicalRecallIndexes = flattenedRecallIndexes.slice(0, topicalIndexSelections.length);
  const broadTopicalRecallIndexes = EffectArray.map(
    indexQueries,
    (_query, index) => topicalRecallIndexes[index * scopeSets.length + Math.max(0, scopeSets.length - 1)],
  );
  const workspaceSelectionEnd = topicalIndexSelections.length + workspaceIndexSelections.length;
  const workspaceRecallIndexes = flattenedRecallIndexes.slice(topicalIndexSelections.length, workspaceSelectionEnd);
  const branchRecallIndexes = flattenedRecallIndexes.slice(workspaceSelectionEnd);
  const recallIndex = Option.getOrUndefined(EffectArray.findFirst(topicalRecallIndexes, index => index !== undefined));
  const topicalRecallIndexCandidateSets = EffectArray.map(topicalRecallIndexes, index => index?.candidates ?? []);
  const recentRecallIndexCandidateSets = EffectArray.map(topicalRecallIndexes, index => index?.recentCandidates ?? []);
  const workspaceRecallIndexCandidateSets = EffectArray.map(workspaceRecallIndexes, index => index?.candidates ?? []);
  const branchRecallIndexCandidateSets = EffectArray.map(branchRecallIndexes, index => index?.candidates ?? []);
  const recallIndexCandidateSets = [
    ...topicalRecallIndexCandidateSets,
    ...workspaceRecallIndexCandidateSets,
    ...branchRecallIndexCandidateSets,
  ];
  const withSemanticScore = (candidate: RecallCandidate): RecallCandidate => {
    const semantic = semanticScores?.get(Effect2.pipe(candidate.uri, EffectString.replace(/#.*$/, '')));
    return semantic === undefined ? candidate : {...candidate, semantic};
  };
  const prioritizedWorkspaceCandidates = workspaceScope
    ? prioritizeWorkspaceRecallCandidates(
        input.query,
        EffectArray.map(mergeRecallIndexCandidates(workspaceRecallIndexCandidateSets), withSemanticScore),
        {
          includeInactive: input.includeInactive,
          now,
          project: input.project,
          eligibility: input.eligibility,
          queryVariants,
          workspaceScope,
        },
      )
    : [];
  const prioritizedBranchCandidates = workspaceBranch
    ? prioritizeBranchRecallCandidates(
        input.query,
        EffectArray.map(mergeRecallIndexCandidates(branchRecallIndexCandidateSets), withSemanticScore),
        {
          includeInactive: input.includeInactive,
          now,
          project: input.project,
          queryVariants,
          workspaceBranch,
        },
      )
    : [];
  const topicalCrossScopeCandidates = workspaceScope
    ? prioritizeCrossScopeRecallCandidates(
        input.query,
        EffectArray.map(mergeRecallIndexCandidates(topicalRecallIndexCandidateSets), withSemanticScore),
        {
          includeInactive: input.includeInactive,
          now,
          project: input.project,
          eligibility: input.eligibility,
          queryVariants,
          workspaceScope,
        },
      )
    : [];
  const prioritizedRecentCandidates = recencyIntent
    ? EffectArray.map(
        rankRecallCandidates(
          input.query,
          EffectArray.map(mergeRecallIndexCandidates(recentRecallIndexCandidateSets), withSemanticScore),
          {
            eligibility: input.eligibility,
            includeInactive: input.includeInactive,
            now,
            project: input.project,
            queryVariants,
            workspaceBranch: input.workspaceBranch,
            workspaceScope,
          },
        ).results,
        result => result.candidate,
      )
    : [];
  const shouldLoadCrossScopeFallback =
    !closingRead &&
    Result.isSuccess(recallIndexResult) &&
    workspaceScope !== undefined &&
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Preserve optional-chain behavior for the optional project scope.
    (input.eligibility !== undefined || (input.project?.trim().length ?? 0) > 0) &&
    EffectArray.some(broadTopicalRecallIndexes, index => recallCrossScopeFallbackRequired(index?.queryExhaustive));
  const crossScopeFallbackResult = shouldLoadCrossScopeFallback
    ? yield* readRecallIndexData(config, {
        // An explicit URI restriction is a hard authorization boundary. Soft
        // preferred scopes already received their own topical pass above; the
        // one fallback query searches the authorized global corpus so the
        // preference cannot double the expensive sibling selection.
        allowedUriScopes: input.allowedUriScopes?.length ? input.allowedUriScopes : undefined,
        eligibility: input.eligibility,
        includeInactive: input.includeInactive,
        limit: laneBudgets.crossSelectionLimit,
        project: input.eligibility === undefined ? input.project : undefined,
        // Query variants are topical evidence too. Combining them keeps this
        // to one bounded sibling selection while rescuing a relevant memory
        // whose wording is reachable only through an approved rewrite.
        query: EffectArray.join(indexQueries, ' '),
        workspaceScope,
        workspaceScopeMode: 'sibling',
      }).pipe(Effect.result)
    : undefined;
  const crossScopeFallbackCandidates =
    workspaceScope && crossScopeFallbackResult && Result.isSuccess(crossScopeFallbackResult)
      ? prioritizeCrossScopeRecallCandidates(input.query, crossScopeFallbackResult.success.candidates, {
          includeInactive: input.includeInactive,
          now,
          project: input.project,
          eligibility: input.eligibility,
          queryVariants,
          workspaceScope,
        })
      : [];
  const prioritizedCrossScopeCandidates = workspaceScope
    ? prioritizeCrossScopeRecallCandidates(
        input.query,
        mergeRecallIndexCandidates([topicalCrossScopeCandidates, crossScopeFallbackCandidates]),
        {
          includeInactive: input.includeInactive,
          now,
          project: input.project,
          eligibility: input.eligibility,
          queryVariants,
          workspaceScope,
        },
      )
    : [];
  if (crossScopeFallbackResult && Result.isFailure(crossScopeFallbackResult)) {
    operationalWarnings.push(lexicalIndexUnavailableWarning());
  }
  if (
    crossScopeFallbackResult &&
    Result.isSuccess(crossScopeFallbackResult) &&
    crossScopeFallbackResult.success.generation &&
    !generations.includes(crossScopeFallbackResult.success.generation)
  ) {
    generations.push(crossScopeFallbackResult.success.generation);
  }
  const reserveSemanticCandidates = !navigationOnly && !closingRead && (semanticScores?.size ?? 0) > 0;
  const selectedUris =
    reserveSemanticCandidates && input.candidateUris
      ? new Set(EffectArray.map(input.candidateUris, stripFragment))
      : undefined;
  const semanticCandidates = mergeRecallCandidateLanes(
    [EffectArray.map(mergeRecallIndexCandidates(topicalRecallIndexCandidateSets), withSemanticScore)],
    [memoryConnections?.candidates ?? [], prioritizedBranchCandidates, prioritizedWorkspaceCandidates],
    [prioritizedCrossScopeCandidates],
    {
      admissionLimit: input.closingCandidateUris?.length ?? indexCandidateLimit,
      crossScopeReserve: laneBudgets.crossScopeReserve,
      protectedReserve: Math.max(laneBudgets.protectedReserve, memoryConnections?.candidates.length ?? 0),
      recencyCandidateSets: [prioritizedRecentCandidates],
      recencyReserve: RECALL_RECENCY_CANDIDATE_RESERVE,
      semanticReserve: reserveSemanticCandidates
        ? {
            limit: Math.min(input.limit, SEMANTIC_CANDIDATE_RESERVE_MAXIMUM),
            isEligible: candidate =>
              (selectedUris === undefined || selectedUris.has(stripFragment(candidate.uri))) &&
              recallUriMatchesScopes(candidate.uri, input.allowedUriScopes) &&
              recallRuntimeCandidateIsEligible(candidate, input.eligibility),
          }
        : undefined,
    },
  );
  const indexedCandidates = navigationOnly && !closingRead ? semanticCandidates : yield* rerank(semanticCandidates);
  const unreadIndexedMemoryUris = unreadIndexedMemoryRecordUris(indexedCandidates, records);
  const [supersedesResult, extraRecords] = yield* Effect.all(
    [
      readRecallSupersedesEdges(config, indexedCandidates, input).pipe(Effect.result),
      unreadIndexedMemoryUris.length > 0 ? input.readRecords(unreadIndexedMemoryUris) : Effect.succeed([]),
    ],
    {concurrency: 2},
  );
  // Without proved edges, recall still answers; candidate relations still collapse a visible chain.
  if (Result.isFailure(supersedesResult)) operationalWarnings.push(lexicalReadFailureWarning(supersedesResult.failure));
  const supersedesEdges = Result.isSuccess(supersedesResult) ? supersedesResult.success : [];
  const liveRecords = extraRecords.length > 0 ? [...records, ...extraRecords] : records;
  const liveRecordUris = new Set(EffectArray.map(liveRecords, record => stripFragment(record.uri)));
  const absentMemoryUris = EffectArray.filter(
    [...new Set([...rankingUris, ...unreadIndexedMemoryUris])],
    uri => EffectString.includes('/memories/')(uri) && !liveRecordUris.has(stripFragment(uri)),
  );
  const expansionCandidates = EffectArrayPipe(
    mergeRecallExpansionCandidates(recallIndexCandidateSets, rankingUris, topicalRecallIndexCandidateSets.length),
    __effectArrayValues =>
      EffectArray.filter(
        __effectArrayValues,
        (candidate, __effectArrayIndex2) =>
          __effectArrayIndex2 in __effectArrayValues && recallRuntimeCandidateIsEligible(candidate, input.eligibility),
      ),
  );
  const sections = buildRecallSections(
    input.passes,
    Result.isSuccess(exactResult) ? exactResult.success : [],
    input.limit,
    {
      absentMemoryUris,
      allowExactRescue: input.allowExactRescue,
      allowSemanticRescue: input.allowSemanticRescue,
      allowedUriScopes: input.allowedUriScopes,
      candidateUris: input.candidateUris,
      closingDenseScores: closingRead ? semanticScores : undefined,
      corpusStatistics: workspaceScope ? undefined : recallIndex?.corpusStatistics,
      eligibility: input.eligibility,
      feedbackByUri,
      includeInactive: input.includeInactive,
      indexedCandidates,
      minimumScore: input.minimumScore,
      now,
      project: input.project,
      query: input.query,
      queryVariants,
      records: liveRecords,
      protectedUris: Option.getOrUndefined(
        Option.map(Option.fromNullishOr(memoryConnections?.candidates), candidates =>
          EffectArray.map(candidates, candidate => candidate.uri),
        ),
      ),
      seedUris: input.seedUris,
      supersedesEdges,
      workspaceBranch: input.workspaceBranch,
      workspaceScope,
    },
  );
  return {
    generations,
    operationalWarnings,
    sections: {...sections, expansionCandidates, ...(memoryConnections ? {memoryConnections} : {})},
  };
});

const SUPERSEDER_LINKS_PER_CANDIDATE = 2;

/** One bounded incoming-link read; the index proves each current, eligible active source before it returns a link. */
const readRecallSupersedesEdges = Effect.fn('recall.readSupersedesEdges')(function* <R>(
  config: RecallRuntimeConfig,
  candidates: readonly RecallCandidate[],
  input: PrepareRecallSectionsInput<R>,
) {
  const memoryIds = [
    ...new Set(
      EffectArray.flatMap(candidates, candidate =>
        candidate.memoryId !== undefined && (candidate.status ?? 'active') === 'active' ? [candidate.memoryId] : [],
      ),
    ),
  ];
  if (memoryIds.length === 0) return [];
  const links = yield* readRecallMemoryLinks(config, {
    allowedUriScopes: input.allowedUriScopes?.length ? input.allowedUriScopes : undefined,
    directions: ['incoming'],
    eligibility: input.eligibility,
    includeInactive: false,
    limit: memoryIds.length * SUPERSEDER_LINKS_PER_CANDIDATE,
    limitPerSeed: SUPERSEDER_LINKS_PER_CANDIDATE,
    memorySeeds: EffectArray.map(memoryIds, (memoryId, requestedOrdinal) => ({memoryId, requestedOrdinal})),
    relationTypes: ['supersedes'],
    sourceCurrentAt: yield* DateTime.nowAsDate,
  });
  return EffectArray.flatMap(links, ({sourceMemoryId, targetMemoryId}) =>
    targetMemoryId === undefined ? [] : [{sourceMemoryId, targetMemoryId}],
  );
});

/** Reuse the existing cache from the completed authorized baseline before closing reads. */
export const warmRecallReranker = Effect.fn('recall.warmReranker')(function* (
  home: string,
  query: string,
  candidates: readonly RecallCandidate[],
  cache: RecallRerankerCache,
) {
  yield* applySelectedNativeReranker(home, query, candidates, cache).pipe(
    Effect.catchIf(
      error => !isReadCleanupUnconfirmed(error),
      () =>
        Effect.sync(() => {
          cache.unavailable = true;
        }),
    ),
  );
});

const applySelectedNativeReranker = Effect.fn('recall.applySelectedNativeReranker')(function* (
  home: string,
  query: string,
  candidates: readonly RecallCandidate[],
  cache?: RecallRerankerCache,
) {
  const shortlist = candidates.slice(0, NATIVE_RERANK_CANDIDATE_LIMIT);
  if (shortlist.length === 0) return candidates;
  const missing = EffectArray.filter(shortlist, candidate => !cache?.scores.has(rerankerCacheKey(candidate)));
  if (missing.length === 0 || cache?.unavailable === true) {
    return applyCachedRerankerScores(candidates, cache);
  }
  const scores = yield* rerankWithSelectedLocalModel(
    home,
    query,
    EffectArray.map(missing, candidate =>
      Effect2.pipe(candidate.text, EffectString.slice(0, NATIVE_RERANK_DOCUMENT_LIMIT)),
    ),
  );
  if (!scores) {
    if (cache) cache.unavailable = true;
    return applyCachedRerankerScores(candidates, cache);
  }
  const scoresByKey = cache?.scores ?? new Map<string, number>();
  for (const [index, candidate] of missing.entries()) {
    scoresByKey.set(rerankerCacheKey(candidate), normalizeRecallRerankerScore(scores[index] ?? 0));
  }
  return applyCachedRerankerScores(candidates, {scores: scoresByKey, unavailable: false});
});

function applyCachedRerankerScores(
  candidates: readonly RecallCandidate[],
  cache: RecallRerankerCache | undefined,
): readonly RecallCandidate[] {
  if (!cache || cache.scores.size === 0) return candidates;
  return EffectArray.map(candidates, candidate => {
    const reranker = cache.scores.get(rerankerCacheKey(candidate));
    return reranker === undefined ? candidate : {...candidate, reranker};
  });
}

function rerankerCacheKey(candidate: RecallCandidate): string {
  return `${candidate.uri}\u0000${candidate.text}`;
}

function unreadIndexedMemoryRecordUris(
  indexedCandidates: readonly RecallCandidate[],
  records: readonly MemoryRecord[],
): readonly string[] {
  const live = new Set(EffectArray.map(records, record => Effect2.pipe(record.uri, EffectString.replace(/#.*$/, ''))));
  const unread = new Set<string>();
  for (const candidate of indexedCandidates) {
    for (const uri of [candidate.uri, ...(candidate.equivalentUris ?? [])]) {
      const documentUri = Effect2.pipe(uri, EffectString.replace(/#.*$/, ''));
      if (Effect2.pipe(documentUri, EffectString.includes('/memories/')) && !live.has(documentUri)) {
        unread.add(documentUri);
      }
    }
  }
  return [...unread];
}

export function buildRecallSelectionCandidates(
  ranked: readonly RecallHit[],
  indexedCandidates: readonly RecallCandidate[],
  limit: number,
): readonly RecallSelectionCandidate[] {
  const indexedByUri = new Map(
    EffectArray.map(indexedCandidates, candidate => [stripFragment(candidate.uri), candidate]),
  );
  return EffectArray.map(ranked.slice(0, Math.min(limit, MAX_RECALL_SELECTION_CANDIDATES)), (hit, index) => {
    const uri = stripFragment(hit.uri);
    const indexed = indexedByUri.get(uri);
    const uriTopic = Effect2.pipe(uri, __effectPipeInput => {
      const __effectPipeStage0 = Effect2.pipe(
        __effectPipeInput,
        EffectString.slice(
          Effect2.pipe(
            uri,
            EffectString.lastIndexOf('/'),
            Effect2.Option.getOrElse(() => -1),
          ) + 1,
        ),
      );
      const __effectPipeStage1 = Effect2.pipe(__effectPipeStage0, EffectString.replace(/\.[a-z0-9]+$/i, ''));
      return __effectPipeStage1;
    });
    const project =
      indexed?.fields?.project ??
      memoryUriProjectSegment(uri) ??
      /^threadnote:\/\/resources\/repos\/([^/]+)/.exec(uri)?.[1];
    const fields = EffectArray.filter(
      [
        `category=${hit.category}`,
        project ? `project=${project}` : undefined,
        `topic=${indexed?.fields?.topic ?? uriTopic}`,
        indexed?.fields?.workspaceScope ? `workspace_scope=${indexed.fields.workspaceScope}` : undefined,
        indexed?.fields?.title ? `title=${indexed.fields.title}` : undefined,
        indexed?.fields?.keywords?.length ? `keywords=${EffectArray.join(indexed.fields.keywords, ', ')}` : undefined,
      ],
      (field): field is string => field !== undefined,
    );
    const excerpt = recallSelectionExcerpt(indexed?.text || hit.snippet || '');
    return {
      id: `c${index + 1}`,
      summary: EffectArray.join(
        EffectArray.filter(
          [...fields, excerpt ? `excerpt=${excerpt}` : undefined],
          (part): part is string => part !== undefined,
        ),
        ' | ',
      ),
      uri,
    };
  });
}

export function buildRecallIndexSelectionCandidates(
  indexedCandidates: readonly RecallCandidate[],
  project: string | undefined,
  limit: number,
  eligibility?: RecallEligibilityPolicy,
): readonly RecallSelectionCandidate[] {
  const normalizedProject = Effect2.pipe(
    project,
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
  );
  const candidates = EffectArray.filter(
    indexedCandidates,
    (candidate, __effectArrayIndex2) =>
      __effectArrayIndex2 in indexedCandidates &&
      (eligibility === undefined
        ? !normalizedProject ||
          Effect2.pipe(
            candidate.fields?.project,
            effectOptionalString =>
              effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
            effectOptionalString =>
              effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
          ) === normalizedProject
        : recallRuntimeCandidateIsEligible(candidate, eligibility)),
  );
  return EffectArray.map(candidates.slice(0, Math.min(limit, MAX_RECALL_SELECTION_CANDIDATES)), (candidate, index) => {
    const uri = Effect2.pipe(candidate.uri, EffectString.replace(/#.*$/, ''));
    const uriTopic = Effect2.pipe(uri, __effectPipeInput => {
      const __effectPipeStage0 = Effect2.pipe(
        __effectPipeInput,
        EffectString.slice(
          Effect2.pipe(
            uri,
            EffectString.lastIndexOf('/'),
            Effect2.Option.getOrElse(() => -1),
          ) + 1,
        ),
      );
      const __effectPipeStage1 = Effect2.pipe(__effectPipeStage0, EffectString.replace(/\.[a-z0-9]+$/i, ''));
      return __effectPipeStage1;
    });
    const fields = EffectArray.filter(
      [
        candidate.kind ? `kind=${candidate.kind}` : 'category=resource',
        candidate.fields?.project ? `project=${candidate.fields.project}` : undefined,
        `topic=${candidate.fields?.topic ?? uriTopic}`,
        candidate.fields?.workspaceScope ? `workspace_scope=${candidate.fields.workspaceScope}` : undefined,
        candidate.fields?.title ? `title=${candidate.fields.title}` : undefined,
        candidate.fields?.keywords?.length
          ? `keywords=${EffectArray.join(candidate.fields.keywords, ', ')}`
          : undefined,
      ],
      (field): field is string => field !== undefined,
    );
    const excerpt = recallSelectionExcerpt(candidate.text);
    return {
      id: `c${index + 1}`,
      summary: EffectArray.join(
        EffectArray.filter(
          [...fields, excerpt ? `excerpt=${excerpt}` : undefined],
          (part): part is string => part !== undefined,
        ),
        ' | ',
      ),
      uri,
    };
  });
}

export function recallSelectionQueries(
  candidates: readonly RecallSelectionCandidate[],
  indexedCandidates: readonly RecallCandidate[],
  selectedIds: readonly string[],
  originalQuery: string,
  limit: number,
): readonly string[] {
  const selectedUris = new Set(
    EffectArray.map(
      EffectArray.filter(candidates, candidate => selectedIds.includes(candidate.id)),
      candidate => candidate.uri,
    ),
  );
  const queryTerms = new Map(
    EffectArrayPipe(recallTokens(originalQuery), __effectArrayValues =>
      EffectArray.flatMap(__effectArrayValues, (term, __effectArrayIndex) => {
        if (!(__effectArrayIndex in __effectArrayValues)) return [];
        const weight = /^\p{Lu}[\p{Lu}\p{N}_.-]{2,}$/u.test(term) ? 4 : 1;
        return EffectArray.map(recallLexicalTerms(term), normalized => [normalized, weight] as const);
      }),
    ),
  );
  const selectedCandidates = EffectArray.filter(
    EffectArray.map(indexedCandidates, (candidate, index) => {
      const fieldTerms = new Set(
        recallLexicalTerms(
          EffectArray.join(
            EffectArray.filter(
              [candidate.fields?.topic, candidate.fields?.title, ...(candidate.fields?.keywords ?? [])],
              (value): value is string => value !== undefined,
            ),
            ' ',
          ),
        ),
      );
      const bodyTerms = new Set(recallLexicalTerms(candidate.text));
      return {
        candidate,
        index,
        overlap: EffectArray.reduce(
          [...queryTerms],
          0,
          (score, [term, weight]) =>
            score + (fieldTerms.has(term) ? weight * 2 : 0) + (bodyTerms.has(term) ? weight : 0),
        ),
      };
    }),
    ({candidate}) => selectedUris.has(Effect2.pipe(candidate.uri, EffectString.replace(/#.*$/, ''))),
  ).sort((left, right) => right.overlap - left.overlap || left.index - right.index);
  const seen = new Set<string>();
  const queries: string[] = [];
  for (const {candidate} of selectedCandidates) {
    const query =
      Effect2.pipe(candidate.fields?.topic, effectOptionalString =>
        effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
      ) ||
      Effect2.pipe(candidate.fields?.title, effectOptionalString =>
        effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
      );
    const key = Effect2.pipe(query, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
    );
    if (!query || !key || seen.has(key)) continue;
    seen.add(key);
    queries.push(query);
    if (queries.length === limit) break;
  }
  return queries;
}

function recallSelectionExcerpt(value: string): string {
  const terms: string[] = [];
  let previous = '';
  for (const term of Effect2.pipe(
    value,
    EffectString.replace(/\s+/g, ' '),
    EffectString.trim,
    EffectString.split(' '),
  )) {
    const key = Effect2.pipe(term, EffectString.toLowerCase);
    if (!term || key === previous) continue;
    terms.push(term);
    previous = key;
  }
  return Effect2.pipe(EffectArray.join(terms, ' '), EffectString.slice(0, 240), EffectString.trim);
}

export function recallSelectionAnchorIds(
  candidates: readonly RecallSelectionCandidate[],
  ranked: readonly RecallHit[],
): readonly string[] {
  const idByUri = new Map(EffectArray.map(candidates, candidate => [candidate.uri, candidate.id]));
  const limited = ranked.slice(0, 2);
  const anchorHits = EffectArray.filter(limited, (hit, index) => {
    if (!(index in limited)) return false;
    const warnings = hit.rankWarnings;
    return (
      warnings === undefined ||
      !EffectArray.some(
        warnings,
        (warning, warningIndex) =>
          warningIndex in warnings && Effect2.pipe(warning, EffectString.includes('lexical-only')),
      )
    );
  });
  const anchorIds = EffectArray.map(anchorHits, hit =>
    idByUri.get(Effect2.pipe(hit.uri, EffectString.replace(/#.*$/, ''))),
  );
  return EffectArray.filter(anchorIds, (id): id is string => id !== undefined);
}

export function selectedRecallCandidateUris(
  candidates: readonly RecallSelectionCandidate[],
  selectedIds: readonly string[],
  anchorIds: readonly string[] = [],
): readonly string[] {
  const selected = new Set([...anchorIds, ...selectedIds]);
  return EffectArray.map(
    EffectArray.filter(candidates, candidate => selected.has(candidate.id)).slice(0, 8),
    candidate => candidate.uri,
  );
}

export const loadRecallExpansionVocabulary = Effect.fn('recall.loadExpansionVocabulary')(function* (
  config: RecallRuntimeConfig,
  input: {
    readonly allowedUriScopes?: readonly string[];
    readonly eligibility?: RecallEligibilityPolicy;
    readonly includeInactive: boolean;
    readonly project?: string;
    readonly rankedCandidates?: readonly RecallCandidate[];
  },
) {
  if (!input.project) return [];
  const rankedCandidates = EffectArrayPipe(input.rankedCandidates ?? [], __effectArrayValues =>
    EffectArray.filter(
      __effectArrayValues,
      (candidate, __effectArrayIndex2) =>
        __effectArrayIndex2 in __effectArrayValues &&
        recallUriMatchesScopes(candidate.uri, input.allowedUriScopes) &&
        recallRuntimeCandidateIsEligible(candidate, input.eligibility),
    ),
  );
  const rankedVocabulary = recallExpansionVocabulary(rankedCandidates, input.project, input.eligibility);
  if (rankedVocabulary.length >= EXPANSION_VOCABULARY_LIMIT) {
    return rankedVocabulary;
  }
  const index = yield* readRecallIndexData(config, {
    allowedUriScopes: input.allowedUriScopes,
    eligibility: input.eligibility,
    includeInactive: input.includeInactive,
    limit: EXPANSION_VOCABULARY_INDEX_SAMPLE_LIMIT,
    project: input.eligibility === undefined ? input.project : undefined,
  });
  return recallExpansionVocabulary(
    mergeRecallIndexCandidates([rankedCandidates, index.candidates]),
    input.project,
    input.eligibility,
  );
});

export function mergeRecallIndexCandidates(
  candidateSets: readonly (readonly RecallCandidate[])[],
): readonly RecallCandidate[] {
  const mergedByUri = new Map<string, RecallCandidate>();
  const maximumLength = Math.max(0, ...EffectArray.map(candidateSets, candidates => candidates.length));
  for (let index = 0; index < maximumLength; index += 1) {
    for (const candidates of candidateSets) {
      const candidate = candidates[index];
      if (!candidate) continue;
      const retained = mergedByUri.get(candidate.uri);
      if (!retained) mergedByUri.set(candidate.uri, candidate);
      else if (candidate.identityConflict && !retained.identityConflict) {
        mergedByUri.set(candidate.uri, {...retained, identityConflict: true});
      }
    }
  }
  return deduplicateLogicalRecallCandidates([...mergedByUri.values()]);
}

function recallRuntimeCandidateIsEligible(
  candidate: RecallCandidate,
  eligibility: RecallEligibilityPolicy | undefined,
): boolean {
  return eligibility === undefined || recallRankCandidateIsEligible(eligibility, candidate);
}

/**
 * Preserve a topical head while reserving a small admission lane for the
 * structured workspace source. Supplemental duplicates are promoted into that
 * lane so a current-package match cannot remain hidden beyond the ranker's
 * bounded window; the remaining candidates retain deterministic source order.
 */
export function mergePrioritizedRecallIndexCandidates(
  topicalCandidateSets: readonly (readonly RecallCandidate[])[],
  supplementalCandidateSets: readonly (readonly RecallCandidate[])[],
  options: {readonly admissionLimit?: number; readonly supplementalReserve?: number} = {},
): readonly RecallCandidate[] {
  const topical = mergeRecallIndexCandidates(topicalCandidateSets);
  const supplemental = mergeRecallIndexCandidates(supplementalCandidateSets);
  const admissionLimit = Math.max(0, Math.floor(options.admissionLimit ?? 0));
  const requestedReserve = Math.max(0, Math.floor(options.supplementalReserve ?? 0));
  if (admissionLimit === 0 || requestedReserve === 0 || supplemental.length === 0) {
    return deduplicateLogicalRecallCandidates(uniqueRecallCandidatesByUri([...topical, ...supplemental]));
  }

  const reserve = Math.min(requestedReserve, supplemental.length, admissionLimit);
  const supplementalHead = supplemental.slice(0, reserve);
  const supplementalHeadUris = new Set(EffectArray.map(supplementalHead, candidate => candidate.uri));
  const topicalWithoutReserved = EffectArray.filter(
    topical,
    (candidate, __effectArrayIndex) => __effectArrayIndex in topical && !supplementalHeadUris.has(candidate.uri),
  );
  const topicalHeadLength = Math.max(0, admissionLimit - supplementalHead.length);
  return deduplicateLogicalRecallCandidates(
    uniqueRecallCandidatesByUri([
      ...topicalWithoutReserved.slice(0, topicalHeadLength),
      ...supplementalHead,
      ...topicalWithoutReserved.slice(topicalHeadLength),
      ...supplemental.slice(reserve),
    ]),
  );
}

/**
 * Admit recent, protected, and cross-scope candidates through bounded reserves.
 * Reserve up to the final topical slots for semantic evidence when stronger candidates can enter from overflow.
 */
export function mergeRecallCandidateLanes(
  topicalCandidateSets: readonly (readonly RecallCandidate[])[],
  protectedCandidateSets: readonly (readonly RecallCandidate[])[],
  crossScopeCandidateSets: readonly (readonly RecallCandidate[])[],
  options: {
    readonly admissionLimit: number;
    readonly crossScopeReserve: number;
    readonly protectedReserve: number;
    readonly recencyCandidateSets?: readonly (readonly RecallCandidate[])[];
    readonly recencyReserve?: number;
    readonly semanticReserve?: {
      readonly limit: number;
      readonly isEligible: (candidate: RecallCandidate) => boolean;
    };
  },
): readonly RecallCandidate[] {
  const topical = mergeRecallIndexCandidates(topicalCandidateSets);
  const protectedCandidates = mergeRecallIndexCandidates(protectedCandidateSets);
  const crossScopeCandidates = mergeRecallIndexCandidates(crossScopeCandidateSets);
  const recentCandidates = mergeRecallIndexCandidates(options.recencyCandidateSets ?? []);
  const admissionLimit = Math.max(0, Math.floor(options.admissionLimit));
  if (admissionLimit === 0) {
    return deduplicateLogicalRecallCandidates(
      uniqueRecallCandidatesByUri([...topical, ...recentCandidates, ...protectedCandidates, ...crossScopeCandidates]),
    );
  }
  const reservedKeys = new Set<string>();
  const recentHead = selectRecallLaneHead(
    recentCandidates,
    Math.min(Math.max(0, Math.floor(options.recencyReserve ?? 0)), admissionLimit),
    reservedKeys,
  );
  const protectedHead = selectRecallLaneHead(
    protectedCandidates,
    Math.min(Math.max(0, Math.floor(options.protectedReserve)), admissionLimit - recentHead.length),
    reservedKeys,
  );
  const crossHead = selectRecallLaneHead(
    crossScopeCandidates,
    Math.min(
      Math.max(0, Math.floor(options.crossScopeReserve)),
      admissionLimit - recentHead.length - protectedHead.length,
    ),
    reservedKeys,
  );
  const reserved = [...recentHead, ...protectedHead, ...crossHead];
  const topicalWithoutReserved = EffectArray.filter(
    topical,
    (candidate, __effectArrayIndex) =>
      __effectArrayIndex in topical && !reservedKeys.has(recallCandidateAdmissionKey(candidate)),
  );
  const topicalLimit = admissionLimit - reserved.length;
  const originalTopicalHead = topicalWithoutReserved.slice(0, topicalLimit);
  const semanticReserve = options.semanticReserve;
  const semanticLimit = Math.min(Math.max(0, Math.floor(semanticReserve?.limit ?? 0)), topicalLimit);
  const rankedSemantic =
    semanticReserve && semanticLimit > 0 && topicalWithoutReserved.length > topicalLimit
      ? selectRecallLaneHead(
          EffectArray.filter(
            topicalWithoutReserved.slice(topicalLimit - semanticLimit),
            (candidate): candidate is RecallCandidate & {readonly semantic: number} =>
              candidate.semantic !== undefined &&
              Number.isFinite(candidate.semantic) &&
              candidate.semantic > 0 &&
              semanticReserve.isEligible(candidate),
          ).sort((left, right) => right.semantic - left.semantic),
          semanticLimit,
          reservedKeys,
        )
      : [];
  const semanticHead: readonly RecallCandidate[] = EffectArray.some(
    rankedSemantic,
    candidate => !originalTopicalHead.includes(candidate),
  )
    ? rankedSemantic
    : [];
  const topicalHead =
    semanticHead.length === 0
      ? originalTopicalHead
      : EffectArray.filter(originalTopicalHead, candidate => !semanticHead.includes(candidate)).slice(
          0,
          topicalLimit - semanticHead.length,
        );
  return deduplicateLogicalRecallCandidates(
    uniqueRecallCandidatesByUri([
      ...topicalHead,
      ...reserved,
      ...semanticHead,
      ...topicalWithoutReserved.slice(topicalHead.length),
      ...protectedCandidates.slice(protectedHead.length),
      ...crossScopeCandidates.slice(crossHead.length),
      ...recentCandidates.slice(recentHead.length),
    ]),
  );
}

/**
 * Restrict the supplemental lane to repo-wide memories and the current
 * component hierarchy, then use the untouched topical query to order that
 * bounded pool before admission.
 * Scope affects sourcing and tie-breaking only; the ranker's topical gate and
 * scoped corpus statistics remain free of workspace path terms.
 */
export function prioritizeWorkspaceRecallCandidates(
  query: string,
  candidates: readonly RecallCandidate[],
  context: Pick<RecallRankContext, 'includeInactive' | 'now' | 'project' | 'queryVariants'> & {
    readonly eligibility?: RecallEligibilityPolicy;
    readonly workspaceScope: string;
  },
): readonly RecallCandidate[] {
  const scopedCandidates = EffectArray.filter(candidates, candidate =>
    workspaceScopeContains(context.workspaceScope, candidate.fields?.workspaceScope),
  );
  return EffectArray.map(rankRecallCandidates(query, scopedCandidates, context).results, result => result.candidate);
}

/**
 * Keep only memories outside the current component hierarchy and require them
 * to pass the normal topical relevance gate before they can use the challenger
 * reserve. Workspace path text and the scope relationship are deliberately not
 * ranking inputs for this lane.
 */
export function prioritizeCrossScopeRecallCandidates(
  query: string,
  candidates: readonly RecallCandidate[],
  context: Pick<RecallRankContext, 'includeInactive' | 'now' | 'project' | 'queryVariants'> & {
    readonly eligibility?: RecallEligibilityPolicy;
    readonly workspaceScope: string;
  },
): readonly RecallCandidate[] {
  const project = Effect2.pipe(
    context.project,
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
  );
  const crossScopeCandidates = EffectArray.filter(
    candidates,
    candidate =>
      recallWorkspaceScopeMatches(context.workspaceScope, candidate.fields?.workspaceScope, 'sibling') &&
      (context.eligibility === undefined
        ? !project ||
          Effect2.pipe(
            candidate.fields?.project,
            effectOptionalString =>
              effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
            effectOptionalString =>
              effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
          ) === project
        : recallRuntimeCandidateIsEligible(candidate, context.eligibility)),
  );
  return EffectArray.map(
    rankRecallCandidates(query, crossScopeCandidates, {
      includeInactive: context.includeInactive,
      now: context.now,
      project: context.project,
      queryVariants: context.queryVariants,
    }).results,
    result => result.candidate,
  );
}

export function prioritizeBranchRecallCandidates(
  query: string,
  candidates: readonly RecallCandidate[],
  context: Pick<RecallRankContext, 'includeInactive' | 'now' | 'project' | 'queryVariants'> & {
    readonly workspaceBranch: string;
  },
): readonly RecallCandidate[] {
  const branchCandidates = EffectArray.filter(candidates, candidate =>
    recallCandidateMatchesWorkspaceBranch(context.workspaceBranch, candidate),
  );
  return EffectArray.map(rankRecallCandidates(query, branchCandidates, context).results, result => result.candidate);
}

function workspaceScopeContains(currentScope: string, candidateScope: string | undefined): boolean {
  const current = normalizeWorkspaceScope(currentScope);
  if (current !== undefined && candidateScope === undefined) return true;
  const candidate = normalizeWorkspaceScope(candidateScope);
  return (
    current !== undefined &&
    candidate !== undefined &&
    (candidate === current || Effect2.pipe(current, EffectString.startsWith(`${candidate}/`)))
  );
}

function normalizeWorkspaceScope(scope: string | undefined): string | undefined {
  const normalized = Option.getOrUndefined(
    Option.map(Option.fromNullishOr(scope), value =>
      Effect2.pipe(
        EffectArray.join(
          EffectArray.filter(
            Effect2.pipe(value, EffectString.trim, EffectString.replaceAll('\\', '/'), EffectString.split('/')),
            segment => segment.length > 0 && segment !== '.',
          ),
          '/',
        ),
        EffectString.toLowerCase,
      ),
    ),
  );
  return normalized || undefined;
}

function selectRecallLaneHead(
  candidates: readonly RecallCandidate[],
  limit: number,
  selectedKeys: Set<string>,
): readonly RecallCandidate[] {
  const selected: RecallCandidate[] = [];
  for (const candidate of candidates) {
    if (selected.length >= limit) break;
    const key = recallCandidateAdmissionKey(candidate);
    if (selectedKeys.has(key)) continue;
    selectedKeys.add(key);
    selected.push(candidate);
  }
  return selected;
}

function recallCandidateAdmissionKey(candidate: RecallCandidate): string {
  return recallCandidateLogicalCorpusKey(candidate);
}

function uniqueRecallCandidatesByUri(candidates: readonly RecallCandidate[]): readonly RecallCandidate[] {
  const seen = new Set<string>();
  return EffectArray.filter(candidates, candidate => {
    if (seen.has(candidate.uri)) return false;
    seen.add(candidate.uri);
    return true;
  });
}

export function mergeRecallExpansionCandidates(
  candidateSets: readonly (readonly RecallCandidate[])[],
  requiredUris: readonly string[],
  topicalSetCount = candidateSets.length,
): readonly RecallCandidate[] {
  const required = new Set(EffectArray.map(requiredUris, stripFragment));
  const reorderedCandidateSets = EffectArray.map(candidateSets, candidates => [
    ...EffectArray.filter(candidates, candidate => !required.has(stripFragment(candidate.uri))),
    ...EffectArray.filter(candidates, candidate => required.has(stripFragment(candidate.uri))),
  ]);
  return mergePrioritizedRecallIndexCandidates(
    reorderedCandidateSets.slice(0, topicalSetCount),
    reorderedCandidateSets.slice(topicalSetCount),
  );
}

export function recallExpansionVocabulary(
  candidates: readonly RecallCandidate[],
  project: string | undefined,
  eligibility?: RecallEligibilityPolicy,
): readonly string[] {
  if (!project) return [];
  const normalizedProject = Effect2.pipe(project, EffectString.trim, EffectString.toLowerCase);
  const seen = new Set<string>();
  const vocabulary: string[] = [];
  const eligibleCandidates = EffectArray.filter(candidates, candidate =>
    eligibility === undefined
      ? Effect2.pipe(
          candidate.fields?.project,
          effectOptionalString =>
            effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
          effectOptionalString =>
            effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
        ) === normalizedProject
      : recallRuntimeCandidateIsEligible(candidate, eligibility),
  );
  const projectCandidates = [...prioritizeRecallExpansionCandidates(eligibleCandidates)].sort(
    (left, right) =>
      Number(
        Effect2.pipe(
          right.fields?.project,
          effectOptionalString =>
            effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
          effectOptionalString =>
            effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
        ) === normalizedProject,
      ) -
      Number(
        Effect2.pipe(
          left.fields?.project,
          effectOptionalString =>
            effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
          effectOptionalString =>
            effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
        ) === normalizedProject,
      ),
  );

  const append = (term: string | undefined, dedupeTerm = term): boolean => {
    const value = Effect2.pipe(term, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    );
    const dedupeValue = Effect2.pipe(dedupeTerm, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    );
    const key = Effect2.pipe(dedupeValue, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
    );
    if (!value || !dedupeValue || dedupeValue.length > 120 || !key || seen.has(key)) return false;
    seen.add(key);
    vocabulary.push(value);
    return vocabulary.length === EXPANSION_VOCABULARY_LIMIT;
  };
  for (const candidate of projectCandidates) {
    const topic = Effect2.pipe(candidate.fields?.topic, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    );
    const description = recallExpansionDescription(candidate.text);
    if (append(topic && description ? `${topic}${EXPANSION_DESCRIPTION_SEPARATOR}${description}` : topic, topic)) {
      return vocabulary;
    }
  }
  for (const candidate of projectCandidates) {
    for (const identifier of candidate.fields?.identifiers ?? []) {
      if (append(identifier)) return vocabulary;
    }
  }
  return vocabulary;
}

function prioritizeRecallExpansionCandidates(candidates: readonly RecallCandidate[]): readonly RecallCandidate[] {
  const prioritized: RecallCandidate[] = [];
  const seen = new Set<string>();
  const append = (candidate: RecallCandidate): void => {
    if (seen.has(candidate.uri)) return;
    seen.add(candidate.uri);
    prioritized.push(candidate);
  };
  for (const candidate of candidates.slice(0, EXPANSION_VOCABULARY_RANKED_RESERVE)) append(candidate);
  for (const candidate of [...candidates].sort((left, right) => timestampValue(right) - timestampValue(left))) {
    append(candidate);
  }
  for (const candidate of candidates) append(candidate);
  return prioritized;
}

function timestampValue(candidate: RecallCandidate): number {
  if (!candidate.timestamp) return Number.NEGATIVE_INFINITY;
  const value = Date.parse(candidate.timestamp);
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

function recallExpansionDescription(text: string): string {
  const terms: string[] = [];
  let previous = '';
  for (const rawTerm of Effect2.pipe(text, EffectString.split(/\s+/))) {
    const term = Effect2.pipe(rawTerm, EffectString.trim);
    const key = Effect2.pipe(term, EffectString.toLowerCase);
    if (!term || key === previous) continue;
    terms.push(term);
    previous = key;
    if (terms.length === EXPANSION_DESCRIPTION_TERM_LIMIT) break;
  }
  return Effect2.pipe(
    EffectArray.join(terms, ' '),
    EffectString.slice(0, EXPANSION_DESCRIPTION_LENGTH_LIMIT),
    EffectString.trim,
  );
}
