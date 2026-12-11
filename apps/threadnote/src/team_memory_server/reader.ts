import {
  Array as EffectArray,
  Clock,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Semaphore,
  String as EffectString,
} from 'effect';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import {canonicalResourceUri} from '@threadnote/store/resource-id';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';
import {foldChangeFeedAfter, type TeamMemoryChangeFeedRecord} from './change_feed.js';
import {catchLogged, OWNED_MEMORY_PATH} from './lane.js';
import type {TeamMemoryMetrics} from './metrics.js';
import type {TeamMemoryObjectStore} from './object_store.js';
import {makeTeamMemoryReadConsistency} from './read_consistency.js';
import {
  decodeSnapshotArchive,
  isSnapshotArchivePart,
  isTeamMemoryDurableUri,
  isTeamMemoryHandoffUri,
  listSnapshotKeys,
  readSnapshotManifest,
  readSnapshotParts,
  snapshotPartShare,
  teamMemoryHandoffsRoot,
  type TeamMemorySnapshotManifest,
  type TeamMemorySnapshotPartBytes,
} from './snapshots.js';

/** The reader polls the change feed this often; the feed lags a write by 1 to 2 seconds. */
const READER_FOLLOW_MILLISECONDS = 1000;
/** The reader looks for a newer snapshot this often. */
const READER_SNAPSHOT_CHECK_MILLISECONDS = 60_000;
/** While a caller waits for `minSequence`, the reader polls the feed this often. */
const READER_WAIT_POLL_MILLISECONDS = 200;

const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set(['', '.', '..']);
const INDEX_PART = /^index\/(?<index>lexical|vectors)\/(?<file>.+)$/u;

/** The content-addressed memory archive parts that the reader downloaded, in its data home. */
const READER_PARTS_PATH = ['threadnote', 'team-memory', 'reader-parts'] as const;

export interface TeamMemoryReaderOptions {
  /** The reader data home. Its user is the writer user, so the memory URIs are the same. */
  readonly runtime: RuntimeConfig;
  readonly objectStore: TeamMemoryObjectStore;
  readonly followMilliseconds?: number;
  /** Counts the follows of the change feed that fail. */
  readonly metrics?: Pick<TeamMemoryMetrics, 'readerFollowFailure'>;
}

/** The sequences that a reader serves: the snapshot it started from and its change-feed overlay. */
export interface TeamMemoryReaderSequences {
  readonly snapshotSequence: number;
  readonly overlaySequence: number;
}

/**
 * A scaled-deployment reader. It keeps no state that a restart loses: it starts from the newest snapshot in the object store
 * and follows the change feed after it as an overlay on its own data home.
 *
 * - A snapshot is adopted only when it is newer than the current one. Its memory archive parts are checked against
 *   their hashes, and only the parts that the reader does not have yet download. A failed or interrupted download
 *   changes nothing, so the reader keeps the old set. Then the snapshot replaces the store content only when it is
 *   ahead of the overlay; when the overlay is ahead, the snapshot gives only the bodies that the feed left out. So the
 *   served sequence never moves backward.
 * - Application is atomic at sequence granularity, not one file swap: the store files of a snapshot or a feed record
 *   change one by one in the reader lock, and the overlay sequence moves only after the full set. A read without
 *   `minSequence` can see some files of a set in progress; a read with `minSequence` sees the full set.
 * - The recall index update of each step registers in the lock and runs after it (see
 *   `makeTeamMemoryReadConsistency`), so the lock is never held for an index update.
 * - A `remote` upsert without a body (see `CHANGE_FEED_MAX_RECORD_BYTES`) means that the memory changed and the feed
 *   does not carry the body. The reader marks the URI stale until a snapshot or a later record brings the body; a read
 *   of a stale URI goes to the writer.
 * - A gap in the feed, because retention deleted records that the reader did not apply yet, adopts the newest snapshot.
 *
 * A fresh data home takes the index files of the snapshot before the store content, so recall does not build the
 * vectors again; the lexical index follows the store with the usual index refresh.
 */
export const makeTeamMemoryReader = Effect.fnUntraced(function* (options: TeamMemoryReaderOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* ResourceStore;
  const scope = yield* Effect.scope;
  const runtime = options.runtime;
  const refreshIndexes = (uris: readonly string[]) => refreshRecallDerivedIndexesAfterCanonicalMutation(runtime, uris);
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof refreshIndexes>>>();
  const home = runtime.agentContextHome;
  const location = {account: runtime.account, home, user: runtime.user};
  const partsDirectory = path.join(home, ...READER_PARTS_PATH);
  const handoffsRoot = teamMemoryHandoffsRoot(runtime.user);
  const sharedRoot = canonicalResourceUri('user', [uriSegment(runtime.user), 'memories', 'shared']);

  /**
   * `snapshot` is `undefined` until the reader adopts one; a snapshot before any write has sequence 0. `visible` is
   * the overlay sequence whose index update is registered: recall waits for the sequences after it.
   */
  const state: {overlay: number; ready: boolean; snapshot: number | undefined; visible: number} = {
    overlay: 0,
    ready: false,
    snapshot: undefined,
    visible: 0,
  };
  /** Memories whose newest change came without its body, by URI, with the sequence of that change. */
  const stale = new Map<string, number>();
  /**
   * The URIs that the feed changed while the reader had no snapshot. The first snapshot fills every other memory: the
   * writer had them before its first feed record, for example from the clone of a share, and no record carries them.
   */
  const followedWithoutSnapshot = new Set<string>();
  /** The part hashes in the reader parts directory. */
  const cached = new Set<string>();
  /** The store changes of the step in the lock, for its index update. */
  let changed: string[] = [];
  /**
   * The lowest sequence that the step in the lock changed at or below the visible one: a snapshot that fills stale
   * bodies changes memories of older sequences. The index update registers from it, so a recall of such a sequence
   * waits for the update.
   */
  let filledFrom: number | undefined;
  const consistency = makeTeamMemoryReadConsistency(() => state.visible);
  const lock = yield* Semaphore.make(1);
  /** Completes when a step in the lock ends, and is then replaced: a caller that waits for a sequence checks again. */
  let stepped = yield* Deferred.make<void>();

  const isHandoff = (uri: string) => isTeamMemoryHandoffUri(runtime.user, uri);
  const isDurable = (share: string, relativePath: string, uri: string) =>
    isTeamMemoryDurableUri(runtime.user, share, relativePath, uri);
  /** A store file that the reader manages: an owned memory under any share root, or a handoff. */
  const isManaged = (uri: string) => {
    if (isHandoff(uri)) return true;
    if (!EffectString.startsWith(`${sharedRoot}/`)(uri)) return false;
    // `<share>/<path>` under the shared root: the path in the share must be an owned memory path.
    const [share, ...rest] = EffectString.split('/')(EffectString.slice(sharedRoot.length + 1)(uri));
    return share !== undefined && share !== '' && OWNED_MEMORY_PATH.test(EffectArray.join(rest, '/'));
  };

  const writeStore = (uri: string, content: string | undefined) =>
    Effect.andThen(
      content === undefined
        ? Effect.ignore(store.remove(location, uri))
        : Effect.asVoid(store.write(location, uri, content, {mode: 'upsert'})),
      Effect.sync(() => changed.push(uri)),
    );

  /**
   * Runs one step in the reader lock. The step cannot be cut in the middle, but the wait for the lock can. At the end,
   * the index update of the changed store files registers and starts in the reader scope, and recall sees the new
   * overlay sequence. One step can apply many sequences, so the update registers all of them from the first sequence
   * after the visible one. Returns the exit of the step and the fiber of its index update.
   */
  const locked = <A, E, R>(step: Effect.Effect<A, E, R>) =>
    Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.uninterruptible(
        Effect.gen(function* () {
          changed = [];
          filledFrom = undefined;
          const result = yield* Effect.exit(step);
          const uris = EffectArray.dedupe(changed);
          const from = Math.min(filledFrom ?? Number.POSITIVE_INFINITY, state.visible + 1);
          changed = [];
          filledFrom = undefined;
          const update =
            uris.length === 0
              ? undefined
              : yield* Effect.forkIn(
                  consistency.register(state.overlay, from)(refreshIndexes(uris).pipe(Effect.provideContext(services))),
                  scope,
                );
          state.visible = state.overlay;
          yield* consistency.recheck;
          const done = stepped;
          stepped = yield* Deferred.make<void>();
          yield* Deferred.succeed(done, undefined);
          return {result, update};
        }),
      ),
    );

  /** Runs a step in the lock, then waits for its index update outside the lock. */
  const lockedIndexed = <A, E, R>(step: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const {result, update} = yield* locked(step);
      if (update !== undefined) yield* Fiber.await(update);
      return yield* result;
    });

  /** Applies one feed record whole, then moves the overlay to it. */
  const applyRecord = (record: TeamMemoryChangeFeedRecord) =>
    Effect.gen(function* () {
      for (const change of record.changes) {
        if (state.snapshot === undefined) followedWithoutSnapshot.add(change.uri);
        const allowed =
          record.kind === 'handoff'
            ? isHandoff(change.uri)
            : change.share !== undefined &&
              change.path !== undefined &&
              isDurable(change.share, change.path, change.uri);
        if (!allowed) {
          yield* Effect.logWarning(
            `Team memory reader: change-feed record ${record.sequence} names a URI outside its share or handoff root; it is left out.`,
          );
          continue;
        }
        if (change.op === 'upsert' && change.body === undefined) {
          stale.set(change.uri, record.sequence);
          continue;
        }
        yield* writeStore(change.uri, change.op === 'delete' ? undefined : change.body);
        stale.delete(change.uri);
      }
      state.overlay = record.sequence;
    });

  const partFile = (hash: string) => path.join(partsDirectory, hash);

  /**
   * The checked parts of a manifest: the memory archives, from the parts directory when the reader has them, and the
   * index files on a fresh data home. New archive parts go to the parts directory.
   */
  const download = (manifest: TeamMemorySnapshotManifest, withIndexes: boolean) =>
    Effect.gen(function* () {
      const parts = yield* readSnapshotParts(
        options.objectStore,
        manifest,
        name => isSnapshotArchivePart(name) || (withIndexes && INDEX_PART.test(name)),
        hash => (cached.has(hash) ? Effect.option(fs.readFile(partFile(hash))) : Effect.succeedNone),
      );
      yield* fs.makeDirectory(partsDirectory, {recursive: true, mode: 0o700});
      for (const part of parts) {
        if (!part.downloaded || !isSnapshotArchivePart(part.name)) continue;
        const temporary = `${partFile(part.hash)}.tmp`;
        yield* fs.writeFile(temporary, part.bytes);
        yield* fs.rename(temporary, partFile(part.hash));
        cached.add(part.hash);
      }
      return parts;
    });

  /** The memory files of the archive parts by URI; an entry outside its root fails it. */
  const snapshotEntries = (parts: readonly TeamMemorySnapshotPartBytes[]) =>
    Effect.gen(function* () {
      const entries = new Map<string, string>();
      for (const part of parts) {
        if (!isSnapshotArchivePart(part.name)) continue;
        const share = snapshotPartShare(part.name);
        const decoded = decodeSnapshotArchive(part.bytes);
        if (decoded === undefined) return yield* Effect.fail(`part ${part.name} does not decode`);
        for (const entry of decoded) {
          const allowed =
            share === undefined
              ? isHandoff(entry.uri)
              : entry.path !== undefined && isDurable(share, entry.path, entry.uri);
          if (!allowed) return yield* Effect.fail(`part ${part.name} names a URI outside its root`);
          entries.set(entry.uri, entry.content);
        }
      }
      return entries;
    });

  /**
   * A fresh data home takes the index files of the snapshot, so the reader does not embed every memory again. A home
   * that has an index keeps it; the index refresh brings it up to date.
   */
  const installIndexes = (parts: readonly TeamMemorySnapshotPartBytes[]) =>
    Effect.gen(function* () {
      const indexes = path.join(home, 'indexes');
      if (yield* fs.exists(indexes)) return;
      for (const part of parts) {
        const match = INDEX_PART.exec(part.name);
        const file = match?.groups?.file;
        const index = match?.groups?.index;
        if (file === undefined || index === undefined) continue;
        const segments = EffectString.split('/')(file);
        if (EffectArray.filter(segments, segment => UNSAFE_SEGMENTS.has(segment)).length > 0) continue;
        const target = path.join(indexes, index, ...segments);
        yield* fs.makeDirectory(path.dirname(target), {recursive: true, mode: 0o700});
        yield* fs.writeFile(target, part.bytes);
      }
    });

  /** Makes the managed store files under every share root and the handoff root equal to `entries`. */
  const replaceStore = (entries: ReadonlyMap<string, string>) =>
    Effect.gen(function* () {
      for (const root of [handoffsRoot, sharedRoot]) {
        const files = yield* store
          .list(location, root, {recursive: true})
          .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([])));
        for (const file of files)
          if (file.type === 'file' && isManaged(file.uri) && !entries.has(file.uri))
            yield* writeStore(file.uri, undefined);
      }
      for (const [uri, content] of entries) {
        const current = yield* store.read(location, uri).pipe(Effect.option);
        if (Option.isSome(current) && current.value === content) continue;
        yield* writeStore(uri, content);
      }
    });

  /**
   * Adopts one snapshot that is newer than the current one, or fails and changes nothing. The parts download and decode
   * before the store changes.
   */
  const adopt = (manifest: TeamMemorySnapshotManifest) =>
    Effect.gen(function* () {
      const first = state.snapshot === undefined;
      const parts = yield* download(manifest, first);
      const entries = yield* snapshotEntries(parts);
      if (first) yield* installIndexes(parts);
      // A reader that started without a snapshot and followed the feed has an overlay ahead of 0; a first snapshot
      // behind it must not move the store back.
      if (manifest.sequence > state.overlay || (first && state.overlay === 0)) {
        yield* replaceStore(entries);
        stale.clear();
        state.overlay = manifest.sequence;
      } else {
        // The overlay is ahead: the snapshot only brings the bodies that the feed left out before its sequence.
        for (const [uri, sequence] of stale) {
          if (sequence > manifest.sequence) continue;
          yield* writeStore(uri, entries.get(uri));
          stale.delete(uri);
          filledFrom = Math.min(filledFrom ?? sequence, sequence);
        }
        if (first) {
          // The memories that the writer had before the feed that the reader followed: no record names them.
          for (const [uri, content] of entries) {
            if (followedWithoutSnapshot.has(uri)) continue;
            yield* writeStore(uri, content);
            filledFrom = 0;
          }
        }
      }
      followedWithoutSnapshot.clear();
      state.snapshot = manifest.sequence;
      // The parts directory keeps only the parts of this manifest, also the ones that a restart or a failed download left.
      const kept = new Set(EffectArray.map(manifest.parts, part => part.hash));
      for (const hash of [...cached]) if (!kept.has(hash)) cached.delete(hash);
      for (const file of yield* Effect.orElseSucceed(fs.readDirectory(partsDirectory), () => []))
        if (!cached.has(file)) yield* Effect.ignore(fs.remove(partFile(file), {force: true}));
    });

  /**
   * Adopts the newest snapshot that is newer than the current one and loads whole; an older kept one is tried when a
   * newer one fails. Returns `adopted`, `none` when no snapshot exists, or `kept` when the reader keeps its set. Runs
   * in the reader lock.
   */
  const adoptNewest = Effect.gen(function* () {
    const keys = yield* listSnapshotKeys(options.objectStore);
    if (keys.length === 0) return 'none' as const;
    for (const key of EffectArray.reverse(keys)) {
      const manifest = yield* readSnapshotManifest(options.objectStore, key);
      if (manifest === undefined) {
        yield* Effect.logWarning(`Team memory reader: snapshot ${key} does not parse or has an unknown format.`);
        continue;
      }
      if (manifest.sequence <= (state.snapshot ?? -1)) return 'kept' as const;
      const adopted = yield* adopt(manifest).pipe(
        Effect.as(true),
        Effect.catch(reason =>
          Effect.as(
            Effect.logWarning(
              `Team memory reader: snapshot ${key} was not adopted (${String(reason)}); the reader keeps its current set.`,
            ),
            false,
          ),
        ),
      );
      if (adopted) return 'adopted' as const;
    }
    return 'kept' as const;
  });

  /**
   * Applies the feed records after the overlay up to the feed head; a gap adopts the newest snapshot and follows
   * again. Fails when the reader cannot reach the head, for example after a gap that no snapshot covers, or a record
   * of an unknown format.
   */
  const followLocked = Effect.gen(function* () {
    const first = yield* Effect.result(foldChangeFeedAfter(options.objectStore, state.overlay, applyRecord));
    if (first._tag === 'Success') return;
    if ((yield* adoptNewest) !== 'adopted')
      return yield* Effect.fail(
        `the change feed cannot be followed after sequence ${state.overlay} (${String(first.failure)}), and no newer snapshot covers it`,
      );
    yield* foldChangeFeedAfter(options.objectStore, state.overlay, applyRecord);
  });

  const followOnce = lockedIndexed(followLocked);
  const followFailed = catchLogged(
    'Team memory reader: following the change feed failed; the reader serves an older sequence.',
    undefined,
  );
  /** One follow of the wait poll; its failures do not count: the background loop counts them. */
  const followUncounted = followFailed(followOnce);
  /** One follow of the background loop; its failures count in `threadnote_reader_follow_failures_total`. */
  const follow = followFailed(Effect.tapError(followOnce, () => options.metrics?.readerFollowFailure ?? Effect.void));
  const checkSnapshot = Effect.map(
    lockedIndexed(adoptNewest).pipe(catchLogged('Team memory reader: the snapshot check failed.', 'kept' as const)),
    result => result === 'adopted',
  );

  /**
   * Starts from the newest snapshot and follows the feed to its head, or fails, so the caller tries again and the
   * reader never becomes ready without its data. Without any snapshot in the object store, the managed store files are
   * cleared first, so a data home that a restart kept cannot serve files that the feed no longer names, and the feed
   * must start at sequence 1. When snapshots exist but none loads, the start fails.
   */
  const start = lockedIndexed(
    Effect.gen(function* () {
      if (state.snapshot === undefined) {
        const adopted = yield* adoptNewest;
        if (adopted === 'kept') return yield* Effect.fail('no kept snapshot can be loaded');
        if (adopted === 'none') {
          yield* replaceStore(new Map());
          stale.clear();
          state.overlay = 0;
        }
      }
      yield* followLocked;
    }),
  ).pipe(Effect.tap(() => Effect.sync(() => (state.ready = true))));

  /** The background follow loop: the feed on a short interval, a newer snapshot on a long one. */
  const run = Effect.gen(function* () {
    const followEvery = options.followMilliseconds ?? READER_FOLLOW_MILLISECONDS;
    let lastCheck = yield* Clock.currentTimeMillis;
    for (;;) {
      yield* Effect.sleep(followEvery);
      if ((yield* Clock.currentTimeMillis) - lastCheck >= READER_SNAPSHOT_CHECK_MILLISECONDS) {
        yield* checkSnapshot;
        lastCheck = yield* Clock.currentTimeMillis;
      }
      yield* follow;
    }
  });

  /** The callers that wait for a sequence now, and whether the shared wait poll runs for them. */
  const waits = {polling: false, waiting: 0};
  /**
   * The wait poll: one fiber in the reader scope follows the feed for every waiting caller, until none waits. Its
   * failures do not count as follow failures: the background loop counts those.
   */
  const poll = Effect.gen(function* () {
    while (waits.waiting > 0) {
      yield* followUncounted;
      yield* Effect.sleep(READER_WAIT_POLL_MILLISECONDS);
    }
    waits.polling = false;
  }).pipe(Effect.onError(() => Effect.sync(() => (waits.polling = false))));

  /**
   * True when the overlay reaches `minimum` within `waitMilliseconds`. The caller waits only for the steps of the
   * reader, never for the lock, so a lock that a snapshot adoption holds never makes it wait longer.
   */
  const reach = (minimum: number, waitMilliseconds: number) =>
    Effect.gen(function* () {
      if (state.overlay >= minimum) return true;
      const reached = yield* Effect.acquireUseRelease(
        Effect.gen(function* () {
          waits.waiting += 1;
          if (waits.polling) return;
          waits.polling = true;
          yield* Effect.forkIn(poll, scope);
        }),
        () =>
          Effect.gen(function* () {
            while (state.overlay < minimum) yield* Deferred.await(stepped);
          }).pipe(Effect.timeoutOption(waitMilliseconds)),
        () => Effect.sync(() => (waits.waiting -= 1)),
      );
      return Option.isSome(reached);
    });

  return {
    checkSnapshot,
    follow,
    /** The URIs whose newest change came without its body. */
    staleUris: (): readonly string[] => [...stale.keys()],
    readConsistency: consistency,
    reach,
    ready: () => state.ready,
    run,
    sequences: (): TeamMemoryReaderSequences => ({
      overlaySequence: state.overlay,
      snapshotSequence: state.snapshot ?? 0,
    }),
    start,
  };
});

export type TeamMemoryReader = Effect.Success<ReturnType<typeof makeTeamMemoryReader>>;
