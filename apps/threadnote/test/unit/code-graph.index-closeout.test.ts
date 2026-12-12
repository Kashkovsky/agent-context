import {it as effectIt} from '@effect/vitest';
import {Database} from 'bun:sqlite';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {closeOutCodeGraphIndexStorage} from '@threadnote/graph/maintenance/index_closeout';
import {compactCodeGraphStorage, inspectCodeGraphStorage} from '@threadnote/graph/storage';
import {CodeGraphStore} from '@threadnote/graph/store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {provideTestLayer} from '../helpers/effect-layer.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const CHECKOUT_ID = Effect2.pipe('a', EffectString.repeat(64));
const REPOSITORY_ID = Effect2.pipe('b', EffectString.repeat(64));
const WORKTREE_ID = Effect2.pipe('c', EffectString.repeat(64));
// More rows than the former closeout limit of 256 pages of 5,000 rows.
const ROWS = 1_400_000;
const ACTIVE_ROWS = 100_000;

describe('index closeout storage', () => {
  effectIt.effect(
    'drains a retired snapshot larger than the former page limit so compaction reaches about one snapshot',
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-index-closeout-'});
          const {databasePath} = codeGraphLayout(path, home, CHECKOUT_ID, WORKTREE_ID);
          yield* fs.makeDirectory(path.dirname(databasePath), {recursive: true});
          const store = yield* CodeGraphStore;
          yield* store.initialize(databasePath);
          yield* Effect.sync(() => seedTwoBuilds(databasePath));
          const before = (yield* fs.stat(databasePath)).size;

          const closeout = yield* closeOutCodeGraphIndexStorage({
            checkoutId: CHECKOUT_ID,
            threadnoteHome: home,
            worktreeId: WORKTREE_ID,
          });

          // The fixture is below the 512 MiB automatic threshold, so closeout leaves the file; its pages are free now.
          expect(closeout).toMatchObject({compaction: 'not-needed', maintenanceRemaining: false});
          expect(closeout.maintenancePages).toBeGreaterThan(256);
          expect(closeout.rowsDeleted).toBeGreaterThanOrEqual(ROWS);
          const drained = yield* Effect.sync(() => inspect(databasePath));
          expect(drained).toMatchObject({activeRows: ACTIVE_ROWS, retiredRows: 0, snapshots: ['cgsn_active']});
          expect(drained.freelistPages / drained.pageCount).toBeGreaterThan(0.8);
          const storage = yield* inspectCodeGraphStorage(home, CHECKOUT_ID);
          if (storage.state !== 'available' || storage.pageStorage.state !== 'available')
            return yield* Effect.die('missing storage');
          expect(storage.pageStorage.reclaimableRatio).toBeGreaterThan(0.8);

          // Compaction then brings the file down to about the active build.
          yield* compactCodeGraphStorage(home, CHECKOUT_ID, {dryRun: false, force: true});
          expect(yield* Effect.sync(() => inspect(databasePath))).toMatchObject({freelistPages: 0, retiredRows: 0});
          expect(Number((yield* fs.stat(databasePath)).size)).toBeLessThan(Number(before) * 0.15);
        }),
      ).pipe(Effect.scoped, provideTestLayer(ApplicationLayer)),
  );
});

function seedTwoBuilds(databasePath: string) {
  const database = new Database(databasePath, {strict: true});
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    database
      .query(
        "INSERT INTO repositories (id, display_name, object_format, created_at, last_used_at) VALUES (?, 'closeout', 'sha1', '', '')",
      )
      .run(REPOSITORY_ID);
    const insert = database.query(
      `INSERT INTO snapshots (id, repository_id, worktree_id, commit_id, extractor_set, dirty, state, file_count, symbol_count, edge_count, started_at)
       VALUES (?, ?, ?, ?, 'extractor', 0, ?, 0, 0, 0, '')`,
    );
    const rows = database.query(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO snapshot_file_deletions (snapshot_id, path) SELECT ?, printf('src/file-%08d.ts', i) FROM n`,
    );
    // The superseded build that retention already retired, then the active build.
    insert.run('cgsn_retired', REPOSITORY_ID, WORKTREE_ID, 'commit-1', 'ready');
    rows.run(ROWS, 'cgsn_retired');
    database.query("UPDATE snapshots SET state = 'retired' WHERE id = 'cgsn_retired'").run();
    insert.run('cgsn_active', REPOSITORY_ID, WORKTREE_ID, 'commit-2', 'ready');
    rows.run(ACTIVE_ROWS, 'cgsn_active');
    database
      .query(
        "INSERT INTO snapshot_extractor_generations (snapshot_id, generation) SELECT 'cgsn_active', CAST(value AS INTEGER) FROM schema_metadata WHERE key = 'minimum_extractor_generation'",
      )
      .run();
    database
      .query("INSERT INTO active_snapshots (worktree_id, snapshot_id, activated_at) VALUES (?, 'cgsn_active', '')")
      .run(WORKTREE_ID);
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    database.close(false);
  }
}

function inspect(databasePath: string) {
  const database = new Database(databasePath, {readonly: true, strict: true});
  try {
    const count = (snapshotId: string) =>
      database
        .query<{readonly count: number}, [string]>(
          'SELECT COUNT(*) AS count FROM snapshot_file_deletions WHERE snapshot_id = ?',
        )
        .get(snapshotId)!.count;
    return {
      activeRows: count('cgsn_active'),
      freelistPages: database.query<{readonly freelist_count: number}, []>('PRAGMA freelist_count').get()!
        .freelist_count,
      pageCount: database.query<{readonly page_count: number}, []>('PRAGMA page_count').get()!.page_count,
      retiredRows: count('cgsn_retired'),
      snapshots: EffectArray.map(
        database.query<{readonly id: string}, []>('SELECT id FROM snapshots ORDER BY id').all(),
        row => row.id,
      ),
    };
  } finally {
    database.close(false);
  }
}
