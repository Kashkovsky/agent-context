import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import * as SqlClient from 'effect/sql/SqlClient';
import {isLexicalV2Snapshot} from './lexical_projection.js';
import {type CodeGraphSqlQueryStatement} from './visualization_sql.js';

/** A literal task term that occurs in more function bodies than this is not distinctive, so it adds no match. */
const LITERAL_BODY_OWNER_LIMIT = 8;
/** Raw search score that a distinctive literal adds to each symbol whose body contains it. */
const LITERAL_BODY_SCORE = 60;
const LITERAL_TERMS_PER_QUERY = 4;

/**
 * Hyphenated or dotted query terms, such as `extension-data`. Such a term names a string constant or key as written,
 * so a body that contains it is strong evidence even where no symbol name shares a query word.
 */
function codeGraphLiteralQueryTerms(terms: readonly string[]): readonly string[] {
  // A token at the end of a sentence keeps its last dot (`extension-data.`); the indexed body term has none.
  const literals = EffectArray.map(terms, term => EffectString.replace(/[.-]+$/u, '')(term));
  return EffectArray.dedupe(
    EffectArray.filter(literals, term => term.length >= 6 && /\p{L}[-.]\p{L}/u.test(term)),
  ).slice(0, LITERAL_TERMS_PER_QUERY);
}

/**
 * Symbols whose body in one snapshot contains `term`; lexical v2 snapshots only. For a base snapshot, `overlayId`
 * names the overlay: a symbol that the overlay replaces or deletes is not an owner, as in the term candidate read.
 * Member symbol ids are unique in a snapshot, and with no sort the limit ends the read early.
 */
function literalBodyOwnersStatement(
  snapshotId: string,
  term: string,
  limit: number,
  overlayId?: string,
): CodeGraphSqlQueryStatement {
  const overlay =
    overlayId === undefined
      ? ''
      : `WHERE NOT EXISTS(SELECT 1 FROM symbols replacement WHERE replacement.snapshot_id=? AND replacement.id=member.symbol_id)
        AND NOT EXISTS(SELECT 1 FROM snapshot_symbol_deletions deletion
          WHERE deletion.snapshot_id=? AND deletion.symbol_id=member.symbol_id)`;
  return {
    parameters: [
      snapshotId,
      term,
      ...(overlayId === undefined ? [] : [overlayId, overlayId]),
      Math.max(1, Math.floor(limit)),
    ],
    text: `WITH input(snapshot_id,term) AS (VALUES (?,?))
      SELECT member.symbol_id FROM input
      JOIN lexical_compact_snapshots compact ON compact.snapshot_id=input.snapshot_id
      JOIN lexical_v2_formats format ON format.snapshot_id=input.snapshot_id AND format.format_version=2
      JOIN lexical_compact_terms term ON term.snapshot_key=compact.snapshot_key AND term.term=input.term
      JOIN lexical_v2_owners posting ON posting.snapshot_key=compact.snapshot_key AND posting.term_key=term.term_key
        AND posting.origin_mask IN (2,3)
      JOIN lexical_v2_members member ON member.snapshot_key=posting.snapshot_key
        AND member.scope_ordinal=posting.scope_ordinal AND member.member_ordinal=posting.member_ordinal
      ${overlay}
      LIMIT ?`,
  };
}

/**
 * Ids of the symbols whose body contains a distinctive literal term, with the score that the literal adds. A term
 * that more than the owner limit of bodies contain adds nothing. An overlay snapshot also reads the base symbols that
 * it keeps.
 */
export const selectLiteralBodyScores = Effect.fn('codeGraph.selectLiteralBodyScores')(function* (
  sql: SqlClient.SqlClient,
  snapshotId: string,
  baseSnapshotId: string | undefined,
  terms: readonly string[],
) {
  const scores = new Map<string, number>();
  for (const term of codeGraphLiteralQueryTerms(terms)) {
    const owners = new Set<string>();
    const reads = [
      {id: snapshotId, overlayId: undefined},
      ...(baseSnapshotId === undefined ? [] : [{id: baseSnapshotId, overlayId: snapshotId}]),
    ];
    for (const {id, overlayId} of reads) {
      if (!isLexicalV2Snapshot(id)) continue;
      const statement = literalBodyOwnersStatement(id, term, LITERAL_BODY_OWNER_LIMIT + 1, overlayId);
      const rows = yield* sql.unsafe<{readonly symbol_id: string}>(statement.text, statement.parameters);
      for (const row of rows) owners.add(row.symbol_id);
    }
    if (owners.size > LITERAL_BODY_OWNER_LIMIT) continue;
    for (const owner of owners) scores.set(owner, (scores.get(owner) ?? 0) + LITERAL_BODY_SCORE);
  }
  return scores;
});
