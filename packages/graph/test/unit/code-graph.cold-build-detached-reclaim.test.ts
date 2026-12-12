import {cryptoLayer} from '@threadnote/platform/crypto';
import * as BunServices from '@effect/platform-bun/BunServices';
import {describe, expect, it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Layer} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {reclaimDetachedSnapshotsForColdBuild} from '@threadnote/graph/store/persistent_build';
import {initializeSchema} from '@threadnote/graph/store/schema/initialization';
import {useDatabaseDirect} from '@threadnote/graph/store/session';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const REPOSITORY_ID = Effect2.pipe('c', EffectString.repeat(64));
const WORKTREE_ID = Effect2.pipe('d', EffectString.repeat(64));
const SUPERSEDED = 'cgsn_superseded';
const OTHER = 'cgsn_other';
const ROWS = 12_000;

type Guard = 'none' | 'active' | 'lease' | 'child' | 'building' | 'failed';

describe('cold-build reclamation of detached snapshots', () => {
  effectIt.layer(Layer.merge(BunServices.layer, cryptoLayer))(it => {
    it.effect('retires and removes detached superseded snapshots with their rows', () =>
      withSnapshots(
        'none',
        Effect.gen(function* () {
          const result = yield* reclaimDetachedSnapshotsForColdBuild();
          expect(result).toMatchObject({retired: 2, snapshotIds: [OTHER, SUPERSEDED]});
          expect(yield* states()).toEqual([]);
          expect(yield* payloadRows()).toBe(0);
        }),
      ),
    );

    // A query can be served from an active, leased or base snapshot during the build; one in-progress
    // build makes the cold path ineligible anyway. In each case no snapshot changes state or loses rows.
    for (const guard of ['active', 'lease', 'child', 'building', 'failed'] as const) {
      it.effect(`leaves every snapshot in place when one is ${guard}`, () =>
        withSnapshots(
          guard,
          Effect.gen(function* () {
            const before = yield* states();
            const result = yield* reclaimDetachedSnapshotsForColdBuild();
            expect(result).toMatchObject({retired: 0, rowsDeleted: 0});
            expect(yield* states()).toEqual(before);
            expect(yield* payloadRows()).toBe(ROWS);
          }),
        ),
      );
    }
  });
});

function withSnapshots<A, E, R>(guard: Guard, use: Effect.Effect<A, E, R>) {
  return useDatabaseDirect(
    ':memory:',
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* initializeSchema(sql);
      yield* sql.unsafe(
        "INSERT INTO repositories (id, display_name, object_format, created_at, last_used_at) VALUES (?, 'fixture', 'sha1', '', '')",
        [REPOSITORY_ID],
      );
      const insert = (id: string, state: string, base: string | null) =>
        sql.unsafe(
          `INSERT INTO snapshots (id, repository_id, worktree_id, commit_id, extractor_set, dirty, state, file_count, symbol_count, edge_count, started_at, base_snapshot_id)
          VALUES (?, ?, ?, 'commit', 'extractor', 0, ?, 0, 0, 0, '', ?)`,
          [id, REPOSITORY_ID, WORKTREE_ID, state, base],
        );
      yield* insert(SUPERSEDED, 'ready', null);
      yield* sql.unsafe(
        `WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < ?)
        INSERT INTO snapshot_file_deletions (snapshot_id, path) SELECT ?, printf('file-%08d', n) FROM rows`,
        [ROWS, SUPERSEDED],
      );
      yield* insert(
        OTHER,
        guard === 'building' || guard === 'failed' ? guard : 'ready',
        guard === 'child' ? SUPERSEDED : null,
      );
      if (guard === 'active') {
        yield* sql.unsafe(
          "INSERT INTO snapshot_extractor_generations (snapshot_id, generation) SELECT ?, CAST(value AS INTEGER) FROM schema_metadata WHERE key = 'minimum_extractor_generation'",
          [OTHER],
        );
        yield* sql.unsafe("INSERT INTO active_snapshots (worktree_id, snapshot_id, activated_at) VALUES (?, ?, '')", [
          WORKTREE_ID,
          OTHER,
        ]);
      }
      if (guard === 'lease') {
        yield* sql.unsafe('INSERT INTO snapshot_leases (token, snapshot_id, expires_at) VALUES (?, ?, ?)', [
          'lease-token',
          SUPERSEDED,
          Number.MAX_SAFE_INTEGER,
        ]);
      }
      return yield* use;
    }),
  );
}

function states() {
  return SqlClient.SqlClient.pipe(
    Effect.flatMap(sql =>
      sql.unsafe<{readonly id: string; readonly state: string}>('SELECT id, state FROM snapshots ORDER BY id'),
    ),
    Effect.map(rows => EffectArray.map(rows, row => ({id: row.id, state: row.state}))),
  );
}

function payloadRows() {
  return SqlClient.SqlClient.pipe(
    Effect.flatMap(sql =>
      sql.unsafe<{readonly count: number}>(
        'SELECT COUNT(*) AS count FROM snapshot_file_deletions WHERE snapshot_id = ?',
        [SUPERSEDED],
      ),
    ),
    Effect.map(rows => rows[0].count),
  );
}
