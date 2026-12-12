import {Effect, FileSystem, Path} from 'effect';
import {withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {graphSharingLayout} from './layout.js';

const LOCK_OPTIONS = {
  heartbeatIntervalMilliseconds: 10_000,
  retryIntervalMilliseconds: 25,
  staleAfterMilliseconds: 30_000,
  waitTimeoutMilliseconds: 30_000,
} as const;

/** Serializes canonical pointer promotion with admission and quarantine checks. */
export function withCoordinatorStateLock<A, E, R>(
  options: {readonly threadnoteHome: string},
  effect: Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const layout = graphSharingLayout(path, options.threadnoteHome);
    return yield* withExclusiveFileLock(fs, layout.coordinatorStateLockPath, LOCK_OPTIONS, effect);
  });
}

/**
 * Serializes publisher cycles in one home. Each cycle builds and promotes the ready graph that it
 * then exports, so a concurrent cycle would move the ready pointer under it. A cycle can run as long
 * as an index build, so a waiter waits without a timeout; a dead holder's lock goes stale.
 * The lock is not re-entrant: never take it around a caller of advanceGraphPublisherFrontier.
 */
export function withPublisherCycleLock<A, E, R>(
  options: {readonly threadnoteHome: string},
  effect: Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const layout = graphSharingLayout(path, options.threadnoteHome);
    return yield* withExclusiveFileLock(
      fs,
      layout.publisherCycleLockPath,
      {...LOCK_OPTIONS, waitTimeoutMilliseconds: Number.POSITIVE_INFINITY},
      effect,
    );
  });
}
