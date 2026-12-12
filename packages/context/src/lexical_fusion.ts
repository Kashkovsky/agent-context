import {Array as EffectArray, Option} from 'effect';
import {
  CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP,
  CONTEXT_BRIEF_WEAK_MATCH_LEADS,
  type ContextBriefGraphCardV1,
  type ContextBriefGraphEvidenceV1,
  type ContextBriefLexicalEvidenceV1,
  type ContextBriefLexicalHitV1,
} from './types.js';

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

/** Direct callers of a literal's enclosing symbol that the brief adds. */
export const CONTEXT_BRIEF_LITERAL_CALLERS = 3;

/**
 * The best-ranked card (among the first three) that likely encloses a text match: a non-module symbol in the file of
 * the match that starts at or before the matched line, with no other card of that file starting between them. Cards
 * carry no end line, so this is the nearest known symbol, not a proven enclosure. Its callers are likely change sites.
 */
export function contextBriefLiteralOwnerCard(
  graph: ContextBriefGraphEvidenceV1,
  hits: readonly ContextBriefLexicalHitV1[],
): ContextBriefGraphCardV1 | undefined {
  const symbols = EffectArray.filter(graph.cards, card => card.symbol.kind !== 'module');
  const nearest = (card: ContextBriefGraphCardV1, line: number) =>
    card.symbol.line <= line &&
    !EffectArray.some(
      symbols,
      other =>
        other.symbol.path === card.symbol.path && other.symbol.line > card.symbol.line && other.symbol.line <= line,
    );
  return EffectArray.findFirst(
    graph.cards.slice(0, 3),
    card =>
      card.symbol.kind !== 'module' &&
      EffectArray.some(hits, hit => hit.path === card.symbol.path && nearest(card, hit.line)),
  ).pipe(Option.getOrUndefined);
}

/**
 * Add the direct callers of the literal owner card from an incoming impact read. Each caller card follows the owner
 * card (a caller that the task read already found moves to that place), and each call contract into the owner leads the
 * contracts. Only calls edges count: imports and containment do not name a change site. A read of another graph
 * generation adds nothing.
 */
export function withContextBriefLiteralCallers(
  graph: ContextBriefGraphEvidenceV1,
  owner: ContextBriefGraphCardV1,
  impact: ContextBriefGraphEvidenceV1 | undefined,
): ContextBriefGraphEvidenceV1 {
  if (impact === undefined) return graph;
  const calls = EffectArray.filter(
    impact.contracts,
    contract => contract.relation === 'calls' && contract.targetRef === owner.ref && contract.sourceRef !== owner.ref,
  ).slice(0, CONTEXT_BRIEF_LITERAL_CALLERS);
  if (calls.length === 0) return graph;
  // A caller that the task read already found keeps its card but moves up behind the owner.
  const callers = EffectArray.flatMap(calls, contract =>
    EffectArray.findFirst(graph.cards, card => card.ref === contract.sourceRef).pipe(
      Option.orElse(() => EffectArray.findFirst(impact.cards, card => card.ref === contract.sourceRef)),
      Option.match({
        onNone: () => [],
        onSome: card => [{...card, reason: `Direct caller of ${owner.symbol.name}.`}],
      }),
    ),
  );
  const callerRefs = new Set(EffectArray.map(callers, card => card.ref));
  const others = EffectArray.filter(graph.cards, card => !callerRefs.has(card.ref));
  const ownerIndex = EffectArray.findFirstIndex(others, card => card.id === owner.id).pipe(Option.getOrElse(() => 0));
  const cards = [...others.slice(0, ownerIndex + 1), ...callers, ...others.slice(ownerIndex + 1)];
  const callIds = new Set(EffectArray.map(calls, contract => contract.id));
  const contracts = [...calls, ...EffectArray.filter(graph.contracts, contract => !callIds.has(contract.id))];
  return {
    ...graph,
    cards: EffectArray.map(cards, (card, rank) => ({...card, rank})),
    contracts: EffectArray.map(contracts, (contract, rank) => ({...contract, rank})),
  };
}

/**
 * A weak task search stays weak only when a complete text scan found no match: a text match is a lead of its own,
 * and a scan that did not run or did not finish proves nothing. Only a brief or locate passes the scan here; other
 * modes keep their contracts. A weak brief keeps the first path leads and no contracts, so it stays short.
 */
export function withContextBriefWeakMatch(
  graph: ContextBriefGraphEvidenceV1,
  lexical: ContextBriefLexicalEvidenceV1 | undefined,
): ContextBriefGraphEvidenceV1 {
  if (!graph.gaps.includes(CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP)) return graph;
  if (lexical === undefined || lexical.gaps.length > 0 || lexical.hits.length > 0)
    return {...graph, gaps: EffectArray.filter(graph.gaps, gap => gap !== CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP)};
  return {...graph, cards: graph.cards.slice(0, CONTEXT_BRIEF_WEAK_MATCH_LEADS), contracts: []};
}
