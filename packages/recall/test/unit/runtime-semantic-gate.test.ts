import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Cause, Effect, Exit, Fiber, Option, Semaphore} from 'effect';
import {TestClock} from 'effect/testing';
import * as FC from 'fast-check';
import {describe, expect} from 'vitest';
import {
  createMcpRecallSemanticRetrievalGate,
  McpRecallSemanticGateMode,
  MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS,
  MCP_RECALL_SEMANTIC_TIMEOUT_COOLDOWN_MILLISECONDS,
} from '../../src/semantic_scores.js';

describe('MCP semantic retrieval cooldown', () => {
  effectIt.effect('preserves typed failures when a cause also carries an interruption', () =>
    Effect.gen(function* () {
      const failure = 'retrieval failed';
      const original = Cause.fromReasons([Cause.makeFailReason(failure), Cause.makeInterruptReason(123)]);
      const exit = yield* Effect.exit(createMcpRecallSemanticRetrievalGate()({}, Effect.failCause(original)));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(
          EffectArray.map(EffectArray.filter(exit.cause.reasons, Cause.isFailReason), reason => reason.error),
        ).toEqual([failure]);
        expect(Cause.hasInterrupts(exit.cause)).toBe(true);
        expect(EffectArray.map(exit.cause.reasons, reason => reason._tag)).toEqual(['Fail', 'Interrupt']);
      }
    }),
  );

  effectIt.effect('reports a timeout during a compaction as the compaction and starts no cooldown', () =>
    Effect.gen(function* () {
      const gate = createMcpRecallSemanticRetrievalGate();
      const runtime = {};
      const late = gate(runtime, Effect.never, Effect.succeed(true)).pipe(Effect.forkChild);
      const first = yield* late;
      yield* TestClock.adjust(MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS);
      expect(yield* Fiber.join(first)).toEqual({status: 'compaction'});
      expect(yield* gate(runtime, Effect.succeed('next read'))).toEqual({status: 'completed', value: 'next read'});
    }),
  );

  effectIt.effect('allows semantic evidence to complete within a thirty-second default budget', () =>
    Effect.gen(function* () {
      const gate = createMcpRecallSemanticRetrievalGate();
      const read = yield* gate({}, Effect.sleep(29_000).pipe(Effect.as('semantic evidence'))).pipe(Effect.forkChild);
      yield* TestClock.adjust(29_000);
      expect(yield* Fiber.join(read)).toEqual({status: 'completed', value: 'semantic evidence'});
    }),
  );

  effectIt.effect('skips repeated semantic work after a timeout and retries after the cooldown', () =>
    Effect.gen(function* () {
      const gate = createMcpRecallSemanticRetrievalGate();
      const runtime = {};
      let invocations = 0;
      const retrieval = Effect.sync(() => {
        invocations += 1;
      }).pipe(Effect.andThen(Effect.sleep(MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS + 1)));
      const first = yield* gate(runtime, retrieval).pipe(Effect.forkChild);
      yield* TestClock.adjust(MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS);
      expect(yield* Fiber.join(first)).toEqual({status: 'timed-out'});
      expect(yield* gate(runtime, retrieval)).toEqual({status: 'cooldown'});
      expect(invocations).toBe(1);

      yield* TestClock.adjust(MCP_RECALL_SEMANTIC_TIMEOUT_COOLDOWN_MILLISECONDS);
      expect(yield* gate(runtime, Effect.succeed('recovered'))).toEqual({status: 'completed', value: 'recovered'});
      expect(yield* gate(runtime, Effect.succeed('still healthy'))).toEqual({
        status: 'completed',
        value: 'still healthy',
      });
    }),
  );

  effectIt.effect('an overlapping completion cannot erase a later timeout cooldown', () =>
    Effect.gen(function* () {
      const gate = createMcpRecallSemanticRetrievalGate();
      const runtime = {};
      const first = yield* gate(runtime, Effect.never).pipe(Effect.forkChild);
      yield* TestClock.adjust(5_000);
      const second = yield* gate(
        runtime,
        Effect.sleep(MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS - 3_000).pipe(Effect.as('completed')),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS - 5_000);
      expect(yield* Fiber.join(first)).toEqual({status: 'timed-out'});
      yield* TestClock.adjust(2_000);
      expect(yield* Fiber.join(second)).toEqual({status: 'completed', value: 'completed'});
      let invocations = 0;
      expect(
        yield* gate(
          runtime,
          Effect.sync(() => {
            invocations += 1;
          }),
        ),
      ).toEqual({status: 'cooldown'});
      expect(invocations).toBe(0);
    }),
  );

  for (const mode of ['server', 'laptop'] as const) {
    effectIt.effect(`${mode} mode: a blocked retrieval times out and releases its inference permit`, () =>
      Effect.gen(function* () {
        const gate = createMcpRecallSemanticRetrievalGate();
        const runtime = {};
        const permit = yield* Semaphore.make(1);
        let invocations = 0;
        const blocked = Effect.sync(() => {
          invocations += 1;
        }).pipe(Effect.andThen(permit.withPermits(1)(Effect.never)));
        const first = yield* gate(runtime, blocked).pipe(Effect.forkChild);
        yield* TestClock.adjust(MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS);
        expect(yield* Fiber.join(first)).toEqual({status: 'timed-out'});
        expect(yield* permit.withPermitsIfAvailable(1)(Effect.succeed('free'))).toEqual(Option.some('free'));

        const next = yield* gate(runtime, blocked).pipe(Effect.forkChild);
        yield* TestClock.adjust(MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS);
        if (mode === 'server') {
          // The next call runs the semantic step again instead of cooling down.
          expect(yield* Fiber.join(next)).toEqual({status: 'timed-out'});
          expect(invocations).toBe(2);
        } else {
          expect(yield* Fiber.join(next)).toEqual({status: 'cooldown'});
          expect(invocations).toBe(1);
        }
      }).pipe(Effect.provideService(McpRecallSemanticGateMode, mode)),
    );
  }

  fcEffectProp(
    effectIt,
    'a timeout cooldown is bounded to one runtime and one monotonic interval',
    {elapsedMilliseconds: FC.integer({min: 0, max: MCP_RECALL_SEMANTIC_TIMEOUT_COOLDOWN_MILLISECONDS * 2})},
    ({elapsedMilliseconds}) =>
      Effect.gen(function* () {
        const gate = createMcpRecallSemanticRetrievalGate();
        const timedOutRuntime = {};
        const otherRuntime = {};
        const first = yield* gate(timedOutRuntime, Effect.never).pipe(Effect.forkChild);
        yield* TestClock.adjust(MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS);
        expect(yield* Fiber.join(first)).toEqual({status: 'timed-out'});
        yield* TestClock.adjust(elapsedMilliseconds);
        let invocations = 0;
        const result = yield* gate(
          timedOutRuntime,
          Effect.sync(() => {
            invocations += 1;
            return 'ready';
          }),
        );
        const cooling = elapsedMilliseconds < MCP_RECALL_SEMANTIC_TIMEOUT_COOLDOWN_MILLISECONDS;
        expect(result).toEqual(cooling ? {status: 'cooldown'} : {status: 'completed', value: 'ready'});
        expect(invocations).toBe(cooling ? 0 : 1);
        expect(yield* gate(otherRuntime, Effect.succeed('available'))).toEqual({
          status: 'completed',
          value: 'available',
        });
      }),
    {fastCheck: {numRuns: 40}},
  );
});
