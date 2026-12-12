import {describe, expect, it as effectIt} from '@effect/vitest';
import {Effect, Exit, Logger, Ref} from 'effect';
import {retryPublisherCycleOnCollision} from '@threadnote/graph/sharing/control/server';
import {
  GRAPH_PUBLISHER_PREDECESSOR_CHANGED_MESSAGE,
  GRAPH_PUBLISHER_READY_CHANGED_MESSAGE,
  graphSharingFailure,
} from '@threadnote/graph/sharing/errors';

const runCycles = (failures: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const logs: string[] = [];
    const logger = Logger.make<unknown, void>(options => {
      logs.push(String(options.message));
    });
    const calls = yield* Ref.make(0);
    const cycle = Ref.getAndUpdate(calls, count => count + 1).pipe(
      Effect.flatMap(count => {
        const message = failures[count];
        return message === undefined ? Effect.succeed('published') : Effect.fail(graphSharingFailure(message));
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
      const recovered = yield* runCycles([GRAPH_PUBLISHER_READY_CHANGED_MESSAGE]);
      expect(recovered.calls).toBe(2);
      expect(recovered.exit).toStrictEqual(Exit.succeed('published'));
      expect(recovered.logs).toHaveLength(1);

      const repeated = yield* runCycles([
        GRAPH_PUBLISHER_PREDECESSOR_CHANGED_MESSAGE,
        GRAPH_PUBLISHER_READY_CHANGED_MESSAGE,
      ]);
      expect(repeated.calls).toBe(2);
      expect(Exit.isFailure(repeated.exit)).toBe(true);
      expect(repeated.logs).toHaveLength(2);

      const other = yield* runCycles(['Checkpoint export requires a clean root snapshot.']);
      expect(other.calls).toBe(1);
      expect(Exit.isFailure(other.exit)).toBe(true);
      expect(other.logs).toHaveLength(0);
    }),
  );
});
