import {it as effectIt} from '@effect/vitest';
import {Cause, Deferred, Effect, Exit, Fiber, Result, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import fc from 'fast-check';
import {describe, expect} from 'vitest';
import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import {
  hasReadCleanupUnconfirmed,
  makeReadDeadline,
  readDeadlineRemaining,
  ReadDeadlineExceeded,
  withinReadDeadline,
} from '../src/read_deadline.js';

describe('request read deadlines', () => {
  fcEffectProp(
    effectIt,
    'remaining time follows one elapsed deadline without resetting across passes',
    [
      fc.integer({min: 1, max: 5000}),
      fc.array(fc.integer({min: 0, max: 1500}), {minLength: 1, maxLength: 8}),
      fc.integer({min: 0, max: 1100}),
    ],
    ([budget, advances, reserve]) =>
      Effect.gen(function* () {
        const deadline = yield* makeReadDeadline(budget);
        let elapsed = 0;
        let previous = budget;
        for (const advance of advances) {
          yield* TestClock.adjust(advance);
          elapsed += advance;
          const remaining = yield* readDeadlineRemaining(deadline);
          expect(remaining).toBe(Math.max(0, budget - elapsed));
          expect(remaining).toBeLessThanOrEqual(previous);
          expect(yield* readDeadlineRemaining(deadline, reserve)).toBe(Math.max(0, budget - elapsed - reserve));
          previous = remaining;
        }
      }),
    {fastCheck: {numRuns: 24}},
  );

  effectIt.effect('does not admit another pass after expiration', () =>
    Effect.gen(function* () {
      const deadline = yield* makeReadDeadline(2000);
      yield* TestClock.adjust(2000);
      let admitted = false;
      const result = yield* withinReadDeadline(
        deadline,
        Effect.sync(() => {
          admitted = true;
        }),
      ).pipe(Effect.result);
      expect(admitted).toBe(false);
      expect(Result.isFailure(result) && Schema.is(ReadDeadlineExceeded)(result.failure)).toBe(true);
    }),
  );

  effectIt.effect('keeps an unconfirmed cleanup when the caller interrupts the lane', () =>
    Effect.gen(function* () {
      const deadline = yield* makeReadDeadline(2000);
      const started = yield* Deferred.make<void>();
      const lane = Effect.uninterruptibleMask(restore =>
        Effect.gen(function* () {
          const work = yield* restore(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))).pipe(
            Effect.exit,
          );
          // The owned-resource finalizer could not confirm cleanup after the interruption.
          return yield* Effect.failCause(
            Exit.isFailure(work)
              ? Cause.combine(work.cause, Cause.fail({reason: 'cleanup-unconfirmed' as const}))
              : Cause.fail({reason: 'cleanup-unconfirmed' as const}),
          );
        }),
      );
      const fiber = yield* withinReadDeadline(deadline, lane).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
      expect(Exit.isFailure(exit) && hasReadCleanupUnconfirmed(exit.cause)).toBe(true);
    }),
  );

  effectIt.effect('interrupts concurrent lanes at one deadline instead of summing their durations', () =>
    Effect.gen(function* () {
      const deadline = yield* makeReadDeadline(2000);
      const slow = yield* withinReadDeadline(deadline, Effect.sleep(3000)).pipe(Effect.result, Effect.forkScoped);
      const fast = yield* withinReadDeadline(deadline, Effect.sleep(1500).pipe(Effect.as('complete'))).pipe(
        Effect.forkScoped,
      );
      yield* TestClock.adjust(1500);
      expect(yield* Fiber.join(fast)).toBe('complete');
      expect(yield* readDeadlineRemaining(deadline)).toBe(500);
      yield* TestClock.adjust(500);
      const result = yield* Fiber.join(slow);
      expect(Result.isFailure(result) && Schema.is(ReadDeadlineExceeded)(result.failure)).toBe(true);
    }),
  );
});
