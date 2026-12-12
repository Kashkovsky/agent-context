import {Array as EffectArray, Effect} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {isLexicalV2Snapshot} from './lexical_projection.js';
import {type CodeGraphSqlQueryStatement} from './visualization_sql.js';

/** A literal task term that occurs in more function bodies than this is not distinctive, so it adds no match. */
export const CODE_GRAPH_LITERAL_BODY_OWNER_LIMIT = 8;
/** Raw search score that a distinctive literal adds to each symbol whose body contains it. */
export const CODE_GRAPH_LITERAL_BODY_SCORE = 60;
const LITERAL_TERMS_PER_QUERY = 4;

/**
 * Hyphenated or dotted query terms, such as `extension-data`. Such a term names a string constant or key as written,
 * so a body that contains it is strong evidence even where no symbol name shares a query word.
 */
export function codeGraphLiteralQueryTerms(terms: readonly string[]): readonly string[] {
  return EffectArray.filter(terms, term => term.length >= 6 && /\p{L}[-.]\p{L}/u.test(term)).slice(
    0,
    LITERAL_TERMS_PER_QUERY,
  );
}

/** Symbols of one snapshot (not its base) whose body contains `term`; lexical v2 snapshots only. */
export function codeGraphLiteralBodyOwnersStatement(
  snapshotId: string,
  term: string,
  limit: number,
): CodeGraphSqlQueryStatement {
  return {
    parameters: [snapshotId, term, Math.max(1, Math.floor(limit))],
    text: `WITH input(snapshot_id,term) AS (VALUES (?,?))
      SELECT DISTINCT member.symbol_id FROM input
      JOIN lexical_compact_snapshots compact ON compact.snapshot_id=input.snapshot_id
      JOIN lexical_v2_formats format ON format.snapshot_id=input.snapshot_id AND format.format_version=2
      JOIN lexical_compact_terms term ON term.snapshot_key=compact.snapshot_key AND term.term=input.term
      JOIN lexical_v2_owners posting ON posting.snapshot_key=compact.snapshot_key AND posting.term_key=term.term_key
        AND posting.origin_mask IN (2,3)
      JOIN lexical_v2_members member ON member.snapshot_key=posting.snapshot_key
        AND member.scope_ordinal=posting.scope_ordinal AND member.member_ordinal=posting.member_ordinal
      ORDER BY member.symbol_id LIMIT ?`,
  };
}

/**
 * Ids of the symbols whose body contains a distinctive literal term, with the score that the literal adds. A term
 * that more than the owner limit of bodies contain adds nothing. An overlay snapshot also reads its base; the caller
 * resolves the ids against the effective snapshot, so a deleted base symbol drops out there.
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
    for (const id of [snapshotId, ...(baseSnapshotId === undefined ? [] : [baseSnapshotId])]) {
      if (!isLexicalV2Snapshot(id)) continue;
      const statement = codeGraphLiteralBodyOwnersStatement(id, term, CODE_GRAPH_LITERAL_BODY_OWNER_LIMIT + 1);
      const rows = yield* sql.unsafe<{readonly symbol_id: string}>(statement.text, statement.parameters);
      for (const row of rows) owners.add(row.symbol_id);
    }
    if (owners.size > CODE_GRAPH_LITERAL_BODY_OWNER_LIMIT) continue;
    for (const owner of owners) scores.set(owner, (scores.get(owner) ?? 0) + CODE_GRAPH_LITERAL_BODY_SCORE);
  }
  return scores;
});
