import {Effect, Fiber} from 'effect';

/** The worker wake bounds its own lock waits and spawn; this cap only stops a stuck wake from holding exit. */
const DETACHED_WAKE_EXIT_WAIT = '5 seconds';

// Process-scoped: the CLI runtime exits at once on a non-zero exit code, which kills detached fibers.
const pendingWakes = new Set<Fiber.Fiber<unknown, unknown>>();

/** Run a maintenance wake outside the caller's budget, but keep it visible to the process exit. */
export const forkDetachedRecallWake = (wake: Effect.Effect<void>) =>
  Effect.forkDetach(wake).pipe(
    Effect.tap(fiber =>
      Effect.sync(() => {
        pendingWakes.add(fiber);
        fiber.addObserver(() => pendingWakes.delete(fiber));
      }),
    ),
    Effect.asVoid,
    Effect.uninterruptible,
  );

/** Await accepted wakes before a short-lived process exits, also after a failed command. */
export const awaitDetachedRecallWakes = Effect.suspend(() =>
  pendingWakes.size === 0
    ? Effect.void
    : Fiber.awaitAll([...pendingWakes]).pipe(Effect.timeout(DETACHED_WAKE_EXIT_WAIT), Effect.ignore),
);
