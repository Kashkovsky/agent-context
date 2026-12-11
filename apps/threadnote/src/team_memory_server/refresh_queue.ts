import {Cause, Effect, Queue, type Scope} from 'effect';

/**
 * A notification waits this long for others of its share before the refresh starts, so a burst of publish
 * notifications or webhooks causes one fetch.
 */
export const DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS = 1000;

/** The reconcile check: without any signal, each share compares its remote head this often. */
export const DEFAULT_RECONCILE_INTERVAL_MILLISECONDS = 10 * 60 * 1000;

export interface ShareRefreshQueueOptions {
  readonly debounceMilliseconds?: number;
  readonly reconcileIntervalMilliseconds?: number;
}

/** What the refresh queue runs for a share; the writer provides it. */
export interface ShareRefreshTarget {
  /** Fetches the share outside its lock, then integrates the remote and makes the store follow Git. */
  readonly refresh: (share: string) => Effect.Effect<unknown, unknown>;
  /** The reconcile check: true when the remote head changed since the last fetch. */
  readonly remoteChanged: (share: string) => Effect.Effect<boolean, unknown>;
}

/**
 * The share refresh queue of the writer. Each share has its own fiber and a signal queue of size one, so a slow
 * share never delays another, and a share keeps one running refresh and at most one pending refresh. A signal
 * waits for the debounce window and then drops the signals that came during the window, so a burst causes one
 * refresh. Signals during a refresh leave one pending refresh, which runs after it. Without a signal for the
 * reconcile interval, the fiber checks the remote head and refreshes only when it changed. The fibers live in the
 * scope of the caller.
 */
export const makeShareRefreshQueue = Effect.fnUntraced(function* (
  target: ShareRefreshTarget,
  options: ShareRefreshQueueOptions = {},
) {
  const scope: Scope.Scope = yield* Effect.scope;
  const debounce = options.debounceMilliseconds ?? DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS;
  const interval = options.reconcileIntervalMilliseconds ?? DEFAULT_RECONCILE_INTERVAL_MILLISECONDS;
  const signals = new Map<string, Queue.Queue<void>>();

  const logged = (share: string, what: string) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.as(Effect.logError(`Team memory share ${share}: the ${what} failed.`, cause), false),
    );

  const runShare = (share: string, queue: Queue.Queue<void>) =>
    Effect.forever(
      Effect.gen(function* () {
        const signalled = yield* Queue.take(queue).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({duration: interval, orElse: () => Effect.succeed(false)}),
        );
        if (!signalled && !(yield* target.remoteChanged(share).pipe(logged(share, 'reconcile check')))) return;
        if (debounce > 0) yield* Effect.sleep(debounce);
        // The signals of the window are covered by this refresh; later ones wait as the one pending refresh.
        yield* Queue.clear(queue);
        yield* target.refresh(share).pipe(logged(share, 'refresh'));
      }),
    );

  /** Starts the fiber of a share once; a share that the queue has already is left as it is. */
  const add = (share: string) =>
    Effect.gen(function* () {
      if (signals.has(share)) return;
      const queue = yield* Queue.sliding<void>(1);
      signals.set(share, queue);
      yield* Effect.forkIn(runShare(share, queue), scope);
    });

  /** Signals that a share changed. Returns false when the queue does not serve the share. */
  const request = (share: string) =>
    Effect.suspend(() => {
      const queue = signals.get(share);
      return queue === undefined ? Effect.succeed(false) : Effect.as(Queue.offer(queue, undefined), true);
    });

  return {add, has: (share: string) => signals.has(share), request};
});

export type ShareRefreshQueue = Effect.Success<ReturnType<typeof makeShareRefreshQueue>>;
