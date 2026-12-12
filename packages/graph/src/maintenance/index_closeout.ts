import {Cause, Clock, Effect, Option, Path} from 'effect';
import {codeGraphLayout} from '../layout.js';
import {compactCodeGraphStorage, type CodeGraphCompactionSummary} from '../storage.js';
import {CodeGraphStore} from '../store.js';
import {CODE_GRAPH_CLEANUP_YIELD_MILLISECONDS} from '../store/session.js';

/**
 * Time budget for the routine drain that one index closeout runs before compaction. A retired snapshot of a large
 * repository holds millions of rows (pages delete about 5,000 rows each), so a page count limit left most of it in
 * place and its pages never became free. Deletion runs at hundreds of thousands of rows per second, so this budget
 * drains a typical retired snapshot; detached maintenance continues any rest.
 */
export const CODE_GRAPH_INDEX_CLOSEOUT_MAINTENANCE_BUDGET_MILLISECONDS = 120_000;
/** Work time between pauses; a pause lets a foreground writer that polls the writer gate take it. */
const CLOSEOUT_WORK_SLICE_MILLISECONDS = 200;
const millisecondsNow = Effect.map(Clock.currentTimeNanos, nanos => Number(nanos / 1_000_000n));

export interface CodeGraphIndexStorageCloseout {
  readonly compaction: CodeGraphCompactionSummary['action'] | 'failed';
  readonly maintenancePages: number;
  /** True when the time budget stopped the drain; detached maintenance continues the rest. */
  readonly maintenanceRemaining: boolean;
  readonly reclaimedBytes: number;
  readonly retiredSnapshots: number;
  readonly rowsDeleted: number;
}

/**
 * After an index, retire and prune superseded snapshots in bounded routine pages, then run the guarded
 * compaction. Compaction keeps its own thresholds, locks and zero-wait deferral: it does not VACUUM while a
 * build, a maintenance task or an SQLite reader holds the database. A failure here never fails the index.
 */
export const closeOutCodeGraphIndexStorage = Effect.fn('codeGraph.closeOutIndexStorage')(function* (input: {
  readonly checkoutId: string;
  readonly threadnoteHome: string;
  readonly worktreeId: string;
}) {
  const path = yield* Path.Path;
  // Callers without the store service (narrow test layers) skip the routine drain; compaction still applies.
  const store = yield* Effect.serviceOption(CodeGraphStore);
  const layout = codeGraphLayout(path, input.threadnoteHome, input.checkoutId, input.worktreeId);
  let maintenancePages = 0;
  let maintenanceRemaining = false;
  let retiredSnapshots = 0;
  let rowsDeleted = 0;
  const started = yield* millisecondsNow;
  const deadline = started + CODE_GRAPH_INDEX_CLOSEOUT_MAINTENANCE_BUDGET_MILLISECONDS;
  let sliceStarted = started;
  while (Option.isSome(store)) {
    const now = yield* millisecondsNow;
    if (now >= deadline) {
      maintenanceRemaining = true;
      break;
    }
    // Pages release the writer gate between them; like other detached collectors, pause so foreground work wins.
    if (now - sliceStarted >= CLOSEOUT_WORK_SLICE_MILLISECONDS) {
      yield* Effect.sleep(CODE_GRAPH_CLEANUP_YIELD_MILLISECONDS);
      sliceStarted = yield* millisecondsNow;
    }
    const page = yield* store.value
      .runRoutineMaintenance(layout.databasePath, {
        checkoutId: input.checkoutId,
        threadnoteHome: input.threadnoteHome,
      })
      .pipe(recoverExceptInterruption(undefined));
    if (page === undefined || page.state !== 'completed') break;
    maintenancePages += 1;
    retiredSnapshots += page.retiredSnapshots;
    rowsDeleted += page.rowsDeleted;
    maintenanceRemaining = page.remaining;
    // A unit can report remaining work with no progress (for example, a protected snapshot); stop there.
    if (!page.remaining || page.expiredLeases + page.retiredSnapshots + page.rowsDeleted === 0) break;
  }
  const compaction = yield* compactCodeGraphStorage(input.threadnoteHome, input.checkoutId, {dryRun: false}).pipe(
    Effect.map(summary => ({action: summary.action, reclaimedBytes: summary.reclaimedBytes})),
    recoverExceptInterruption({action: 'failed' as const, reclaimedBytes: 0}),
  );
  return {
    compaction: compaction.action,
    maintenancePages,
    maintenanceRemaining,
    reclaimedBytes: compaction.reclaimedBytes,
    retiredSnapshots,
    rowsDeleted,
  } satisfies CodeGraphIndexStorageCloseout;
});

/** Typed failures and defects become the fallback value; interruption still propagates. */
function recoverExceptInterruption<B>(fallback: B) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchCauseIf(
        cause => !Cause.hasInterruptsOnly(cause),
        () => Effect.succeed(fallback),
      ),
    );
}
