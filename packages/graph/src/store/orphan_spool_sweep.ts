import {Array as EffectArray, Clock, Effect, FileSystem, Option, Order, Path} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';

/** Most spool files removed by one routine maintenance run. */
export const CODE_GRAPH_ORPHAN_SPOOL_SWEEP_LIMIT = 8;
/** A spool younger than this may belong to a build that has not yet inserted or advanced its snapshot row. */
export const CODE_GRAPH_ORPHAN_SPOOL_GRACE_MILLISECONDS = 10 * 60 * 1000;

// The captured id is the exact id of the building snapshot row, including any -direct, -full-<hex> or -lx2 suffix.
export const CODE_GRAPH_MATERIALIZATION_SPOOL_FILE_PATTERN =
  /^materialization-spool-v(?:1|2|3)-(cgsn_[0-9a-f]{40}(?:-direct|-full-[0-9a-f]{16}|-lx2)?)\.sqlite(?:-(?:journal|shm|wal))?$/u;

/**
 * Remove old materialization spool sidecars whose snapshot is not a building row. Only `building` rows resume a
 * spool (see selectResumableBuildById and selectResumableForcedBuild). Must run under the checkout writer lock.
 * Best effort: any failure ends the sweep without failing the caller.
 */
export const sweepOrphanMaterializationSpools = Effect.fn('codeGraph.sweepOrphanMaterializationSpools')(
  function* (databasePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const directory = path.dirname(databasePath);
    const names = EffectArray.sort(
      EffectArray.filter(yield* fs.readDirectory(directory), name =>
        CODE_GRAPH_MATERIALIZATION_SPOOL_FILE_PATTERN.test(name),
      ),
      Order.String,
    );
    const now = yield* Clock.currentTimeMillis;
    const states = new Map<string, string | undefined>();
    let removed = 0;
    for (const name of names) {
      if (removed >= CODE_GRAPH_ORPHAN_SPOOL_SWEEP_LIMIT) break;
      const file = path.join(directory, name);
      if (Option.isSome(yield* fs.readLink(file).pipe(Effect.option))) continue;
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== 'File') continue;
      const mtime = Option.getOrUndefined(info.value.mtime)?.getTime();
      if (mtime === undefined || now - mtime < CODE_GRAPH_ORPHAN_SPOOL_GRACE_MILLISECONDS) continue;
      const snapshotId = CODE_GRAPH_MATERIALIZATION_SPOOL_FILE_PATTERN.exec(name)![1];
      if (!states.has(snapshotId)) {
        const rows = yield* sql.unsafe<{readonly state: string}>('SELECT state FROM snapshots WHERE id = ? LIMIT 1', [
          snapshotId,
        ]);
        states.set(snapshotId, rows[0]?.state);
      }
      if (states.get(snapshotId) === 'building') continue;
      yield* fs.remove(file).pipe(
        Effect.catchIf(
          error => error.reason._tag === 'NotFound',
          () => Effect.void,
        ),
      );
      removed += 1;
    }
    return removed;
  },
  Effect.catchCause(cause => Effect.logDebug('Orphan materialization spool sweep failed.', cause).pipe(Effect.as(0))),
);
