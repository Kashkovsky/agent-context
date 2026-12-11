import {
  Array as EffectArray,
  Cause,
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Queue,
  Schema,
  String as EffectString,
} from 'effect';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {ResourceStore} from '@threadnote/store/resource-store';
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import {applySharedWorktreeFilesToCanonicalStore} from '../share/sync.js';
import {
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
} from './lane.js';

/** Why an operator retry failed, as a bounded code. */
export type TeamMemoryRetryFailureCause = 'git-unavailable' | 'journal-unavailable';

/** The store sync markers in the writer data home, one file per share. They are never in Git. */
export const TEAM_MEMORY_STORE_SYNC_PATH = ['threadnote', 'team-memory', 'store-sync'] as const;

const StoreSyncFile = Schema.Struct({
  from: Schema.String,
  onto: Schema.String,
  base: Schema.optionalKey(Schema.String),
});
const decodeStoreSyncFile = Schema.decodeUnknownOption(Schema.fromJsonString(StoreSyncFile));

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
  const {conflicts, git, journal, metrics, runtime, services} = dependencies;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const storeLocation = {account: runtime.account, home: runtime.agentContextHome, user: runtime.user};
  const markerDirectory = path.join(runtime.agentContextHome, ...TEAM_MEMORY_STORE_SYNC_PATH);
  const markerFile = (lane: Lane) => path.join(markerDirectory, `${encodeURIComponent(lane.share)}.json`);

  /** The native store copy of a memory, or `undefined` when the store has none. */
  const readStored = (uri: string) =>
    Effect.gen(function* () {
      const store = yield* ResourceStore;
      return yield* store.read(storeLocation, uri);
    }).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.provideContext(services),
    );

  /** The content of a file at a commit, or `undefined` when the commit has no such file. */
  const showAt = (lane: Lane, revision: string, relativePath: string) =>
    Effect.map(git.run(lane.worktree, ['show', `${revision}:${relativePath}`]), shown =>
      shown.exitCode === 0 ? shown.stdout : undefined,
    );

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

  /** The marker of a share on disk, or `undefined`. A marker that does not parse is logged and ignored. */
  const readMarker = (lane: Lane) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(markerFile(lane)).pipe(Effect.option);
      if (Option.isNone(text)) return undefined;
      const decoded = decodeStoreSyncFile(text.value);
      if (Option.isSome(decoded)) return {...decoded.value, captured: false} satisfies StoreSyncMarker;
      yield* Effect.logError(`Team memory share ${lane.share}: the store sync marker does not parse; it is ignored.`);
      return undefined;
    });

  /** Makes the marker durable before Git changes HEAD, then sets it in memory. */
  const setMarker = (lane: Lane, marker: StoreSyncMarker) =>
    Effect.gen(function* () {
      const file = markerFile(lane);
      const temporary = `${file}.tmp`;
      yield* fs.makeDirectory(markerDirectory, {recursive: true, mode: 0o700});
      yield* fs.writeFileString(
        temporary,
        JSON.stringify({
          from: marker.from,
          onto: marker.onto,
          ...(marker.base === undefined ? {} : {base: marker.base}),
        }),
        {mode: 0o600},
      );
      yield* syncWritableFile(fs, temporary);
      yield* fs.rename(temporary, file);
      yield* syncDirectoryBestEffort(fs, markerDirectory);
      lane.storeSync = marker;
    });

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

  /** The owned memory files that differ between two commits; it fails when Git cannot tell. */
  const changedFiles = (lane: Lane, from: string, to: string) =>
    Effect.gen(function* () {
      if (from === to) return [];
      const diff = yield* git.run(lane.worktree, ['diff', '--name-only', '-z', from, to, '--', OWNED_MEMORY_DIRECTORY]);
      if (diff.exitCode !== 0) return yield* Effect.fail('git-diff-failed' as const);
      return EffectArray.filter(EffectString.split('\0')(diff.stdout), file => OWNED_MEMORY_PATH.test(file));
    });

  /**
   * Records the local versions that the rebases since `marker.from` lost, from Git alone: a file whose local commits
   * changed it (`from` differs from the merge base) and that HEAD now holds exactly as the remote (`onto`) holds it
   * lost its local version. That covers a conflict that kept the remote version and a remote delete that won. A
   * clean merge holds both changes, so it is no loss: the write stays `pending` until its push, and the store
   * follows the merged version. Runs in the share lock; recording again is a no-op.
   */
  const captureLostVersions = (lane: Lane, marker: StoreSyncMarker, head: string, changed: readonly string[]) =>
    Effect.gen(function* () {
      const revisions = [marker.from, marker.onto, head, ...(marker.base === undefined ? [] : [marker.base])];
      const blobs = yield* showMany(
        lane,
        EffectArray.flatMap(changed, file => EffectArray.map(revisions, revision => [revision, file] as const)),
      );
      for (const file of changed) {
        const local = blobs.get(`${marker.from}:${file}`);
        const now = blobs.get(`${head}:${file}`);
        const base = marker.base === undefined ? undefined : blobs.get(`${marker.base}:${file}`);
        if (local === undefined || local === base) continue;
        if (now === blobs.get(`${marker.onto}:${file}`) && local !== now)
          yield* recordLostVersion(lane, file, local, now, marker.base);
      }
      marker.captured = true;
    });

  /**
   * Makes the native store copy and the recall index of files follow the worktree, as a share sync does. Each
   * file's presence is checked again under its memory URI lock. Returns false when any file still differs.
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
          const failed = yield* applySharedWorktreeFilesToCanonicalStore(runtime, lane.share, changes);
          if (failed.length === 0) return true;
          yield* Effect.logError(
            `Team memory share ${lane.share}: ${failed.length} memory files still differ from Git in the native store.`,
          );
          return false;
        }).pipe(
          Effect.catchCause(cause =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.as(
                  Effect.logError(`Team memory share ${lane.share}: the store refresh from Git failed.`, cause),
                  false,
                ),
          ),
          Effect.provideContext(services),
        );

  /**
   * Store follows Git: completes the store sync marker of a lane. In the share lock it records the lost local
   * versions if that is not done yet and lists the memory files of `from..HEAD`; outside the lock the native store
   * and the recall index follow them; in the lock again the marker is cleared. When a newer rebase replaced the
   * marker meanwhile, it starts again with that one. Returns true when the share has no marker any more. A failure
   * is logged and keeps the marker. The P4 refresh reuses it.
   */
  const storeFollowsGit = (lane: Lane): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const marker = lane.storeSync;
      if (marker === undefined) return true;
      const changed = yield* lane.lock(
        Effect.gen(function* () {
          if (lane.storeSync !== marker) return undefined;
          const head = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          if (head === undefined) return yield* Effect.fail('git-head-unknown' as const);
          const files = yield* changedFiles(lane, marker.from, head);
          if (!marker.captured) yield* captureLostVersions(lane, marker, head, files);
          return files;
        }),
      );
      if (changed !== undefined && !(yield* refreshStore(lane, changed))) return false;
      const replaced = yield* lane.lock(
        Effect.gen(function* () {
          if (lane.storeSync !== marker) return true;
          yield* clearMarker(lane);
          return false;
        }),
      );
      return replaced ? yield* storeFollowsGit(lane) : true;
    }).pipe(
      Effect.catchCause(cause =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.as(Effect.logError(`Team memory share ${lane.share}: the store did not follow Git.`, cause), false),
      ),
    );

  /**
   * Rebases the local commits on `upstream`. A conflicted file keeps the upstream version: `checkout --ours` where
   * the upstream has it, and `git rm` where the upstream removed it, so a remote delete wins. Every Git step is
   * checked; a failed step aborts the rebase, and HEAD stays where it was. Returns true when the rebase finished.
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
      yield* git.run(lane.worktree, ['rebase', '--abort']);
      return false;
    });

  /**
   * Integrates the remote branch: the fetch runs outside the share lock, so writes go on while it waits on the
   * network. In the lock, the store sync marker becomes durable before the rebase moves HEAD; then the rebase, the
   * backlog count and the capture of lost local versions run. A capture failure keeps the marker uncaptured, so no
   * write becomes `pushed` before a later capture. The store follows Git later (`storeFollowsGit`): writes stay
   * refused until then, so the caller may push first. Both the push lane, after a non-fast-forward, and the P4
   * refresh call it. Returns `ok`, or the failure class of the fetch; a failed rebase or Git output that does not
   * parse is transient and keeps the backlog.
   */
  const integrateRemote = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      const upstream = `origin/${branch}`;
      const fetched = yield* git.run(lane.worktree, ['fetch', 'origin', branch]);
      if (fetched.exitCode !== 0) {
        const failure = classifyPushFailure(`${fetched.stderr}\n${fetched.stdout}`);
        return failure === 'rejected' ? ('transient' as const) : failure;
      }
      return yield* lane.lock(
        Effect.gen(function* () {
          const localHead = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          const onto = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', upstream]));
          if (localHead === undefined || onto === undefined) return 'transient' as const;
          // A marker that the store has not followed yet keeps its start: the store lags since then.
          const from = lane.storeSync?.from ?? localHead;
          const base = parseGitSha(yield* git.run(lane.worktree, ['merge-base', from, onto]));
          yield* setMarker(lane, {captured: false, from, onto, ...(base === undefined ? {} : {base})});
          if (!(yield* rebaseOnto(lane, upstream))) return 'transient' as const;
          // The backlog shrinks by the commits that the rebase dropped. An unknown count keeps the whole backlog;
          // the next push settles it.
          const ahead = parseGitCount(yield* git.run(lane.worktree, ['rev-list', '--count', `${upstream}..HEAD`]));
          if (ahead !== undefined) lane.pending = lane.pending.slice(Math.max(0, lane.pending.length - ahead));
          const marker = lane.storeSync;
          const head = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          if (marker !== undefined && head !== undefined)
            yield* changedFiles(lane, marker.from, head).pipe(
              Effect.flatMap(files => captureLostVersions(lane, marker, head, files)),
              Effect.catchCauseIf(
                cause => !Cause.hasInterrupts(cause),
                cause => Effect.logError(`Team memory share ${lane.share}: conflict capture failed.`, cause),
              ),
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
      const reread = yield* lane.lock(
        Effect.gen(function* () {
          const readBranch = Effect.map(git.run(lane.worktree, ['rev-parse', '--abbrev-ref', 'HEAD']), head =>
            head.exitCode === 0 ? EffectString.trim(head.stdout) : '',
          );
          if (start) lane.storeSync = yield* readMarker(lane);
          let branch = yield* readBranch;
          if (branch === 'HEAD') {
            yield* git.run(lane.worktree, ['rebase', '--abort']);
            branch = yield* readBranch;
          }
          if (branch.length === 0 || branch === 'HEAD' || lines(branch).length !== 1) {
            lane.permanentFailure = 'git-unavailable';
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

  return {
    integrateRemote,
    prepareLane,
    readStored,
    recordLostVersion,
    refreshStore,
    showAt,
    storeFollowsGit,
  };
});

export type LaneReconciler = Effect.Success<ReturnType<typeof makeLaneReconciler>>;
export type IntegrateRemoteResult = 'ok' | PushFailureClass;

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
    unresolvedTotal: 0,
    wake: yield* Queue.sliding<void>(1),
    worktree: share.worktree,
  };
  return lane;
});
