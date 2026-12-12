import {describe, expect, it as effectIt} from '@effect/vitest';
import {Effect, Exit, Logger, Ref} from 'effect';
import {retryPublisherCycleOnCollision} from '@threadnote/graph/sharing/control/server';
import {
  GRAPH_PUBLISHER_PREDECESSOR_CHANGED_MESSAGE,
  GRAPH_PUBLISHER_READY_CHANGED_MESSAGE,
  GraphPublisherConcurrentChangeError,
  graphSharingFailure,
} from '@threadnote/graph/sharing/errors';

const collision = (message: string) => GraphPublisherConcurrentChangeError.make({message});

const runCycles = (
  failures: ReadonlyArray<GraphPublisherConcurrentChangeError | ReturnType<typeof graphSharingFailure>>,
) =>
  Effect.gen(function* () {
    const logs: string[] = [];
    const logger = Logger.make<unknown, void>(options => {
      logs.push(`${options.logLevel}: ${String(options.message)}`);
    });
    const calls = yield* Ref.make(0);
    const cycle = Ref.getAndUpdate(calls, count => count + 1).pipe(
      Effect.flatMap(count => {
        const failure = failures[count];
        return failure === undefined ? Effect.succeed('published') : Effect.fail(failure);
      }),
    );
    const exit = yield* retryPublisherCycleOnCollision(cycle).pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      Effect.exit,
    );
    return {calls: yield* Ref.get(calls), exit, logs};
  });

describe('publisher cycle collision retry', () => {
  effectIt.effect('logs a guard failure at warn and retries the cycle once', () =>
    Effect.gen(function* () {
      const recovered = yield* runCycles([collision(GRAPH_PUBLISHER_READY_CHANGED_MESSAGE)]);
      expect(recovered.calls).toBe(2);
      expect(recovered.exit).toStrictEqual(Exit.succeed('published'));
      expect(recovered.logs).toStrictEqual([
        `Warn: Publisher cycle attempt 1 of 2 collided with another graph writer: ${GRAPH_PUBLISHER_READY_CHANGED_MESSAGE}`,
      ]);

      const repeated = yield* runCycles([
        collision(GRAPH_PUBLISHER_PREDECESSOR_CHANGED_MESSAGE),
        collision(GRAPH_PUBLISHER_READY_CHANGED_MESSAGE),
      ]);
      expect(repeated.calls).toBe(2);
      expect(Exit.isFailure(repeated.exit)).toBe(true);
      expect(repeated.logs).toStrictEqual([
        `Warn: Publisher cycle attempt 1 of 2 collided with another graph writer: ${GRAPH_PUBLISHER_PREDECESSOR_CHANGED_MESSAGE}`,
        `Warn: Publisher cycle attempt 2 of 2 collided with another graph writer: ${GRAPH_PUBLISHER_READY_CHANGED_MESSAGE}`,
      ]);

      // A plain sharing failure with a guard message is not a collision: matching uses the tag only.
      const other = yield* runCycles([graphSharingFailure(GRAPH_PUBLISHER_READY_CHANGED_MESSAGE)]);
      expect(other.calls).toBe(1);
      expect(Exit.isFailure(other.exit)).toBe(true);
      expect(other.logs).toHaveLength(0);
    }),
  );
});
