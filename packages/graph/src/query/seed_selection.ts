import {Array as EffectArray, Effect, Option} from 'effect';
import * as EffectString from 'effect/String';
import {discoveryTerms} from '../languages/body_discovery.js';
import {compareCodeUnits} from '../ordering.js';
import {codeGraphSymbolPathClass} from '../store/query/core.js';
import type {CodeGraphQueryNode, CodeGraphStoreFailure} from '../types.js';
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
 * When no documentation symbol is among a full set of seeds and `widerPage` is given, the wider page is read, and the last
 * seed goes to its best documentation symbol that matches at least three distinct query terms. The ordinary seeds
 * stay the same, and the extra read happens only when no documentation symbol is a seed.
 */
export const selectQuerySeeds = Effect.fn('codeGraph.selectQuerySeeds')(function* (
  candidates: Iterable<CodeGraphQueryNode>,
  query: string,
  seedLimit: number,
  widerPage: Effect.Effect<readonly (readonly CodeGraphQueryNode[])[], CodeGraphStoreFailure> | undefined,
) {
  const seeds = [...candidates].sort(byScore).slice(0, seedLimit);
  if (widerPage === undefined || seedLimit < 2 || seeds.length < seedLimit || EffectArray.some(seeds, isDocumentation))
    return seeds;
  const queryTerms = EffectArray.filter([...new Set(discoveryTerms(query))], term => !TASK_STOP_WORDS.has(term));
  if (queryTerms.length < DOCUMENTATION_SEED_MINIMUM_TERMS) return seeds;
  const selected = new Set(EffectArray.map(seeds, seed => seed.id));
  const documentation = EffectArray.findFirst(
    (yield* widerPage).flat().sort(byScore),
    node =>
      !selected.has(node.id) &&
      isDocumentation(node) &&
      matchedQueryTerms(node, queryTerms) >= DOCUMENTATION_SEED_MINIMUM_TERMS,
  );
  return Option.isNone(documentation) ? seeds : [...seeds.slice(0, seedLimit - 1), documentation.value];
});
