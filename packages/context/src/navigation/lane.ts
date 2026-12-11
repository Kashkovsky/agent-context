import {Array as EffectArray, Effect, Record as EffectRecord, Schema} from 'effect';
import {
  AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN,
  type measureAgentToolResponse,
} from '@threadnote/protocol/agent-response';
import {
  makeReadDeadline,
  ReadDeadlineExceeded,
  readDeadlineRemaining,
  withinReadDeadline,
  type ReadDeadline,
} from '@threadnote/platform/read_deadline';
import {CONTEXT_BRIEF_MAXIMUM_READ_MILLISECONDS, CONTEXT_BRIEF_READ_MILLISECONDS} from '../compiler.js';
import {renderProjectionChannels} from '../projector/selection.js';
import {assembleNavigationAnswer} from './assemble.js';
import {
  decodeNavigationContinuation,
  encodeNavigationContinuation,
  invalidatedNavigationEffects,
  navigationEffectsDelta,
  type NavigationEffectsDelta,
} from './continuation.js';
import {navigationScopeKey, withNavigationGaps, type NavigationAnswerV1} from './model.js';
import {projectNavigationAnswer, selectNavigationMemory, type NavigationProjection} from './project.js';
import {
  navigationGraphDeadline,
  type NavigationReadEvidenceV1,
  type NavigationReadRequestV1,
  type NavigationReadResultV1,
} from './read.js';
import {parseContextBriefNavigationRequestV1, type ContextBriefNavigationRequestV1} from './request.js';
import type {NavigationSemanticDependency, NavigationSemanticReadiness} from './semantic.js';

export const CONTEXT_BRIEF_NAVIGATION_TYPE = 'context-brief-navigation' as const;
/**
 * Semantic enrichment ends this long after the structural evidence arrives, or at the read's effective graph deadline
 * when that is earlier.
 */
export const NAVIGATION_SEMANTIC_MILLISECONDS = 1500;
/** No semantic request starts with less time than one coordinator request needs. */
export const NAVIGATION_SEMANTIC_MINIMUM_MILLISECONDS = 500;

export interface NavigationLaneDependencies<NavigationR = never, SemanticR = never> {
  /**
   * The structural read. A deadline failure becomes a gap here; the application maps its other recoverable read
   * failures to an unavailable result, so the lane keeps a truthful answer. As for a brief graph read, status must
   * finish before `baseDeadline`; only a large ready graph then reads until a size-scaled deadline, never later than
   * `deadline`.
   */
  readonly navigationEvidence: (
    request: NavigationReadRequestV1,
    deadline: ReadDeadline,
    baseDeadline: ReadDeadline,
  ) => Effect.Effect<NavigationReadResultV1, unknown, NavigationR>;
  /** Optional; absent means a structural-only answer. Implemented by the application. */
  readonly navigationSemantic?: NavigationSemanticDependency<SemanticR>;
}

/** The read returned no memory step at all, for example a structural-only dependency. */
const MEMORY_GAP = 'navigation-memory-not-read';
/** Room for the envelope around the projection before measuring; the measured overflow refines it once. */
const ENVELOPE_RESERVE_BYTES = 192;

export interface ContextBriefNavigationV1 {
  readonly type: typeof CONTEXT_BRIEF_NAVIGATION_TYPE;
  readonly version: 1;
  readonly outcome: NavigationAnswerV1['outcome'] | 'unavailable' | 'follow-up';
  /** Lane-level limitations; the answer's own gaps stay in `navigation`. */
  readonly gaps: readonly string[];
  readonly navigation?: NavigationProjection;
  readonly followUp?: {
    readonly status: NavigationEffectsDelta['status'];
    readonly reason: string;
    readonly effects: readonly (readonly [
      id: string,
      path: string,
      startLine: number,
      endLine: number,
      support: string,
      effect?: readonly [kind: string, target: string, condition?: string],
    ])[];
  };
  /** Opaque, stateless and untrusted when it comes back; see `continuation` in the request. */
  readonly continuation?: string;
  /** Only on an `unavailable` outcome: the one step that can still answer the task. */
  readonly nextStep?: NavigationNextStep;
  /** Only on a `partial` outcome with a known gap: one entry per cut step, in a fixed family order. */
  readonly cuts?: readonly NavigationCut[];
}

/** A step of the read that was cut or skipped, why that limits trust in the answer, and what can restore it. */
export interface NavigationCut {
  readonly family: NavigationCutFamily;
  /** The gap codes present in this answer that belong to the family, sorted. */
  readonly gaps: readonly string[];
  readonly reason: string;
  readonly nextStep?: NavigationCutStep;
}

export interface NavigationCutStep {
  readonly action: 'graph-index' | 'inspect-node' | 'narrow-task' | 'recall-context' | 'semantic-readiness';
  readonly instruction: string;
}

export type NavigationCutFamily =
  | 'graph-stale'
  | 'graph-freshness-unknown'
  | 'graph-search'
  | 'graph-read-limit'
  | 'graph-expansion'
  | 'source-facts'
  | 'source-read-limit'
  | 'semantic-unavailable'
  | 'semantic-not-running'
  | 'semantic-budget'
  | 'memory-budget';

export interface NavigationNextStep {
  readonly action: 'graph-status' | 'locate' | 'raise-budget';
  readonly instruction: string;
}

/** No ready graph snapshot: navigation and locate both need one, so the graph state comes first. */
const GRAPH_STATUS_NEXT_STEP: NavigationNextStep = {
  action: 'graph-status',
  instruction: 'Run `threadnote graph status` for this checkout, then retry when a snapshot is ready.',
};
/** The answer exists but cannot fit: a larger budget, not another mode, returns it. */
const BUDGET_NEXT_STEP: NavigationNextStep = {
  action: 'raise-budget',
  instruction: 'Retry with a larger budgetTokens.',
};
/** Every other unavailable answer: locate does not need the navigation read, so it can still find the code. */
const LOCATE_NEXT_STEP: NavigationNextStep = {
  action: 'locate',
  instruction: 'Retry with mode=locate and the same task.',
};

/** Known gap codes and their families. Other gaps stay listed as codes only. */
const CUT_FAMILY_BY_GAP: Readonly<Record<string, NavigationCutFamily>> = {
  'navigation-graph-stale': 'graph-stale',
  'navigation-graph-deferred': 'graph-freshness-unknown',
  'task-body-posting-cap-reached': 'graph-search',
  'task-metadata-posting-cap-reached': 'graph-search',
  'task-budget-exhausted': 'graph-read-limit',
  'task-read-budget-exhausted': 'graph-read-limit',
  'task-deadline-exhausted': 'graph-read-limit',
  'task-critical-expansion-omitted': 'graph-expansion',
  'task-frontier-cap-reached': 'graph-expansion',
  'task-edge-cap-reached': 'graph-expansion',
  'navigation-facts-unavailable': 'source-facts',
  'navigation-read-budget-exhausted': 'source-read-limit',
  'task-source-deadline-exhausted': 'source-read-limit',
  'semantic-unavailable': 'semantic-unavailable',
  'semantic-provider-not-running': 'semantic-not-running',
  'semantic-enrichment-budget-exhausted': 'semantic-budget',
  'semantic-deadline-exhausted': 'semantic-budget',
  'navigation-memory-budget-exhausted': 'memory-budget',
};

const NARROW_TASK_STEP: NavigationCutStep = {
  action: 'narrow-task',
  instruction: 'Retry with codeRefs or a narrower task.',
};
const SEMANTIC_READINESS_INSTRUCTION = 'with semantic_readiness (`threadnote semantic readiness`), then retry.';

/** One line per family; the key order is the output order. */
const CUT_FAMILIES: Readonly<Record<NavigationCutFamily, Omit<NavigationCut, 'family' | 'gaps'>>> = {
  'graph-stale': {
    reason: 'The graph snapshot is older than the checkout; nodes and effects may miss recent edits.',
    nextStep: {action: 'graph-index', instruction: 'Run `threadnote graph index` for this checkout, then retry.'},
  },
  'graph-freshness-unknown': {
    reason: 'Graph freshness against the checkout was not verified; nodes and effects may miss recent edits.',
  },
  'graph-search': {
    reason: 'Symbol search stopped at its posting cap; matching code outside the shown nodes may exist.',
    nextStep: NARROW_TASK_STEP,
  },
  'graph-read-limit': {
    reason: 'The graph read stopped at its read or time limit; matches or neighbors may be missing.',
    nextStep: NARROW_TASK_STEP,
  },
  'graph-expansion': {
    reason: 'Graph expansion stopped at its node, edge or read limit; neighbors of the shown nodes were not all read.',
    nextStep: {action: 'inspect-node', instruction: 'Inspect a shown node with inspect_code_graph.'},
  },
  'source-facts': {
    reason: 'Source facts were not computed for some files; effects in those files may be missing.',
  },
  'source-read-limit': {
    reason: 'Source facts or excerpts were not read within the read or time limit; effects and proofs may be missing.',
    nextStep: NARROW_TASK_STEP,
  },
  'semantic-unavailable': {
    reason: 'Semantic analysis did not run or did not attach; semantic facts may be missing.',
    nextStep: {action: 'semantic-readiness', instruction: `Check its setup ${SEMANTIC_READINESS_INSTRUCTION}`},
  },
  'semantic-not-running': {
    reason: 'The semantic provider is not running; semantic facts may be missing.',
    nextStep: {action: 'semantic-readiness', instruction: `Start it ${SEMANTIC_READINESS_INSTRUCTION}`},
  },
  'semantic-budget': {
    reason: 'Semantic enrichment ran out of time; semantic facts may be missing.',
  },
  'memory-budget': {
    reason: 'The memory step ran out of time; the answer has no memory.',
    nextStep: {action: 'recall-context', instruction: 'Call recall_context with this task.'},
  },
};

/** The cut steps behind the known gaps, one per family in a fixed order; empty when no gap is known. */
function navigationCuts(gaps: Iterable<string>): readonly NavigationCut[] {
  const byFamily = new Map<NavigationCutFamily, Set<string>>();
  for (const gap of gaps) {
    const family = CUT_FAMILY_BY_GAP[gap];
    if (family === undefined) continue;
    const known = byFamily.get(family) ?? new Set<string>();
    known.add(gap);
    byFamily.set(family, known);
  }
  return EffectArray.flatMap(EffectRecord.keys(CUT_FAMILIES), family => {
    const known = byFamily.get(family);
    return known === undefined ? [] : [{family, gaps: [...known].sort(), ...CUT_FAMILIES[family]}];
  });
}

function renderCut(cut: NavigationCut): string {
  const next = cut.nextStep === undefined ? '' : `; next: ${cut.nextStep.instruction}`;
  return `cut: ${cut.family} — ${cut.reason}${next}`;
}

export interface ProjectedContextBriefNavigationV1 {
  readonly maximumBytes: number;
  readonly measurement: ReturnType<typeof measureAgentToolResponse>;
  readonly structuredContent: ContextBriefNavigationV1;
  readonly text: string;
}

/**
 * The navigate lane: structural first, then optional semantic enrichment, then the shared final-channel
 * projection. Existing Context Brief modes never reach this function, so they never pay for navigation work.
 * Byte identity holds only for an identical evidence outcome: the semantic step depends on its deadline.
 */
export const compileContextBriefNavigationWith = Effect.fn('contextBrief.navigation.compileWith')(function* <
  NavigationR = never,
  SemanticR = never,
>(dependencies: NavigationLaneDependencies<NavigationR, SemanticR>, input: unknown) {
  const request = parseContextBriefNavigationRequestV1(input);
  const readDeadline = yield* makeReadDeadline(CONTEXT_BRIEF_READ_MILLISECONDS);
  // As in a brief: only a large ready graph earns time after the base deadline, up to the brief maximum.
  const maximumDeadline = yield* makeReadDeadline(CONTEXT_BRIEF_MAXIMUM_READ_MILLISECONDS);
  const continuation =
    request.continuation === undefined ? undefined : decodeNavigationContinuation(request.continuation.token);
  const invalid = (reason: string) => finish(request, {gaps: [], followUp: invalidatedNavigationEffects(reason)});
  if (request.scope.kind !== 'repository')
    return request.continuation === undefined
      ? finish(request, {gaps: ['navigation-workset-unsupported']})
      : invalid('navigation-workset-unsupported');
  if (request.continuation !== undefined && continuation === undefined)
    return invalid('navigation-continuation-invalid');
  const readRequest: NavigationReadRequestV1 = {
    scope: request.scope,
    task: request.task,
    codeRefs: request.codeRefs,
    maximumEstimatedTokens: request.budgetTokens,
    ...(continuation === undefined ? {} : {followUp: continuation.locators}),
  };
  const evidence = yield* withinReadDeadline(
    maximumDeadline,
    Effect.suspend(() => dependencies.navigationEvidence(readRequest, maximumDeadline, readDeadline)),
  ).pipe(
    Effect.catchIf(Schema.is(ReadDeadlineExceeded), () =>
      Effect.succeed<NavigationReadResultV1>({status: 'unavailable', gaps: ['navigation-read-deadline-exhausted']}),
    ),
  );
  if (evidence.status !== 'ok')
    return continuation === undefined
      ? finish(request, {gaps: evidence.gaps})
      : invalid(evidence.gaps[0] ?? 'navigation-follow-up-unresolved');
  // The semantic step starts when the structural evidence arrives and ends inside the same size-scaled deadline the
  // read used: the base deadline for a small graph, a later one for a large graph.
  const semanticDeadline = earlier(
    yield* makeReadDeadline(NAVIGATION_SEMANTIC_MILLISECONDS),
    navigationGraphDeadline(readDeadline, maximumDeadline, evidence),
  );
  const enriched = yield* enrich(dependencies.navigationSemantic, readRequest, evidence, semanticDeadline);
  const answer = assembleNavigationAnswer(enriched);
  if (continuation !== undefined)
    return finish(request, {gaps: [], followUp: navigationEffectsDelta(continuation.summary, answer)});
  return project(request, answer, evidence);
});

function earlier(left: ReadDeadline, right: ReadDeadline): ReadDeadline {
  return left.expiresAtNanos <= right.expiresAtNanos ? left : right;
}

/** The gap for an application hint that the semantic step cannot run; the floor check comes only after it. */
const SEMANTIC_HINT_GAPS: Readonly<Record<Exclude<NavigationSemanticReadiness, 'ready'>, string>> = {
  unconfigured: 'semantic-unavailable',
  'not-running': 'semantic-provider-not-running',
};

/** Optional semantic step. Its result must keep the scope and every structural candidate and source. */
const enrich = Effect.fn('contextBrief.navigation.enrich')(function* <R>(
  dependency: NavigationSemanticDependency<R> | undefined,
  request: NavigationReadRequestV1,
  evidence: NavigationReadEvidenceV1,
  deadline: ReadDeadline,
) {
  if (dependency === undefined || evidence.anchors.length === 0) return evidence.input;
  const readiness = evidence.semanticReadiness;
  if (readiness !== undefined && readiness !== 'ready')
    return withNavigationGaps(evidence.input, [SEMANTIC_HINT_GAPS[readiness]]);
  if ((yield* readDeadlineRemaining(deadline)) < NAVIGATION_SEMANTIC_MINIMUM_MILLISECONDS)
    return withNavigationGaps(evidence.input, ['semantic-enrichment-budget-exhausted']);
  const result = yield* withinReadDeadline(
    deadline,
    Effect.suspend(() =>
      dependency({
        callerCwd: request.scope.callerCwd,
        scope: evidence.input.scope,
        identity: evidence.identity,
        observation: evidence.observation,
        input: evidence.input,
        anchors: evidence.anchors,
        deadline,
      }),
    ),
  ).pipe(Effect.catchIf(Schema.is(ReadDeadlineExceeded), () => Effect.void));
  if (result === undefined) return withNavigationGaps(evidence.input, ['semantic-enrichment-budget-exhausted']);
  if (navigationScopeKey(result.scope) !== navigationScopeKey(evidence.input.scope))
    return withNavigationGaps(evidence.input, ['semantic-scope-changed']);
  if (!keeps(result.candidates, evidence.input.candidates) || !keeps(result.sources, evidence.input.sources))
    return withNavigationGaps(evidence.input, ['semantic-structural-evidence-dropped']);
  return result;
});

function keeps(after: readonly {readonly id: string}[], before: readonly {readonly id: string}[]): boolean {
  const ids = new Set(EffectArray.map(after, item => item.id));
  return EffectArray.every(before, item => ids.has(item.id));
}

/**
 * Project inside the request budget, envelope included. The first pass reserves a fixed envelope allowance; when the
 * measured envelope is larger, one more pass reserves the measured amount. The continuation is dropped before the
 * answer is, and an answer that cannot fit at all is reported as a gap.
 */
function project(
  request: ContextBriefNavigationRequestV1,
  answer: NavigationAnswerV1,
  evidence: NavigationReadEvidenceV1,
): ProjectedContextBriefNavigationV1 {
  const maximumBytes = request.budgetTokens * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN;
  const token = encodeNavigationContinuation(answer);
  const memory = navigationMemory(request, answer, evidence);
  const routed = memory.selected?.answer ?? answer;
  // Partial reasons are dropped after the continuation and before the answer. Only a partial answer reserves their
  // likely bytes up front; an ok answer that becomes partial by omission pays for them in the measured second pass,
  // and every other outcome carries no reasons, so it projects exactly as without them.
  const cuts =
    routed.outcome === 'ok' || routed.outcome === 'partial' ? navigationCuts([...routed.gaps, ...memory.gaps]) : [];
  const cutBytes =
    routed.outcome !== 'partial' || cuts.length === 0
      ? 0
      : new TextEncoder().encode(
          (request.responseFormat === 'dual' ? JSON.stringify(cuts) : '') +
            EffectArray.join(
              EffectArray.map(cuts, cut => `\n${renderCut(cut)}`),
              '',
            ),
        ).byteLength;
  const attempt = (continuation: string | undefined, reserve: number, explainCuts: boolean) => {
    try {
      const projected = projectNavigationAnswer(
        {answer: routed, proofLocators: evidence.proofLocators},
        request.budgetTokens,
        request.responseFormat,
        memory.selected?.memory ?? [],
        reserve,
      );
      const gaps =
        continuation === undefined && token !== undefined
          ? [...memory.gaps, 'navigation-continuation-omitted']
          : memory.gaps;
      const result = finish(
        request,
        {gaps, navigation: projected.structuredContent, continuation, explainCuts},
        projected.text,
      );
      return {result, overflow: result.measurement.totalBytes - maximumBytes};
    } catch {
      return undefined;
    }
  };
  const variants = [
    ...(token === undefined ? [] : [{continuation: token, explainCuts: true}]),
    {continuation: undefined, explainCuts: true},
    // When no variant can show its reasons, rows matter more than the continuation: the last variant keeps the most
    // rows and reports `navigation-continuation-omitted`, so a larger budget returns the rest.
    ...(cuts.length === 0 ? [] : [{continuation: undefined, explainCuts: false}]),
  ];
  for (const {continuation, explainCuts} of variants) {
    // A partial answer whose projection omitted the known gaps has no reasons left to show, so the bytes reserved
    // for them bought nothing; the next variant keeps those rows instead.
    const explained = (result: ProjectedContextBriefNavigationV1) =>
      !explainCuts ||
      cuts.length === 0 ||
      result.structuredContent.outcome !== 'partial' ||
      result.structuredContent.cuts !== undefined;
    const reserve = ENVELOPE_RESERVE_BYTES + (continuation?.length ?? 0) + (explainCuts ? cutBytes : 0);
    const first = attempt(continuation, reserve, explainCuts);
    if (first !== undefined && first.overflow <= 0) {
      if (explained(first.result)) return first.result;
      continue;
    }
    const second = first === undefined ? undefined : attempt(continuation, reserve + first.overflow, explainCuts);
    if (second !== undefined && second.overflow <= 0 && explained(second.result)) return second.result;
  }
  return finish(request, {gaps: [...memory.gaps, 'navigation-budget-too-small']});
}

/** The memory step's routed answer and applicable memories, or the lane gaps that say why there are none. */
function navigationMemory(
  request: ContextBriefNavigationRequestV1,
  answer: NavigationAnswerV1,
  evidence: NavigationReadEvidenceV1,
): {readonly gaps: readonly string[]; readonly selected?: ReturnType<typeof selectNavigationMemory>} {
  const read = evidence.memory;
  if (read === undefined) return {gaps: [MEMORY_GAP]};
  if (read.status !== 'ok') return {gaps: read.gaps};
  return {
    gaps: [],
    selected: selectNavigationMemory({
      answer,
      observation: evidence.observation,
      task: request.task,
      observedAt: read.observedAt,
      memory: read.memory,
      ...(read.memoryProjects === undefined ? {} : {memoryProjects: read.memoryProjects}),
      repositoryIdentityKind: evidence.repositoryIdentityKind,
    }),
  };
}

function finish(
  request: ContextBriefNavigationRequestV1,
  parts: {
    readonly gaps: readonly string[];
    readonly navigation?: NavigationProjection;
    readonly followUp?: NavigationEffectsDelta;
    readonly continuation?: string | undefined;
    /** Defaults to true; the projection turns it off only when the reasons do not fit. */
    readonly explainCuts?: boolean;
  },
  navigationText?: string,
): ProjectedContextBriefNavigationV1 {
  const followUp = parts.followUp === undefined ? undefined : renderFollowUp(parts.followUp);
  const outcome =
    followUp !== undefined ? 'follow-up' : parts.navigation === undefined ? 'unavailable' : parts.navigation.outcome;
  const cuts =
    outcome === 'partial' && parts.explainCuts !== false
      ? navigationCuts([...parts.gaps, ...(parts.navigation?.gaps ?? [])])
      : [];
  const value: ContextBriefNavigationV1 = {
    type: CONTEXT_BRIEF_NAVIGATION_TYPE,
    version: 1,
    outcome,
    gaps: [...new Set(parts.gaps)].sort(),
    ...(parts.navigation === undefined ? {} : {navigation: parts.navigation}),
    ...(followUp === undefined ? {} : {followUp}),
    ...(parts.continuation === undefined ? {} : {continuation: parts.continuation}),
    ...(cuts.length === 0 ? {} : {cuts}),
    ...(outcome === 'unavailable'
      ? {
          nextStep: parts.gaps.includes('navigation-graph-ready-snapshot-missing')
            ? GRAPH_STATUS_NEXT_STEP
            : parts.gaps.includes('navigation-budget-too-small')
              ? BUDGET_NEXT_STEP
              : LOCATE_NEXT_STEP,
        }
      : {}),
  };
  return {
    maximumBytes: request.budgetTokens * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN,
    ...renderProjectionChannels(value, request.responseFormat, item => renderText(item, navigationText)),
  };
}

function renderFollowUp(delta: NavigationEffectsDelta): NonNullable<ContextBriefNavigationV1['followUp']> {
  const paths = new Map(EffectArray.map(delta.sources, source => [source.id, source.path] as const));
  return {
    status: delta.status,
    reason: delta.reason,
    effects: EffectArray.map(delta.effects, node => {
      const head = [node.id, paths.get(node.sourceId) ?? '', node.startLine, node.endLine, node.support] as const;
      const effect = node.possibleEffect;
      if (effect === undefined) return head;
      return [
        ...head,
        effect.condition === undefined
          ? ([effect.kind, effect.target] as const)
          : ([effect.kind, effect.target, effect.condition] as const),
      ] as const;
    }),
  };
}

/** The projection's own text, then the lane lines it does not carry. Agent and dual share this frame. */
function renderText(value: ContextBriefNavigationV1, navigationText: string | undefined): string {
  const lines = [`NAVIGATE/1 ${value.outcome}`];
  if (value.gaps.length > 0) lines.push(`gaps: ${EffectArray.join(value.gaps, ', ')}`);
  for (const cut of value.cuts ?? []) lines.push(renderCut(cut));
  if (navigationText !== undefined) lines.push(navigationText);
  if (value.followUp !== undefined) {
    lines.push(`follow-up: ${value.followUp.status} (${value.followUp.reason})`);
    for (const [id, path, start, end, support, effect] of value.followUp.effects)
      lines.push(
        `${id} ${path}:${start}-${end} ${support}${effect === undefined ? '' : ` possible ${effect[0]} ${effect[1]}${effect[2] === undefined ? '' : `; ${effect[2]}`}`}`,
      );
  }
  if (value.continuation !== undefined) lines.push(`continuation: ${value.continuation}`);
  if (value.nextStep !== undefined) lines.push(`next: ${value.nextStep.instruction}`);
  return EffectArray.join(lines, '\n');
}
