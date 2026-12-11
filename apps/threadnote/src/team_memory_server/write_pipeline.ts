import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
  Array as EffectArray,
  Cause,
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Queue,
  type Scope,
  String as EffectString,
} from 'effect';
import {memoryRecordCallerContentHash} from '@threadnote/memory/content-hash';
import type {CommandResult} from '@threadnote/platform/command';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ResourceStore} from '@threadnote/store/resource-store';
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import {makeShareWriteLocks, type SharedMemoryServerMode, type ShareWriteLock} from '../effect/share/lock.js';
import {listShareConflicts, recordPendingShareConflicts, showShareConflict} from '../share/conflicts.js';
import {publishShareGitChange, SHARE_GIT_FSYNC_CONFIG, writeSharedWorktreeFile} from '../share/git.js';
import {applySharedWorktreeFilesToCanonicalStore} from '../share/sync.js';
import type {ShareRuntime} from '../types.js';
import {runCommand} from '../utils.js';
import type {TeamMemoryMetrics, TeamMemoryPushResult, TeamMemoryShareGauge} from './metrics.js';
import {routeDurableWrite, shareProjects, type DurableWriteRouteInput} from './routing.js';
import {
  DEFAULT_SHARE_HEALTH_LIMITS,
  evaluateShareHealth,
  type ShareHealth,
  type ShareHealthLimits,
  type ShareHealthState,
} from './share_health.js';
import {
  makeTeamMemoryWriteJournal,
  teamMemoryOperationId,
  teamMemoryOperationSequence,
  type TeamMemoryWriteJournal,
  type TeamMemoryWriteRecord,
} from './write_journal.js';

/** Runs Git for the share pipeline. Tests script it; production runs `git` with Git fsync. */
export interface ShareGitRunner {
  /** Runs `git -C <worktree> <args>` and returns the result; a non-zero exit is a result, not a failure. */
  readonly run: (worktree: string, args: readonly string[]) => Effect.Effect<CommandResult, unknown>;
  /** Stages and commits one path without a push. */
  readonly commit: (
    worktree: string,
    relativePath: string,
    message: string,
  ) => Effect.Effect<readonly string[], unknown>;
}

export const makeDefaultShareGitRunner = Effect.fnUntraced(function* () {
  const services = yield* Effect.context<
    Effect.Services<ReturnType<typeof runCommand>> | Effect.Services<ReturnType<typeof publishShareGitChange>>
  >();
  return {
    commit: (worktree, relativePath, message) =>
      publishShareGitChange(worktree, relativePath, message, {fsync: true, push: false}).pipe(
        Effect.provideContext(services),
      ),
    run: (worktree, args) =>
      runCommand('git', [...SHARE_GIT_FSYNC_CONFIG, '-C', worktree, ...args], {allowFailure: true}).pipe(
        Effect.provideContext(services),
      ),
  } satisfies ShareGitRunner;
});

export type PushFailureClass = Exclude<TeamMemoryPushResult, 'ok'>;

/** Only clearly permanent causes stop a share; a generic `[remote rejected]` such as a ref lock race retries. */
const PERMANENT_PUSH_FAILURE =
  /permission to \S+ denied|repository not found|does not appear to be a git repository|protected branch|permission denied \(publickey\)/iu;
const AUTH_PUSH_FAILURE = /authentication failed|could not read username|invalid username or password|access denied/iu;
const REJECTED_PUSH_FAILURE = /non-fast-forward|\(fetch first\)|\[rejected\]|updates were rejected/iu;
const RATE_LIMITED_PUSH_FAILURE = /rate limit|too many requests|returned error: 429/iu;
const HTTP_STATUS = /returned error: (?<status>\d{3})/u;

/**
 * Classifies the output of a failed push or fetch. The HTTP status decides first where Git prints one: `401` is an
 * expired token that the credential helper reads again, `403` and `404` are lost access, and `5xx` is transient. A
 * rate limit is transient even with `403`. Without a status, a policy rejection and lost access are permanent, an
 * authentication message is `auth`, a non-fast-forward needs a fetch and rebase, and anything else, such as a
 * network error, is transient.
 */
export function classifyPushFailure(output: string): PushFailureClass {
  if (RATE_LIMITED_PUSH_FAILURE.test(output)) return 'transient';
  const status = Number(HTTP_STATUS.exec(output)?.groups?.status ?? Number.NaN);
  if (status === 401) return 'auth';
  if (status === 403 || status === 404) return 'permanent';
  if (status >= 500) return 'transient';
  if (PERMANENT_PUSH_FAILURE.test(output)) return 'permanent';
  if (AUTH_PUSH_FAILURE.test(output)) return 'auth';
  if (REJECTED_PUSH_FAILURE.test(output)) return 'rejected';
  return 'transient';
}

export interface PushBackoff {
  readonly initialMilliseconds: number;
  readonly maxMilliseconds: number;
}

export const DEFAULT_PUSH_BACKOFF: PushBackoff = Object.freeze({
  initialMilliseconds: 2000,
  maxMilliseconds: 5 * 60 * 1000,
});

/** The batch window: a write waits this long for others in its share before the push starts. */
export const DEFAULT_PUSH_BATCH_WINDOW_MILLISECONDS = 250;

const MAX_REBASE_STEPS = 1000;
const MAX_REBASES_IN_A_ROW = 3;

/** `settled` is an older write whose record left memory: a durable write in Git, or a stored or replaced handoff. */
export type TeamMemoryOperationState = 'conflict' | 'pending' | 'pushed' | 'settled' | 'stored' | 'stuck';

/** Why an operator retry failed, as a bounded code. */
export type TeamMemoryRetryFailureCause = 'git-unavailable' | 'journal-unavailable';

export interface TeamMemoryWriterShare {
  readonly id: string;
  readonly worktree: string;
}

export interface TeamMemoryWriterOptions {
  readonly runtime: ShareRuntime;
  readonly shares: readonly TeamMemoryWriterShare[];
  readonly metrics: Pick<
    TeamMemoryMetrics,
    'memoryConflict' | 'sharePush' | 'shareRebaseConflict' | 'shareTokenFailure' | 'updateWithoutHash'
  >;
  readonly git?: ShareGitRunner;
  readonly batchWindowMilliseconds?: number;
  readonly backoff?: PushBackoff;
  readonly healthLimits?: ShareHealthLimits;
}

export interface TeamMemoryShareStatus {
  readonly share: string;
  readonly state: ShareHealthState;
  readonly reason?: ShareHealth['reason'];
  readonly unpushedCommits: number;
  /** The age of the oldest unpushed commit, in whole seconds. */
  readonly oldestUnpushedAgeSeconds?: number;
  /** The class of the last push attempt. */
  readonly lastPushResult?: TeamMemoryPushResult;
}

/** One local commit that the remote does not have yet. Entries are compared by identity. */
interface PendingCommit {
  readonly at: number;
}

/** A local version of a memory file that a rebase conflict replaced with the remote version. */
export interface TeamMemoryShareConflict {
  readonly id: string;
  readonly uri: string;
  readonly relativePath: string;
  readonly reason: string;
  readonly localContent?: string;
  readonly sharedContent?: string;
}

interface Lane {
  readonly share: string;
  readonly worktree: string;
  /** The share root URI; a memory URI is this root, a slash, and its worktree path. */
  readonly root: string;
  readonly lock: ShareWriteLock;
  readonly wake: Queue.Queue<void>;
  /** The operator retry: it ends a backoff wait at once. */
  readonly retryNow: Queue.Queue<void>;
  branch: string | undefined;
  lastPush: TeamMemoryPushResult | undefined;
  pending: PendingCommit[];
  retrying: boolean;
  recovering: boolean;
  permanentFailure: 'git-unavailable' | 'permanent-error' | undefined;
  backoffMilliseconds: number;
  authRetried: boolean;
}

interface WriteCall {
  record?: TeamMemoryWriteRecord;
  update: boolean;
  /** A commit exists, but no journal record names it yet. */
  committedWithoutRecord: boolean;
  /** The write committed content that Git did not have, for example after a crash before the commit. */
  recovered: boolean;
}

const lines = (text: string) => EffectArray.filter(EffectString.split('\n')(EffectString.trim(text)), Boolean);

const structuredOf = (result: CallToolResult): Readonly<Record<string, unknown>> =>
  Predicate.isObject(result.structuredContent) ? result.structuredContent : {};

/** A server error result with a bounded `failureCode`, so the client and the production log can classify it. */
export function teamMemoryWriteFailure(
  failureCode: string,
  message: string,
  details: Readonly<Record<string, unknown>> = {},
): CallToolResult {
  return {content: [{type: 'text', text: message}], isError: true, structuredContent: {...details, failureCode}};
}

const withFailureCode = (result: CallToolResult, failureCode: string): CallToolResult => {
  const structured = structuredOf(result);
  return typeof structured.failureCode === 'string'
    ? result
    : {...result, structuredContent: {...structured, failureCode}};
};

/**
 * The team memory writer. A durable write takes its share lock, commits locally, fsyncs, journals a sequence, and
 * returns a receipt; one pipeline fiber per share pushes the commits later in batches, with classified retries.
 * Shares never wait for each other: each has its own lock, queue and fiber, and the journal append is the only step
 * that all writes share. The pipeline fibers live in the current scope.
 */
export const makeTeamMemoryWriter = Effect.fnUntraced(function* (options: TeamMemoryWriterOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | ResourceStore
    | Effect.Services<ReturnType<typeof recordPendingShareConflicts>>
    | Effect.Services<ReturnType<typeof applySharedWorktreeFilesToCanonicalStore>>
    | Effect.Services<ReturnType<typeof listShareConflicts>>
    | Effect.Services<ReturnType<typeof showShareConflict>>
    | Effect.Services<ReturnType<typeof writeSharedWorktreeFile>>
  >();
  const git = options.git ?? (yield* makeDefaultShareGitRunner());
  const journal: TeamMemoryWriteJournal = yield* makeTeamMemoryWriteJournal(options.runtime.agentContextHome);
  const backoff = options.backoff ?? DEFAULT_PUSH_BACKOFF;
  const limits = options.healthLimits ?? DEFAULT_SHARE_HEALTH_LIMITS;
  const batchWindow = options.batchWindowMilliseconds ?? DEFAULT_PUSH_BATCH_WINDOW_MILLISECONDS;
  const storeLocation = {
    account: options.runtime.account,
    home: options.runtime.agentContextHome,
    user: options.runtime.user,
  };
  const locks = makeShareWriteLocks();
  const lanes = new Map<string, Lane>();
  for (const share of options.shares)
    lanes.set(share.id, {
      authRetried: false,
      backoffMilliseconds: backoff.initialMilliseconds,
      branch: undefined,
      lastPush: undefined,
      lock: locks.forShare(share.id),
      pending: [],
      permanentFailure: undefined,
      recovering: false,
      retryNow: yield* Queue.sliding<void>(1),
      retrying: false,
      root: cursorCloudMemoryRoot(options.runtime.user, share.id),
      share: share.id,
      wake: yield* Queue.sliding<void>(1),
      worktree: share.worktree,
    });

  const healthOf = (lane: Lane, now: number) =>
    evaluateShareHealth(
      {
        oldestPendingAt: lane.pending[0]?.at,
        pendingCommits: lane.pending.length,
        permanentFailure: lane.permanentFailure,
        recovering: lane.recovering,
        retrying: lane.retrying,
      },
      now,
      limits,
    );

  const wake = (lane: Lane) => Effect.asVoid(Queue.offer(lane.wake, undefined));

  /** Waits for the backoff, or less when the operator retries the share. */
  const retryOrWait = (lane: Lane, milliseconds: number) =>
    Queue.take(lane.retryNow).pipe(Effect.timeoutOrElse({duration: milliseconds, orElse: () => Effect.void}));
  const backoffWait = (lane: Lane) => retryOrWait(lane, lane.backoffMilliseconds);

  const relativePathOf = (lane: Lane, uri: string) =>
    EffectString.startsWith(`${lane.root}/`)(uri) ? EffectString.slice(lane.root.length + 1)(uri) : undefined;

  const pendingCommit = Effect.map(Clock.currentTimeMillis, (at): PendingCommit => ({at}));

  /**
   * Commits memory files that a crash left uncommitted in the worktree: tracked files with changes and new memory
   * files. The worktree copy is the stored content, because a write fills the native store and then the worktree.
   */
  const commitLeftoverFiles = (lane: Lane) =>
    Effect.gen(function* () {
      const status = yield* git.run(lane.worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
      if (status.exitCode !== 0) return;
      // Porcelain v1 with -z: `XY path`, one entry per NUL. Renames and deletions are left to the operator.
      const leftovers = EffectArray.flatMap(EffectString.split('\0')(status.stdout), (entry: string) => {
        const code = EffectString.slice(0, 2)(entry);
        const file = EffectString.slice(3)(entry);
        return EffectString.endsWith('.md')(file) && (code === '??' || /^(?:[ MA]M|[MA] )$/u.test(code)) ? [file] : [];
      });
      for (const file of leftovers) {
        const messages = yield* git.commit(lane.worktree, file, `cloud: recover ${file}`);
        if (!EffectArray.some(messages, line => EffectString.includes('nothing to commit')(line)))
          lane.pending.push(yield* pendingCommit);
      }
    });

  /**
   * Reads the branch and, on start, the commits that are ahead of the remote. A Git rebase that a crash left open is
   * aborted, and memory files that a crash left uncommitted are committed. Commits left by a crash make the share
   * `degraded` (recovering) until the pipeline pushes them; only then is it `healthy` again. An operator retry keeps
   * the backlog, so a push in flight cannot lose its place.
   */
  const prepareLane = (lane: Lane, start: boolean) =>
    lane.lock(
      Effect.gen(function* () {
        const readBranch = Effect.map(git.run(lane.worktree, ['rev-parse', '--abbrev-ref', 'HEAD']), head =>
          head.exitCode === 0 ? EffectString.trim(head.stdout) : '',
        );
        let branch = yield* readBranch;
        if (branch === 'HEAD') {
          yield* git.run(lane.worktree, ['rebase', '--abort']);
          branch = yield* readBranch;
        }
        if (branch.length === 0 || branch === 'HEAD') {
          lane.permanentFailure = 'git-unavailable';
          return;
        }
        const reread = start || lane.branch === undefined;
        lane.branch = branch;
        lane.permanentFailure = undefined;
        if (!reread) return;
        const ahead = yield* git.run(lane.worktree, ['log', '--format=%ct', `origin/${branch}..HEAD`]);
        const times = ahead.exitCode === 0 ? EffectArray.reverse(lines(ahead.stdout)) : [];
        lane.pending = EffectArray.map(times, (seconds): PendingCommit => ({at: Number(seconds) * 1000}));
        yield* commitLeftoverFiles(lane);
        if (lane.pending.length > 0) {
          lane.recovering = true;
          yield* wake(lane);
        } else
          yield* journal
            .markPushed(lane.share, journal.lastSequence(lane.share))
            .pipe(Effect.mapError((): TeamMemoryRetryFailureCause => 'journal-unavailable'));
      }),
    );

  /**
   * Records a share conflict for each memory file that a rebase resolved to the remote version, with the local
   * version from the commit before the rebase, and then brings the native store and the recall index in line with
   * Git. Server reads and the next update base then match Git, and `share conflicts` still shows the local version.
   */
  const recordConflict = (lane: Lane, base: string, localHead: string, files: readonly string[]) =>
    Effect.gen(function* () {
      const sequences = EffectArray.map(
        EffectArray.filter(journal.unpushedWrites(lane.share), record =>
          EffectArray.contains(files, record.path ?? ''),
        ),
        record => record.sequence,
      );
      const changes = yield* Effect.forEach(files, relativePath =>
        Effect.map(git.run(lane.worktree, ['show', `${localHead}:${relativePath}`]), local => ({
          ...(local.exitCode === 0 && local.stdout.length > 0 ? {localContent: local.stdout} : {}),
          path: path.join(lane.worktree, relativePath),
          previousRevision: base,
          relativePath,
          status: 'modified' as const,
        })),
      );
      yield* recordPendingShareConflicts(options.runtime, lane.share, changes);
      yield* options.metrics.shareRebaseConflict(lane.share);
      const failed = yield* applySharedWorktreeFilesToCanonicalStore(options.runtime, lane.share, changes);
      if (failed.length > 0)
        yield* Effect.logError(
          `Team memory share ${lane.share}: ${failed.length} conflicted memory files still hold the local version in the native store.`,
        );
      // Last, so a `conflict` status means that the local version is already recoverable.
      yield* journal.markConflict(lane.share, sequences);
    });

  /**
   * Fetches, then rebases the unpushed commits on the remote branch. The fetch runs outside the share lock, so
   * writes to the share go on while it waits on the network; only the local rebase and its ref update hold the lock.
   * A file that conflicts keeps the remote version (see `recordConflict`); the operations that changed it become
   * `conflict`, and the other commits still push. A failed fetch returns its failure class.
   */
  const rebase = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      const upstream = `origin/${branch}`;
      const fetched = yield* git.run(lane.worktree, ['fetch', 'origin', branch]);
      if (fetched.exitCode !== 0) {
        const failure = classifyPushFailure(`${fetched.stderr}\n${fetched.stdout}`);
        return failure === 'rejected' ? ('transient' as const) : failure;
      }
      return yield* lane.lock(
        Effect.gen(function* () {
          const localHead = EffectString.trim((yield* git.run(lane.worktree, ['rev-parse', 'HEAD'])).stdout);
          const base = EffectString.trim((yield* git.run(lane.worktree, ['merge-base', 'HEAD', upstream])).stdout);
          let result = yield* git.run(lane.worktree, ['rebase', upstream]);
          const conflicted = new Set<string>();
          for (let step = 0; result.exitCode !== 0 && step < MAX_REBASE_STEPS; step += 1) {
            const unmerged = lines((yield* git.run(lane.worktree, ['diff', '--name-only', '--diff-filter=U'])).stdout);
            if (unmerged.length === 0) break;
            for (const file of unmerged) conflicted.add(file);
            // During a rebase, "ours" is the branch being rebased onto: the remote version.
            yield* git.run(lane.worktree, ['checkout', '--ours', '--', ...unmerged]);
            yield* git.run(lane.worktree, ['add', '--', ...unmerged]);
            const staged = yield* git.run(lane.worktree, ['diff', '--cached', '--quiet', 'HEAD']);
            result = yield* git.run(
              lane.worktree,
              staged.exitCode === 0 ? ['rebase', '--skip'] : ['-c', 'core.editor=true', 'rebase', '--continue'],
            );
          }
          if (result.exitCode !== 0) {
            yield* git.run(lane.worktree, ['rebase', '--abort']);
            return 'transient' as const;
          }
          const ahead = Number(
            EffectString.trim((yield* git.run(lane.worktree, ['rev-list', '--count', `${upstream}..HEAD`])).stdout),
          );
          if (Number.isInteger(ahead) && ahead >= 0)
            lane.pending = lane.pending.slice(Math.max(0, lane.pending.length - ahead));
          if (conflicted.size > 0) yield* recordConflict(lane, base, localHead, [...conflicted]);
          return 'ok' as const;
        }),
      );
    });

  /** One push of everything committed so far. */
  const pushOnce = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      const target = yield* lane.lock(
        Effect.gen(function* () {
          const head = yield* git.run(lane.worktree, ['rev-parse', 'HEAD']);
          return {
            covered: new Set(lane.pending),
            sha: EffectString.trim(head.stdout),
            through: journal.lastSequence(lane.share),
          };
        }),
      );
      const pushed = yield* git.run(lane.worktree, ['push', 'origin', `${target.sha}:refs/heads/${branch}`]);
      if (pushed.exitCode !== 0) return classifyPushFailure(`${pushed.stderr}\n${pushed.stdout}`);
      // By identity: an operator retry or a rebase may change the backlog while the push runs.
      lane.pending = EffectArray.filter(lane.pending, commit => !target.covered.has(commit));
      lane.retrying = false;
      lane.recovering = false;
      lane.authRetried = false;
      lane.backoffMilliseconds = backoff.initialMilliseconds;
      // The push reached Git; a journal failure here only delays `pushed` until the next push marks it.
      yield* journal
        .markPushed(lane.share, target.through)
        .pipe(
          Effect.catchCause(cause =>
            Effect.logError(`Team memory share ${lane.share}: pushed mark not journaled.`, cause),
          ),
        );
      return 'ok' as const;
    }).pipe(
      // A Git runner that cannot even start is a transient failure, not a lost pipeline.
      Effect.orElseSucceed(() => 'transient' as const),
    );

  /** Pushes until the backlog is empty or a permanent failure stops the share. */
  const drain = (lane: Lane) =>
    Effect.gen(function* () {
      let rebases = 0;
      while (lane.pending.length > 0 && lane.permanentFailure === undefined) {
        const branch = lane.branch;
        if (branch === undefined) return;
        let outcome: TeamMemoryPushResult = yield* pushOnce(lane, branch);
        yield* options.metrics.sharePush(lane.share, outcome);
        lane.lastPush = outcome;
        if (outcome === 'ok') {
          rebases = 0;
          continue;
        }
        if (outcome === 'rejected' && rebases < MAX_REBASES_IN_A_ROW) {
          rebases += 1;
          const rebased = yield* rebase(lane, branch).pipe(Effect.orElseSucceed(() => 'transient' as const));
          if (rebased === 'ok') continue;
          // The fetch failure decides the retry, like a push failure.
          outcome = rebased;
        }
        if (outcome === 'permanent') {
          lane.permanentFailure = 'permanent-error';
          lane.retrying = false;
          return;
        }
        if (outcome === 'auth' && !lane.authRetried) {
          // The credential helper reads the token file on each call, so a rotated token works at once.
          lane.authRetried = true;
          continue;
        }
        if (outcome === 'auth') yield* options.metrics.shareTokenFailure(lane.share);
        else lane.authRetried = false;
        lane.retrying = true;
        yield* backoffWait(lane);
        lane.backoffMilliseconds = Math.min(lane.backoffMilliseconds * 2, backoff.maxMilliseconds);
      }
    });

  const runLane = (lane: Lane) =>
    Effect.forever(
      Effect.gen(function* () {
        yield* Queue.take(lane.wake);
        // The operator retry ends the batch window too.
        if (batchWindow > 0) yield* retryOrWait(lane, batchWindow);
        yield* drain(lane).pipe(
          Effect.catchCauseIf(
            cause => !Cause.hasInterrupts(cause),
            cause =>
              Effect.gen(function* () {
                yield* Effect.logError(`Team memory share ${lane.share} push pipeline failed.`, cause);
                lane.retrying = true;
                yield* backoffWait(lane);
                yield* wake(lane);
              }),
          ),
        );
      }),
    );

  /**
   * The journal record of content that Git has. A new commit gets a new record. Without a new commit, Git already
   * had the content: the last record of the URI is reused when it names the same file content, so a retry returns
   * the original sequence; otherwise, for example after a crash between the commit and the journal append, the
   * content gets a committed record now. It is marked pushed at once when the share has no unpushed commits.
   */
  const recordFor = (lane: Lane, uri: string, relativePath: string, digest: string, committed: boolean) =>
    Effect.gen(function* () {
      const last = journal.lastWriteForUri(uri);
      if (!committed && last?.committed === true && last.digest === digest) return last;
      const record = yield* journal.append({
        committed: true,
        digest,
        kind: 'durable',
        path: relativePath,
        share: lane.share,
        uri,
      });
      if (!committed && lane.pending.length === 0) yield* journal.markPushed(lane.share, record.sequence);
      return record;
    });

  const commitInLane =
    (lane: Lane, call: WriteCall, recovery = false) =>
    (worktree: string, relativePath: string, message: string) =>
      Effect.gen(function* () {
        const messages = yield* git.commit(worktree, relativePath, message);
        const committed = !EffectArray.some(messages, line => EffectString.includes('nothing to commit')(line));
        if (committed) {
          // The commit is in the backlog before any later step can fail, so it still pushes and counts in health.
          call.committedWithoutRecord = true;
          lane.pending.push(yield* pendingCommit);
          yield* wake(lane);
        }
        const absolute = path.join(worktree, relativePath);
        // Git fsyncs its objects (core.fsync); the memory file and its directory are fsynced here.
        yield* syncWritableFile(fs, absolute);
        yield* syncDirectoryBestEffort(fs, path.dirname(absolute));
        const digest = sha256HexSync(yield* fs.readFileString(absolute));
        const record = yield* recordFor(lane, `${lane.root}/${relativePath}`, relativePath, digest, committed);
        call.record = record;
        call.committedWithoutRecord = false;
        call.recovered = recovery && committed;
        call.update = !recovery && committed && EffectString.startsWith('cloud: update')(message);
        return [
          ...EffectArray.filter(messages, line => !EffectString.startsWith('git push skipped')(line)),
          `Committed locally as sequence ${record.sequence}; the share pipeline pushes it in a batch.`,
        ];
      }).pipe(Effect.provideContext(services));

  /**
   * An unchanged write compares with the native store, which is written before Git. Under the share lock, this
   * proves that Git has the stored content: it copies the stored file to the worktree when they differ and commits
   * it, which commits nothing when Git already has it. The write then gets the record of that content.
   */
  const settleUnchanged = (lane: Lane, call: WriteCall, memoryUri: string) =>
    lane
      .lock(
        Effect.gen(function* () {
          const relativePath = relativePathOf(lane, memoryUri);
          if (relativePath === undefined) return;
          const store = yield* ResourceStore;
          const stored = yield* store.read(storeLocation, memoryUri);
          const file = path.join(lane.worktree, relativePath);
          const current = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
          if (current !== stored) yield* writeSharedWorktreeFile(lane.worktree, relativePath, stored);
          yield* commitInLane(lane, call, true)(lane.worktree, relativePath, `cloud: update ${relativePath}`);
        }),
      )
      .pipe(Effect.provideContext(services));

  const modeFor = (lane: Lane, call: WriteCall): SharedMemoryServerMode => ({
    commit: commitInLane(lane, call),
    impliedExpectedHash: (expected, existing) =>
      expected ?? (existing === undefined ? undefined : memoryRecordCallerContentHash(existing)),
    lock: lane.lock,
  });

  const shareStuck = (lane: Lane, health: ShareHealth) =>
    teamMemoryWriteFailure(
      'share-stuck',
      `Share ${lane.share} is stuck (${health.reason ?? 'unknown'}): its pushes do not reach Git, so it accepts no writes now. Reads still work. Do not retry at once; operators are alerted.`,
      {share: lane.share, shareHealth: 'stuck', ...(health.reason === undefined ? {} : {reason: health.reason})},
    );

  const receiptFields = (lane: Lane, record: TeamMemoryWriteRecord, now: number) => ({
    operationId: teamMemoryOperationId(record.sequence),
    pushState: journal.isPushed(record) ? ('pushed' as const) : ('pending' as const),
    sequence: record.sequence,
    share: lane.share,
    shareHealth: healthOf(lane, now).state,
  });

  const journalUnavailable = teamMemoryWriteFailure(
    'journal-unavailable',
    'The memory is committed on the server and will be pushed, but its receipt could not be journaled. Send the same write again to get its sequence.',
  );

  const receipt = (lane: Lane, call: WriteCall, expectedContentHash: string | undefined, result: CallToolResult) =>
    Effect.gen(function* () {
      const structured = structuredOf(result);
      const memoryUri = typeof structured.memoryUri === 'string' ? structured.memoryUri : undefined;
      if (result.isError === true) {
        if (call.committedWithoutRecord) return journalUnavailable;
        if (structured.failureCode !== 'memory-conflict') return withFailureCode(result, 'write-rejected');
        yield* options.metrics.memoryConflict;
        const last = memoryUri === undefined ? undefined : journal.lastWriteForUri(memoryUri);
        return {
          ...result,
          structuredContent: {...structured, share: lane.share, ...(last ? {sequence: last.sequence} : {})},
        } satisfies CallToolResult;
      }
      if (call.record === undefined && structured.unchanged === true && memoryUri !== undefined)
        yield* settleUnchanged(lane, call, memoryUri);
      const record = call.record;
      if (call.record !== undefined && call.update && expectedContentHash === undefined)
        yield* options.metrics.updateWithoutHash;
      if (record === undefined) return result;
      const fields = receiptFields(lane, record, yield* Clock.currentTimeMillis);
      return {
        ...result,
        content: [
          ...result.content,
          ...(call.recovered
            ? [{type: 'text' as const, text: 'Committed the stored content, which Git did not have yet.'}]
            : []),
          {
            type: 'text' as const,
            text: `Receipt: share ${fields.share}, sequence ${fields.sequence}, operationId ${fields.operationId}, push ${fields.pushState}.`,
          },
        ],
        structuredContent: {...structured, ...fields},
      } satisfies CallToolResult;
    }).pipe(
      Effect.orElseSucceed(() =>
        call.committedWithoutRecord
          ? journalUnavailable
          : teamMemoryWriteFailure(
              'journal-unavailable',
              'The memory is stored, but its receipt could not be journaled. Send the same write again to get its sequence.',
            ),
      ),
    );

  /** Runs one durable write in server mode for a share and turns its result into a receipt. */
  const writeDurable = <R>(
    share: string,
    expectedContentHash: string | undefined,
    run: (mode: SharedMemoryServerMode) => Effect.Effect<CallToolResult, never, R>,
  ): Effect.Effect<CallToolResult, never, R> =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined)
        return teamMemoryWriteFailure('share-not-allowed', `Share ${share} is not served by this writer.`);
      const health = healthOf(lane, yield* Clock.currentTimeMillis);
      if (health.state === 'stuck') return shareStuck(lane, health);
      const call: WriteCall = {committedWithoutRecord: false, recovered: false, update: false};
      const result = yield* run(modeFor(lane, call));
      return yield* receipt(lane, call, expectedContentHash, result);
    });

  /**
   * Journals a server handoff. It stays on the writer volume and is never committed to Git. A retry of the same
   * handoff content returns the sequence of the first write.
   */
  const journalHandoff = (result: CallToolResult) =>
    Effect.gen(function* () {
      if (result.isError === true) return withFailureCode(result, 'write-rejected');
      const structured = structuredOf(result);
      if (typeof structured.memoryUri !== 'string') return result;
      const digest = typeof structured.contentHash === 'string' ? structured.contentHash : undefined;
      const last = journal.lastWriteForUri(structured.memoryUri);
      const record =
        digest !== undefined && last?.kind === 'handoff' && last.digest === digest
          ? last
          : yield* journal.append({
              committed: false,
              kind: 'handoff',
              uri: structured.memoryUri,
              ...(digest === undefined ? {} : {digest}),
            });
      const operationId = teamMemoryOperationId(record.sequence);
      return {
        ...result,
        content: [
          ...result.content,
          {type: 'text' as const, text: `Receipt: handoff sequence ${record.sequence}, operationId ${operationId}.`},
        ],
        structuredContent: {...structured, operationId, pushState: 'local', sequence: record.sequence},
      } satisfies CallToolResult;
    }).pipe(
      Effect.orElseSucceed(() =>
        teamMemoryWriteFailure(
          'journal-unavailable',
          'The handoff was written, but its receipt could not be journaled. Send the same handoff again.',
        ),
      ),
    );

  /** Routes a durable write to one share; see `routeDurableWrite`. */
  const route = (input: Omit<DurableWriteRouteInput, 'allowed'> & {readonly allowedShares: readonly string[]}) =>
    Effect.gen(function* () {
      const allowed = yield* Effect.forEach(input.allowedShares, share =>
        Effect.map(
          lanes.get(share) === undefined
            ? Effect.succeed([] as readonly string[])
            : shareProjects(lanes.get(share)!.worktree),
          projects => ({projects, share}),
        ),
      );
      const routed = routeDurableWrite({...input, allowed});
      return routed._tag === 'routed'
        ? routed
        : {
            _tag: 'rejected' as const,
            result: teamMemoryWriteFailure(routed.failureCode, routed.message, {allowedShares: routed.allowedShares}),
          };
    }).pipe(Effect.provideContext(services));

  const statusText: Readonly<Record<TeamMemoryOperationState, string>> = {
    conflict:
      'A newer change to the same memory reached Git first. Git and the server now hold that version; the operator can recover yours from the share conflicts. Read the memory, merge, and write again with its contentHash.',
    pending: 'The write is durable on the server and waits for its push. Do not resubmit it.',
    pushed: 'The write is in Git.',
    settled:
      'The write is finished: a durable write is in Git, and a handoff is stored or replaced by a later handoff.',
    stored: 'The handoff is stored on the server volume. Handoffs are not pushed to Git.',
    stuck:
      'The write is durable on the server, but its share is stuck and does not push. Do not resubmit it; operators are alerted.',
  };

  /** The state of a server write operation, or `undefined` when the ID is not a server operation. */
  const writeStatus = (operationId: string) =>
    Effect.gen(function* () {
      const sequence = teamMemoryOperationSequence(operationId);
      if (sequence === undefined) return undefined;
      const operation = journal.operation(sequence);
      if (operation === undefined)
        return teamMemoryWriteFailure('unknown-operation', `No team memory write has operationId ${operationId}.`, {
          operationId,
        });
      if (operation._tag === 'settled')
        return {
          content: [{type: 'text' as const, text: `${operationId}: settled. ${statusText.settled}`}],
          structuredContent: {operationId, retrySafe: false, sequence, state: 'settled'},
        } satisfies CallToolResult;
      const record = operation.record;
      const lane = record.share === undefined ? undefined : lanes.get(record.share);
      const now = yield* Clock.currentTimeMillis;
      const state: TeamMemoryOperationState =
        record.kind === 'handoff'
          ? 'stored'
          : operation.conflict
            ? 'conflict'
            : operation.pushed
              ? 'pushed'
              : lane !== undefined && healthOf(lane, now).state === 'stuck'
                ? 'stuck'
                : 'pending';
      return {
        content: [{type: 'text' as const, text: `${operationId}: ${state}. ${statusText[state]}`}],
        structuredContent: {
          operationId,
          retrySafe: false,
          sequence: record.sequence,
          state,
          uri: record.uri,
          ...(record.share === undefined ? {} : {share: record.share}),
          ...(lane === undefined ? {} : {shareHealth: healthOf(lane, now).state}),
        },
      } satisfies CallToolResult;
    });

  const shareStatuses = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return EffectArray.map([...lanes.values()], (lane): TeamMemoryShareStatus => {
      const health = healthOf(lane, now);
      const oldest = lane.pending[0]?.at;
      return {
        share: lane.share,
        state: health.state,
        unpushedCommits: lane.pending.length,
        ...(health.reason === undefined ? {} : {reason: health.reason}),
        ...(oldest === undefined ? {} : {oldestUnpushedAgeSeconds: Math.max(0, Math.floor((now - oldest) / 1000))}),
        ...(lane.lastPush === undefined ? {} : {lastPushResult: lane.lastPush}),
      };
    });
  });

  /** Notices for recall results that name a `stuck` share. */
  const stuckShareNotices = (uris: readonly string[]) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const named = new Set(
        EffectArray.flatMap(uris, uri => {
          const match = /memories\/shared\/(?<share>[^/]+)\//u.exec(uri);
          return match?.groups?.share === undefined ? [] : [match.groups.share];
        }),
      );
      return EffectArray.flatMap([...named], share => {
        const lane = lanes.get(share);
        return lane !== undefined && healthOf(lane, now).state === 'stuck' ? [share] : [];
      });
    });

  /**
   * The operator retry of a share. It clears a permanent failure, reads the branch again, resets the backoff, ends
   * a backoff wait, and starts a push at once. An age or count `stuck` state clears by itself when the backlog
   * pushes. A failure has a bounded cause code.
   */
  const retryShare = (share: string) =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined) return undefined;
      lane.permanentFailure = undefined;
      lane.authRetried = false;
      lane.backoffMilliseconds = backoff.initialMilliseconds;
      yield* prepareLane(lane, false).pipe(
        Effect.mapError((error): TeamMemoryRetryFailureCause =>
          error === 'journal-unavailable' ? error : 'git-unavailable',
        ),
      );
      yield* Queue.offer(lane.retryNow, undefined);
      yield* wake(lane);
      return Option.getOrUndefined(EffectArray.findFirst(yield* shareStatuses, status => status.share === share));
    }).pipe(Effect.provideContext(services));

  /**
   * The share conflicts of one share with both versions, for the loopback admin route. The writer holds the
   * data-home lock for its lifetime, so `threadnote share conflicts` cannot run while it serves.
   */
  const shareConflicts = (share: string) =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined) return undefined;
      return yield* lane.lock(
        Effect.gen(function* () {
          const summaries = yield* listShareConflicts(options.runtime, {team: share});
          return yield* Effect.forEach(summaries, summary =>
            Effect.map(
              showShareConflict(options.runtime, summary.id, {team: share}),
              (detail): TeamMemoryShareConflict => ({
                id: detail.id,
                reason: detail.reason,
                relativePath: detail.relativePath,
                uri: detail.uri,
                ...(detail.localContent === undefined ? {} : {localContent: detail.localContent}),
                ...(detail.sharedContent === undefined ? {} : {sharedContent: detail.sharedContent}),
              }),
            ),
          );
        }),
      );
    }).pipe(Effect.provideContext(services));

  for (const lane of lanes.values()) {
    yield* prepareLane(lane, true).pipe(
      Effect.provideContext(services),
      Effect.catchCause(cause =>
        Effect.sync(() => {
          lane.permanentFailure = 'git-unavailable';
        }).pipe(
          Effect.andThen(Effect.logError(`Team memory share ${lane.share} is not a usable Git worktree.`, cause)),
        ),
      ),
    );
    yield* Effect.forkScoped(runLane(lane).pipe(Effect.provideContext(services)));
  }

  return {
    journal,
    journalHandoff,
    /**
     * The write lock of a share, for other share work such as the P4 refresh queue. It is the lock that durable
     * writes, the rebase and the push snapshot take; `undefined` when the writer does not serve the share.
     */
    lockFor: (share: string): ShareWriteLock | undefined => lanes.get(share)?.lock,
    retryShare,
    route,
    shareConflicts,
    shareGauges: Effect.map(shareStatuses, statuses =>
      EffectArray.map(statuses, (status): TeamMemoryShareGauge => ({
        share: status.share,
        state: status.state,
        unpushedCommits: status.unpushedCommits,
      })),
    ),
    shareStatuses,
    stuckShareNotices,
    writeDurable,
    writeStatus,
  };
});

export type TeamMemoryWriter = Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>;

/** Requirements of `makeTeamMemoryWriter` besides its scope. */
export type TeamMemoryWriterServices = Exclude<Effect.Services<ReturnType<typeof makeTeamMemoryWriter>>, Scope.Scope>;
