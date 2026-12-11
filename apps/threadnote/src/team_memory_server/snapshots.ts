import {Database} from 'bun:sqlite';
import {gunzipSync} from 'node:zlib';
import {
  Array as EffectArray,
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
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import type {ShareWriteLock} from '../effect/share/lock.js';
import type {ShareRuntime} from '../types.js';
import {CHANGE_FEED_PREFIX, changeFeedKeySequence} from './change_feed.js';
import {catchLogged, OWNED_MEMORY_DIRECTORY, OWNED_MEMORY_PATH} from './lane.js';
import type {TeamMemoryObjectStore} from './object_store.js';

/**
 * The format version of a snapshot manifest and its archives that the writer writes. Readers read this format and the
 * next one, so they deploy before a writer that changes the format. The next format may only add fields: a reader
 * reads it with the fields of this format.
 */
const SNAPSHOT_FORMAT = 1;
const SNAPSHOT_NEXT_FORMAT = 2;
const SnapshotReadFormat = Schema.Literals([SNAPSHOT_FORMAT, SNAPSHOT_NEXT_FORMAT]);
export const SNAPSHOT_PREFIX = 'snapshots/';
export const SNAPSHOT_PART_PREFIX = 'parts/';
/** The writer publishes at most one snapshot in this window, and only when changes exist. */
const SNAPSHOT_INTERVAL_MILLISECONDS = 60_000;
/** More changed memories than this since the last snapshot publish one sooner. */
const SNAPSHOT_EARLY_CHANGES = 200;
/** The snapshots that stay in the object store; older ones and the feed records that they cover are deleted. */
const SNAPSHOT_KEEP = 3;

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
  format: SnapshotReadFormat,
  /** Every change-feed record up to this sequence is in the snapshot; replay starts after it. */
  sequence: Schema.Int,
  /** The writer epoch of the journal that published it; absent before any volume recovery. */
  epoch: Schema.optionalKey(Schema.String),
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
  /** True for a durable memory whose content the remote branch did not have yet when the snapshot was taken. */
  unpushed: Schema.optionalKey(Schema.Boolean),
  /** The content on the remote branch of an unpushed memory; absent when the remote branch has no such file. */
  base: Schema.optionalKey(Schema.String),
  /** The journal sequence of the last write of an unpushed memory. */
  sequence: Schema.optionalKey(Schema.Int),
});
const Archive = Schema.Struct({format: SnapshotReadFormat, entries: Schema.Array(ArchiveEntry)});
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

/** An archive that inflates to more than this is refused, so a damaged or hostile part cannot exhaust memory. */
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

export const decodeSnapshotArchive = (bytes: Uint8Array) =>
  Option.getOrUndefined(
    Option.map(
      Option.liftThrowable(() =>
        new TextDecoder().decode(gunzipSync(new Uint8Array(bytes), {maxOutputLength: MAX_ARCHIVE_BYTES})),
      )(),
      text => Option.getOrUndefined(decodeArchiveText(text))?.entries,
    ),
  );

/** A consistent copy of an index database failed. */
class TeamMemorySnapshotCopyError extends Schema.TaggedError<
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

/** True for a handoff URI under the handoff root of the user, without a dot segment. */
export const isTeamMemoryHandoffUri = (user: string, uri: string) =>
  EffectString.startsWith(`${teamMemoryHandoffsRoot(user)}/`)(uri) && !/(?:^|\/)\.\.?(?:\/|$)/u.test(uri);

/** True for a durable memory URI: the share root of the user and an owned memory path of the share. */
export const isTeamMemoryDurableUri = (user: string, share: string, relativePath: string, uri: string) =>
  OWNED_MEMORY_PATH.test(relativePath) && uri === `${cursorCloudMemoryRoot(user, share)}/${relativePath}`;

/** The share of an archive part name `share/<id>`, or `undefined` for another part. */
export const snapshotPartShare = (name: string) =>
  EffectString.startsWith('share/')(name) ? EffectString.slice('share/'.length)(name) : undefined;

/** True for a memory archive part: a share or the handoffs. */
export const isSnapshotArchivePart = (name: string) => name === 'handoffs' || snapshotPartShare(name) !== undefined;

/** What the remote branch holds of an unpushed memory file; see `TeamMemoryWriter.unpushedBases`. */
export interface TeamMemoryUnpushedBase {
  readonly base?: string;
  readonly sequence?: number;
}

/** A served share for a snapshot: its ID, its worktree and its root URI. */
export interface TeamMemorySnapshotShare {
  readonly id: string;
  readonly worktree: string;
  readonly root: string;
  /** The share write lock: the archive reads the worktree in it, so a rebase in flight never shows a partial state. */
  readonly lock?: ShareWriteLock;
  /** The unpushed files among the given paths, read in the share lock; see `TeamMemoryWriter.unpushedBases`. */
  readonly unpushed?: (paths: readonly string[]) => Effect.Effect<ReadonlyMap<string, TeamMemoryUnpushedBase>, unknown>;
}

/**
 * A memory file of a share worktree, read only when it is a regular file whose real path stays in the worktree, so a
 * committed symbolic link never makes the writer upload another local file. `undefined` when the file is missing,
 * `null` when it is refused (logged).
 */
export const readWorktreeMemoryFile = Effect.fnUntraced(function* (worktree: string, relativePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(worktree, relativePath);
  const info = yield* fs.lstat(file).pipe(
    Effect.catchIf(
      error => error.reason._tag === 'NotFound',
      () => Effect.void,
    ),
  );
  if (!info) return undefined;
  const root = yield* fs.realPath(worktree);
  const real = info.type === 'File' ? yield* fs.realPath(file) : undefined;
  if (real === undefined || !EffectString.startsWith(`${root}${path.sep}`)(real)) {
    yield* Effect.logWarning(
      `Team memory: ${relativePath} in ${worktree} is not a regular file inside the worktree; it is left out.`,
    );
    return null;
  }
  return yield* fs.readFileString(real);
});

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
      const read: {readonly path: string; readonly content: string}[] = [];
      for (const relative of files) {
        const relativePath = `${OWNED_MEMORY_DIRECTORY}/${EffectArray.join(EffectString.split(path.sep)(relative), '/')}`;
        if (!OWNED_MEMORY_PATH.test(relativePath)) continue;
        const content = yield* readWorktreeMemoryFile(share.worktree, relativePath);
        if (typeof content === 'string') read.push({content, path: relativePath});
      }
      // When Git cannot tell what is pushed, every file counts as unpushed without a base: recovery then checks each
      // one against Git and keeps a version that Git changed as a share conflict.
      const unpushed =
        share.unpushed === undefined
          ? undefined
          : yield* share
              .unpushed(EffectArray.map(read, file => file.path))
              .pipe(
                Effect.catchCause(cause =>
                  Effect.as(
                    Effect.logWarning(`The snapshot of share ${share.id} cannot tell which files are pushed.`, cause),
                    undefined,
                  ),
                ),
              );
      return EffectArray.map(read, (file): TeamMemorySnapshotArchiveEntry => {
        const entry = {content: file.content, path: file.path, uri: `${share.root}/${file.path}`};
        if (unpushed === undefined) return {...entry, unpushed: true};
        const known = unpushed.get(file.path);
        return known === undefined
          ? entry
          : {
              ...entry,
              unpushed: true,
              ...(known.base === undefined ? {} : {base: known.base}),
              ...(known.sequence === undefined ? {} : {sequence: known.sequence}),
            };
      });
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

/** One upload pass of the change feed: the changed memories that it uploaded and its last sequence. */
export interface TeamMemoryFeedUpload {
  readonly changes: number;
  readonly through: number;
}

export interface TeamMemorySnapshotsOptions {
  readonly objectStore: TeamMemoryObjectStore;
  /** Uploads the pending change-feed records and returns the last uploaded sequence. */
  readonly flush: Effect.Effect<number, unknown>;
  readonly collect: Effect.Effect<readonly TeamMemorySnapshotPart[], unknown>;
  /** The upload passes of the change feed. */
  readonly uploads: Queue.Dequeue<TeamMemoryFeedUpload>;
  /** The writer epoch, recorded in each manifest. */
  readonly epoch?: string;
  /**
   * While true, no scheduled snapshot publishes and so retention deletes nothing: volume recovery still needs the
   * snapshot and the feed records that it restored from.
   */
  readonly paused?: () => boolean;
  readonly onResult?: (result: 'error' | 'ok') => Effect.Effect<void>;
  readonly intervalMilliseconds?: number;
  readonly earlyChanges?: number;
  readonly keep?: number;
}

const partHash = (key: string) => EffectString.slice(SNAPSHOT_PART_PREFIX.length)(key);

/** The snapshot manifest at a key, or `undefined` when it is missing or does not parse. */
export const readSnapshotManifest = (objectStore: TeamMemoryObjectStore, key: string) =>
  Effect.map(objectStore.get(key), bytes => (bytes === undefined ? undefined : decodeSnapshotManifest(bytes)));

/** One part of a manifest with its checked bytes. */
export interface TeamMemorySnapshotPartBytes {
  readonly name: string;
  readonly hash: string;
  readonly bytes: Uint8Array;
  /** False when `held` gave the bytes. */
  readonly downloaded: boolean;
}

/**
 * The parts of a manifest that `wanted` selects, each checked against its size and hash. `held` gives the bytes of a
 * part that the caller has already, else the part downloads. A missing or damaged part fails it.
 */
export const readSnapshotParts = <R = never>(
  objectStore: TeamMemoryObjectStore,
  manifest: TeamMemorySnapshotManifest,
  wanted: (name: string) => boolean,
  held: (hash: string) => Effect.Effect<Option.Option<Uint8Array>, never, R> = () => Effect.succeedNone,
) =>
  Effect.gen(function* () {
    const parts: TeamMemorySnapshotPartBytes[] = [];
    for (const part of manifest.parts) {
      if (!wanted(part.name)) continue;
      const local = Option.getOrUndefined(yield* held(part.hash));
      const bytes = local ?? (yield* objectStore.get(snapshotPartKey(part.hash)));
      if (bytes === undefined || bytes.length !== part.size || sha256HexSync(bytes) !== part.hash)
        return yield* Effect.fail(`part ${part.name} is missing or damaged`);
      parts.push({bytes, downloaded: local === undefined, hash: part.hash, name: part.name});
    }
    return parts;
  });

/** The snapshot manifest keys, oldest first. */
export const listSnapshotKeys = (objectStore: TeamMemoryObjectStore) =>
  Effect.map(objectStore.list(SNAPSHOT_PREFIX), keys =>
    EffectArray.filter(keys, key => EffectString.endsWith('.json')(key)),
  );

/**
 * The snapshot publisher of the writer. Each change-feed upload pass arrives on `uploads`; after changes, a snapshot
 * publishes when the interval since the last one ends, or at once after more than `earlyChanges` changed memories. A
 * snapshot first uploads the pending feed records, so its sequence covers every change that it holds, and a pass at or
 * below that sequence no longer counts; the parts are content addressed, so only a part whose hash changed uploads.
 * Then retention keeps the last `keep` snapshots, the parts that they name, and the feed records after the oldest of
 * them. Scaled-deployment readers start from them. The scheduler fiber lives in the caller scope and survives a failed
 * or defective publish.
 */
export const makeTeamMemorySnapshots = Effect.fnUntraced(function* (options: TeamMemorySnapshotsOptions) {
  const interval = options.intervalMilliseconds ?? SNAPSHOT_INTERVAL_MILLISECONDS;
  const early = options.earlyChanges ?? SNAPSHOT_EARLY_CHANGES;
  const keep = Math.max(1, options.keep ?? SNAPSHOT_KEEP);
  const lock = yield* Semaphore.make(1);
  /** Upload passes after the last snapshot sequence. */
  let passes: TeamMemoryFeedUpload[] = [];
  let covered = 0;
  const changed = () => EffectArray.reduce(passes, 0, (total, upload) => total + upload.changes);
  const absorb = (upload: TeamMemoryFeedUpload) => {
    if (upload.through > covered && upload.changes > 0) passes.push(upload);
  };

  /** Deletes the snapshots before the kept set, then the feed records and the parts that no kept snapshot needs. */
  const retain = (parts: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const keys = yield* listSnapshotKeys(options.objectStore);
      const kept = keys.slice(-keep);
      const keptManifests = yield* Effect.forEach(kept, key => readSnapshotManifest(options.objectStore, key));
      if (EffectArray.some(keptManifests, manifest => manifest === undefined)) {
        yield* Effect.logError('A kept snapshot manifest does not parse; retention deletes nothing.');
        return;
      }
      for (const key of keys.slice(0, -keep)) yield* options.objectStore.delete(key);
      const oldest = keptManifests[0]?.sequence ?? 0;
      for (const key of yield* options.objectStore.list(CHANGE_FEED_PREFIX)) {
        const sequence = changeFeedKeySequence(key);
        if (sequence !== undefined && sequence <= oldest) yield* options.objectStore.delete(key);
      }
      const referenced = new Set(
        EffectArray.flatMap(keptManifests, manifest => EffectArray.map(manifest?.parts ?? [], part => part.hash)),
      );
      for (const hash of parts) if (!referenced.has(hash)) yield* options.objectStore.delete(snapshotPartKey(hash));
    });

  /** Runs an effect in the publish lock: no snapshot publishes while it runs. */
  const exclusive = <A, E, R>(effect: Effect.Effect<A, E, R>) => Semaphore.withPermits(lock, 1)(effect);

  /** Publishes one snapshot now; returns its manifest and the number of parts that uploaded. */
  const publish = exclusive(
    Effect.gen(function* () {
      const sequence = yield* options.flush;
      const parts = yield* options.collect;
      const stored = new Set(EffectArray.map(yield* options.objectStore.list(SNAPSHOT_PART_PREFIX), partHash));
      let uploaded = 0;
      const manifestParts: (typeof ManifestPart.Type)[] = [];
      for (const part of parts) {
        const hash = sha256HexSync(part.bytes);
        if (!stored.has(hash)) {
          yield* options.objectStore.put(snapshotPartKey(hash), part.bytes);
          stored.add(hash);
          uploaded += 1;
        }
        manifestParts.push({hash, name: part.name, size: part.bytes.length});
      }
      const manifest: TeamMemorySnapshotManifest = {
        createdAt: yield* Clock.currentTimeMillis,
        format: SNAPSHOT_FORMAT,
        parts: manifestParts,
        sequence,
        ...(options.epoch === undefined ? {} : {epoch: options.epoch}),
      };
      yield* options.objectStore.put(snapshotKey(sequence), new TextEncoder().encode(JSON.stringify(manifest)));
      covered = Math.max(covered, sequence);
      passes = EffectArray.filter(passes, upload => upload.through > covered);
      yield* retain(stored);
      return {manifest, uploaded};
    }),
  );

  const run = Effect.gen(function* () {
    let lastAt = yield* Clock.currentTimeMillis;
    for (;;) {
      const count = changed();
      if (count === 0) {
        absorb(yield* Queue.take(options.uploads));
        continue;
      }
      const wait = lastAt + interval - (yield* Clock.currentTimeMillis);
      if (count <= early && wait > 0) {
        const next = yield* Effect.timeoutOption(Queue.take(options.uploads), wait);
        if (Option.isSome(next)) absorb(next.value);
        continue;
      }
      if (options.paused?.() === true) {
        yield* Effect.logWarning('The snapshot waits: volume recovery still needs the restored snapshot.');
        yield* Effect.sleep(interval);
        continue;
      }
      const ok = yield* publish.pipe(
        Effect.as(true),
        catchLogged('The snapshot failed; the next one runs after the interval.', false),
      );
      lastAt = yield* Clock.currentTimeMillis;
      if (options.onResult !== undefined) yield* Effect.ignore(options.onResult(ok ? 'ok' : 'error'));
    }
  });
  yield* Effect.forkScoped(run);

  return {exclusive, publish};
});
