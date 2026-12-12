import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {discoveryTerms} from '../languages/body_discovery.js';
import {compareCodeUnits} from '../ordering.js';
import {codeGraphSymbolPathClass} from '../store/query/core.js';
import type {CodeGraphQueryNode} from '../types.js';
import {TASK_STOP_WORDS} from './task_discovery.js';

/** A documentation symbol must match this many distinct query terms, other than stop words, to take the reserved seed. */
const DOCUMENTATION_SEED_MINIMUM_TERMS = 3;

const byScore = (left: CodeGraphQueryNode, right: CodeGraphQueryNode) =>
  right.score - left.score || compareCodeUnits(left.id, right.id);

const isDocumentation = (node: CodeGraphQueryNode) => codeGraphSymbolPathClass(node.path) === 'documentation';

/** Distinct query terms in the symbol's name, path and text. Each word is split on its own, so the 32-term cap of `discoveryTerms` does not apply. */
function matchedQueryTerms(node: CodeGraphQueryNode, queryTerms: readonly string[]): number {
  const text = [node.name, node.qualifiedName, node.path, node.signature ?? '', node.documentation ?? ''];
  const words = new Set(
    EffectArray.flatMap(text, value => EffectArray.flatMap(EffectString.split(/\s+/u)(value), discoveryTerms)),
  );
  return EffectArray.filter(queryTerms, term => words.has(term)).length;
}

/**
 * The strongest lexical candidates up to the seed limit. Path parts lift code symbols above prose, and the
 * documentation path multiplier lowers prose further, so a document that explains the whole query can miss the cut.
 * `pages` are the lexical search pages. With `pageSize`, the rows after the first `pageSize` of a page are documentation
 * symbols that the same search ranked below the page (see the documentation reserve of `searchSymbolsMany`). When no
 * documentation symbol is among a full set of seeds, the last seed goes to the best of them that matches at least
 * three distinct query terms. The ordinary seeds stay the same.
 */
export function selectQuerySeeds(
  candidates: Iterable<CodeGraphQueryNode>,
  query: string,
  seedLimit: number,
  pages: readonly (readonly CodeGraphQueryNode[])[],
  pageSize: number | undefined,
): readonly CodeGraphQueryNode[] {
  const seeds = [...candidates].sort(byScore).slice(0, seedLimit);
  const documentation = pageSize === undefined ? [] : EffectArray.flatMap(pages, page => page.slice(pageSize));
  if (
    documentation.length === 0 ||
    seedLimit < 2 ||
    seeds.length < seedLimit ||
    EffectArray.some(seeds, isDocumentation)
  )
    return seeds;
  const queryTerms = EffectArray.filter([...new Set(discoveryTerms(query))], term => !TASK_STOP_WORDS.has(term));
  if (queryTerms.length < DOCUMENTATION_SEED_MINIMUM_TERMS) return seeds;
  const selected = new Set(EffectArray.map(seeds, seed => seed.id));
  const reserved = EffectArray.findFirst(
    [...documentation].sort(byScore),
    node =>
      !selected.has(node.id) &&
      isDocumentation(node) &&
      matchedQueryTerms(node, queryTerms) >= DOCUMENTATION_SEED_MINIMUM_TERMS,
  );
  return Option.isNone(reserved) ? seeds : [...seeds.slice(0, seedLimit - 1), reserved.value];
}
