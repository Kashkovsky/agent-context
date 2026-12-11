import {it as effectIt} from '@effect/vitest';
import {Effect, Fiber, Ref} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {
  CODE_GRAPH_SESSION_ADMISSION_OPERATION,
  CODE_GRAPH_SESSION_ADMISSION_POLL_MILLISECONDS,
  withCodeGraphSessionAdmissionWait,
} from '../../src/indexer/session_admission.js';
import {codeGraphStoreBusyFailure} from '../../src/store/failure.js';
import {CodeGraphStoreBusyError, CodeGraphStoreError} from '../../src/types.js';

const busyAdmission = () => codeGraphStoreBusyFailure(CODE_GRAPH_SESSION_ADMISSION_OPERATION);

/** A session open that is busy for the first `busyAttempts` attempts, then succeeds. */
const sessionOpen = (attempts: Ref.Ref<number>, busyAttempts: number) =>
  Ref.updateAndGet(attempts, count => count + 1).pipe(
    Effect.flatMap(count => (count <= busyAttempts ? Effect.fail(busyAdmission()) : Effect.succeed('snapshot'))),
  );

describe('code graph writer session admission', () => {
  effectIt.effect('waits for the owning writer and then opens the session', () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const waits = yield* Ref.make(0);
      const fiber = yield* withCodeGraphSessionAdmissionWait(sessionOpen(attempts, 3), {
        onWaiting: () => Ref.update(waits, count => count + 1),
        describeHolder: () => Effect.succeed('process 42 (build phase indexing)'),
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(3 * CODE_GRAPH_SESSION_ADMISSION_POLL_MILLISECONDS);
      expect(yield* Fiber.join(fiber)).toBe('snapshot');
      expect(yield* Ref.get(attempts)).toBe(4);
      expect(yield* Ref.get(waits)).toBe(1);
    }),
  );

  effectIt.effect('reports a retryable busy result that names the holder when the bound expires', () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const fiber = yield* withCodeGraphSessionAdmissionWait(sessionOpen(attempts, Number.POSITIVE_INFINITY), {
        onWaiting: () => Effect.void,
        describeHolder: () => Effect.succeed('process 42 (build phase indexing)'),
        waitMilliseconds: 5 * CODE_GRAPH_SESSION_ADMISSION_POLL_MILLISECONDS,
      }).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(10 * CODE_GRAPH_SESSION_ADMISSION_POLL_MILLISECONDS);
      const error = yield* Fiber.join(fiber);
      expect(error).toBeInstanceOf(CodeGraphStoreBusyError);
      expect(error).toMatchObject({code: 'busy', retryable: true, operation: CODE_GRAPH_SESSION_ADMISSION_OPERATION});
      expect(error.message).toContain('process 42 (build phase indexing)');
    }),
  );

  effectIt.effect('does not retry other failures', () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const other = CodeGraphStoreError.of('disk full', {code: 'no-space', operation: 'write code graph'});
      const error = yield* withCodeGraphSessionAdmissionWait(
        Ref.update(attempts, count => count + 1).pipe(Effect.andThen(Effect.fail(other))),
        {onWaiting: () => Effect.void, describeHolder: () => Effect.void},
      ).pipe(Effect.flip);
      expect(error).toBe(other);
      expect(yield* Ref.get(attempts)).toBe(1);
      const busyElsewhere = codeGraphStoreBusyFailure('write code graph');
      expect(
        yield* withCodeGraphSessionAdmissionWait(Effect.fail(busyElsewhere), {
          onWaiting: () => Effect.void,
          describeHolder: () => Effect.void,
        }).pipe(Effect.flip),
      ).toBe(busyElsewhere);
    }),
  );
});
