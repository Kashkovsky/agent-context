import {Cause, Effect, Option, Path} from 'effect';
import {codeGraphLayout} from '../layout.js';
import {compactCodeGraphStorage, type CodeGraphCompactionSummary} from '../storage.js';
import {CodeGraphStore} from '../store.js';

/** Upper bound on routine maintenance pages that one index closeout runs before compaction. */
export const CODE_GRAPH_INDEX_CLOSEOUT_MAINTENANCE_PAGE_LIMIT = 256;

export interface CodeGraphIndexStorageCloseout {
  readonly compaction: CodeGraphCompactionSummary['action'] | 'failed';
  readonly maintenancePages: number;
  /** True when the page limit stopped the drain; detached maintenance continues the rest. */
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
  while (Option.isSome(store) && maintenancePages < CODE_GRAPH_INDEX_CLOSEOUT_MAINTENANCE_PAGE_LIMIT) {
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
