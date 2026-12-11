import {Clock, Context, Deferred, Effect, Fiber, FileSystem, Option, Path, Schema, Semaphore} from 'effect';
import type {MemoryRecord} from '@threadnote/memory/document';
import type {ShareRuntime} from '../../types.js';
import {readExclusiveFileLockOwner, withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {SystemInfo} from '@threadnote/platform/system';

const SHARED_REPOSITORY_LOCK_STALE_MILLISECONDS = 10 * 60 * 1_000;
const SHARED_REPOSITORY_LOCK_RETRY_MILLISECONDS = 25;
const SHARED_REPOSITORY_LOCK_WAIT_TIMEOUT_MILLISECONDS = 30_000;
const SHARED_REPOSITORY_LOCK_OPTIONS = {
  retryIntervalMilliseconds: SHARED_REPOSITORY_LOCK_RETRY_MILLISECONDS,
  staleAfterMilliseconds: SHARED_REPOSITORY_LOCK_STALE_MILLISECONDS,
  waitTimeoutMilliseconds: SHARED_REPOSITORY_LOCK_WAIT_TIMEOUT_MILLISECONDS,
} as const;

interface SharedRepositoryLockOptions {
  readonly waitTimeoutMilliseconds?: number;
  /**
   * Recover at once a lease whose PID now runs as another process instance. The team memory server is PID 1 of its
   * container, so after a crash restart the lease of the killed instance names the PID of the new one; without this,
   * the new instance waits for the stale age (10 minutes) and its start fails before that.
   */
  readonly recoverReusedProcessIdImmediately?: boolean;
}

export type SharedRepositoryLockState = 'active' | 'available' | 'unhealthy';

export function withSharedRepositoryLock<A, E, R>(
  config: ShareRuntime,
  criticalSection: Effect.Effect<A, E, R>,
  options: SharedRepositoryLockOptions = {},
) {
  return withSharedRepositoryHomeLock(config.agentContextHome, criticalSection, options);
}

export function withSharedRepositoryHomeLock<A, E, R>(
  agentContextHome: string,
  criticalSection: Effect.Effect<A, E, R>,
  options: SharedRepositoryLockOptions = {},
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const lockPath = sharedRepositoryLockPath(pathService, agentContextHome);
    const lockOptions =
      options.waitTimeoutMilliseconds === undefined
        ? SHARED_REPOSITORY_LOCK_OPTIONS
        : {...SHARED_REPOSITORY_LOCK_OPTIONS, waitTimeoutMilliseconds: options.waitTimeoutMilliseconds};
    return yield* withExclusiveFileLock(fs, lockPath, lockOptions, Effect.uninterruptible(criticalSection));
  });
}

/**
 * Observes whether automatic reads can safely defer to another live share
 * operation. A healthy live lease is normal under concurrent agents; malformed,
 * stale, dead-owner, and identity-mismatched locks remain visible as unhealthy.
 */
export const observeSharedRepositoryHomeLock = Effect.fn('share.observeRepositoryLock')(function* (
  agentContextHome: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const system = yield* SystemInfo;
  const lockPath = sharedRepositoryLockPath(pathService, agentContextHome);
  return yield* Effect.gen(function* () {
    if (!(yield* fs.exists(lockPath))) return 'available' as const;
    const owner = Option.getOrUndefined(yield* readExclusiveFileLockOwner(fs, lockPath));
    if (!owner?.processStartIdentity) return 'unhealthy' as const;
    const info = yield* fs.stat(lockPath);
    const modifiedAt = Option.getOrUndefined(info.mtime)?.getTime();
    const now = yield* Clock.currentTimeMillis;
    if (
      info.type !== 'File' ||
      modifiedAt === undefined ||
      now - modifiedAt > SHARED_REPOSITORY_LOCK_STALE_MILLISECONDS ||
      !system.isProcessRunning(owner.processId)
    ) {
      return 'unhealthy' as const;
    }
    const currentIdentity = yield* system.processStartIdentity(owner.processId);
    if (currentIdentity === undefined || currentIdentity !== owner.processStartIdentity) {
      return 'unhealthy' as const;
    }
    return 'active' as const;
  }).pipe(Effect.orElseSucceed(() => 'unhealthy' as const));
});

function sharedRepositoryLockPath(pathService: Path.Path, agentContextHome: string): string {
  return pathService.join(agentContextHome, 'threadnote', 'shared-repository.lock');
}

/** Runs an effect while it holds one share's write lock. */
export type ShareWriteLock = <A, E, R>(criticalSection: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/** A server write that its share refused before the critical section ran; nothing was written. */
export class ShareWriteRefused extends Schema.TaggedError<ShareWriteRefused, {readonly brand: unique symbol}>()(
  'ShareWriteRefused',
  {message: Schema.String},
) {}

/** The share lock of a server write: like `ShareWriteLock`, but it can refuse the write. */
export type ShareServerWriteLock = <A, E, R>(
  criticalSection: Effect.Effect<A, E, R>,
) => Effect.Effect<A, E | ShareWriteRefused, R>;

/**
 * The server mode of the shared durable write. The team memory writer owns the data home for its lifetime, so a
 * write takes only its share lock, commits without a push, and leaves the push to the share pipeline.
 */
export interface SharedMemoryServerMode {
  /** The share lock; it can refuse the write before its critical section runs, for example while the share refreshes. */
  readonly lock: ShareServerWriteLock;
  /**
   * Runs in the share lock once the target memory URI is known, before anything is written; it can refuse a write
   * to that memory, for example one whose Git version the server store cannot load.
   */
  readonly refuseTarget?: (memoryUri: string) => Effect.Effect<void, ShareWriteRefused>;
  /** Commits the file without a push, makes it durable, and returns the receipt lines. */
  readonly commit: (
    worktree: string,
    relativePath: string,
    message: string,
  ) => Effect.Effect<readonly string[], unknown>;
  /**
   * The hash that a write without `expectedContentHash` is checked against: the current hash, so a same-content
   * retry is unchanged and makes no commit, and any other body still replaces the file.
   */
  readonly impliedExpectedHash: (
    expected: string | undefined,
    existing: MemoryRecord | undefined,
  ) => string | undefined;
}

/** The share lock of a server write, or the data-home lock of every other shared write. */
export function withShareWriteLock<A, E, R>(
  config: ShareRuntime,
  shareLock: ShareServerWriteLock | undefined,
  criticalSection: Effect.Effect<A, E, R>,
) {
  return shareLock === undefined ? withSharedRepositoryLock(config, criticalSection) : shareLock(criticalSection);
}

/**
 * In-process per-share locks of the team memory writer. They never take the data-home lock: the writer already
 * holds it as a lifetime lease, and that lock is not reentrant. The critical section is uninterruptible, like the
 * data-home section, so a deadline or a client abort never splits a commit; only the wait is interruptible.
 */
export function makeShareWriteLocks() {
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockFor = (share: string) => {
    const existing = locks.get(share);
    if (existing) return existing;
    const created = Semaphore.makeUnsafe(1);
    locks.set(share, created);
    return created;
  };
  return {
    forShare:
      (share: string): ShareWriteLock =>
      criticalSection =>
        Semaphore.withPermits(lockFor(share), 1)(Effect.uninterruptible(criticalSection)),
  };
}

/**
 * True while the team memory writer holds the data-home lock for its lifetime. Server reads then skip the shared
 * sync before read: the writer is the only process that changes the shares, so there is nothing to sync and the
 * held lock must not show as a deferred sync.
 */
export const TeamMemoryServerReads = Context.Reference<boolean>('threadnote/TeamMemoryServerReads', {
  defaultValue: () => false,
});

/**
 * Holds the data-home lock until the scope closes, as an interruptible lease: the lock heartbeat keeps it fresh,
 * and closing the scope interrupts the holder and releases the lock. Laptop share commands then wait or time out
 * on this data home. Code that runs under the lease must not take the data-home lock again.
 */
export const acquireSharedRepositoryHomeLease = Effect.fn('share.acquireRepositoryHomeLease')(function* (
  agentContextHome: string,
  options: SharedRepositoryLockOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const lockPath = sharedRepositoryLockPath(pathService, agentContextHome);
  const acquired = yield* Deferred.make<void>();
  const lockOptions = {
    ...SHARED_REPOSITORY_LOCK_OPTIONS,
    ...(options.waitTimeoutMilliseconds === undefined
      ? {}
      : {waitTimeoutMilliseconds: options.waitTimeoutMilliseconds}),
    ...(options.recoverReusedProcessIdImmediately === true ? {recoverReusedProcessIdImmediately: true} : {}),
  };
  const holder = yield* Effect.forkScoped(
    withExclusiveFileLock(
      fs,
      lockPath,
      lockOptions,
      Effect.andThen(Deferred.succeed(acquired, undefined), Effect.never),
    ),
  );
  // A failed acquisition ends the holder first; its failure is the lease failure.
  yield* Effect.raceFirst(Deferred.await(acquired), Fiber.join(holder));
});
