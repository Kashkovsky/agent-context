import {Array as EffectArray} from 'effect';
import {DateTime, Effect, Predicate} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import type {ProjectResolutionLookupKey} from '../../incremental/closure.js';
import {CodeGraphStoreError} from '../../types.js';
import {tableExists} from '../session.js';
import type {
  CodeGraphResolutionCandidateIndexState,
  ProjectResolutionCandidateIndex,
  ProjectResolutionCandidateIndexMatches,
  ProjectResolutionReexportKeys,
} from './candidate_closure.js';

/**
 * Persisted reverse resolver evidence for one snapshot under one exact
 * attribution context. The receipt row is written in the same transaction as
 * its runs and paths, so a reader that finds, in one read transaction, a
 * receipt with the expected context fingerprint and a ready owner reads
 * complete evidence. Retired-snapshot cleanup deletes runs, paths and then the
 * receipt across separately committed pages, so a retired owner's receipt
 * certifies nothing. Runs are sorted fingerprint
 * blocks: a lookup reads only the blocks that can hold the requested
 * fingerprints instead of the repository's cached facts.
 */
export const CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_FORMAT_VERSION = 1;
const REFERENCE_RUN = 0;
const SYMBOL_RUN = 1;
type RunKind = typeof REFERENCE_RUN | typeof SYMBOL_RUN;
const ENTRY_BYTES: Record<RunKind, number> = {[REFERENCE_RUN]: 12, [SYMBOL_RUN]: 8};
const RUN_ENTRIES = 2_048;
const INSERT_ROWS = 256;
const SELECT_PARAMETERS = 500;
/** Run keys drop the low fingerprint bits so SQLite returns them as safe JavaScript integers. */
const RUN_KEY_SHIFT = 12n;

export const CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_TABLE = 'snapshot_resolution_candidate_indexes';
export const CODE_GRAPH_RESOLUTION_CANDIDATE_PATHS_TABLE = 'snapshot_resolution_candidate_paths';
export const CODE_GRAPH_RESOLUTION_CANDIDATE_RUNS_TABLE = 'snapshot_resolution_candidate_runs';

export const CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_TABLES_SQL = [
  `CREATE TABLE IF NOT EXISTS ${CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_TABLE} (
    snapshot_id TEXT PRIMARY KEY NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
    format_version INTEGER NOT NULL CHECK (format_version = ${CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_FORMAT_VERSION}),
    context_fingerprint TEXT NOT NULL CHECK (length(context_fingerprint) = 64),
    path_count INTEGER NOT NULL CHECK (path_count >= 0),
    reference_count INTEGER NOT NULL CHECK (reference_count >= 0),
    symbol_count INTEGER NOT NULL CHECK (symbol_count >= 0),
    reexports_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS ${CODE_GRAPH_RESOLUTION_CANDIDATE_PATHS_TABLE} (
    snapshot_id TEXT NOT NULL REFERENCES ${CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_TABLE}(snapshot_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    path TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, ordinal)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS ${CODE_GRAPH_RESOLUTION_CANDIDATE_RUNS_TABLE} (
    snapshot_id TEXT NOT NULL REFERENCES ${CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_TABLE}(snapshot_id) ON DELETE CASCADE,
    kind INTEGER NOT NULL CHECK (kind IN (${REFERENCE_RUN}, ${SYMBOL_RUN})),
    first_key INTEGER NOT NULL,
    entry_count INTEGER NOT NULL CHECK (entry_count > 0),
    entries BLOB NOT NULL,
    PRIMARY KEY (snapshot_id, kind, first_key)
  ) WITHOUT ROWID`,
] as const;

export const recordResolutionCandidateIndex = Effect.fn('codeGraph.recordResolutionCandidateIndex')(function* (
  snapshotId: string,
  contextFingerprint: string,
  index: ProjectResolutionCandidateIndex,
) {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* tableExists(sql, CODE_GRAPH_RESOLUTION_CANDIDATE_RUNS_TABLE))) return false;
  const ordinals = new Map(EffectArray.map(index.paths, (path, ordinal) => [path, ordinal] as const));
  if (
    ordinals.size !== index.paths.length ||
    new Set(index.degradedPaths).size !== index.degradedPaths.length ||
    EffectArray.some(index.degradedPaths, path => !ordinals.has(path))
  ) {
    return false;
  }
  const createdAt = DateTime.formatIso(yield* DateTime.now);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM snapshot_resolution_candidate_runs WHERE snapshot_id = ${snapshotId}`;
      yield* sql`DELETE FROM snapshot_resolution_candidate_paths WHERE snapshot_id = ${snapshotId}`;
      yield* sql`DELETE FROM snapshot_resolution_candidate_indexes WHERE snapshot_id = ${snapshotId}`;
      const owner = yield* sql`SELECT 1 FROM snapshots WHERE id = ${snapshotId} AND state = 'ready' LIMIT 1`;
      if (owner.length !== 1) return false;
      yield* sql`
        INSERT INTO snapshot_resolution_candidate_indexes (
          snapshot_id, format_version, context_fingerprint, path_count, reference_count, symbol_count,
          reexports_json, created_at
        ) VALUES (
          ${snapshotId}, ${CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_FORMAT_VERSION}, ${contextFingerprint},
          ${index.paths.length}, ${index.referenceEntries}, 0,
          ${JSON.stringify(index.reexports)}, ${createdAt}
        )
      `;
      // Degraded paths follow the scanned paths: ordinals at or above
      // path_count never appear in a reference entry.
      for (const batch of EffectArray.chunksOf(
        [
          ...EffectArray.map(index.paths, (path, ordinal) => [snapshotId, ordinal, path] as const),
          ...EffectArray.map(
            index.degradedPaths,
            (path, offset) => [snapshotId, index.paths.length + offset, path] as const,
          ),
        ],
        INSERT_ROWS,
      )) {
        yield* sql.unsafe(
          `INSERT INTO snapshot_resolution_candidate_paths (snapshot_id, ordinal, path)
           VALUES ${EffectArray.join(
             EffectArray.map(batch, () => '(?, ?, ?)'),
             ', ',
           )}`,
          batch.flat(),
        );
      }
      const insertRuns = (runs: readonly EncodedRun[]) =>
        runs.length === 0
          ? Effect.void
          : sql
              .unsafe(
                `INSERT INTO snapshot_resolution_candidate_runs (snapshot_id, kind, first_key, entry_count, entries)
                 VALUES ${EffectArray.join(
                   EffectArray.map(runs, () => '(?, ?, ?, ?, ?)'),
                   ', ',
                 )}`,
                EffectArray.flatMap(runs, run => [snapshotId, run.kind, run.firstKey, run.entryCount, run.entries]),
              )
              .pipe(Effect.asVoid);
      let referenceEntries = 0;
      let symbolEntries = 0;
      for (const kind of [REFERENCE_RUN, SYMBOL_RUN] as const) {
        const encoder = createRunEncoder(kind);
        const pending: EncodedRun[] = [];
        yield* index.forEachSortedBlock(kind === REFERENCE_RUN ? 'reference' : 'symbol', block =>
          Effect.gen(function* () {
            const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
            for (let offset = 0; offset < block.byteLength; offset += ENTRY_BYTES[kind]) {
              if (kind === REFERENCE_RUN && view.getUint32(offset + 8, true) >= index.paths.length) {
                return yield* CodeGraphStoreError.of('Resolution-candidate reference ordinal is out of range.');
              }
              const run = encoder.push(block, view, offset);
              if (run !== undefined) pending.push(run);
              if (kind === REFERENCE_RUN) referenceEntries += 1;
              else symbolEntries += 1;
            }
            if (pending.length >= INSERT_ROWS) yield* insertRuns(pending.splice(0));
          }),
        );
        const last = encoder.finish();
        if (last !== undefined) pending.push(last);
        yield* insertRuns(pending.splice(0));
      }
      if (referenceEntries !== index.referenceEntries) {
        return yield* CodeGraphStoreError.of('Resolution-candidate reference entries changed while recording.');
      }
      yield* sql`
        UPDATE snapshot_resolution_candidate_indexes
        SET symbol_count = ${symbolEntries}
        WHERE snapshot_id = ${snapshotId}
      `;
      return true;
    }),
  );
});

export const selectResolutionCandidateIndex = Effect.fn('codeGraph.selectResolutionCandidateIndex')(function* (
  snapshotId: string,
  contextFingerprint: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const unavailable: CodeGraphResolutionCandidateIndexState = {state: 'unavailable'};
  if (!(yield* tableExists(sql, CODE_GRAPH_RESOLUTION_CANDIDATE_RUNS_TABLE))) return unavailable;
  // The receipt and its degraded paths are read together so a concurrent re-record cannot mix them.
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql<{readonly path_count: number | null; readonly reexports_json: string | null}>`
        SELECT receipt.path_count, receipt.reexports_json
        FROM snapshots AS snapshot
        LEFT JOIN snapshot_resolution_candidate_indexes AS receipt
          ON receipt.snapshot_id = snapshot.id
          AND receipt.format_version = ${CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_FORMAT_VERSION}
          AND receipt.context_fingerprint = ${contextFingerprint}
        WHERE snapshot.id = ${snapshotId} AND snapshot.state = 'ready'
        LIMIT 1
      `;
      if (rows.length !== 1) return unavailable;
      const reexports = rows[0].reexports_json === null ? undefined : decodeReexports(rows[0].reexports_json);
      const pathCount = rows[0].path_count;
      if (reexports === undefined || typeof pathCount !== 'number' || !Number.isSafeInteger(pathCount)) {
        return {state: 'missing'} satisfies CodeGraphResolutionCandidateIndexState;
      }
      const degraded = yield* sql<{readonly path: string}>`
        SELECT path FROM snapshot_resolution_candidate_paths
        WHERE snapshot_id = ${snapshotId} AND ordinal >= ${pathCount}
        ORDER BY ordinal
      `;
      return {
        degradedPaths: EffectArray.map(degraded, row => row.path),
        reexports,
        state: 'indexed',
      } satisfies CodeGraphResolutionCandidateIndexState;
    }),
  );
});

export const selectResolutionCandidateIndexMatches = Effect.fn('codeGraph.selectResolutionCandidateIndexMatches')(
  function* (
    snapshotId: string,
    contextFingerprint: string,
    query: {
      readonly maximumReferencePaths: number;
      readonly referenceFingerprints: ReadonlySet<bigint>;
      readonly symbolFingerprints: ReadonlySet<bigint>;
    },
  ) {
    const sql = yield* SqlClient.SqlClient;
    if (!(yield* tableExists(sql, CODE_GRAPH_RESOLUTION_CANDIDATE_RUNS_TABLE))) return undefined;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const receipt = yield* sql`
          SELECT 1 FROM snapshot_resolution_candidate_indexes AS receipt
          JOIN snapshots AS snapshot ON snapshot.id = receipt.snapshot_id AND snapshot.state = 'ready'
          WHERE receipt.snapshot_id = ${snapshotId}
            AND receipt.format_version = ${CODE_GRAPH_RESOLUTION_CANDIDATE_INDEX_FORMAT_VERSION}
            AND receipt.context_fingerprint = ${contextFingerprint}
          LIMIT 1
        `;
        if (receipt.length !== 1) return undefined;
        const referenceEntries = yield* lookupRunEntries(sql, snapshotId, REFERENCE_RUN, query.referenceFingerprints);
        const symbolEntries = yield* lookupRunEntries(sql, snapshotId, SYMBOL_RUN, query.symbolFingerprints);
        if (referenceEntries === undefined || symbolEntries === undefined) return undefined;
        const ordinals = new Set<number>();
        for (const entry of referenceEntries) {
          if (ordinals.size > query.maximumReferencePaths) break;
          ordinals.add(entry.ordinal);
        }
        const referencePaths = new Set<string>();
        for (const batch of EffectArray.chunksOf(
          [...ordinals].sort((left, right) => left - right),
          SELECT_PARAMETERS,
        )) {
          const rows = yield* sql.unsafe<{readonly path: string}>(
            `SELECT path FROM snapshot_resolution_candidate_paths
             WHERE snapshot_id = ? AND ordinal IN (${EffectArray.join(
               EffectArray.map(batch, () => '?'),
               ', ',
             )})`,
            [snapshotId, ...batch],
          );
          if (rows.length !== batch.length) return undefined;
          for (const row of rows) referencePaths.add(row.path);
        }
        return {
          referencePaths,
          symbolFingerprints: new Set(EffectArray.map(symbolEntries, entry => entry.fingerprint)),
        } satisfies ProjectResolutionCandidateIndexMatches;
      }),
    );
  },
);

interface EncodedRun {
  readonly entries: Uint8Array;
  readonly entryCount: number;
  readonly firstKey: number;
  readonly kind: RunKind;
}

function runKey(signedFingerprint: bigint): number {
  return Number(signedFingerprint >> RUN_KEY_SHIFT);
}

/**
 * Cuts runs while entries stream in sorted order. A run closes only between
 * different run keys once it holds at least `RUN_ENTRIES`, so one key never
 * spans two runs and a lookup reads a single run per key.
 */
function createRunEncoder(kind: RunKind) {
  const width = ENTRY_BYTES[kind];
  let bytes = new Uint8Array(RUN_ENTRIES * width);
  let entries = 0;
  let firstKey = 0;
  let lastKey = 0n;
  const close = (): EncodedRun | undefined => {
    if (entries === 0) return undefined;
    const run = {entries: bytes.slice(0, entries * width), entryCount: entries, firstKey, kind};
    entries = 0;
    return run;
  };
  return {
    /** Copies one entry at `offset` of a sorted block; `view` spans the same bytes as `block`. */
    push: (block: Uint8Array, view: DataView, offset: number): EncodedRun | undefined => {
      const key = view.getBigInt64(offset, true) >> RUN_KEY_SHIFT;
      const closed = entries >= RUN_ENTRIES && key !== lastKey ? close() : undefined;
      if (entries === 0) firstKey = Number(key);
      if ((entries + 1) * width > bytes.length) {
        const grown = new Uint8Array(bytes.length * 2);
        grown.set(bytes);
        bytes = grown;
      }
      const target = entries * width;
      for (let byte = 0; byte < width; byte += 1) bytes[target + byte] = block[offset + byte];
      entries += 1;
      lastKey = key;
      return closed;
    },
    finish: close,
  };
}

const lookupRunEntries = Effect.fn('codeGraph.lookupResolutionCandidateRunEntries')(function* (
  sql: SqlClient.SqlClient,
  snapshotId: string,
  kind: RunKind,
  fingerprints: ReadonlySet<bigint>,
) {
  if (fingerprints.size === 0) return [];
  const wanted = EffectArray.map([...fingerprints], fingerprint => BigInt.asIntN(64, fingerprint)).sort(
    (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  );
  const boundaries = EffectArray.map(
    yield* sql<{readonly first_key: number}>`
      SELECT first_key FROM snapshot_resolution_candidate_runs
      WHERE snapshot_id = ${snapshotId} AND kind = ${kind}
      ORDER BY first_key
    `,
    row => row.first_key,
  );
  // A run holds every entry whose key is at least its first key and below the next run's first key.
  const wantedByRun = new Map<number, bigint[]>();
  for (const fingerprint of wanted) {
    const boundary = lastAtMost(boundaries, runKey(fingerprint));
    if (boundary === undefined) continue;
    const group = wantedByRun.get(boundary) ?? [];
    group.push(fingerprint);
    wantedByRun.set(boundary, group);
  }
  const width = ENTRY_BYTES[kind];
  const entries: {readonly fingerprint: bigint; readonly ordinal: number}[] = [];
  for (const batch of EffectArray.chunksOf([...wantedByRun.keys()], SELECT_PARAMETERS)) {
    const rows = yield* sql.unsafe<{
      readonly entries: Uint8Array;
      readonly entry_count: number;
      readonly first_key: number;
    }>(
      `SELECT first_key, entry_count, entries FROM snapshot_resolution_candidate_runs
       WHERE snapshot_id = ? AND kind = ? AND first_key IN (${EffectArray.join(
         EffectArray.map(batch, () => '?'),
         ', ',
       )})
       ORDER BY first_key`,
      [snapshotId, kind, ...batch],
    );
    if (rows.length !== batch.length) return undefined;
    for (const row of rows) {
      if (!(row.entries instanceof Uint8Array) || row.entries.byteLength !== row.entry_count * width) return undefined;
      const view = new DataView(row.entries.buffer, row.entries.byteOffset, row.entries.byteLength);
      for (const fingerprint of wantedByRun.get(row.first_key) ?? []) {
        for (let position = firstAtLeast(view, width, row.entry_count, fingerprint); position < row.entry_count;) {
          if (view.getBigInt64(position * width, true) !== fingerprint) break;
          entries.push({
            fingerprint: BigInt.asUintN(64, fingerprint),
            ordinal: kind === REFERENCE_RUN ? view.getUint32(position * width + 8, true) : -1,
          });
          position += 1;
        }
      }
    }
  }
  return entries;
});

function lastAtMost(sorted: readonly number[], value: number): number | undefined {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low === 0 ? undefined : sorted[low - 1];
}

function firstAtLeast(view: DataView, width: number, entries: number, fingerprint: bigint): number {
  let low = 0;
  let high = entries;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (view.getBigInt64(middle * width, true) < fingerprint) low = middle + 1;
    else high = middle;
  }
  return low;
}

function decodeReexports(json: string): readonly ProjectResolutionReexportKeys[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!EffectArray.isArray(value)) return undefined;
  const reexports: ProjectResolutionReexportKeys[] = [];
  for (const entry of value) {
    if (
      !Predicate.isObject(entry) ||
      !Predicate.isString(entry.sourcePath) ||
      !lookupKeys(entry.aliases) ||
      !lookupKeys(entry.candidates)
    ) {
      return undefined;
    }
    reexports.push({aliases: entry.aliases, candidates: entry.candidates, sourcePath: entry.sourcePath});
  }
  return reexports;
}

function lookupKeys(value: unknown): value is readonly ProjectResolutionLookupKey[] {
  return (
    EffectArray.isArray(value) &&
    EffectArray.every(
      value,
      key => Predicate.isObject(key) && Predicate.isString(key.key) && Predicate.isString(key.resolutionDomain),
    )
  );
}
