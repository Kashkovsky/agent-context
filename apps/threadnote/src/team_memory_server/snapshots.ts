import {Database} from 'bun:sqlite';
import {
  Array as EffectArray,
  Cause,
  Clock,
  Effect,
  FileSystem,
  Option,
  Order,
  Path,
  Queue,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {canonicalResourceUri} from '@threadnote/store/resource-id';
import {ResourceStore} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/workspace/manifest';
import type {ShareWriteLock} from '../effect/share/lock.js';
import type {ShareRuntime} from '../types.js';
import {CHANGE_FEED_PREFIX, changeFeedKeySequence} from './change_feed.js';
import {OWNED_MEMORY_DIRECTORY, OWNED_MEMORY_PATH} from './lane.js';
import type {TeamMemoryObjectStore} from './object_store.js';

/**
 * The format version of a snapshot manifest and its archives. Readers that read two formats deploy before a writer
 * that changes the format.
 */
export const SNAPSHOT_FORMAT = 1;
export const SNAPSHOT_PREFIX = 'snapshots/';
export const SNAPSHOT_PART_PREFIX = 'parts/';
/** The writer publishes at most one snapshot in this window, and only when changes exist. */
export const SNAPSHOT_INTERVAL_MILLISECONDS = 60_000;
/** More changed memories than this since the last snapshot publish one sooner. */
export const SNAPSHOT_EARLY_CHANGES = 200;
/** Even after many changes, two snapshots are at least this far apart. */
export const SNAPSHOT_MIN_SPACING_MILLISECONDS = 5000;
/** The snapshots that stay in the object store; older ones and the feed records that they cover are deleted. */
export const SNAPSHOT_KEEP = 3;

/** The temporary directory of consistent index copies in the writer data home. */
const SNAPSHOT_TEMPORARY_PATH = ['threadnote', 'team-memory', 'snapshot-tmp'] as const;

const SEQUENCE_DIGITS = 16;

/** The object key of the snapshot manifest of a sequence; keys sort in sequence order. */
export const snapshotKey = (sequence: number) =>
  `${SNAPSHOT_PREFIX}${EffectString.padStart(SEQUENCE_DIGITS, '0')(String(sequence))}.json`;

export const snapshotPartKey = (hash: string) => `${SNAPSHOT_PART_PREFIX}${hash}`;

const ManifestPart = Schema.Struct({
  /** `index/lexical/<file>`, `index/vectors/<file>`, `share/<id>` or `handoffs`. */
  name: Schema.String,
  /** The SHA-256 of the part bytes, which is its object key under `parts/`. */
  hash: Schema.String,
  size: Schema.Int,
});

const Manifest = Schema.Struct({
  format: Schema.Literal(SNAPSHOT_FORMAT),
  /** Every change-feed record up to this sequence is in the snapshot; replay starts after it. */
  sequence: Schema.Int,
  createdAt: Schema.Finite,
  parts: Schema.Array(ManifestPart),
});

export type TeamMemorySnapshotManifest = typeof Manifest.Type;

const decodeManifestText = Schema.decodeUnknownOption(Schema.fromJsonString(Manifest));

export const decodeSnapshotManifest = (bytes: Uint8Array) =>
  Option.getOrUndefined(decodeManifestText(new TextDecoder().decode(bytes)));

const ArchiveEntry = Schema.Struct({
  uri: Schema.String,
  /** The worktree path of a durable memory in its share. */
  path: Schema.optionalKey(Schema.String),
  content: Schema.String,
});
const Archive = Schema.Struct({format: Schema.Literal(SNAPSHOT_FORMAT), entries: Schema.Array(ArchiveEntry)});
const decodeArchiveText = Schema.decodeUnknownOption(Schema.fromJsonString(Archive));

export type TeamMemorySnapshotArchiveEntry = typeof ArchiveEntry.Type;

/** A gzip JSON archive of memory files, sorted by URI, so the same files give the same bytes and hash. */
export const encodeSnapshotArchive = (entries: readonly TeamMemorySnapshotArchiveEntry[]) =>
  Bun.gzipSync(
    new TextEncoder().encode(
      JSON.stringify({
        entries: EffectArray.sort(
          entries,
          Order.mapInput(Order.String, (entry: TeamMemorySnapshotArchiveEntry) => entry.uri),
        ),
        format: SNAPSHOT_FORMAT,
      }),
    ),
  );

export const decodeSnapshotArchive = (bytes: Uint8Array) =>
  Option.getOrUndefined(
    Option.map(
      Option.liftThrowable(() => new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(bytes))))(),
      text => Option.getOrUndefined(decodeArchiveText(text))?.entries,
    ),
  );

/** A consistent copy of an index database failed. */
export class TeamMemorySnapshotCopyError extends Schema.TaggedError<
  TeamMemorySnapshotCopyError,
  {readonly brand: unique symbol}
>()('TeamMemorySnapshotCopyError', {message: Schema.String}) {}

/** One part of a snapshot before upload. */
export interface TeamMemorySnapshotPart {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/** The root URI of the handoffs in the writer store. */
export const teamMemoryHandoffsRoot = (user: string) =>
  canonicalResourceUri('user', [uriSegment(user), 'memories', 'handoffs']);

/** A served share for a snapshot: its ID, its worktree and its root URI. */
export interface TeamMemorySnapshotShare {
  readonly id: string;
  readonly worktree: string;
  readonly root: string;
  /** The share write lock: the archive reads the worktree in it, so a rebase in flight never shows a partial state. */
  readonly lock?: ShareWriteLock;
}

const SKIPPED_INDEX_FILE = /(?:-wal|-shm|-journal|\.lock|\.tmp|\.stale)$/u;

/**
 * Collects the parts of a snapshot: one part per file of the lexical and the vector index (a SQLite database is
 * copied with `VACUUM INTO`, which gives a consistent copy while the server writes it), one archive of the owned
 * memory files of each share worktree, and one archive of the handoffs in the store. An index file that cannot be
 * copied is left out and logged; the index is derived and can be built again.
 */
export const collectTeamMemorySnapshotParts = Effect.fnUntraced(function* (
  runtime: ShareRuntime,
  shares: readonly TeamMemorySnapshotShare[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* ResourceStore;
  const home = runtime.agentContextHome;
  const temporary = path.join(home, ...SNAPSHOT_TEMPORARY_PATH);
  const parts: TeamMemorySnapshotPart[] = [];

  const consistentCopy = (file: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(temporary, {recursive: true, mode: 0o700});
      const copy = path.join(temporary, `${sha256HexSync(file)}.sqlite`);
      yield* fs.remove(copy, {force: true});
      return yield* Effect.try({
        catch: cause =>
          TeamMemorySnapshotCopyError.make({message: cause instanceof Error ? cause.message : String(cause)}),
        try: () => {
          const database = new Database(file, {readonly: true});
          try {
            database.run('VACUUM INTO ?', [copy]);
          } finally {
            database.close();
          }
        },
      }).pipe(Effect.andThen(fs.readFile(copy)), Effect.ensuring(Effect.ignore(fs.remove(copy, {force: true}))));
    });

  for (const index of ['lexical', 'vectors'] as const) {
    const root = path.join(home, 'indexes', index);
    const files = yield* fs.readDirectory(root, {recursive: true}).pipe(Effect.orElseSucceed(() => [] as string[]));
    for (const relative of EffectArray.sort(files, Order.String)) {
      if (SKIPPED_INDEX_FILE.test(relative)) continue;
      const file = path.join(root, relative);
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== 'File') continue;
      const bytes = yield* (EffectString.endsWith('.sqlite')(relative) ? consistentCopy(file) : fs.readFile(file)).pipe(
        Effect.option,
      );
      if (Option.isNone(bytes)) {
        yield* Effect.logWarning(`The snapshot leaves out the index file ${relative}, which could not be copied.`);
        continue;
      }
      parts.push({
        bytes: bytes.value,
        name: `index/${index}/${EffectArray.join(EffectString.split(path.sep)(relative), '/')}`,
      });
    }
  }

  for (const share of shares) {
    const readShare = Effect.gen(function* () {
      const directory = path.join(share.worktree, OWNED_MEMORY_DIRECTORY);
      const files = yield* fs
        .readDirectory(directory, {recursive: true})
        .pipe(Effect.orElseSucceed(() => [] as string[]));
      const entries: TeamMemorySnapshotArchiveEntry[] = [];
      for (const relative of files) {
        const relativePath = `${OWNED_MEMORY_DIRECTORY}/${EffectArray.join(EffectString.split(path.sep)(relative), '/')}`;
        if (!OWNED_MEMORY_PATH.test(relativePath)) continue;
        const content = yield* fs.readFileString(path.join(share.worktree, relativePath)).pipe(Effect.option);
        if (Option.isSome(content))
          entries.push({content: content.value, path: relativePath, uri: `${share.root}/${relativePath}`});
      }
      return entries;
    });
    const entries = yield* share.lock === undefined ? readShare : share.lock(readShare);
    parts.push({bytes: encodeSnapshotArchive(entries), name: `share/${share.id}`});
  }

  const location = {account: runtime.account, home, user: runtime.user};
  const handoffs = yield* store
    .list(location, teamMemoryHandoffsRoot(runtime.user), {recursive: true})
    .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([])));
  const handoffEntries: TeamMemorySnapshotArchiveEntry[] = [];
  for (const entry of handoffs) {
    if (entry.type !== 'file') continue;
    const content = yield* store.read(location, entry.uri).pipe(Effect.option);
    if (Option.isSome(content)) handoffEntries.push({content: content.value, uri: entry.uri});
  }
  parts.push({bytes: encodeSnapshotArchive(handoffEntries), name: 'handoffs'});
  return parts;
});

export interface TeamMemorySnapshotsOptions {
  readonly objectStore: TeamMemoryObjectStore;
  /** Uploads the pending change-feed records and returns the last uploaded sequence. */
  readonly flush: Effect.Effect<number, unknown>;
  readonly collect: Effect.Effect<readonly TeamMemorySnapshotPart[], unknown>;
  readonly onResult?: (result: 'error' | 'ok') => Effect.Effect<void>;
  readonly intervalMilliseconds?: number;
  readonly earlyChanges?: number;
  readonly keep?: number;
}

/**
 * The snapshot publisher of the writer. The change feed reports each upload; after changes, a snapshot publishes
 * when the interval since the last one ends, or sooner after more than `earlyChanges` changed memories. A snapshot
 * first uploads the pending feed records, so its sequence covers every change that it holds; the parts are content
 * addressed, so only a part whose hash changed uploads. Then retention keeps the last `keep` snapshots, the parts
 * that they name, and the feed records after the oldest of them. Snapshots are write-only in phase 1. The scheduler
 * fiber lives in the caller scope.
 */
export const makeTeamMemorySnapshots = Effect.fnUntraced(function* (options: TeamMemorySnapshotsOptions) {
  const interval = options.intervalMilliseconds ?? SNAPSHOT_INTERVAL_MILLISECONDS;
  const early = options.earlyChanges ?? SNAPSHOT_EARLY_CHANGES;
  const keep = Math.max(1, options.keep ?? SNAPSHOT_KEEP);
  const scope = yield* Effect.scope;
  const signal = yield* Queue.sliding<void>(1);
  const earlySignal = yield* Queue.sliding<void>(1);
  const lock = yield* Semaphore.make(1);
  let changed = 0;
  let lastAt = yield* Clock.currentTimeMillis;
  /** Part hashes that the object store holds; read once, then kept in step with uploads and deletes. */
  let knownParts: Set<string> | undefined;
  const manifests = new Map<string, TeamMemorySnapshotManifest>();

  const manifestOf = (key: string) =>
    Effect.gen(function* () {
      const cached = manifests.get(key);
      if (cached !== undefined) return cached;
      const bytes = yield* options.objectStore.get(key);
      const manifest = bytes === undefined ? undefined : decodeSnapshotManifest(bytes);
      if (manifest !== undefined) manifests.set(key, manifest);
      return manifest;
    });

  /** Deletes the snapshots before the kept set, then the feed records and the parts that no kept snapshot needs. */
  const retain = Effect.gen(function* () {
    const keys = EffectArray.filter(yield* options.objectStore.list(SNAPSHOT_PREFIX), key =>
      EffectString.endsWith('.json')(key),
    );
    const kept = keys.slice(-keep);
    const keptManifests = yield* Effect.forEach(kept, manifestOf);
    if (EffectArray.some(keptManifests, manifest => manifest === undefined)) {
      yield* Effect.logError('A kept snapshot manifest does not parse; retention deletes nothing.');
      return;
    }
    for (const key of keys.slice(0, -keep)) {
      yield* options.objectStore.delete(key);
      manifests.delete(key);
    }
    const oldest = keptManifests[0]?.sequence ?? 0;
    for (const key of yield* options.objectStore.list(CHANGE_FEED_PREFIX)) {
      const sequence = changeFeedKeySequence(key);
      if (sequence !== undefined && sequence <= oldest) yield* options.objectStore.delete(key);
    }
    const referenced = new Set(
      EffectArray.flatMap(keptManifests, manifest => EffectArray.map(manifest?.parts ?? [], part => part.hash)),
    );
    for (const key of yield* options.objectStore.list(SNAPSHOT_PART_PREFIX)) {
      const hash = EffectString.slice(SNAPSHOT_PART_PREFIX.length)(key);
      if (referenced.has(hash)) continue;
      yield* options.objectStore.delete(key);
      knownParts?.delete(hash);
    }
  });

  /** Publishes one snapshot now; returns its manifest and the number of parts that uploaded. */
  const publish = Semaphore.withPermits(
    lock,
    1,
  )(
    Effect.gen(function* () {
      const counted = changed;
      const sequence = yield* options.flush;
      const parts = yield* options.collect;
      if (knownParts === undefined)
        knownParts = new Set(
          EffectArray.map(yield* options.objectStore.list(SNAPSHOT_PART_PREFIX), key =>
            EffectString.slice(SNAPSHOT_PART_PREFIX.length)(key),
          ),
        );
      let uploaded = 0;
      const manifestParts: (typeof ManifestPart.Type)[] = [];
      for (const part of parts) {
        const hash = sha256HexSync(part.bytes);
        if (!knownParts.has(hash)) {
          yield* options.objectStore.put(snapshotPartKey(hash), part.bytes);
          knownParts.add(hash);
          uploaded += 1;
        }
        manifestParts.push({hash, name: part.name, size: part.bytes.length});
      }
      const manifest: TeamMemorySnapshotManifest = {
        createdAt: yield* Clock.currentTimeMillis,
        format: SNAPSHOT_FORMAT,
        parts: manifestParts,
        sequence,
      };
      const key = snapshotKey(sequence);
      yield* options.objectStore.put(key, new TextEncoder().encode(JSON.stringify(manifest)));
      manifests.set(key, manifest);
      changed = Math.max(0, changed - counted);
      yield* retain;
      return {manifest, uploaded};
    }),
  );

  const run = Effect.gen(function* () {
    for (;;) {
      if (changed === 0) {
        yield* Queue.take(signal);
        continue;
      }
      const now = yield* Clock.currentTimeMillis;
      const due = lastAt + interval;
      if (changed <= early && now < due)
        yield* Queue.take(earlySignal).pipe(Effect.timeoutOrElse({duration: due - now, orElse: () => Effect.void}));
      const spacing = lastAt + SNAPSHOT_MIN_SPACING_MILLISECONDS - (yield* Clock.currentTimeMillis);
      if (spacing > 0) yield* Effect.sleep(spacing);
      yield* Queue.clear(earlySignal);
      const result = yield* Effect.result(publish);
      lastAt = yield* Clock.currentTimeMillis;
      if (options.onResult !== undefined) yield* options.onResult(result._tag === 'Success' ? 'ok' : 'error');
      if (result._tag === 'Failure')
        yield* Effect.logError('The snapshot failed; the next one runs after the interval.', result.failure);
    }
  }).pipe(
    Effect.catchCause(cause =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logError('The snapshot publisher stopped.', cause),
    ),
  );
  yield* Effect.forkIn(run, scope);

  return {
    /** The change feed reports the changed memories of each upload. */
    noteChanges: (count: number) =>
      Effect.gen(function* () {
        if (count <= 0) return;
        changed += count;
        yield* Queue.offer(signal, undefined);
        if (changed > early) yield* Queue.offer(earlySignal, undefined);
      }),
    publish,
    /** Changed memories since the last snapshot. */
    pendingChanges: () => changed,
  };
});

export type TeamMemorySnapshots = Effect.Success<ReturnType<typeof makeTeamMemorySnapshots>>;

/** The latest snapshot manifest in the object store, or `undefined`. */
export const readLatestSnapshot = (objectStore: TeamMemoryObjectStore) =>
  Effect.gen(function* () {
    const keys = EffectArray.filter(yield* objectStore.list(SNAPSHOT_PREFIX), key =>
      EffectString.endsWith('.json')(key),
    );
    for (const key of EffectArray.reverse(keys)) {
      const bytes = yield* objectStore.get(key);
      const manifest = bytes === undefined ? undefined : decodeSnapshotManifest(bytes);
      if (manifest !== undefined) return manifest;
      yield* Effect.logError(`The snapshot manifest ${key} does not parse; an older snapshot is used.`);
    }
    return undefined;
  });
