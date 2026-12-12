import {Cause, Clock, Effect, Fiber, Queue, type Scope} from 'effect';

/**
 * A notification waits this long for others of its share before the refresh starts, so a burst of publish
 * notifications or webhooks causes one fetch.
 */
export const DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS = 1000;

/**
 * The shortest time between two refreshes of one share that an unauthenticated signal starts. A flood of publish
 * notifications then causes at most one fetch per share in this time. An urgent request, such as an operator retry,
 * does not wait for it.
 */
export const MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS = 30_000;

/** The reconcile check: without any signal, each share compares its remote head this often. */
export const DEFAULT_RECONCILE_INTERVAL_MILLISECONDS = 10 * 60 * 1000;

interface ShareEntry {
  readonly signal: Queue.Queue<void>;
  readonly urgent: Queue.Queue<void>;
  readonly fiber: Fiber.Fiber<void>;
}

/**
 * The share refresh queue of the writer. Each share has its own fiber and a signal queue of size one, so a slow
 * share never delays another, and a share keeps one running refresh and at most one pending refresh. A signal
 * waits for the debounce window and then drops the signals that came during the window, so a burst causes one
 * refresh. Signals during a refresh leave one pending refresh, which runs after it, but not sooner than the minimum
 * signal interval after the last refresh started, unless a request is urgent. Without a signal for the reconcile
 * interval, the fiber checks the remote head (`remoteChanged`) and refreshes only when it changed. The fibers live in
 * the scope of the caller.
 *
 * `debounceMilliseconds` is a seam for the writer Git integration test, which needs a refresh that never starts.
 */
export const makeShareRefreshQueue = Effect.fnUntraced(function* (
  refresh: (share: string) => Effect.Effect<unknown, unknown>,
  remoteChanged: (share: string) => Effect.Effect<boolean, unknown>,
  debounceMilliseconds: number = DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS,
) {
  const scope: Scope.Scope = yield* Effect.scope;
  const shares = new Map<string, ShareEntry>();

  const logged = (share: string, what: string) =>
    Effect.catchCause((cause: Cause.Cause<unknown>) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.as(Effect.logError(`Team memory share ${share}: the ${what} failed.`, cause), false),
    );

  const runShare = (share: string, signal: Queue.Queue<void>, urgent: Queue.Queue<void>) =>
    Effect.gen(function* () {
      let lastStart: number | undefined;
      for (;;) {
        const signalled = yield* Queue.take(signal).pipe(
          Effect.as(true),
          Effect.timeoutOrElse({
            duration: DEFAULT_RECONCILE_INTERVAL_MILLISECONDS,
            orElse: () => Effect.succeed(false),
          }),
        );
        if (!signalled && !(yield* remoteChanged(share).pipe(logged(share, 'reconcile check')))) continue;
        const wait =
          lastStart === undefined
            ? 0
            : lastStart + MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS - (yield* Clock.currentTimeMillis);
        // An urgent request ends the wait at once.
        if (wait > 0) yield* Queue.take(urgent).pipe(Effect.timeoutOrElse({duration: wait, orElse: () => Effect.void}));
        if (debounceMilliseconds > 0) yield* Effect.sleep(debounceMilliseconds);
        // The signals of the window are covered by this refresh; later ones wait as the one pending refresh.
        yield* Queue.clear(signal);
        yield* Queue.clear(urgent);
        lastStart = yield* Clock.currentTimeMillis;
        // A removal never cuts a refresh short, so no rebase stops halfway.
        yield* Effect.uninterruptible(refresh(share).pipe(logged(share, 'refresh')));
      }
    });

  /** Starts the fiber of a share once; a share that the queue has already is left as it is. */
  const add = (share: string) =>
    Effect.gen(function* () {
      if (shares.has(share)) return;
      const signal = yield* Queue.sliding<void>(1);
      const urgent = yield* Queue.sliding<void>(1);
      const fiber = yield* Effect.forkIn(runShare(share, signal, urgent), scope);
      shares.set(share, {fiber, signal, urgent});
    });

  /**
   * Stops the refreshes of a share that left the config: signals are refused at once, and its fiber is interrupted
   * without a wait. A refresh in flight finishes first.
   */
  const remove = (share: string) =>
    Effect.suspend(() => {
      const entry = shares.get(share);
      shares.delete(share);
      return entry === undefined ? Effect.void : Effect.asVoid(Effect.forkIn(Fiber.interrupt(entry.fiber), scope));
    });

  /** Keeps only the shares in `ids`: every other share is removed. */
  const retain = (ids: ReadonlySet<string>) =>
    Effect.forEach([...shares.keys()], share => (ids.has(share) ? Effect.void : remove(share)), {discard: true});

  /**
   * Signals that a share changed. An urgent request skips the minimum signal interval. Returns false when the queue
   * does not serve the share.
   */
  const request = (share: string, options: {readonly urgent?: boolean} = {}) =>
    Effect.suspend(() => {
      const entry = shares.get(share);
      if (entry === undefined) return Effect.succeed(false);
      return Effect.gen(function* () {
        if (options.urgent === true) yield* Queue.offer(entry.urgent, undefined);
        yield* Queue.offer(entry.signal, undefined);
        return true;
      });
    });

  return {add, remove, request, retain};
});

export type ShareRefreshQueue = Effect.Success<ReturnType<typeof makeShareRefreshQueue>>;
