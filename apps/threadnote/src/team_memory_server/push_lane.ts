import {Array as EffectArray, Cause, Clock, Effect, Queue} from 'effect';
import type {TeamMemoryPushResult} from './metrics.js';
import {type Lane, type LaneDependencies, lines, parseGitCount, parseGitSha} from './lane.js';
import {type LaneReconciler, wakeLane} from './reconcile.js';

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

/** The wait of one push backoff. Tests replace it to control the wait; production sleeps. */
export type PushBackoffSleep = (share: string, milliseconds: number) => Effect.Effect<void>;

const defaultBackoffSleep: PushBackoffSleep = (_share, milliseconds) => Effect.sleep(milliseconds);

const MAX_REBASE_STEPS = 1000;
const MAX_REBASES_IN_A_ROW = 3;

export interface PushLaneOptions {
  readonly backoff: PushBackoff;
  readonly batchWindowMilliseconds: number;
  readonly backoffSleep?: PushBackoffSleep;
}

/**
 * The push lane of each share: one fiber that waits for the batch window, pushes everything committed so far, and
 * retries by failure class. A non-fast-forward fetches outside the share lock and rebases inside it; after every
 * successful rebase the native store follows Git.
 */
export function makePushLane(dependencies: LaneDependencies, reconciler: LaneReconciler, options: PushLaneOptions) {
  const {git, journal, metrics} = dependencies;
  const {backoff} = options;
  const backoffSleep = options.backoffSleep ?? defaultBackoffSleep;

  /** Waits for the batch window, or less when the operator retries the share. */
  const retryOrWait = (lane: Lane, milliseconds: number) =>
    Queue.take(lane.retryNow).pipe(Effect.timeoutOrElse({duration: milliseconds, orElse: () => Effect.void}));

  /**
   * The backoff wait after a failed push, or less when the operator retries the share. An operator retry that came
   * while no wait ran is dropped first: the retry already reset the backoff and woke the share, so it cannot end
   * this later backoff early.
   */
  const backoffWait = (lane: Lane) =>
    Effect.gen(function* () {
      yield* Queue.clear(lane.retryNow);
      lane.retryAt = (yield* Clock.currentTimeMillis) + lane.backoffMilliseconds;
      yield* Effect.raceFirst(Queue.take(lane.retryNow), backoffSleep(lane.share, lane.backoffMilliseconds)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            lane.retryAt = undefined;
          }),
        ),
      );
    });

  /**
   * Fetches, then rebases the unpushed commits on the remote branch. The fetch runs outside the share lock, so
   * writes to the share go on while it waits on the network; only the local rebase, its ref update and the conflict
   * records hold the lock. A file that conflicts keeps the remote version: its loss is recorded before the lock is
   * released. After the lock, the store follows Git for every memory file that the rebase changed. A failed fetch
   * returns its failure class; Git output that does not parse is transient and keeps the backlog.
   */
  const rebase = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      const upstream = `origin/${branch}`;
      const fetched = yield* git.run(lane.worktree, ['fetch', 'origin', branch]);
      if (fetched.exitCode !== 0) {
        const failure = classifyPushFailure(`${fetched.stderr}\n${fetched.stdout}`);
        return failure === 'rejected' ? ('transient' as const) : failure;
      }
      const rebased = yield* lane.lock(
        Effect.gen(function* () {
          const localHead = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          if (localHead === undefined) return {outcome: 'transient' as const, refresh: []};
          const base = parseGitSha(yield* git.run(lane.worktree, ['merge-base', 'HEAD', upstream]));
          let result = yield* git.run(lane.worktree, ['rebase', upstream]);
          const conflicted = new Set<string>();
          for (let step = 0; result.exitCode !== 0 && step < MAX_REBASE_STEPS; step += 1) {
            const unmerged = yield* git.run(lane.worktree, ['diff', '--name-only', '--diff-filter=U']);
            const files = unmerged.exitCode === 0 ? lines(unmerged.stdout) : [];
            if (files.length === 0) break;
            for (const file of files) conflicted.add(file);
            // During a rebase, "ours" is the branch being rebased onto: the remote version.
            yield* git.run(lane.worktree, ['checkout', '--ours', '--', ...files]);
            yield* git.run(lane.worktree, ['add', '--', ...files]);
            const staged = yield* git.run(lane.worktree, ['diff', '--cached', '--quiet', 'HEAD']);
            result = yield* git.run(
              lane.worktree,
              staged.exitCode === 0 ? ['rebase', '--skip'] : ['-c', 'core.editor=true', 'rebase', '--continue'],
            );
          }
          if (result.exitCode !== 0) {
            yield* git.run(lane.worktree, ['rebase', '--abort']);
            return {outcome: 'transient' as const, refresh: []};
          }
          const newHead = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          // Before the backlog shrinks: if the conflict records fail, the request stays, and no write is marked
          // `pushed` until a later reconcile records them.
          if (conflicted.size > 0)
            reconciler.requestReconcile(lane, {
              conflicted: [...conflicted],
              localHead,
              ...(base === undefined ? {} : {base}),
            });
          const ahead = parseGitCount(yield* git.run(lane.worktree, ['rev-list', '--count', `${upstream}..HEAD`]));
          // An unknown count keeps the whole backlog; the next push settles it.
          if (ahead !== undefined) lane.pending = lane.pending.slice(Math.max(0, lane.pending.length - ahead));
          const refresh = lane.reconcile === undefined ? [] : yield* reconciler.reconcileInLock(lane, lane.reconcile);
          lane.reconcile = undefined;
          return {
            from: localHead,
            outcome: ahead === undefined || newHead === undefined ? ('transient' as const) : ('ok' as const),
            refresh,
            to: newHead,
          };
        }),
      );
      if ('from' in rebased) yield* reconciler.storeFollowsGit(lane, rebased.from, rebased.to, rebased.refresh);
      return rebased.outcome;
    });

  /** The push reached Git; a journal failure here only delays `pushed` until the next push marks it. */
  const markPushedLogged = (lane: Lane, through: number) =>
    journal
      .markPushed(lane.share, through)
      .pipe(
        Effect.catchCause(cause =>
          Effect.logError(`Team memory share ${lane.share}: pushed mark not journaled.`, cause),
        ),
      );

  /** One push of everything committed so far. A HEAD that does not parse is never pushed. */
  const pushOnce = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      const target = yield* lane.lock(
        Effect.gen(function* () {
          const sha = parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          return {covered: new Set(lane.pending), sha, through: journal.lastSequence(lane.share)};
        }),
      );
      if (target.sha === undefined) return 'transient' as const;
      const pushed = yield* git.run(lane.worktree, ['push', 'origin', `${target.sha}:refs/heads/${branch}`]);
      if (pushed.exitCode !== 0) return classifyPushFailure(`${pushed.stderr}\n${pushed.stdout}`);
      // Before the share reads healthy: a conflict that is not recorded yet must not become `pushed`; the reconcile
      // records it first.
      if (lane.reconcile === undefined) yield* markPushedLogged(lane, target.through);
      // By identity: an operator retry or a rebase may change the backlog while the push runs.
      lane.pending = EffectArray.filter(lane.pending, commit => !target.covered.has(commit));
      lane.retrying = false;
      lane.recovering = false;
      lane.authRetried = false;
      lane.backoffMilliseconds = backoff.initialMilliseconds;
      return 'ok' as const;
    }).pipe(
      // A Git runner that cannot even start is a transient failure, not a lost pipeline.
      Effect.orElseSucceed(() => 'transient' as const),
    );

  const waitAfterFailure = (lane: Lane) =>
    Effect.gen(function* () {
      lane.retrying = true;
      yield* backoffWait(lane);
      lane.backoffMilliseconds = Math.min(lane.backoffMilliseconds * 2, backoff.maxMilliseconds);
    });

  /**
   * Reconciles and pushes until the backlog is empty or a permanent failure stops the share. With an empty backlog,
   * every write journaled so far is in Git, so a write journaled while the last push ran is marked `pushed` too.
   */
  const drain = (lane: Lane) =>
    Effect.gen(function* () {
      let rebases = 0;
      while ((lane.pending.length > 0 || lane.reconcile !== undefined) && lane.permanentFailure === undefined) {
        if (lane.reconcile !== undefined) {
          const reconciled = yield* reconciler.reconcileLane(lane).pipe(
            Effect.as(true),
            Effect.catchCauseIf(
              cause => !Cause.hasInterrupts(cause),
              cause => Effect.as(Effect.logError(`Team memory share ${lane.share}: reconcile failed.`, cause), false),
            ),
          );
          if (!reconciled) {
            yield* waitAfterFailure(lane);
            continue;
          }
          if (lane.pending.length === 0) break;
        }
        const branch = lane.branch;
        if (branch === undefined) return;
        let outcome: TeamMemoryPushResult = yield* pushOnce(lane, branch);
        yield* metrics.sharePush(lane.share, outcome);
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
        if (outcome === 'auth') yield* metrics.shareTokenFailure(lane.share);
        else lane.authRetried = false;
        yield* waitAfterFailure(lane);
      }
      if (lane.pending.length === 0 && lane.permanentFailure === undefined && lane.reconcile === undefined) {
        yield* markPushedLogged(lane, journal.lastSequence(lane.share));
        lane.retrying = false;
        lane.recovering = false;
      }
    });

  const runLane = (lane: Lane) =>
    Effect.forever(
      Effect.gen(function* () {
        yield* Queue.take(lane.wake);
        // The operator retry ends the batch window too.
        if (options.batchWindowMilliseconds > 0) yield* retryOrWait(lane, options.batchWindowMilliseconds);
        yield* drain(lane).pipe(
          Effect.catchCauseIf(
            cause => !Cause.hasInterrupts(cause),
            cause =>
              Effect.gen(function* () {
                yield* Effect.logError(`Team memory share ${lane.share} push pipeline failed.`, cause);
                lane.retrying = true;
                yield* backoffWait(lane);
                yield* wakeLane(lane);
              }),
          ),
        );
      }),
    );

  return {runLane};
}
