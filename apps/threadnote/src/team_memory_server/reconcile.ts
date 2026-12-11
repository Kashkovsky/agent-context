import {
  Array as EffectArray,
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Queue,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {syncDirectoryBestEffort} from '@threadnote/platform/file/durability';
import {ResourceStore} from '@threadnote/store/resource-store';
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import {prepareSharedInboundContentEffect, sharedMemoryIdentityConflict} from '../share/core.js';
import {applySharedWorktreeFilesToCanonicalStore} from '../share/sync.js';
import {
  catchLogged,
  classifyPushFailure,
  type Lane,
  type LaneDependencies,
  lines,
  MAX_UNRESOLVED_FILES,
  OWNED_MEMORY_DIRECTORY,
  OWNED_MEMORY_PATH,
  type PendingCommit,
  type PushFailureClass,
  parseGitCount,
  parseGitSha,
  sameContent,
  type StoreSyncMarker,
  type UnresolvedRemoteReason,
  writeJsonFileDurably,
} from './lane.js';

/** Why an operator retry failed, as a bounded code. */
export type TeamMemoryRetryFailureCause = 'git-unavailable' | 'journal-unavailable';

/** The store sync markers in the writer data home, one file per share. They are never in Git. */
export const TEAM_MEMORY_STORE_SYNC_PATH = ['threadnote', 'team-memory', 'store-sync'] as const;

/** The remote files that the store refuses for good, one file per share; see `Lane.unresolvedRemote`. */
export const TEAM_MEMORY_UNRESOLVED_REMOTE_PATH = ['threadnote', 'team-memory', 'unresolved-remote'] as const;

/** The store sync marker file of a share in a writer data home. */
const storeSyncMarkerFile = (path: Path.Path, home: string, share: string) =>
  path.join(home, ...TEAM_MEMORY_STORE_SYNC_PATH, `${encodeURIComponent(share)}.json`);

/**
 * Config onboarding: before the writer clones a share and fills the native store from it, a store sync marker
 * without a start says that the store may lag all of HEAD. Only a finished ingest replaces it (see
 * `finishShareOnboarding`), so a crash or a failed ingest leaves it, and the next `prepareLane` makes the store follow
 * every owned memory path of HEAD.
 */
export const markShareOnboarding = Effect.fnUntraced(function* (home: string, share: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = storeSyncMarkerFile(path, home, share);
  yield* writeJsonFileDurably(fs, path.dirname(file), file, {since: yield* Clock.currentTimeMillis});
});

/**
 * Replaces the onboarding marker of a share after its ingest finished; the writer does not serve the share yet. The
 * new marker is `ingested`: the store has every owned memory file of HEAD, but the clone has no journal records. So
 * `prepareLane`, before the writer serves the share, journals each of them as one `remote` batch and clears the
 * marker. The change feed then holds the memories of the new share before a snapshot can hold the share, so a reader
 * that follows the feed gets them, and a crash before the batch journals them on the next start.
 */
export const finishShareOnboarding = Effect.fnUntraced(function* (home: string, share: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = storeSyncMarkerFile(path, home, share);
  yield* writeJsonFileDurably(fs, path.dirname(file), file, {ingested: true, since: yield* Clock.currentTimeMillis});
});

const StoreSyncFile = Schema.Struct({
  from: Schema.optionalKey(Schema.String),
  capture: Schema.optionalKey(Schema.Struct({from: Schema.String, onto: Schema.String})),
  ingested: Schema.optionalKey(Schema.Boolean),
  since: Schema.optionalKey(Schema.Finite),
});
const decodeStoreSyncFile = Schema.decodeUnknownOption(Schema.fromJsonString(StoreSyncFile));

/**
 * A share that the writer starts to serve, whose memories the change feed and the newest snapshot may lack (see
 * `TeamMemoryWriterRole` `addShare`): before the writer serves it, the store sync marker makes `prepareLane` journal
 * every tracked memory file as one `remote` batch, so readers that follow the feed get them. Without a marker, the
 * store follows HEAD already (nothing changes a worktree that the writer does not serve), so the marker is `ingested`
 * and the follow only journals. A marker with a start (a crash during a rebase) becomes a full follow, which also
 * journals every owned file; it keeps its capture. A marker without a start, or one that does not parse, journals
 * every file already.
 */
export const requireShareJournal = Effect.fnUntraced(function* (home: string, share: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = storeSyncMarkerFile(path, home, share);
  const text = yield* fs.readFileString(file).pipe(Effect.option);
  if (Option.isNone(text)) {
    yield* writeJsonFileDurably(fs, path.dirname(file), file, {ingested: true, since: yield* Clock.currentTimeMillis});
    return;
  }
  const decoded = decodeStoreSyncFile(text.value);
  if (Option.isNone(decoded) || decoded.value.from === undefined) return;
  yield* writeJsonFileDurably(fs, path.dirname(file), file, {
    since: decoded.value.since ?? (yield* Clock.currentTimeMillis),
    ...(decoded.value.capture === undefined ? {} : {capture: decoded.value.capture}),
  });
});

const UnresolvedRemoteFile = Schema.Array(
  Schema.Struct({path: Schema.String, reason: Schema.Literals(['identity-changed', 'unparseable'])}),
);
const decodeUnresolvedRemoteFile = Schema.decodeUnknownOption(Schema.fromJsonString(UnresolvedRemoteFile));

/** The Git messages of `git show <revision>:<path>` for a path that the commit does not have. */
const MISSING_AT_REVISION = /^fatal: path '.*' (?:does not exist in|exists on disk, but not in) '/mu;

/** The share worktree may be in the middle of a rebase that could not be aborted. */
const isRebaseStuck = (lane: Lane) => lane.permanentFailure === 'rebase-stuck';

export const wakeLane = (lane: Lane) => Effect.asVoid(Queue.offer(lane.wake, undefined));

export const pendingCommit = Effect.map(Clock.currentTimeMillis, (at): PendingCommit => ({at}));

const MAX_REBASE_STEPS = 1000;
const decoder = new TextDecoder();

/**
 * Parses `git cat-file --batch` output, as bytes, for the requested objects in order: the content of each blob, or
 * `undefined` for a missing object. Sizes count bytes, so only the blob slices are decoded. Returns `undefined` when
 * the output does not have the expected form.
 */
function parseCatFileBatch(bytes: Uint8Array, specs: readonly string[]) {
  const result = new Map<string, string | undefined>();
  let offset = 0;
  for (const spec of specs) {
    const end = bytes.indexOf(0x0a, offset);
    if (end < 0) return undefined;
    const header = decoder.decode(bytes.subarray(offset, end));
    if (EffectString.endsWith(' missing')(header)) {
      result.set(spec, undefined);
      offset = end + 1;
      continue;
    }
    const match = /^[0-9a-f]{40,64} (?<type>[a-z]+) (?<size>\d+)$/u.exec(header);
    if (match?.groups === undefined) return undefined;
    const size = Number(match.groups.size);
    if (end + 1 + size >= bytes.length || bytes[end + 1 + size] !== 0x0a) return undefined;
    result.set(
      spec,
      match.groups.type === 'blob' ? decoder.decode(bytes.subarray(end + 1, end + 1 + size)) : undefined,
    );
    offset = end + 1 + size + 1;
  }
  return result;
}

/** The paths of `git ls-files -u -z` output and whether each has stage 2, the upstream side during a rebase. */
function unmergedStages(stdout: string) {
  const ours = new Map<string, boolean>();
  for (const entry of EffectString.split('\0')(stdout)) {
    const match = /^\d+ [0-9a-f]+ (?<stage>[123])\t(?<path>.+)$/su.exec(entry);
    if (match?.groups === undefined) continue;
    ours.set(match.groups.path, ours.get(match.groups.path) === true || match.groups.stage === '2');
  }
  return ours;
}

/**
 * The steps that keep the journal, the conflict records and the native store in line with Git. One durable invariant
 * guards them, the store sync marker (see `StoreSyncMarker`): it is set before any rebase that brings in remote
 * content, and it is cleared only after the lost local versions are recorded and the store followed Git. While it is
 * set, writes fail with `share-refreshing`, so no write can act on a store copy that lags HEAD. A crash, an interrupt
 * or a failure leaves it set, and the next drain, the start, or an operator retry completes it.
 */
export const makeLaneReconciler = Effect.fnUntraced(function* (dependencies: LaneDependencies) {
  const {conflicts, git, journal, metrics, restoredPendingPath, runtime, services} = dependencies;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const storeLocation = {account: runtime.account, home: runtime.agentContextHome, user: runtime.user};
  const markerDirectory = path.join(runtime.agentContextHome, ...TEAM_MEMORY_STORE_SYNC_PATH);
  const markerFile = (lane: Lane) => storeSyncMarkerFile(path, runtime.agentContextHome, lane.share);
  const unresolvedDirectory = path.join(runtime.agentContextHome, ...TEAM_MEMORY_UNRESOLVED_REMOTE_PATH);
  const unresolvedFile = (lane: Lane) => path.join(unresolvedDirectory, `${encodeURIComponent(lane.share)}.json`);

  /** The native store copy of a memory, or `undefined` when the store has none. */
  const readStored = (uri: string) =>
    Effect.gen(function* () {
      const store = yield* ResourceStore;
      return yield* store.read(storeLocation, uri);
    }).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.provideContext(services),
    );

  /**
   * The content of a file at a commit, or `undefined` when the commit has no such file. Any other Git failure
   * fails, so a caller never takes a failed read for a missing file.
   */
  const showAt = (lane: Lane, revision: string, relativePath: string) =>
    Effect.gen(function* () {
      const shown = yield* git.run(lane.worktree, ['show', `${revision}:${relativePath}`]);
      if (shown.exitCode === 0) return shown.stdout;
      if (MISSING_AT_REVISION.test(shown.stderr)) return undefined;
      return yield* Effect.fail('git-show-failed' as const);
    });

  /** The content of `revision:path` objects, with one `git cat-file --batch`; one read per object as a fallback. */
  const showMany = (lane: Lane, specs: readonly (readonly [revision: string, relativePath: string])[]) =>
    Effect.gen(function* () {
      const keys = EffectArray.map(specs, ([revision, relativePath]) => `${revision}:${relativePath}`);
      if (keys.length === 0) return new Map<string, string | undefined>();
      const batch =
        git.runBytes === undefined
          ? undefined
          : yield* git
              .runBytes(
                lane.worktree,
                ['cat-file', '--batch'],
                EffectArray.join(
                  EffectArray.map(keys, key => `${key}\n`),
                  '',
                ),
              )
              .pipe(Effect.orElseSucceed(() => undefined));
      const parsed = batch?.exitCode === 0 ? parseCatFileBatch(batch.stdout, keys) : undefined;
      if (parsed !== undefined) return parsed;
      const each = new Map<string, string | undefined>();
      for (const [revision, relativePath] of specs)
        each.set(`${revision}:${relativePath}`, yield* showAt(lane, revision, relativePath));
      return each;
    });

  /**
   * Keeps a copy of a data home file that does not parse, next to it, for the operator. The copy is replaced by a
   * later corrupt file of the same name.
   */
  const keepCorruptCopy = (file: string, text: string) =>
    fs
      .writeFileString(`${file}.corrupt`, text, {mode: 0o600})
      .pipe(Effect.catchCause(cause => Effect.logError(`Could not keep a copy of the corrupt file ${file}.`, cause)));

  /**
   * The marker of a share on disk, or `undefined`. A marker that does not parse still says that the store may lag
   * HEAD, so it becomes a full follow: the store follows every owned memory path of HEAD, and the marker clears.
   * Its capture is lost with it, so a local version that the last rebase replaced may not be recorded as a conflict;
   * the error log says so, and a copy of the file stays for the operator.
   */
  const readMarker = (lane: Lane) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(markerFile(lane)).pipe(Effect.option);
      if (Option.isNone(text)) return undefined;
      const decoded = decodeStoreSyncFile(text.value);
      const now = yield* Clock.currentTimeMillis;
      if (Option.isSome(decoded))
        return {
          capture: decoded.value.capture,
          from: decoded.value.from,
          ...(decoded.value.ingested === true && decoded.value.from === undefined ? {ingested: true} : {}),
          since: decoded.value.since ?? now,
        } satisfies StoreSyncMarker;
      yield* keepCorruptCopy(markerFile(lane), text.value);
      yield* Effect.logError(
        `Team memory share ${lane.share}: the store sync marker does not parse; the store follows all of HEAD. A local version that the last rebase replaced may not be recorded as a conflict; a copy of the marker is in ${markerFile(lane)}.corrupt.`,
      );
      return {capture: undefined, from: undefined, since: now} satisfies StoreSyncMarker;
    });

  /** Writes a durable copy of a marker; the file is replaced in one rename. */
  const writeMarker = (lane: Lane, marker: StoreSyncMarker) =>
    writeJsonFileDurably(fs, markerDirectory, markerFile(lane), {
      since: marker.since,
      ...(marker.from === undefined ? {} : {from: marker.from}),
      ...(marker.capture === undefined ? {} : {capture: marker.capture}),
      ...(marker.ingested === true ? {ingested: true} : {}),
    });

  /** Makes the marker durable before Git changes HEAD, then sets it in memory. */
  const setMarker = (lane: Lane, marker: StoreSyncMarker) =>
    Effect.gen(function* () {
      yield* writeMarker(lane, marker);
      lane.storeSync = marker;
    });

  /**
   * The remote files that the store refused for good, as the last run left them. A file that does not parse loses
   * the list: `corrupt` is true, a copy of the file stays for the operator, and the caller makes the store follow all
   * of HEAD, which finds the refused files again.
   */
  const readUnresolvedRemote = (lane: Lane) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(unresolvedFile(lane)).pipe(Effect.option);
      if (Option.isNone(text)) return {corrupt: false, files: new Map<string, UnresolvedRemoteReason>()};
      const decoded = decodeUnresolvedRemoteFile(text.value);
      if (Option.isSome(decoded))
        return {
          corrupt: false,
          files: new Map<string, UnresolvedRemoteReason>(
            EffectArray.map(decoded.value, entry => [entry.path, entry.reason] as const),
          ),
        };
      yield* keepCorruptCopy(unresolvedFile(lane), text.value);
      yield* Effect.logError(
        `Team memory share ${lane.share}: the unresolved remote file list does not parse; the store follows all of HEAD to find the refused files again.`,
      );
      return {corrupt: true, files: new Map<string, UnresolvedRemoteReason>()};
    });

  /** Makes the unresolved remote files of a lane durable, in the share lock. */
  const writeUnresolvedRemote = (lane: Lane) =>
    lane.lock(
      Effect.gen(function* () {
        const file = unresolvedFile(lane);
        if (lane.unresolvedRemote.size === 0) {
          yield* fs.remove(file, {force: true});
          return;
        }
        yield* writeJsonFileDurably(
          fs,
          unresolvedDirectory,
          file,
          EffectArray.map([...lane.unresolvedRemote], ([relativePath, reason]) => ({path: relativePath, reason})),
        );
      }),
    );

  const clearMarker = (lane: Lane) =>
    Effect.gen(function* () {
      yield* fs.remove(markerFile(lane), {force: true});
      yield* syncDirectoryBestEffort(fs, markerDirectory);
      lane.storeSync = undefined;
    });

  /**
   * Commits memory files that a crash left uncommitted in the worktree. Only owned memory paths count, and only a
   * file that parses and matches the native store, which a write fills before the worktree, is committed. Any
   * other change stays for the operator and makes the share `degraded` with `unresolved-files`; a failed Git status
   * makes it `unchecked-files`. It runs on start and on each operator retry, so a commit that failed is tried again.
   */
  const commitLeftoverFiles = (lane: Lane) =>
    Effect.gen(function* () {
      lane.unresolvedFiles = undefined;
      lane.unresolvedTotal = 0;
      const status = yield* git.run(lane.worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
      if (status.exitCode !== 0) {
        yield* Effect.logError(`Team memory share ${lane.share}: git status failed; uncommitted files are unchecked.`);
        return;
      }
      const unresolved: string[] = [];
      // Porcelain v1 with -z: `XY path`, one entry per NUL. Renames and deletions are left to the operator.
      for (const entry of EffectString.split('\0')(status.stdout)) {
        if (entry.length < 4) continue;
        const code = EffectString.slice(0, 2)(entry);
        const file = EffectString.slice(3)(entry);
        if (!OWNED_MEMORY_PATH.test(file)) continue;
        const uri = `${lane.root}/${file}`;
        const content = yield* fs.readFileString(path.join(lane.worktree, file)).pipe(Effect.option);
        const stored = yield* readStored(uri);
        const provable =
          (code === '??' || /^(?:[ MA]M|[MA] )$/u.test(code)) &&
          Option.isSome(content) &&
          parseMemoryDocument(uri, content.value) !== undefined &&
          stored !== undefined &&
          sameContent(stored, content.value);
        const committed = provable
          ? yield* git.commit(lane.worktree, file, `cloud: recover ${file}`).pipe(
              Effect.map(messages => ({
                made: !EffectArray.some(messages, line => EffectString.includes('nothing to commit')(line)),
              })),
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
        if (committed === undefined) {
          unresolved.push(file);
          yield* Effect.logError(
            `Team memory share ${lane.share}: uncommitted worktree file ${file} is left for the operator (${provable ? 'commit failed' : 'it does not parse or match the store'}).`,
          );
        } else if (committed.made) lane.pending.push(yield* pendingCommit);
      }
      lane.unresolvedFiles = unresolved.slice(0, MAX_UNRESOLVED_FILES);
      lane.unresolvedTotal = unresolved.length;
    });

  /**
   * Records that Git lost the local version of one file: first the conflict record with both versions, then the
   * `conflict` journal mark of the unpushed writes of the file. A failure in between leaves the writes unpushed,
   * and the next capture records them again; the conflict record is idempotent.
   */
  const recordLostVersion = (
    lane: Lane,
    relativePath: string,
    localContent: string | undefined,
    sharedContent: string | undefined,
    base: string | undefined,
  ) =>
    Effect.gen(function* () {
      const sequences = EffectArray.map(
        EffectArray.filter(journal.unpushedWrites(lane.share), record => record.path === relativePath),
        record => record.sequence,
      );
      const created = yield* conflicts.record(
        {
          reason: 'A newer change to this memory reached Git first; Git keeps that version.',
          relativePath,
          sequences,
          share: lane.share,
          uri: `${lane.root}/${relativePath}`,
          ...(localContent === undefined ? {} : {localContent}),
          ...(sharedContent === undefined ? {} : {sharedContent}),
          ...(base === undefined ? {} : {base}),
        },
        yield* Clock.currentTimeMillis,
      );
      if (created) yield* metrics.shareRebaseConflict(lane.share);
      yield* journal.markConflict(lane.share, sequences);
    });

  /**
   * The owned memory files that differ between two commits; it fails when Git cannot tell. Rename detection is off,
   * so a renamed memory lists both its old and its new path.
   */
  const changedFiles = (lane: Lane, from: string, to: string) =>
    Effect.gen(function* () {
      if (from === to) return [];
      const diff = yield* git.run(lane.worktree, [
        'diff',
        '--no-renames',
        '--name-only',
        '-z',
        from,
        to,
        '--',
        OWNED_MEMORY_DIRECTORY,
      ]);
      if (diff.exitCode !== 0) return yield* Effect.fail('git-diff-failed' as const);
      return EffectArray.filter(EffectString.split('\0')(diff.stdout), file => OWNED_MEMORY_PATH.test(file));
    });

  /** Every owned memory path that HEAD has; it fails when Git cannot list them. */
  const trackedOwnedFiles = (lane: Lane) =>
    Effect.gen(function* () {
      const listed = yield* git.run(lane.worktree, ['ls-files', '-z', '--', OWNED_MEMORY_DIRECTORY]);
      if (listed.exitCode !== 0) return yield* Effect.fail('git-ls-files-failed' as const);
      return EffectArray.filter(EffectString.split('\0')(listed.stdout), file => OWNED_MEMORY_PATH.test(file));
    });

  /**
   * Every owned memory path that HEAD or the native store has, for a full follow: the store then follows HEAD for
   * each of them, so a file that HEAD removed leaves the store too. It fails when Git or the store cannot tell.
   */
  const allOwnedFiles = (lane: Lane) =>
    Effect.gen(function* () {
      const files = new Set(yield* trackedOwnedFiles(lane));
      const store = yield* ResourceStore;
      const stored = yield* store
        .list(storeLocation, `${lane.root}/${OWNED_MEMORY_DIRECTORY}`, {recursive: true})
        .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([])));
      for (const entry of stored)
        if (entry.type === 'file' && EffectString.startsWith(`${lane.root}/`)(entry.uri))
          files.add(EffectString.slice(lane.root.length + 1)(entry.uri));
      return EffectArray.filter([...files], file => OWNED_MEMORY_PATH.test(file));
    }).pipe(Effect.provideContext(services));

  /** The merge base of two commits, or `undefined` when they have none; it fails when Git cannot tell. */
  const mergeBase = (lane: Lane, left: string, right: string) =>
    Effect.gen(function* () {
      const result = yield* git.run(lane.worktree, ['merge-base', left, right]);
      if (result.exitCode === 1 && EffectString.trim(result.stdout).length === 0) return undefined;
      const sha = parseGitSha(result);
      return sha === undefined ? yield* Effect.fail('git-merge-base-failed' as const) : sha;
    });

  /**
   * Records the local versions that the rebases of a capture lost, from Git alone: a file whose local commits
   * changed it (`capture.from` differs from the merge base with `capture.onto`) and that HEAD now holds exactly as
   * the remote (`capture.onto`) holds it lost its local version. That covers a conflict that kept the remote version
   * and a remote delete that won. A clean merge holds both changes, so it is no loss: the write stays `pending` until
   * its push, and the store follows the merged version. Then the marker file drops the capture, so the next rebase
   * starts its own capture at its HEAD. Runs in the share lock; recording again is a no-op.
   */
  const captureLostVersions = (lane: Lane, marker: StoreSyncMarker, head: string) =>
    Effect.gen(function* () {
      const capture = marker.capture;
      if (capture === undefined) return;
      const changed = yield* changedFiles(lane, capture.from, head);
      const base = changed.length === 0 ? undefined : yield* mergeBase(lane, capture.from, capture.onto);
      const revisions = [capture.from, capture.onto, head, ...(base === undefined ? [] : [base])];
      const blobs = yield* showMany(
        lane,
        EffectArray.flatMap(changed, file => EffectArray.map(revisions, revision => [revision, file] as const)),
      );
      for (const file of changed) {
        const local = blobs.get(`${capture.from}:${file}`);
        const now = blobs.get(`${head}:${file}`);
        const atBase = base === undefined ? undefined : blobs.get(`${base}:${file}`);
        if (local === undefined || local === atBase) continue;
        if (now === blobs.get(`${capture.onto}:${file}`) && local !== now)
          yield* recordLostVersion(lane, file, local, now, base);
      }
      yield* writeMarker(lane, {...marker, capture: undefined});
      marker.capture = undefined;
    });

  /**
   * The reason why the store refuses a remote file for good, or `undefined` when the refusal may pass on a later
   * try, such as an I/O error. Content that does not parse and a changed memory identity never pass.
   */
  const permanentRefusal = (lane: Lane, relativePath: string) =>
    Effect.gen(function* () {
      const uri = `${lane.root}/${relativePath}`;
      const raw = yield* fs.readFileString(path.join(lane.worktree, relativePath)).pipe(Effect.option);
      if (Option.isNone(raw)) return undefined;
      const prepared = yield* prepareSharedInboundContentEffect(uri, raw.value).pipe(Effect.option);
      if (Option.isNone(prepared) || parseMemoryDocument(uri, prepared.value) === undefined)
        return 'unparseable' as const;
      const stored = yield* readStored(uri);
      return stored !== undefined && sharedMemoryIdentityConflict(uri, stored, prepared.value) !== undefined
        ? ('identity-changed' as const)
        : undefined;
    });

  /**
   * Makes the native store copy and the recall index of files follow the worktree, as a share sync does. Each
   * file's presence is checked again under its memory URI lock. A file that the store refuses for good becomes an
   * unresolved remote file of the lane (see `Lane.unresolvedRemote`), and a file that follows leaves that list.
   * Returns false when any other file still differs, or the list could not be made durable. Call it outside the
   * share lock.
   */
  const refreshStore = (lane: Lane, relativePaths: readonly string[]) =>
    relativePaths.length === 0
      ? Effect.succeed(true)
      : Effect.gen(function* () {
          const changes = yield* Effect.forEach(relativePaths, relativePath =>
            Effect.map(fs.exists(path.join(lane.worktree, relativePath)), present => ({
              path: path.join(lane.worktree, relativePath),
              relativePath,
              status: present ? ('modified' as const) : ('removed' as const),
            })),
          );
          const failed = new Set(
            EffectArray.map(
              yield* applySharedWorktreeFilesToCanonicalStore(runtime, lane.share, changes),
              change => change.relativePath,
            ),
          );
          const before = JSON.stringify([...lane.unresolvedRemote]);
          let transient = 0;
          for (const relativePath of relativePaths) {
            if (!failed.has(relativePath)) {
              lane.unresolvedRemote.delete(relativePath);
              continue;
            }
            const reason = yield* permanentRefusal(lane, relativePath);
            if (reason === undefined) transient += 1;
            else {
              lane.unresolvedRemote.set(relativePath, reason);
              yield* Effect.logError(
                `Team memory share ${lane.share}: the store cannot load ${relativePath} from Git (${reason}); it keeps its last good copy.`,
              );
            }
          }
          if (JSON.stringify([...lane.unresolvedRemote]) !== before) yield* writeUnresolvedRemote(lane);
          if (transient === 0) return true;
          yield* Effect.logError(
            `Team memory share ${lane.share}: ${transient} memory files still differ from Git in the native store.`,
          );
          return false;
        }).pipe(
          catchLogged(`Team memory share ${lane.share}: the store refresh from Git failed.`, false),
          Effect.provideContext(services),
        );

  /** One `remote` journal record per followed memory file, with one fsync; see `TeamMemoryWriteRecord`. */
  const journalRemoteChanges = (lane: Lane, relativePaths: readonly string[]) =>
    journal.appendMany(
      EffectArray.map(relativePaths, relativePath => ({
        committed: false,
        kind: 'remote' as const,
        path: relativePath,
        share: lane.share,
        uri: `${lane.root}/${relativePath}`,
      })),
    );

  /**
   * Store follows Git: completes the store sync marker of a lane. In the share lock it records the lost local
   * versions if that is not done yet and lists the memory files of `from..HEAD`, or every owned path for a full
   * follow; outside the lock the native store and the recall index follow them, except for an `ingested` marker; in
   * the lock again the files get `remote` journal records and the marker is cleared. A file that the store refuses
   * for good does not keep the marker (see `refreshStore`). When a newer rebase replaced the marker meanwhile, it
   * starts again with that one. Returns true when the share has no marker
   * any more. A failure is logged and keeps the marker. It never runs on a worktree whose rebase could not be
   * aborted.
   *
   * It takes the share lock (`lane.lock`) itself, which is not reentrant: never call it inside that lock, for
   * example from a section that the writer `lockFor` runs. The P4 refresh reuses it.
   */
  const storeFollowsGit = (lane: Lane): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const marker = lane.storeSync;
      if (marker === undefined) return true;
      const changed = yield* lane.lock(
        Effect.gen(function* () {
          if (lane.storeSync !== marker) return undefined;
          if (lane.permanentFailure === 'rebase-stuck') return yield* Effect.fail('rebase-stuck' as const);
          const head = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          if (head === undefined) return yield* Effect.fail('git-head-unknown' as const);
          yield* captureLostVersions(lane, marker, head);
          // An `ingested` marker journals the memory files of the clone, except the ones that volume recovery still
          // restores: `restoreDurable` journals each of them, with its restore commit or, when it commits nothing,
          // with a `remote` record of what the worktree holds then.
          if (marker.ingested === true)
            return EffectArray.filter(
              yield* trackedOwnedFiles(lane),
              file => restoredPendingPath?.(lane.share, file) !== true,
            );
          return marker.from === undefined ? yield* allOwnedFiles(lane) : yield* changedFiles(lane, marker.from, head);
        }),
      );
      // An `ingested` marker: the onboarding ingest filled the store already, so the follow only journals.
      if (changed !== undefined && marker.ingested !== true && !(yield* refreshStore(lane, changed))) return false;
      const replaced = yield* lane.lock(
        Effect.gen(function* () {
          if (lane.storeSync !== marker) return true;
          // The remote changes that the store followed get journal records before the marker clears, so the change
          // feed and `minSequence` reads see them. A crash between the two journals them again on the next follow.
          if (marker.own !== true)
            yield* journalRemoteChanges(
              lane,
              EffectArray.filter(changed ?? [], file => !lane.unresolvedRemote.has(file)),
            );
          yield* clearMarker(lane);
          return false;
        }),
      );
      return replaced ? yield* storeFollowsGit(lane) : true;
    }).pipe(catchLogged(`Team memory share ${lane.share}: the store did not follow Git.`, false));

  /**
   * Before a server commit that the store follows only after the share lock, such as a volume recovery restore: in
   * the share lock, the store sync marker becomes durable from the current HEAD, so a crash before the store follows
   * leaves the marker, and the next start completes it. The caller runs `storeFollowsGit` after the lock; the marker
   * is `own`, so the follow journals no `remote` records. A marker that is set already is kept.
   */
  const markStoreLag = (lane: Lane) =>
    Effect.gen(function* () {
      if (lane.storeSync !== undefined) return lane.storeSync;
      const head = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
      if (head === undefined) return yield* Effect.fail('git-head-unknown' as const);
      const marker: StoreSyncMarker = {
        capture: undefined,
        from: head,
        own: true,
        since: yield* Clock.currentTimeMillis,
      };
      yield* setMarker(lane, marker);
      return marker;
    });

  /**
   * Rebases the local commits on `upstream`. A conflicted file keeps the upstream version: `checkout --ours` where
   * the upstream has it, and `git rm` where the upstream removed it, so a remote delete wins. Every Git step is
   * checked; a failed step aborts the rebase, and HEAD stays where it was. Returns true when the rebase finished.
   * When the abort fails too, HEAD may be in the middle of the rebase: the share becomes `stuck` with
   * `rebase-stuck`, and nothing pushes or follows that HEAD until the operator retry finds the branch again.
   */
  const rebaseOnto = (lane: Lane, upstream: string) =>
    Effect.gen(function* () {
      let result = yield* git.run(lane.worktree, ['rebase', upstream]);
      for (let step = 0; result.exitCode !== 0 && step < MAX_REBASE_STEPS; step += 1) {
        const unmerged = yield* git.run(lane.worktree, ['ls-files', '-u', '-z']);
        const stages = unmerged.exitCode === 0 ? unmergedStages(unmerged.stdout) : new Map<string, boolean>();
        if (stages.size === 0) break;
        // During a rebase, "ours" (stage 2) is the branch being rebased onto: the remote version.
        const kept = EffectArray.filter([...stages.keys()], file => stages.get(file) === true);
        const removed = EffectArray.filter([...stages.keys()], file => stages.get(file) === false);
        const steps = [
          ...(kept.length === 0
            ? []
            : [
                ['checkout', '--ours', '--', ...kept],
                ['add', '--', ...kept],
              ]),
          ...(removed.length === 0 ? [] : [['rm', '--force', '--quiet', '--', ...removed]]),
        ];
        let failed = false;
        for (const args of steps) {
          if ((yield* git.run(lane.worktree, args)).exitCode !== 0) {
            failed = true;
            break;
          }
        }
        if (failed) break;
        const staged = (yield* git.run(lane.worktree, ['diff', '--cached', '--quiet', 'HEAD'])).exitCode;
        if (staged !== 0 && staged !== 1) break;
        result = yield* git.run(
          lane.worktree,
          staged === 0 ? ['rebase', '--skip'] : ['-c', 'core.editor=true', 'rebase', '--continue'],
        );
      }
      if (result.exitCode === 0) return true;
      const aborted = yield* git.run(lane.worktree, ['rebase', '--abort']).pipe(
        Effect.map(abort => abort.exitCode === 0),
        Effect.orElseSucceed(() => false),
      );
      if (!aborted) {
        lane.permanentFailure = 'rebase-stuck';
        yield* Effect.logError(`Team memory share ${lane.share}: the failed rebase could not be aborted.`);
      }
      return false;
    });

  /**
   * Integrates the remote branch: the fetch runs outside the share lock, so writes go on while it waits on the
   * network. In the lock, the store sync marker becomes durable before the rebase moves HEAD; then the rebase, the
   * backlog count and the capture of lost local versions run. A capture failure keeps the capture in the marker, so
   * no write becomes `pushed` before a later capture. The store follows Git later (`storeFollowsGit`): writes stay
   * refused until then, so the caller may push first. Both the push lane, after a non-fast-forward, and the P4
   * refresh call it. Returns `ok`, or the failure class of the fetch; a failed rebase or Git output that does not
   * parse is transient and keeps the backlog, and a rebase that could not be aborted is `permanent`.
   *
   * It takes the share lock (`lane.lock`) itself, which is not reentrant: never call it inside that lock, for
   * example from a section that the writer `lockFor` runs.
   *
   * With `skipWhenContained`, as the refresh uses it, a remote branch that HEAD already contains changes nothing:
   * no marker is set and no rebase runs, and the result is `unchanged`.
   */
  const integrateRemote = (lane: Lane, branch: string, options: {readonly skipWhenContained?: boolean} = {}) =>
    Effect.gen(function* () {
      const upstream = `origin/${branch}`;
      const fetched = yield* Semaphore.withPermits(
        lane.network,
        1,
      )(git.run(lane.worktree, ['fetch', 'origin', branch]));
      if (fetched.exitCode !== 0) {
        const failure = classifyPushFailure(`${fetched.stderr}\n${fetched.stdout}`);
        return failure === 'rejected' ? ('transient' as const) : failure;
      }
      return yield* lane.lock(
        Effect.gen(function* () {
          const localHead = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          const onto = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', upstream]));
          if (localHead === undefined || onto === undefined) return 'transient' as const;
          if (isRebaseStuck(lane)) return 'permanent' as const;
          if (options.skipWhenContained === true) {
            const contained = (yield* git.run(lane.worktree, ['merge-base', '--is-ancestor', onto, localHead]))
              .exitCode;
            if (contained === 0) return 'unchanged' as const;
            if (contained !== 1) return 'transient' as const;
          }
          // A marker that the store has not followed yet keeps its start: the store lags since then. A capture that
          // is recorded starts again at this HEAD; one that is not keeps its start, as its lost versions still count.
          const existing = lane.storeSync;
          yield* setMarker(lane, {
            capture: {from: existing?.capture?.from ?? localHead, onto},
            from: existing === undefined ? localHead : existing.from,
            since: existing?.since ?? (yield* Clock.currentTimeMillis),
          });
          if (!(yield* rebaseOnto(lane, upstream)))
            return isRebaseStuck(lane) ? ('permanent' as const) : ('transient' as const);
          // The backlog shrinks by the commits that the rebase dropped. An unknown count keeps the whole backlog;
          // the next push settles it.
          const ahead = parseGitCount(yield* git.run(lane.worktree, ['rev-list', '--count', `${upstream}..HEAD`]));
          if (ahead !== undefined) lane.pending = lane.pending.slice(Math.max(0, lane.pending.length - ahead));
          const marker = lane.storeSync;
          const head = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          if (marker !== undefined && head !== undefined)
            yield* captureLostVersions(lane, marker, head).pipe(
              catchLogged(`Team memory share ${lane.share}: conflict capture failed.`, undefined),
            );
          return ahead === undefined || head === undefined ? ('transient' as const) : ('ok' as const);
        }),
      );
    });

  /**
   * The number of local commits that the remote does not have, or `undefined` when unknown. Without the remote
   * branch, only commits that no remote ref reaches count.
   */
  const unpushedCount = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      const ahead = parseGitCount(yield* git.run(lane.worktree, ['rev-list', '--count', `origin/${branch}..HEAD`]));
      if (ahead !== undefined) return ahead;
      const remote = yield* git.run(lane.worktree, [
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/remotes/origin/${branch}`,
      ]);
      if (remote.exitCode === 0) return undefined;
      return parseGitCount(yield* git.run(lane.worktree, ['rev-list', '--count', 'HEAD', '--not', '--remotes']));
    });

  /**
   * Reads the branch and, on start, the store sync marker and the commits that are ahead of the remote. A Git
   * rebase that a crash left open is aborted, and memory files that a crash left uncommitted are committed when the
   * store proves them. A marker is completed (`storeFollowsGit`) before the share accepts writes; when that fails,
   * the share keeps refusing writes and the pipeline tries again. Commits left by a crash make the share `degraded`
   * (recovering) until the pipeline pushes them; their age counts from the writer start. When the backlog cannot be
   * read, one push of HEAD settles it, and no write is marked `pushed` before. An operator retry keeps the backlog,
   * so a push in flight cannot lose its place.
   */
  const prepareLane = (lane: Lane, start: boolean) =>
    Effect.gen(function* () {
      let corruptList = false;
      const reread = yield* lane.lock(
        Effect.gen(function* () {
          const readBranch = Effect.map(git.run(lane.worktree, ['rev-parse', '--abbrev-ref', 'HEAD']), head =>
            head.exitCode === 0 ? EffectString.trim(head.stdout) : '',
          );
          if (start) {
            lane.storeSync = yield* readMarker(lane);
            const unresolved = yield* readUnresolvedRemote(lane);
            lane.unresolvedRemote = unresolved.files;
            corruptList = unresolved.corrupt;
            // A lost list forces a full follow, also over a marker with a start, which would follow only its range.
            if (unresolved.corrupt && (lane.storeSync === undefined || lane.storeSync.from !== undefined))
              yield* setMarker(lane, {
                capture: lane.storeSync?.capture,
                from: undefined,
                since: lane.storeSync?.since ?? (yield* Clock.currentTimeMillis),
              });
          }
          let branch = yield* readBranch;
          if (branch === 'HEAD') {
            yield* git.run(lane.worktree, ['rebase', '--abort']);
            branch = yield* readBranch;
          }
          if (branch.length === 0 || branch === 'HEAD' || lines(branch).length !== 1) {
            // A rebase that still cannot be aborted keeps its reason, so the operator hint stays right.
            lane.permanentFailure =
              branch === 'HEAD' && lane.permanentFailure === 'rebase-stuck' ? 'rebase-stuck' : 'git-unavailable';
            return false;
          }
          const reread = start || lane.branch === undefined;
          lane.branch = branch;
          lane.permanentFailure = undefined;
          if (reread) {
            const count = yield* unpushedCount(lane, branch);
            const now = yield* Clock.currentTimeMillis;
            lane.pending = [];
            // Each entry is its own object: entries are compared by identity.
            for (let index = 0; index < (count ?? 1); index += 1) lane.pending.push({at: now});
          }
          yield* commitLeftoverFiles(lane);
          return reread;
        }),
      );
      if (lane.permanentFailure !== undefined) return;
      yield* storeFollowsGit(lane);
      // The full follow found the refused files again; the list is written anew, so the next start does not repeat
      // the full follow. An empty list removes the file.
      if (corruptList && lane.storeSync === undefined)
        yield* writeUnresolvedRemote(lane).pipe(
          catchLogged(`Team memory share ${lane.share}: the unresolved remote file list was not rewritten.`, undefined),
        );
      // The files that the store refused for good are tried again, for example after a fix in Git.
      if (lane.unresolvedRemote.size > 0 && lane.storeSync === undefined)
        yield* refreshStore(lane, [...lane.unresolvedRemote.keys()]);
      if (!reread) return;
      lane.recovering = lane.pending.length > 0;
      if (lane.pending.length > 0 || lane.storeSync !== undefined) return yield* wakeLane(lane);
      // Every journaled write is in Git; it is marked in the lock, so no new write comes between.
      yield* lane
        .lock(
          Effect.suspend(() =>
            lane.pending.length === 0 && lane.storeSync === undefined
              ? journal.markPushed(lane.share, journal.lastSequence(lane.share))
              : Effect.void,
          ),
        )
        .pipe(Effect.mapError((): TeamMemoryRetryFailureCause => 'journal-unavailable'));
    });

  /**
   * The reconcile check of a share: true when the remote branch head differs from the remote-tracking ref, or HEAD
   * does not contain that ref yet, for example after a refresh that fetched but did not integrate. It reads the
   * remote head with `git ls-remote` and takes no share lock. A failed check is false; the next check runs later.
   */
  const remoteChanged = (lane: Lane) =>
    Effect.gen(function* () {
      const branch = lane.branch;
      if (branch === undefined || lane.permanentFailure !== undefined) return false;
      const listed = yield* git.run(lane.worktree, ['ls-remote', 'origin', `refs/heads/${branch}`]);
      const remote = EffectString.split(/\s/u)(EffectString.trim(listed.stdout))[0] ?? '';
      if (listed.exitCode !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(remote)) {
        yield* Effect.logWarning(
          `Team memory share ${lane.share}: the reconcile check could not read the remote head.`,
        );
        return false;
      }
      const tracked = parseGitSha(
        yield* git.run(lane.worktree, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]),
      );
      if (tracked !== remote) return true;
      return (yield* git.run(lane.worktree, ['merge-base', '--is-ancestor', tracked, 'HEAD'])).exitCode !== 0;
    }).pipe(Effect.orElseSucceed(() => false));

  return {
    integrateRemote,
    journalRemoteChanges,
    markStoreLag,
    prepareLane,
    remoteChanged,
    readStored,
    refreshStore,
    showAt,
    showMany,
    storeFollowsGit,
  };
});

export type LaneReconciler = Effect.Success<ReturnType<typeof makeLaneReconciler>>;
export type IntegrateRemoteResult = 'ok' | 'unchanged' | PushFailureClass;

/** A new lane for a share. */
export const makeLane = Effect.fnUntraced(function* (
  share: {readonly id: string; readonly worktree: string},
  user: string,
  lock: Lane['lock'],
  initialBackoffMilliseconds: number,
) {
  const lane: Lane = {
    authRetried: false,
    backoffMilliseconds: initialBackoffMilliseconds,
    branch: undefined,
    lastPush: undefined,
    lock,
    network: yield* Semaphore.make(1),
    pending: [],
    permanentFailure: undefined,
    recovering: false,
    retryAt: undefined,
    retryNow: yield* Queue.sliding<void>(1),
    retrying: false,
    root: cursorCloudMemoryRoot(user, share.id),
    share: share.id,
    storeSync: undefined,
    unresolvedFiles: undefined,
    unresolvedRemote: new Map(),
    unresolvedTotal: 0,
    wake: yield* Queue.sliding<void>(1),
    worktree: share.worktree,
  };
  return lane;
});
