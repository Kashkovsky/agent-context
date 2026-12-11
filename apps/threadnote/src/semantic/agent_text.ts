import {Array as EffectArray, Option, String as EffectString} from 'effect';
import {renderContextBriefAgentViewText} from '@threadnote/context/agent_view_text';
import type {SemanticContextKnowledgeV1} from '@threadnote/context/types';
import type {
  SemanticAgentQueryResult,
  SemanticAgentViewSuccess,
  SemanticReadinessResult,
} from './agent_query_protocol.js';

/**
 * Compact agent text for semantic results. The canonical result stays the structured content (dual format and
 * --json); this text keeps every value an agent must pass back: continuation cursors, job and buffer handles.
 */
type Json = unknown;
const isRecord = (value: Json): value is Readonly<Record<string, Json>> =>
  typeof value === 'object' && value !== null && !EffectArray.isArray(value);
const oneLine = (value: string) => EffectString.trim(EffectString.replace(/\s+/gu, ' ')(value));

interface Range {
  readonly start: {readonly line: number; readonly character: number};
  readonly end: {readonly line: number; readonly character: number};
}
const isRange = (value: Json): value is Range =>
  isRecord(value) &&
  isRecord(value.start) &&
  isRecord(value.end) &&
  typeof value.start.line === 'number' &&
  typeof value.start.character === 'number';

/**
 * Cited locations are one-based, but request.position is a zero-based LSP position. Say so next to every cited
 * location, or an agent that reuses a citation as input silently queries the symbol one line and column later.
 */
const POSITION_BASE_NOTE =
  'Locations are one-based line:column; as request.position pass zero-based {line: line-1, character: column-1}.';
const CITED_LOCATION = /\d+:\d+|\bline \d+/u;

/** One-based line:column, as editors and agents cite source. */
function location(uri: Json, range: Json, worktree: string): string {
  const path = typeof uri === 'string' ? displayPath(uri, worktree) : '';
  return isRange(range) ? `${path}:${range.start.line + 1}:${range.start.character + 1}` : path;
}
function displayPath(uri: string, worktree: string): string {
  const root = EffectString.endsWith('/')(worktree) ? worktree : `${worktree}/`;
  const relative = EffectString.startsWith(root)(uri) ? EffectString.slice(root.length)(uri) : uri;
  try {
    return decodeURIComponent(relative);
  } catch {
    return relative;
  }
}
function hoverText(contents: Json): string {
  if (typeof contents === 'string') return contents;
  if (EffectArray.isArray(contents)) return EffectArray.join(EffectArray.map(contents, hoverText), ' ');
  if (isRecord(contents) && typeof contents.value === 'string')
    return contents.kind === 'markdown' ? markdownHoverText(contents.value) : contents.value;
  return JSON.stringify(contents);
}
/** Markdown hover puts the signature in a code fence; keep it apart from the documentation that follows. */
function markdownHoverText(value: string): string {
  const parts = EffectArray.filter(
    EffectArray.map(EffectString.split(/```[^\n]*\n?/u)(value), oneLine),
    part => part !== '',
  );
  return EffectArray.join(parts, ' — ');
}
const SEVERITY = ['', 'error', 'warning', 'info', 'hint'] as const;

/** Project the LSP shapes the providers return; anything else stays compact JSON. */
export function semanticItemText(item: Json, worktree: string): string {
  if (!isRecord(item)) return JSON.stringify(item);
  if (typeof item.targetUri === 'string')
    return location(item.targetUri, item.targetSelectionRange ?? item.targetRange, worktree);
  if (typeof item.message === 'string' && isRange(item.range)) {
    const severity = typeof item.severity === 'number' ? (SEVERITY[item.severity] ?? '') : '';
    const code = item.code === undefined ? '' : ` ${String(item.code)}`;
    return `${item.range.start.line + 1}:${item.range.start.character + 1} ${severity}${code}: ${oneLine(item.message)}`;
  }
  if ('contents' in item) return oneLine(hoverText(item.contents));
  if (isRecord(item.from) || isRecord(item.to)) {
    return isRecord(item.from)
      ? `from ${semanticItemText(item.from, worktree)}`
      : `to ${semanticItemText(item.to, worktree)}`;
  }
  if (typeof item.name === 'string') {
    const symbolRange = item.selectionRange ?? item.range;
    const where = isRecord(item.location)
      ? location(item.location.uri, item.location.range, worktree)
      : typeof item.uri === 'string'
        ? location(item.uri, symbolRange, worktree)
        : isRange(symbolRange)
          ? `line ${symbolRange.start.line + 1}`
          : '';
    const detail = typeof item.detail === 'string' && item.detail !== '' ? ` ${oneLine(item.detail)}` : '';
    return `${item.name}${detail}${where === '' ? '' : ` @ ${where}`}`;
  }
  if (typeof item.uri === 'string') return location(item.uri, item.range, worktree);
  if (typeof item.label === 'string')
    return `${item.label}${typeof item.detail === 'string' && item.detail !== '' ? ` — ${oneLine(item.detail)}` : ''}`;
  if (EffectArray.isArray(item.signatures))
    return EffectArray.join(
      EffectArray.map(item.signatures, signature =>
        isRecord(signature) && typeof signature.label === 'string' ? signature.label : JSON.stringify(signature),
      ),
      ' | ',
    );
  return JSON.stringify(item);
}

/** The context operation's single item, as agent_queries composes it. */
function isContextItem(value: Json): value is {
  readonly kind: 'context';
  readonly semantic: readonly Json[];
  readonly knowledge: SemanticContextKnowledgeV1;
} {
  return (
    isRecord(value) &&
    value.kind === 'context' &&
    EffectArray.isArray(value.semantic) &&
    isRecord(value.knowledge) &&
    EffectArray.isArray(value.knowledge.gaps)
  );
}

/** What a context knowledge gap means for the agent, and the next step when one exists. */
const KNOWLEDGE_GAP_HINTS: Readonly<Record<string, string>> = {
  'semantic-graph-source-unbound':
    'no ready code graph snapshot holds this file with its current content, so no graph or memory context is attached; run `threadnote graph index` in the worktree, then repeat the query',
  'semantic-symbol-target-unavailable':
    'no code graph symbol is joined to the definition at this position, so no symbol-linked memory is shown; the other gaps name the cause',
  'semantic-symbol-target-unresolved':
    'the code graph has no single symbol at the definition range; use inspect_code_graph for this file',
  'semantic-symbol-definition-timeout':
    'the definition lookup did not finish in time; retry with a larger request.milliseconds',
  'knowledge-unavailable': 'the context brief could not be read; the compiler facts above are still valid',
  'knowledge-not-authorized': 'this caller is not authorized to read memory; only compiler facts are shown',
  'knowledge-output-budget-exhausted': 'the brief did not fit the output budget; retry with a larger budgetTokens',
};
const DEFINITION_GAP_HINT =
  'the definition at this position did not resolve to one symbol in this document, so no symbol-linked memory is shown';

function knowledgeLines(knowledge: SemanticContextKnowledgeV1): readonly string[] {
  return [
    ...(knowledge.brief === null ? [] : [renderContextBriefAgentViewText(knowledge.brief)]),
    ...EffectArray.map(knowledge.gaps, gap => {
      const hint =
        KNOWLEDGE_GAP_HINTS[gap] ??
        (EffectString.startsWith('semantic-symbol-definition-')(gap) ? DEFINITION_GAP_HINT : undefined);
      return `Knowledge gap: ${gap}${hint === undefined ? '' : ` (${hint})`}`;
    }),
  ];
}

export function formatSemanticAgentQuery(result: SemanticAgentQueryResult): string {
  if (result.status !== 'ok') {
    const limitations = result.evidence?.limitations ?? [];
    return EffectArray.join(
      [
        `SEMANTIC/1 ${result.status}: ${result.reason}`,
        ...(limitations.length === 0 ? [] : [`Limitations: ${EffectArray.join(limitations, ', ')}`]),
      ],
      '\n',
    );
  }
  const {evidence} = result;
  const worktree = evidence.observation.worktree;
  const total = result.offset + result.items.length + result.remaining;
  const lines = [
    `SEMANTIC/1 ok | ${evidence.basis} ${evidence.completeness} | ${evidence.observation.provider.id} | ${displayPath(evidence.observation.uri, worktree)}`,
  ];
  if (evidence.limitations.length > 0) lines.push(`Limitations: ${EffectArray.join(evidence.limitations, ', ')}`);
  const item = result.items[0];
  if (result.items.length === 1 && isContextItem(item)) {
    lines.push(...EffectArray.map(item.semantic, fact => `Fact: ${semanticItemText(fact, worktree)}`));
    lines.push(...knowledgeLines(item.knowledge));
  } else {
    lines.push(
      result.items.length === 0
        ? 'No items.'
        : `Items ${result.offset + 1}-${result.offset + result.items.length} of ${total}:`,
      ...EffectArray.map(
        result.items,
        (item, index) => `${result.offset + index + 1}. ${semanticItemText(item, worktree)}`,
      ),
    );
  }
  if (EffectArray.some(lines.slice(1), line => CITED_LOCATION.test(line))) lines.push(POSITION_BASE_NOTE);
  if (result.next !== null) lines.push(`More: pass request.cursor ${JSON.stringify(result.next)}`);
  return EffectArray.join(lines, '\n');
}

/** Readiness failure codes are value-free; say what each one means for the agent. */
const READINESS_FAILURE_HINTS: Readonly<Record<string, string>> = {
  prerequisite: 'a project prerequisite failed, for example a tracked symlink or an unsupported project layout',
  capacity:
    'the worktree is over the provider capacity (tracked file count or bytes to hash); if Git index stat data is stale after a mass touch or copy, run git status in the worktree and start again',
  timeout: 'the provider did not answer in time',
  exit: 'the provider process exited',
};

export function formatSemanticReadiness(result: SemanticReadinessResult): string {
  if (result.status !== 'ok') return `READINESS/1 ${result.status}: ${result.reason}`;
  const {progress} = result;
  const lines = [
    `READINESS/1 ${progress.state} | stage ${progress.stage} | ${progress.elapsedMilliseconds} ms | cleanup ${progress.cleanup}`,
  ];
  const code = progress.initializationFailureCode ?? progress.preparationFailureCode;
  if (progress.failureOrigin !== undefined)
    lines.push(
      `Failure: ${progress.failureOrigin}${code === undefined ? '' : ` (${code}: ${READINESS_FAILURE_HINTS[code] ?? 'provider fault'})`}`,
    );
  const diagnostic = progress.preparationDiagnostic;
  if (diagnostic !== undefined) {
    const projectDetail = diagnostic.reason === 'unexpected-copied-project-entry' ? undefined : diagnostic;
    const entry =
      diagnostic.relativePath !== undefined
        ? JSON.stringify(diagnostic.relativePath)
        : projectDetail?.pathOmitted === true
          ? 'name not representable'
          : 'unnamed';
    const where = EffectArray.getSomes([
      Option.fromUndefinedOr(projectDetail?.step).pipe(Option.map(step => `step ${step}`)),
      Option.fromUndefinedOr(projectDetail?.cause).pipe(Option.map(cause => `cause ${cause}`)),
    ]);
    lines.push(`Refused entry: ${entry} (${EffectArray.join([diagnostic.reason, ...where], ', ')})`);
  }
  const untracked = progress.untrackedContent;
  if (untracked !== undefined)
    lines.push(
      `Untracked content: ${untracked.count} symlink(s) to directories outside the worktree (${
        EffectArray.join(
          EffectArray.map(untracked.paths, link => JSON.stringify(link)),
          ', ',
        ) || 'unnamed'
      }); changes inside them do not invalidate semantic results`,
    );
  if (result.job !== undefined) lines.push(`Job: ${JSON.stringify(result.job)}`);
  if (progress.state === 'accepted' || progress.state === 'running' || progress.state === 'cancelling')
    lines.push('Next: call semantic_readiness {action:"status", callerCwd, job} until the state is final.');
  else if (progress.state === 'ready') lines.push('Next: call semantic_query for this file.');
  else if (progress.failureNextStep === 'semantic-doctor')
    lines.push(
      'Next: the pinned provider inputs failed verification; run `threadnote semantic doctor` in the worktree root. It verifies the pins without a provider start and names the fix, for example `threadnote semantic setup --yes` after an update.',
    );
  return EffectArray.join(lines, '\n');
}

export function formatSemanticAgentView(
  result: typeof SemanticAgentViewSuccess.Type | SemanticAgentQueryResult,
): string {
  if (result.status !== 'ok') return `VIEW/1 ${result.status}: ${result.reason}`;
  if (!('action' in result)) return 'VIEW/1 ok';
  if (result.action === 'close') return 'VIEW/1 closed';
  const lines = [
    `VIEW/1 ${result.action} | documentVersion ${result.observation.documentVersion ?? 'none'} | expires ${new Date(result.expiresAt).toISOString()}`,
  ];
  if (result.action === 'open')
    lines.push(
      `Handle (private; pass as view.handle with documentVersion, never log it): ${JSON.stringify(result.handle)}`,
    );
  return EffectArray.join(lines, '\n');
}
