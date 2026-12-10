import {it as effectIt} from '@effect/vitest';
import {Clock, Deferred, Effect, Fiber} from 'effect';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {
  createMcpRecallSemanticRetrievalGate,
  MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS,
  mcpRecallSemanticTimeoutNotice,
  RECALL_SEMANTIC_LEXICAL_FALLBACK_NOTICE,
} from '@threadnote/recall/semantic_scores';
import type {McpToolResult} from '@threadnote/threadnote/effect/ai/mcp';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeTeamMemoryRecallGate,
  teamMemoryToolHandlerWrapper,
} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';

const ok = (text: string): McpToolResult => ({content: [{type: 'text', text}]});

effectIt.layer(TestSystemInfoLayer)('team memory recall gate', it => {
  it.effect('with 16 recalls running and the queue full, one more recall is busy at once', () =>
    Effect.gen(function* () {
      const metrics = makeTeamMemoryMetrics();
      const gate = yield* makeTeamMemoryRecallGate({concurrency: 16, queue: 4}, metrics.recallRejected);
      const wrap = teamMemoryToolHandlerWrapper({deadlineSeconds: 50, metrics, recallGate: gate});
      const release = yield* Deferred.make<void>();
      const blocked = wrap('recall_context', Deferred.await(release).pipe(Effect.as(ok('ranked'))));
      const running = yield* Effect.forEach(Array.from({length: 20}), () => Effect.forkChild(blocked));
      yield* Effect.yieldNow;
      expect(yield* gate.snapshot).toEqual({queued: 4, running: 16});

      const started = yield* Clock.currentTimeMillis;
      const refused = yield* wrap('recall_context', Effect.succeed(ok('never runs')));
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(5_000);
      expect(refused).toMatchObject({isError: true, structuredContent: {failureCode: 'busy', retryAfterSeconds: 2}});
      expect(JSON.stringify(refused.content)).toContain('Retry after 2 seconds');
      // Other tools are not queued behind recall.
      expect(yield* wrap('read_context', Effect.succeed(ok('read')))).toEqual(ok('read'));

      yield* Deferred.succeed(release, undefined);
      for (const fiber of running) expect(yield* Fiber.join(fiber)).toEqual(ok('ranked'));
      expect(yield* gate.snapshot).toEqual({queued: 0, running: 0});
      const text = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(text).toContain('threadnote_recall_rejected_total{reason="queue-full"} 1');
    }),
  );

  it.effect('a queued recall answers with a deadline result before the gateway limit', () =>
    Effect.gen(function* () {
      const gate = yield* makeTeamMemoryRecallGate({concurrency: 1, queue: 1});
      const wrap = teamMemoryToolHandlerWrapper({
        deadlineSeconds: 50,
        metrics: makeTeamMemoryMetrics(),
        recallGate: gate,
      });
      // The holder keeps its permit past the deadline, so the queued call never starts.
      const holder = yield* Effect.forkChild(gate.admit(Effect.never));
      const queued = yield* Effect.forkChild(wrap('recall_context', Effect.succeed(ok('late'))));
      yield* TestClock.adjust(50_000);
      expect(yield* Fiber.join(queued)).toMatchObject({structuredContent: {failureCode: 'deadline-exceeded'}});
      expect(yield* gate.snapshot).toEqual({queued: 0, running: 1});
      yield* Fiber.interrupt(holder);
      expect(yield* gate.snapshot).toEqual({queued: 0, running: 0});
    }),
  );

  it.effect('a semantic timeout returns the lexical fallback notice, and the next recall runs semantic again', () =>
    Effect.gen(function* () {
      const gate = yield* makeTeamMemoryRecallGate({concurrency: 16, queue: 16});
      const metrics = makeTeamMemoryMetrics();
      const wrap = teamMemoryToolHandlerWrapper({deadlineSeconds: 50, metrics, recallGate: gate});
      const semanticGate = createMcpRecallSemanticRetrievalGate();
      const runtime = {};
      let semanticRuns = 0;
      // A recall handler in miniature: the real semantic gate, then a lexical answer with the gate's notice.
      const recall = wrap(
        'recall_context',
        Effect.gen(function* () {
          const attempt = yield* semanticGate(
            runtime,
            Effect.sync(() => {
              semanticRuns += 1;
            }).pipe(Effect.andThen(Effect.never)),
          );
          return attempt.status === 'timed-out'
            ? ok(`lexical results\nNotice: ${yield* mcpRecallSemanticTimeoutNotice}`)
            : ok(`semantic status ${attempt.status}`);
        }),
      );
      for (const expectedRuns of [1, 2]) {
        const fiber = yield* Effect.forkChild(recall);
        yield* TestClock.adjust(MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS);
        const result = yield* Fiber.join(fiber);
        expect(result.isError).not.toBe(true);
        expect(JSON.stringify(result.content)).toContain(RECALL_SEMANTIC_LEXICAL_FALLBACK_NOTICE);
        expect(semanticRuns).toBe(expectedRuns);
      }
      const text = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(text).toContain('threadnote_recall_semantic_fallback_total 2');
    }),
  );
});
