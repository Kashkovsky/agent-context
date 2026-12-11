import {Array as EffectArray, Cause, Clock, Effect, Queue, Semaphore} from 'effect';
import type {TeamMemoryPushResult} from './metrics.js';
import {classifyPushFailure, type Lane, type LaneDependencies, parseGitSha} from './lane.js';
import {type LaneReconciler, wakeLane} from './reconcile.js';

export {classifyPushFailure, type PushFailureClass} from './lane.js';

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

const MAX_REBASES_IN_A_ROW = 3;

export interface PushLaneOptions {
  readonly backoff: PushBackoff;
  readonly batchWindowMilliseconds: number;
  readonly backoffSleep?: PushBackoffSleep;
}

/**
 * The push lane of each share: one fiber that waits for the batch window, pushes everything committed so far, and
 * retries by failure class. A non-fast-forward integrates the remote (`integrateRemote`); the rebased HEAD is pushed
 * at once, and the native store follows Git after that push, before any backoff wait. Writes stay refused until the
 * store followed Git, so the push does not wait for the store.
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
          // A HEAD in the middle of a rebase that could not be aborted is never pushed.
          const sha =
            lane.permanentFailure === 'rebase-stuck'
              ? undefined
              : parseGitSha(yield* git.run(lane.worktree, ['rev-parse', 'HEAD']));
          return {covered: new Set(lane.pending), sha, through: journal.lastSequence(lane.share)};
        }),
      );
      if (target.sha === undefined) return 'transient' as const;
      const pushed = yield* Semaphore.withPermits(
        lane.network,
        1,
      )(git.run(lane.worktree, ['push', 'origin', `${target.sha}:refs/heads/${branch}`]));
      if (pushed.exitCode !== 0) return classifyPushFailure(`${pushed.stderr}\n${pushed.stdout}`);
      // A lost local version that is not recorded yet must not become `pushed`; the store sync records it first.
      if (lane.storeSync?.capture === undefined) yield* markPushedLogged(lane, target.through);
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
   * Pushes until the backlog is empty and the store follows Git, or a permanent failure stops the share. With an
   * empty backlog, every write journaled so far is in Git, so a write journaled while the last push ran is marked
   * `pushed` too.
   */
  const drain = (lane: Lane) =>
    Effect.gen(function* () {
      let rebases = 0;
      // After a rebase, the rebased HEAD is pushed before the store follows Git.
      let pushFirst = false;
      while ((lane.pending.length > 0 || lane.storeSync !== undefined) && lane.permanentFailure === undefined) {
        if (lane.storeSync !== undefined && !pushFirst) {
          if (!(yield* reconciler.storeFollowsGit(lane))) yield* waitAfterFailure(lane);
          continue;
        }
        pushFirst = false;
        if (lane.pending.length === 0) continue;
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
          const integrated = yield* reconciler
            .integrateRemote(lane, branch)
            .pipe(Effect.orElseSucceed(() => 'transient' as const));
          if (integrated === 'ok' || integrated === 'unchanged') {
            pushFirst = true;
            continue;
          }
          // The fetch failure decides the retry, like a push failure.
          outcome = integrated;
        }
        if (outcome === 'permanent') {
          lane.permanentFailure ??= 'permanent-error';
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
        // A backoff never keeps the store behind Git, which would refuse writes for the whole wait.
        yield* reconciler.storeFollowsGit(lane);
        yield* waitAfterFailure(lane);
      }
      if (lane.pending.length === 0 && lane.permanentFailure === undefined && lane.storeSync === undefined) {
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
