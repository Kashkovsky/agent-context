import {Array as EffectArray, Option} from 'effect';
import type {ContextBriefGraphCardV1, ContextBriefGraphEvidenceV1, ContextBriefLexicalHitV1} from './types.js';

/** The best text matches that a follow-up graph read may resolve to indexed files. */
export const CONTEXT_BRIEF_LEXICAL_ANCHOR_PATHS = 3;

/**
 * Rank-fusion constant. A file that both the graph search and the text scan find ranks above a file that only one
 * of them finds near the top; files that only one lane finds interleave by rank.
 */
const FUSION_RANK_OFFSET = 60;

/** Paths of the best text matches that no graph card names yet. A follow-up graph read resolves them to cards. */
export function contextBriefLexicalAnchorPaths(
  graph: ContextBriefGraphEvidenceV1,
  hits: readonly ContextBriefLexicalHitV1[],
): readonly string[] {
  const cardPaths = new Set(EffectArray.map(graph.cards, card => card.symbol.path));
  return EffectArray.filter(
    EffectArray.dedupe(EffectArray.map(hits.slice(0, CONTEXT_BRIEF_LEXICAL_ANCHOR_PATHS), hit => hit.path)),
    path => !cardPaths.has(path),
  );
}

/**
 * Fuse the graph's task search with the text scan. A file that a text match names and the graph resolves gets one
 * card (its module, else its first card in the anchored read). Cards are then ordered by file with reciprocal rank
 * fusion of the graph rank and the text rank. On a tie, a text match of two or more distinct terms ranks first,
 * because it joins task words that a graph search match names one at a time; a text match of one term yields to the
 * graph match, which often names the exact symbol. The order inside one file is kept. Only card order and the added
 * cards change: contracts, coverage, gaps and the validation fence stay those of the task read.
 */
export function fuseContextBriefLexicalGraphCards(
  graph: ContextBriefGraphEvidenceV1,
  anchored: ContextBriefGraphEvidenceV1 | undefined,
  hits: readonly ContextBriefLexicalHitV1[],
): ContextBriefGraphEvidenceV1 {
  if (hits.length === 0) return graph;
  const lexicalRank = new Map<string, number>();
  // The text rank of a file whose text match has several distinct terms: only that rank breaks a fusion tie.
  const multiTermRank = new Map<string, number>();
  for (const hit of hits)
    if (!lexicalRank.has(hit.path)) {
      const rank = lexicalRank.size;
      lexicalRank.set(hit.path, rank);
      if (hit.terms.length >= 2) multiTermRank.set(hit.path, rank);
    }
  const anchorPaths = contextBriefLexicalAnchorPaths(graph, hits);
  const known = new Set(EffectArray.map(graph.cards, card => card.id));
  const added: ContextBriefGraphCardV1[] = [];
  for (const path of anchorPaths) {
    const inFile = EffectArray.filter(anchored?.cards ?? [], card => card.symbol.path === path && !known.has(card.id));
    const card = Option.getOrElse(
      EffectArray.findFirst(inFile, candidate => candidate.symbol.kind === 'module'),
      () => inFile[0],
    );
    if (card === undefined) continue;
    const terms = Option.match(
      EffectArray.findFirst(hits, candidate => candidate.path === path),
      {onNone: () => [], onSome: hit => hit.terms.slice(0, 2)},
    );
    known.add(card.id);
    added.push({
      ...card,
      reason: `Indexed file of a task text match${terms.length === 0 ? '' : ` (${EffectArray.join(terms, ', ')})`}.`,
    });
  }
  const graphRank = new Map<string, number>();
  for (const card of graph.cards) if (!graphRank.has(card.symbol.path)) graphRank.set(card.symbol.path, graphRank.size);
  const score = (path: string) => {
    const graphPosition = graphRank.get(path);
    const lexicalPosition = lexicalRank.get(path);
    return (
      (graphPosition === undefined ? 0 : 1 / (FUSION_RANK_OFFSET + graphPosition)) +
      (lexicalPosition === undefined ? 0 : 1 / (FUSION_RANK_OFFSET + lexicalPosition))
    );
  };
  const cards = [...graph.cards, ...added];
  // One card per file first, in fused file order, then the other cards in their graph order.
  const firstOfFile = new Set<string>();
  const leads: ContextBriefGraphCardV1[] = [];
  const rest: ContextBriefGraphCardV1[] = [];
  for (const card of cards) {
    if (firstOfFile.has(card.symbol.path)) rest.push(card);
    else {
      firstOfFile.add(card.symbol.path);
      leads.push(card);
    }
  }
  const multiTermOrder = (path: string) => multiTermRank.get(path) ?? Number.MAX_SAFE_INTEGER;
  const graphOrder = (path: string) => graphRank.get(path) ?? Number.MAX_SAFE_INTEGER;
  const ordered = [
    ...[...leads].sort(
      (left, right) =>
        score(right.symbol.path) - score(left.symbol.path) ||
        multiTermOrder(left.symbol.path) - multiTermOrder(right.symbol.path) ||
        graphOrder(left.symbol.path) - graphOrder(right.symbol.path),
    ),
    ...rest,
  ];
  if (added.length === 0 && EffectArray.every(ordered, (card, index) => card.id === graph.cards[index]?.id))
    return graph;
  return {...graph, cards: EffectArray.map(ordered, (card, rank) => ({...card, rank}))};
}
