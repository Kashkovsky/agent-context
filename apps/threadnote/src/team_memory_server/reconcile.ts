import {
  Array as EffectArray,
  Cause,
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Queue,
  String as EffectString,
} from 'effect';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {ResourceStore} from '@threadnote/store/resource-store';
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import {applySharedWorktreeFilesToCanonicalStore} from '../share/sync.js';
import {
  type Lane,
  type LaneDependencies,
  lines,
  MAX_UNRESOLVED_FILES,
  OWNED_MEMORY_DIRECTORY,
  OWNED_MEMORY_PATH,
  type PendingCommit,
  parseGitCount,
  type ReconcileRequest,
  sameContent,
  teamMemoryContentDigest,
} from './lane.js';
import type {TeamMemoryWriteRecord} from './write_journal.js';

/** Why an operator retry failed, as a bounded code. */
export type TeamMemoryRetryFailureCause = 'git-unavailable' | 'journal-unavailable';

export const wakeLane = (lane: Lane) => Effect.asVoid(Queue.offer(lane.wake, undefined));

export const pendingCommit = Effect.map(Clock.currentTimeMillis, (at): PendingCommit => ({at}));

const decoder = new TextDecoder();

/**
 * Parses `git cat-file --batch` output for the requested objects in order: the content of each blob, or `undefined`
 * for a missing object. Returns `undefined` when the output does not have the expected form.
 */
function parseCatFileBatch(stdout: string, paths: readonly string[]) {
  const bytes = new TextEncoder().encode(stdout);
  const result = new Map<string, string | undefined>();
  let offset = 0;
  for (const relativePath of paths) {
    const end = bytes.indexOf(0x0a, offset);
    if (end < 0) return undefined;
    const header = decoder.decode(bytes.subarray(offset, end));
    if (EffectString.endsWith(' missing')(header)) {
      result.set(relativePath, undefined);
      offset = end + 1;
      continue;
    }
    const match = /^[0-9a-f]{40,64} (?<type>[a-z]+) (?<size>\d+)$/u.exec(header);
    if (match?.groups === undefined) return undefined;
    const size = Number(match.groups.size);
    if (end + 1 + size > bytes.length) return undefined;
    result.set(
      relativePath,
      match.groups.type === 'blob' ? decoder.decode(bytes.subarray(end + 1, end + 1 + size)) : undefined,
    );
    offset = end + 1 + size + 1;
  }
  return result;
}

/**
 * The reconcile steps of the team memory writer: they bring the journal, the conflict records and the native store
 * in line with Git. The store follows Git through one function, `storeFollowsGit`, which the P4 refresh reuses.
 */
export const makeLaneReconciler = Effect.fnUntraced(function* (dependencies: LaneDependencies) {
  const {conflicts, git, journal, metrics, runtime, services} = dependencies;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const storeLocation = {account: runtime.account, home: runtime.agentContextHome, user: runtime.user};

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

  /** The content of many files at one commit, with one `git cat-file --batch`; one read per file as a fallback. */
  const showManyAt = (lane: Lane, revision: string, relativePaths: readonly string[]) =>
    Effect.gen(function* () {
      if (relativePaths.length === 0) return new Map<string, string | undefined>();
      const batch = yield* git.run(
        lane.worktree,
        ['cat-file', '--batch'],
        EffectArray.join(
          EffectArray.map(relativePaths, relativePath => `${revision}:${relativePath}\n`),
          '',
        ),
      );
      const parsed = batch.exitCode === 0 ? parseCatFileBatch(batch.stdout, relativePaths) : undefined;
      if (parsed !== undefined) return parsed;
      const each = new Map<string, string | undefined>();
      for (const relativePath of relativePaths) each.set(relativePath, yield* showAt(lane, revision, relativePath));
      return each;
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
   * and the next reconcile records them again; the conflict record is idempotent.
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
   * Brings the journal in line with Git under the share lock and returns the files whose native store copy must
   * follow Git. A file needs that when the store holds a local version that Git lost: a file that the rebase
   * resolved to the remote version, or the latest unpushed or conflicted write of a URI whose content the store
   * still holds but HEAD does not. Such a loss is recorded first (see `recordLostVersion`), so the write can never
   * become `pushed`. The store copy itself changes later, outside the lock (see `storeFollowsGit`). This also finds
   * a conflict that a crash after the rebase left unrecorded. The Git reads are batched.
   */
  const reconcileInLock = (lane: Lane, request: ReconcileRequest) =>
    Effect.gen(function* () {
      const candidates = new Map<string, TeamMemoryWriteRecord | undefined>();
      for (const record of [...journal.unpushedWrites(lane.share), ...journal.conflictWrites(lane.share)])
        if (record.path !== undefined && journal.lastWriteForUri(record.uri) === record)
          candidates.set(record.path, record);
      for (const file of request.conflicted)
        if (!candidates.has(file)) candidates.set(file, journal.lastWriteForUri(`${lane.root}/${file}`));
      const heads = yield* showManyAt(lane, 'HEAD', [...candidates.keys()]);
      const locals =
        request.localHead === undefined
          ? new Map<string, string | undefined>()
          : yield* showManyAt(lane, request.localHead, request.conflicted);
      const refresh: string[] = [];
      for (const [relativePath, record] of candidates) {
        const explicit = EffectArray.contains(request.conflicted, relativePath);
        const head = heads.get(relativePath);
        if (!explicit && head !== undefined && record?.digest === teamMemoryContentDigest(head)) continue;
        const stored = yield* readStored(`${lane.root}/${relativePath}`);
        const local = explicit ? (locals.get(relativePath) ?? stored) : stored;
        // Nothing was lost; a store copy that differs holds newer content that Git does not have yet.
        if (sameContent(local, head)) continue;
        const lost = explicit || (stored !== undefined && record?.digest === teamMemoryContentDigest(stored));
        if (!lost) continue;
        yield* recordLostVersion(lane, relativePath, local, head, request.base);
        if (!sameContent(stored, head)) refresh.push(relativePath);
      }
      return refresh;
    });

  /**
   * Makes the native store copy and the recall index of files follow the worktree, as a share sync does. It runs
   * outside the share lock and can be interrupted; a failure is logged, and the next refresh tries again.
   */
  const refreshStore = (lane: Lane, relativePaths: readonly string[]) =>
    relativePaths.length === 0
      ? Effect.void
      : Effect.gen(function* () {
          const changes = yield* Effect.forEach(relativePaths, relativePath =>
            Effect.map(fs.exists(path.join(lane.worktree, relativePath)), present => ({
              path: path.join(lane.worktree, relativePath),
              relativePath,
              status: present ? ('modified' as const) : ('removed' as const),
            })),
          );
          const failed = yield* applySharedWorktreeFilesToCanonicalStore(runtime, lane.share, changes);
          if (failed.length > 0)
            yield* Effect.logError(
              `Team memory share ${lane.share}: ${failed.length} memory files still differ from Git in the native store.`,
            );
        }).pipe(
          Effect.catchCause(cause =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logError(`Team memory share ${lane.share}: the store refresh from Git failed.`, cause),
          ),
          Effect.provideContext(services),
        );

  /**
   * Store follows Git: after HEAD moved from `from` to `to`, for example by a clean or conflicted rebase, the native
   * store copy and the recall index of every owned memory file whose content changed follow Git, together with
   * `also`. It runs outside the share lock and can be interrupted. The P4 refresh reuses it.
   */
  const storeFollowsGit = (
    lane: Lane,
    from: string | undefined,
    to: string | undefined,
    also: readonly string[] = [],
  ) =>
    Effect.gen(function* () {
      let changed: readonly string[] = [];
      if (from !== undefined && to !== undefined && from !== to) {
        const diff = yield* git.run(lane.worktree, [
          'diff',
          '--name-only',
          '-z',
          from,
          to,
          '--',
          OWNED_MEMORY_DIRECTORY,
        ]);
        if (diff.exitCode === 0)
          changed = EffectArray.filter(EffectString.split('\0')(diff.stdout), file => OWNED_MEMORY_PATH.test(file));
        else yield* Effect.logError(`Team memory share ${lane.share}: the changed files after a rebase are unknown.`);
      }
      yield* refreshStore(lane, EffectArray.union(also, changed));
    }).pipe(
      Effect.catchCauseIf(
        cause => !Cause.hasInterrupts(cause),
        cause => Effect.logError(`Team memory share ${lane.share}: the store did not follow Git.`, cause),
      ),
    );

  /** Runs the outstanding reconcile of a lane: the journal under the lock, then the store outside it. */
  const reconcileLane = (lane: Lane) =>
    Effect.gen(function* () {
      const refresh = yield* lane.lock(
        Effect.gen(function* () {
          const request = lane.reconcile;
          if (request === undefined) return [];
          const files = yield* reconcileInLock(lane, request);
          lane.reconcile = undefined;
          return files;
        }),
      );
      yield* refreshStore(lane, refresh);
    });

  const requestReconcile = (lane: Lane, request: ReconcileRequest) => {
    const previous = lane.reconcile;
    lane.reconcile =
      previous === undefined
        ? request
        : {...previous, ...request, conflicted: EffectArray.union(previous.conflicted, request.conflicted)};
  };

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
   * Reads the branch and, on start, the commits that are ahead of the remote. A Git rebase that a crash left open is
   * aborted, memory files that a crash left uncommitted are committed when the store proves them, and the journal is
   * reconciled with Git. Commits left by a crash make the share `degraded` (recovering) until the pipeline pushes
   * them; only then is it `healthy` again. Their age counts from the writer start, not from their commit time. When
   * the backlog cannot be read, one push of HEAD settles it, and no write is marked `pushed` before. An operator
   * retry keeps the backlog, so a push in flight cannot lose its place.
   */
  const prepareLane = (lane: Lane, start: boolean) =>
    Effect.gen(function* () {
      const refresh = yield* lane.lock(
        Effect.gen(function* () {
          const readBranch = Effect.map(git.run(lane.worktree, ['rev-parse', '--abbrev-ref', 'HEAD']), head =>
            head.exitCode === 0 ? EffectString.trim(head.stdout) : '',
          );
          let branch = yield* readBranch;
          if (branch === 'HEAD') {
            yield* git.run(lane.worktree, ['rebase', '--abort']);
            branch = yield* readBranch;
          }
          if (branch.length === 0 || branch === 'HEAD' || lines(branch).length !== 1) {
            lane.permanentFailure = 'git-unavailable';
            return [];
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
          requestReconcile(lane, {conflicted: []});
          // A failed reconcile stays requested: the pipeline tries again, and nothing is marked `pushed` before.
          const files = yield* reconcileInLock(lane, lane.reconcile ?? {conflicted: []}).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                lane.reconcile = undefined;
              }),
            ),
            Effect.catchCauseIf(
              cause => !Cause.hasInterrupts(cause),
              cause => Effect.as(Effect.logError(`Team memory share ${lane.share}: reconcile failed.`, cause), []),
            ),
          );
          if (!reread) return files;
          if (lane.pending.length > 0 || lane.reconcile !== undefined) {
            lane.recovering = lane.pending.length > 0;
            yield* wakeLane(lane);
          } else
            yield* journal
              .markPushed(lane.share, journal.lastSequence(lane.share))
              .pipe(Effect.mapError((): TeamMemoryRetryFailureCause => 'journal-unavailable'));
          return files;
        }),
      );
      yield* refreshStore(lane, refresh);
    });

  return {
    prepareLane,
    readStored,
    reconcileInLock,
    reconcileLane,
    recordLostVersion,
    refreshStore,
    requestReconcile,
    showAt,
    storeFollowsGit,
  };
});

export type LaneReconciler = Effect.Success<ReturnType<typeof makeLaneReconciler>>;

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
    reconcile: undefined,
    recovering: false,
    retryAt: undefined,
    retryNow: yield* Queue.sliding<void>(1),
    retrying: false,
    root: cursorCloudMemoryRoot(user, share.id),
    share: share.id,
    unresolvedFiles: undefined,
    unresolvedTotal: 0,
    wake: yield* Queue.sliding<void>(1),
    worktree: share.worktree,
  };
  return lane;
});
