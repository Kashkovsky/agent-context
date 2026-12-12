import {Array as EffectArray, Option as EffectOption} from 'effect';
export {
  bindSemanticContextSource,
  retrieveSemanticContextSourceEvidence,
  retrieveSemanticContextSymbol,
  selectSemanticContextSymbol,
  filterSemanticContextMemory,
  projectSemanticContextKnowledge,
  compactSemanticContextKnowledge,
} from './semantic_evidence.js';
import {Clock, DateTime, Effect, Schema} from 'effect';
import {
  isReadCleanupUnconfirmed,
  makeReadDeadline,
  ReadDeadlineExceeded,
  readDeadlineRemaining,
  withinReadDeadline,
  type ReadDeadline,
} from '@threadnote/platform/read_deadline';
import {succeedUndefined} from '@threadnote/platform/optional';
import type {ContextBriefGraphReadBudget} from './graph/evidence.js';
import type {VerifiedProcedureSelection} from './procedure/selection.js';
import {
  contextBriefResumeTaskAlignmentScore,
  contextBriefTaskGraphAnchors,
  unavailableContextBriefCodeLinkedMemoryEvidence,
  unavailableContextBriefMemoryEvidence,
  mergeContextBriefMemoryEvidence,
} from './memory-evidence.js';
import {assembleContextBriefLogicalResult, planContextBrief} from './planner.js';
import {projectContextBrief} from './projector.js';
import {
  budgetExhaustedContextBriefGraphEvidence,
  CONTEXT_BRIEF_GRAPH_BASE_SYMBOLS,
  unavailableContextBriefGraphEvidence,
} from './graph/evidence.js';
import {
  contextBriefLexicalAnchorPaths,
  contextBriefLiteralOwnerCard,
  fuseContextBriefLexicalGraphCards,
  withContextBriefLiteralCallers,
  withContextBriefWeakMatch,
} from './lexical_fusion.js';
import type {
  ContextBriefGraphEvidenceV1,
  ContextBriefLexicalEvidenceV1,
  ContextBriefCitationValidationFenceV2,
  ContextBriefMemoryCandidateV1,
  ContextBriefMemoryRetrievalV1,
  ContextBriefLogicalResultV1,
  ContextBriefPlanV1,
  ContextBriefRequestV1,
  ContextBriefResponseFormat,
  ProjectedContextBriefV1,
} from './types.js';

export interface ContextBriefCompilerDependencies<
  GraphR = never,
  MemoryR = never,
  CitationR = never,
  ProjectR = never,
> {
  readonly graphEvidence: (
    plan: ContextBriefPlanV1['graph'],
    readBudget?: ContextBriefGraphReadBudget,
  ) => Effect.Effect<ContextBriefGraphEvidenceV1, unknown, GraphR>;
  readonly memoryEvidence: (
    plan: ContextBriefPlanV1['memory'],
    deadline?: ReadDeadline,
  ) => Effect.Effect<ContextBriefMemoryRetrievalV1, unknown, MemoryR>;
  /**
   * Live text matches for change sites the graph does not index. It runs only for a repository scope, beside the
   * graph read and inside the shared deadline, so it never makes the brief's deadline longer.
   */
  readonly lexicalEvidence?: (
    callerCwd: string,
    task: string,
    deadline: ReadDeadline,
  ) => Effect.Effect<ContextBriefLexicalEvidenceV1, unknown, GraphR>;
  readonly procedureEvidence?: (
    plan: ContextBriefPlanV1,
    deadline?: ReadDeadline,
  ) => Effect.Effect<VerifiedProcedureSelection, unknown, MemoryR>;
  /**
   * The graph source ends repository status, and every read of a graph that earns no extra time, at the read
   * budget's `baseDeadline`. Only then may a large ready graph use time up to the maximum brief deadline.
   */
  readonly scaledGraphDeadline?: boolean;
  /** Internal callers may require source/target binding before any linked-memory read. */
  readonly codeLinkedMemoryAfterGraph?: boolean;
  readonly codeLinkedMemoryEvidence?: (
    plan: ContextBriefPlanV1['codeAnchors'],
    deadline?: ReadDeadline,
  ) => Effect.Effect<ContextBriefMemoryRetrievalV1, unknown, MemoryR>;
  /** Retrieve linked evidence and validate the exact merged lexical/linked set after graph completion. */
  readonly memoryEvidenceAfterGraph?: (
    plan: ContextBriefPlanV1,
    lexicalMemory: ContextBriefMemoryRetrievalV1,
    fence: ContextBriefCitationValidationFenceV2 | undefined,
    deadline: ReadDeadline,
  ) => Effect.Effect<ContextBriefMemoryRetrievalV1, unknown, MemoryR | CitationR>;
  readonly citationValidation?: (
    scope: ContextBriefPlanV1['scope'],
    candidates: ContextBriefMemoryRetrievalV1['candidates'],
    fence: ContextBriefCitationValidationFenceV2 | undefined,
    deadline?: ReadDeadline,
  ) => Effect.Effect<NonNullable<ContextBriefMemoryRetrievalV1['citationValidations']>, unknown, CitationR>;
  readonly projection?: (
    logical: ContextBriefLogicalResultV1,
    maximumEstimatedTokens: number,
    responseFormat: ContextBriefResponseFormat,
  ) => Effect.Effect<ProjectedContextBriefV1, unknown, ProjectR>;
}

/** One shared elapsed read budget for every brief lane. */
export const CONTEXT_BRIEF_READ_MILLISECONDS = 5_000;

/**
 * Hard cap of a brief whose ready graph earns a size-scaled query deadline. The graph lane ends one citation
 * validation reserve before it, so the lanes that run after the graph keep that reserve.
 */
export const CONTEXT_BRIEF_MAXIMUM_READ_MILLISECONDS = 15_000;

/**
 * Memory recall ends this long before the shared brief deadline, so citation validation, which runs after recall,
 * keeps about 1 s plus the native read boundary's 1.1 s cleanup-and-decode reserve.
 */
export const CONTEXT_BRIEF_CITATION_VALIDATION_RESERVE_MILLISECONDS = 2_100;

/** Deterministic compiler core with injected read boundaries for focused tests and alternate clients. */
export const compileContextBriefWith = Effect.fn('contextBrief.compileWith')(function* <
  GraphR = never,
  MemoryR = never,
  CitationR = never,
  ProjectR = never,
>(
  dependencies: ContextBriefCompilerDependencies<GraphR, MemoryR, CitationR, ProjectR>,
  input: ContextBriefRequestV1 | unknown,
) {
  const plan = planContextBrief(input);
  const ordinaryTaskAnchors =
    plan.scope.kind === 'repository' &&
    (plan.mode === 'brief' || plan.mode === 'explain') &&
    plan.graph.codeRefs.length === 0;
  const readDeadline = yield* makeReadDeadline(CONTEXT_BRIEF_READ_MILLISECONDS);
  const memoryReadDeadline: ReadDeadline = Object.freeze({
    expiresAtNanos:
      readDeadline.expiresAtNanos - BigInt(CONTEXT_BRIEF_CITATION_VALIDATION_RESERVE_MILLISECONDS) * 1_000_000n,
  });
  const maximumDeadline = yield* makeReadDeadline(CONTEXT_BRIEF_MAXIMUM_READ_MILLISECONDS);
  const scaledGraph = dependencies.scaledGraphDeadline === true;
  const graphDeadline: ReadDeadline = scaledGraph
    ? Object.freeze({
        expiresAtNanos:
          maximumDeadline.expiresAtNanos - BigInt(CONTEXT_BRIEF_CITATION_VALIDATION_RESERVE_MILLISECONDS) * 1_000_000n,
      })
    : readDeadline;
  const readBudget: ContextBriefGraphReadBudget = {
    remaining: 2,
    primaryRemaining: 17,
    deadline: graphDeadline,
    ...(scaledGraph ? {baseDeadline: readDeadline} : {}),
  };
  // Lanes after the graph keep the shared deadline unless a large graph used extended time.
  let afterGraphDeadline = readDeadline;
  let graphExpired = false;
  const readGraph = (graphPlan: ContextBriefPlanV1['graph']) =>
    withinReadDeadline(
      readBudget.deadline!,
      Effect.suspend(() => dependencies.graphEvidence(graphPlan, readBudget)),
    ).pipe(
      Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
        Effect.sync(() => {
          graphExpired = true;
        }).pipe(
          Effect.as(
            plan.scope.kind !== 'repository'
              ? unavailableContextBriefGraphEvidence('graph-read-budget-exhausted', 0)
              : readBudget.statusObserved === true
                ? budgetExhaustedContextBriefGraphEvidence(readBudget.statusReady === true)
                : unavailableContextBriefGraphEvidence('graph-status-deadline-exceeded', 1),
          ),
        ),
      ),
    );
  // Citations that expire with the deadline are only unknown; the brief must still say that the budget ended them.
  let citationBudgetExhausted = false;
  const expiredCitations = (candidates: ContextBriefMemoryRetrievalV1['candidates']) => {
    const expired = budgetExpiredCitationValidations(candidates, observedAt);
    if (expired.length > 0) citationBudgetExhausted = true;
    return expired;
  };
  const withCitationBudgetGap = (memory: ContextBriefMemoryRetrievalV1): ContextBriefMemoryRetrievalV1 =>
    citationBudgetExhausted
      ? {...memory, gaps: [...new Set([...memory.gaps, 'memory-citation-budget-exhausted'])]}
      : memory;
  const readCitations = (
    candidates: ContextBriefMemoryRetrievalV1['candidates'],
    fence: ContextBriefCitationValidationFenceV2 | undefined,
  ) =>
    dependencies.citationValidation === undefined
      ? succeedUndefined
      : withinReadDeadline(
          afterGraphDeadline,
          Effect.suspend(() => dependencies.citationValidation!(plan.scope, candidates, fence, afterGraphDeadline)),
        ).pipe(Effect.catchIf(Schema.is(ReadDeadlineExceeded), () => Effect.sync(() => expiredCitations(candidates))));
  const observedAt = DateTime.formatIso(yield* DateTime.now);
  const codeLinkedMemory =
    plan.codeAnchors.codeRefs.length === 0
      ? succeedUndefined
      : dependencies.codeLinkedMemoryEvidence === undefined
        ? Effect.succeed(unavailableContextBriefCodeLinkedMemoryEvidence(plan.codeAnchors.codeRefs.length))
        : Effect.suspend(() =>
            withinReadDeadline(
              afterGraphDeadline,
              Effect.suspend(() => dependencies.codeLinkedMemoryEvidence!(plan.codeAnchors, afterGraphDeadline)),
            ),
          ).pipe(
            Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
              Effect.succeed(
                unavailableContextBriefCodeLinkedMemoryEvidence(
                  plan.codeAnchors.codeRefs.length,
                  'code-anchor-read-budget-exhausted',
                ),
              ),
            ),
          );
  const scope = plan.scope;
  const lexicalScan =
    dependencies.lexicalEvidence === undefined || scope.kind !== 'repository' || plan.mode === 'resume'
      ? succeedUndefined
      : withinReadDeadline(
          readDeadline,
          Effect.suspend(() => dependencies.lexicalEvidence!(scope.callerCwd, plan.task, readDeadline)),
        ).pipe(
          // An owned git process whose exit is unconfirmed still fails the brief, like every other read.
          Effect.catchIf(
            error => !isReadCleanupUnconfirmed(error),
            error =>
              Effect.succeed<ContextBriefLexicalEvidenceV1>({
                gaps: [Schema.is(ReadDeadlineExceeded)(error) ? 'lexical-scan-deadline' : 'lexical-scan-unavailable'],
                hits: [],
              }),
          ),
        );
  const [eagerGraph, lexicalMemory, linkedMemory, procedureEvidence, lexical] = yield* Effect.all(
    [
      plan.mode === 'resume' ? succeedUndefined : readGraph(plan.graph),
      withinReadDeadline(
        memoryReadDeadline,
        Effect.suspend(() => dependencies.memoryEvidence(plan.memory, memoryReadDeadline)),
      ).pipe(
        Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
          Effect.succeed({...unavailableContextBriefMemoryEvidence(), gaps: ['memory-recall-budget-exhausted']}),
        ),
      ),
      dependencies.memoryEvidenceAfterGraph || dependencies.codeLinkedMemoryAfterGraph
        ? succeedUndefined
        : codeLinkedMemory,
      dependencies.procedureEvidence === undefined
        ? Effect.succeed({gaps: [], procedures: []})
        : withinReadDeadline(
            readDeadline,
            Effect.suspend(() => dependencies.procedureEvidence!(plan, readDeadline)),
          ).pipe(
            Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
              Effect.succeed({gaps: ['procedure-evidence-unavailable'] as const, procedures: []}),
            ),
          ),
      lexicalScan,
    ],
    {concurrency: 5},
  );
  const initialGraph =
    eagerGraph ??
    (yield* readGraph(withResumeMemoryGraphAnchors(plan.graph, lexicalMemory, plan.codeAnchors.candidateLimit)));
  // Only a graph large enough to earn size-scaled time may move the lanes after it past the shared deadline.
  if (scaledGraph && !graphExpired && (readBudget.readySymbolCount ?? 0) > CONTEXT_BRIEF_GRAPH_BASE_SYMBOLS)
    afterGraphDeadline = yield* deadlineAfterGraph(readDeadline, maximumDeadline);
  if (scaledGraph) {
    // A follow-up read only adds detail to evidence the brief already has, so it never waits for size-scaled time.
    readBudget.deadline = readDeadline;
    delete readBudget.baseDeadline;
  }
  // A scaled source ends status at the shared deadline, so a later graph read can only expire: keep the first read.
  const followUpGraphRead = Effect.map(readDeadlineRemaining(readDeadline), remaining => !scaledGraph || remaining > 0);
  const fallbackMemory = () =>
    mergeContextBriefMemoryEvidence(
      lexicalMemory,
      plan.codeAnchors.codeRefs.length === 0
        ? undefined
        : unavailableContextBriefCodeLinkedMemoryEvidence(
            plan.codeAnchors.codeRefs.length,
            'code-anchor-read-budget-exhausted',
          ),
      plan.memory.candidateLimit,
      plan.codeAnchors.candidateLimit,
    );
  const memory = dependencies.memoryEvidenceAfterGraph
    ? yield* withinReadDeadline(
        afterGraphDeadline,
        Effect.suspend(() =>
          dependencies.memoryEvidenceAfterGraph!(
            plan,
            lexicalMemory,
            initialGraph.citationValidationFence,
            afterGraphDeadline,
          ),
        ),
      ).pipe(
        Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
          Effect.sync(() => {
            const fallback = fallbackMemory();
            return {...fallback, citationValidations: expiredCitations(fallback.candidates)};
          }),
        ),
      )
    : mergeContextBriefMemoryEvidence(
        lexicalMemory,
        dependencies.codeLinkedMemoryAfterGraph ? yield* codeLinkedMemory : linkedMemory,
        plan.memory.candidateLimit,
        plan.codeAnchors.candidateLimit,
      );
  const initialValidations = dependencies.memoryEvidenceAfterGraph
    ? memory.citationValidations
    : dependencies.citationValidation
      ? yield* readCitations(memory.candidates, initialGraph.citationValidationFence)
      : memory.citationValidations;
  let graph = initialGraph;
  let validatedMemory =
    initialValidations === undefined ? memory : {...memory, citationValidations: initialValidations};
  if (ordinaryTaskAnchors) {
    const codeRefs = contextBriefTaskGraphAnchors(plan.graph.query, lexicalMemory, initialGraph, 8);
    if (codeRefs.length > 0) {
      const anchored = (yield* followUpGraphRead) ? yield* readGraph({...plan.graph, codeRefs}) : undefined;
      // Locators are hints. An unresolved locator must never erase the truthful task-only read.
      if (
        anchored !== undefined &&
        anchored.citationValidationFence?.kind === 'repository' &&
        initialGraph.citationValidationFence?.kind === 'repository' &&
        anchored.citationValidationFence.repositoryId === initialGraph.citationValidationFence.repositoryId &&
        EffectArray.some(anchored.resolvedSnapshots, snapshot => snapshot.freshness === 'fresh') &&
        EffectArray.some(anchored.cards, card => codeRefs.includes(card.symbol.path)) &&
        (plan.graph.detail !== 'source' ||
          EffectOption.getOrUndefined(
            EffectOption.map(EffectOption.fromNullishOr(anchored.sourceExcerpts), __effectArrayReceiver =>
              EffectArray.some(
                __effectArrayReceiver,
                __effectArrayValue => !!(source => codeRefs.includes(source.path))(__effectArrayValue),
              ),
            ),
          ))
      ) {
        graph = anchored;
        if (!sameGraphValidationFence(initialGraph, graph)) {
          const validations = dependencies.citationValidation
            ? yield* readCitations(memory.candidates, graph.citationValidationFence)
            : undefined;
          validatedMemory = {...memory, citationValidations: validations};
        }
      } else {
        graph = {...initialGraph, gaps: [...new Set([...initialGraph.gaps, 'task-anchor-source-unavailable'])]};
      }
    } else {
      graph = {...initialGraph, gaps: [...new Set([...initialGraph.gaps, 'task-anchor-locators-unavailable'])]};
    }
  }
  if (plan.mode === 'resume' && plan.graph.codeRefs.length === 0) {
    const initialLogical = assembleContextBriefLogicalResult({
      graph,
      memory: withCitationBudgetGap(validatedMemory),
      observedAt,
      plan,
      verifiedProcedureGaps: procedureEvidence.gaps,
      verifiedProcedures: procedureEvidence.procedures,
    });
    const selected = EffectOption.getOrUndefined(
      EffectArray.findFirst(memory.candidates, candidate => candidate.uri === initialLogical.activeHandoffs[0]?.uri),
    );
    const selectedPlan = withSelectedResumeGraphAnchors(plan.graph, selected, plan.codeAnchors.candidateLimit);
    const initialPlan = withResumeMemoryGraphAnchors(plan.graph, lexicalMemory, plan.codeAnchors.candidateLimit);
    if (!sameCodeRefs(selectedPlan.codeRefs, initialPlan.codeRefs) && (yield* followUpGraphRead)) {
      graph = yield* readGraph(selectedPlan);
      if (!sameGraphValidationFence(initialGraph, graph)) {
        const refreshedValidations = dependencies.citationValidation
          ? yield* readCitations(memory.candidates, graph.citationValidationFence)
          : undefined;
        validatedMemory =
          refreshedValidations === undefined
            ? {...memory, citationValidations: undefined}
            : {...memory, citationValidations: refreshedValidations};
      }
      const refreshedLogical = assembleContextBriefLogicalResult({
        graph,
        memory: withCitationBudgetGap(validatedMemory),
        observedAt,
        plan,
        verifiedProcedureGaps: procedureEvidence.gaps,
        verifiedProcedures: procedureEvidence.procedures,
      });
      const refreshedSelected = EffectOption.getOrUndefined(
        EffectArray.findFirst(
          memory.candidates,
          candidate => candidate.uri === refreshedLogical.activeHandoffs[0]?.uri,
        ),
      );
      if (
        !sameCodeRefs(
          selectedPlan.codeRefs,
          withSelectedResumeGraphAnchors(plan.graph, refreshedSelected, plan.codeAnchors.candidateLimit).codeRefs,
        )
      ) {
        // A generation change can alter the selected handoff. Do not publish cards from the
        // now unrelated anchored read as if they supported that continuation.
        graph = {
          ...graph,
          cards: [],
          contracts: [],
          coverage: {...graph.coverage, complete: false},
          gaps: [...graph.gaps, 'resume-anchor-validation-changed'],
          sourceExcerpts: [],
        };
      }
    }
  }
  if (
    lexical !== undefined &&
    lexical.hits.length > 0 &&
    (plan.mode === 'brief' || plan.mode === 'locate') &&
    plan.graph.codeRefs.length === 0 &&
    graph.citationValidationFence?.kind === 'repository'
  ) {
    // Fuse the text scan into the graph lane: resolve the best text matches to indexed files, then order cards
    // by both lanes. A failed or foreign follow-up read only leaves the task read's cards in fused order.
    const anchorPaths = contextBriefLexicalAnchorPaths(graph, lexical.hits);
    const taskGraph = graph;
    const anchored =
      anchorPaths.length > 0 && (yield* followUpGraphRead)
        ? yield* readGraph({...plan.graph, codeRefs: anchorPaths, detail: 'compact', mode: 'locate'})
        : undefined;
    graph = fuseContextBriefLexicalGraphCards(
      taskGraph,
      anchored !== undefined && sameGraphValidationFence(taskGraph, anchored) ? anchored : undefined,
      lexical.hits,
    );
    // A card that encloses a text match owns the literal; its direct callers are the likely change sites.
    const owner = contextBriefLiteralOwnerCard(graph, lexical.hits);
    if (owner !== undefined && (yield* followUpGraphRead)) {
      const fused = graph;
      const impact = yield* readGraph({...plan.graph, codeRefs: [owner.ref], detail: 'compact', mode: 'impact'});
      graph = withContextBriefLiteralCallers(
        fused,
        owner,
        sameGraphValidationFence(fused, impact) ? impact : undefined,
      );
    }
  }
  graph = withContextBriefWeakMatch(graph, plan.mode === 'brief' || plan.mode === 'locate' ? lexical : undefined);
  if (lexical !== undefined) graph = withLexicalEvidence(graph, lexical);
  const logical = assembleContextBriefLogicalResult({
    graph,
    memory: withCitationBudgetGap(validatedMemory),
    observedAt,
    plan,
    verifiedProcedureGaps: procedureEvidence.gaps,
    verifiedProcedures: procedureEvidence.procedures,
  });
  return yield* dependencies.projection
    ? dependencies.projection(logical, plan.outputBudgetTokens, plan.responseFormat)
    : Effect.sync(() => projectContextBrief(logical, plan.outputBudgetTokens, plan.responseFormat));
});

/**
 * A graph read that returned evidence after the shared deadline used size-scaled time: the lanes after it get one
 * citation validation reserve from now, never past the hard cap. Every other brief keeps the shared deadline.
 */
const deadlineAfterGraph = (shared: ReadDeadline, maximum: ReadDeadline) =>
  Clock.monotonicTimeNanos.pipe(
    Effect.map((now): ReadDeadline => {
      if (now < shared.expiresAtNanos) return shared;
      const reserved = now + BigInt(CONTEXT_BRIEF_CITATION_VALIDATION_RESERVE_MILLISECONDS) * 1_000_000n;
      return Object.freeze({
        expiresAtNanos: reserved < maximum.expiresAtNanos ? reserved : maximum.expiresAtNanos,
      });
    }),
  );

function withLexicalEvidence(
  graph: ContextBriefGraphEvidenceV1,
  lexical: ContextBriefLexicalEvidenceV1,
): ContextBriefGraphEvidenceV1 {
  return {
    ...graph,
    gaps: [...new Set([...graph.gaps, ...lexical.gaps])],
    ...(lexical.hits.length === 0 ? {} : {lexicalHits: lexical.hits}),
  };
}

/** Budget expiry is missing proof, never a current/changed citation verdict. */
function budgetExpiredCitationValidations(
  candidates: ContextBriefMemoryRetrievalV1['candidates'],
  observedAt: string,
): NonNullable<ContextBriefMemoryRetrievalV1['citationValidations']> {
  return EffectArray.flatMap(candidates, candidate =>
    candidate.codeCitations.length === 0
      ? []
      : [
          {
            uri: candidate.uri,
            receipts: EffectArray.map(candidate.codeCitations, citation => ({
              candidateCount: 0,
              citationId: citation.id,
              coverage: 'incomplete' as const,
              kind: citation.target.kind,
              observedAt,
              reason: 'citation-limit' as const,
              repositoryId: citation.repositoryId,
              sourcePath: citation.path,
              status: 'unknown' as const,
              strategy: 'none' as const,
              validatorVersion: 1 as const,
            })),
          },
        ],
  );
}

function withResumeMemoryGraphAnchors(
  graphPlan: ContextBriefPlanV1['graph'],
  memory: ContextBriefMemoryRetrievalV1,
  maximumRefs: number,
): ContextBriefPlanV1['graph'] {
  if (graphPlan.codeRefs.length > 0) return graphPlan;
  const handoff = EffectArray.filter(
    [...memory.candidates],
    candidate => candidate.kind === 'handoff' && candidate.continuationCard !== undefined,
  ).sort(
    (left, right) =>
      contextBriefResumeTaskAlignmentScore(graphPlan.query, right) -
        contextBriefResumeTaskAlignmentScore(graphPlan.query, left) ||
      left.rank - right.rank ||
      (left.uri === right.uri ? 0 : left.uri < right.uri ? -1 : 1),
  )[0];
  return withSelectedResumeGraphAnchors(graphPlan, handoff, maximumRefs);
}

function withSelectedResumeGraphAnchors(
  graphPlan: ContextBriefPlanV1['graph'],
  handoff: ContextBriefMemoryCandidateV1 | undefined,
  maximumRefs: number,
): ContextBriefPlanV1['graph'] {
  if (handoff === undefined || graphPlan.codeRefs.length > 0) return graphPlan;
  const codeRefs = [
    ...new Set(
      EffectArray.map(handoff.codeCitations, citation =>
        citation.target.kind === 'symbol' && /^cgs_[0-9a-f]{32}$/u.test(citation.target.nodeId)
          ? citation.target.nodeId
          : citation.path,
      ),
    ),
  ].slice(0, maximumRefs);
  return codeRefs.length === 0 ? graphPlan : {...graphPlan, codeRefs};
}

function sameCodeRefs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && EffectArray.every(left, (ref, index) => ref === right[index]);
}

function sameGraphValidationFence(left: ContextBriefGraphEvidenceV1, right: ContextBriefGraphEvidenceV1): boolean {
  const a = left.citationValidationFence;
  const b = right.citationValidationFence;
  if (a?.kind !== b?.kind) return false;
  if (a?.kind === 'repository' && b?.kind === 'repository') {
    return a.repositoryId === b.repositoryId && a.snapshotId === b.snapshotId;
  }
  if (a?.kind === 'workset' && b?.kind === 'workset') {
    return (
      a.workset === b.workset && a.generation.id === b.generation.id && a.generation.digest === b.generation.digest
    );
  }
  return JSON.stringify(left.resolvedSnapshots) === JSON.stringify(right.resolvedSnapshots);
}
