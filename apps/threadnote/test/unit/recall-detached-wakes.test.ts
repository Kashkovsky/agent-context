import {it as effectIt} from '@effect/vitest';
import {Deferred, Effect, Fiber, Ref} from 'effect';
import {expect} from 'vitest';
import {awaitDetachedRecallWakes, forkDetachedRecallWake} from '../../src/recall/detached_wakes.js';

effectIt.effect('process exit waits for a detached maintenance wake that is still launching', () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const launched = yield* Ref.make(false);
    // The read that accepted the demand returns, and its caller then fails, before the wake finishes.
    yield* Effect.scoped(forkDetachedRecallWake(Deferred.await(release).pipe(Effect.andThen(Ref.set(launched, true)))));
    const exit = yield* Effect.forkChild(awaitDetachedRecallWakes);
    yield* Effect.yieldNow;
    expect(exit.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(exit);
    expect(yield* Ref.get(launched)).toBe(true);
    // A completed wake leaves nothing for a later exit to wait on.
    yield* awaitDetachedRecallWakes;
  }),
);
