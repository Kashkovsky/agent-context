import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {discoveryTerms} from '../languages/body_discovery.js';
import {compareCodeUnits} from '../ordering.js';
import {codeGraphSymbolPathClass} from '../store/query/core.js';
import type {CodeGraphQueryNode} from '../types.js';

/**
 * Lexical candidates fetched per seed query. A package filter applies after the fetch, so it reads a wide page; an
 * ordinary query reads one extra page so a documentation match below the seed cut can take the reserved seed.
 */
export const queryLexicalCandidateLimit = (perSeedLimit: number, packageScoped: boolean, impact: boolean) =>
  packageScoped ? Math.min(500, Math.max(200, perSeedLimit * 20)) : impact ? perSeedLimit : perSeedLimit * 2;

/** A documentation symbol must match this many distinct query terms to take the reserved seed. */
export const DOCUMENTATION_SEED_MINIMUM_TERMS = 3;

const byScore = (left: CodeGraphQueryNode, right: CodeGraphQueryNode) =>
  right.score - left.score || compareCodeUnits(left.id, right.id);

const isDocumentation = (node: CodeGraphQueryNode) => codeGraphSymbolPathClass(node.path) === 'documentation';

/** Distinct query terms in the symbol's name, path and text. Words are split one at a time, so no term cap applies. */
function matchedQueryTerms(node: CodeGraphQueryNode, queryTerms: readonly string[]): number {
  const text = [node.name, node.qualifiedName, node.path, node.signature ?? '', node.documentation ?? ''];
  const words = new Set(
    EffectArray.flatMap(text, value => EffectArray.flatMap(EffectString.split(/\s+/u)(value), discoveryTerms)),
  );
  return new Set(EffectArray.filter(queryTerms, term => words.has(term))).size;
}

/**
 * The strongest lexical candidates up to the seed limit. Path parts lift code symbols above prose, and the
 * documentation path multiplier lowers prose further, so a document that explains the whole query can miss the cut.
 * When no documentation symbol is among the seeds, the last seed goes to the best one from `pool` that matches at
 * least {@link DOCUMENTATION_SEED_MINIMUM_TERMS} distinct query terms. `pool` holds the fetched candidate groups.
 */
export function selectQuerySeeds(
  candidates: Iterable<CodeGraphQueryNode>,
  pool: readonly (readonly CodeGraphQueryNode[])[],
  query: string,
  seedLimit: number,
): readonly CodeGraphQueryNode[] {
  const seeds = [...candidates].sort(byScore).slice(0, seedLimit);
  if (seedLimit < 2 || seeds.length < seedLimit || EffectArray.some(seeds, isDocumentation)) return seeds;
  const queryTerms = [...new Set(discoveryTerms(query))];
  const selected = new Set(EffectArray.map(seeds, seed => seed.id));
  const documentation = EffectArray.findFirst(
    pool.flat().sort(byScore),
    node =>
      !selected.has(node.id) &&
      isDocumentation(node) &&
      matchedQueryTerms(node, queryTerms) >= DOCUMENTATION_SEED_MINIMUM_TERMS,
  );
  return Option.isNone(documentation) ? seeds : [...seeds.slice(0, seedLimit - 1), documentation.value];
}
