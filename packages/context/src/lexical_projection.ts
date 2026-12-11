import {Array as EffectArray, Predicate} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import type {ContextBriefLogicalResultV1, ContextBriefProjectedLexicalHitV1} from './types.js';

type LexicalProjectionItem = {
  readonly id: string;
  readonly lane: 'lexical-hit';
  readonly laneRank: number;
  readonly priority: number;
};

/** Lexical gaps describe a supplementary text scan. They never make graph or memory evidence partial. */
export function isContextBriefLexicalGap(gap: string): boolean {
  return EffectString.startsWith('lexical-')(gap);
}

/**
 * Text matches supplement the graph. When code-linked memory leads the brief they rank with the other supplementary
 * items (priority 2), so the optional matches do not push out the recovery follow-up. Only the best match is required.
 */
export function contextBriefLexicalProjectionItems(
  logical: ContextBriefLogicalResultV1,
  priority = 0,
): readonly LexicalProjectionItem[] {
  return EffectArray.map(logical.graph.lexicalHits ?? [], hit => ({
    id: hit.id,
    lane: 'lexical-hit',
    laneRank: hit.rank,
    priority,
  }));
}

/** The best text match stays in every projection that has one, so a change site the graph misses stays visible. */
export function requiredContextBriefLexicalProjectionItems<T extends {readonly id: string; readonly lane: string}>(
  logical: ContextBriefLogicalResultV1,
  items: readonly T[],
): readonly T[] {
  const best = logical.graph.lexicalHits?.[0];
  if (best === undefined) return [];
  return EffectArray.filter(items, item => item.lane === 'lexical-hit' && item.id === best.id);
}

export function selectContextBriefProjectedLexicalHits(
  logical: ContextBriefLogicalResultV1,
  selectedIds: ReadonlySet<string> | undefined,
): readonly ContextBriefProjectedLexicalHitV1[] {
  return EffectArray.map(
    EffectArray.filter(logical.graph.lexicalHits ?? [], hit => selectedIds?.has(hit.id) === true),
    hit => ({line: hit.line, path: hit.path, terms: hit.terms}),
  );
}

export function validateContextBriefLexicalHit(value: unknown, index: number): void {
  const label = `graph.lexical[${index}]`;
  if (!Predicate.isObject(value)) throw invalid(`${label} must be an object`);
  const unsupported = EffectArray.filter(EffectRecord.keys(value), key => !['line', 'path', 'terms'].includes(key));
  if (unsupported.length > 0) throw invalid(`${label} has unsupported field ${JSON.stringify(unsupported.sort()[0])}`);
  if (
    typeof value.path !== 'string' ||
    typeof value.line !== 'number' ||
    !Number.isSafeInteger(value.line) ||
    value.line < 1 ||
    !EffectArray.isArray(value.terms) ||
    !EffectArray.every(value.terms, term => typeof term === 'string')
  ) {
    throw invalid(`${label} is invalid`);
  }
}

function invalid(message: string): Error {
  return new Error(`Invalid Context Brief projection: ${message}.`);
}
