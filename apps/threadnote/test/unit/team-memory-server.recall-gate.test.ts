import {it as effectIt} from '@effect/vitest';
import {Deferred, Effect, Exit, Fiber, Predicate, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {
  createMcpRecallSemanticRetrievalGate,
  MCP_RECALL_SEMANTIC_RETRIEVAL_TIMEOUT_MILLISECONDS,
  mcpRecallSemanticTimeoutNotice,
  RECALL_SEMANTIC_LEXICAL_FALLBACK_NOTICE,
} from '@threadnote/recall/semantic_scores';
import type {McpToolResult} from '@threadnote/threadnote/effect/ai/mcp';
import {DEFAULT_TEAM_MEMORY_LIMITS} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeTeamMemoryRecallGate,
  TEAM_MEMORY_INDEX_PENDING_GUIDANCE,
  teamMemoryToolHandlerWrapper,
} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {
  CurrentTeamMemoryRequestLogEntry,
  type TeamMemoryRequestLogEntry,
} from '@threadnote/threadnote/team_memory_server/request_log';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';

const ok = (text: string): McpToolResult => ({content: [{type: 'text', text}]});

effectIt.layer(TestSystemInfoLayer)('team memory recall gate', it => {
  it.effect('with 16 recalls running and the queue full, one more recall is busy at once', () =>
    Effect.gen(function* () {
      const metrics = makeTeamMemoryMetrics();
      const gate = yield* makeTeamMemoryRecallGate(
        {concurrency: DEFAULT_TEAM_MEMORY_LIMITS.recallConcurrency, queue: DEFAULT_TEAM_MEMORY_LIMITS.recallQueue},
        metrics.recallRejected,
      );
      const wrap = teamMemoryToolHandlerWrapper({deadlineSeconds: 50, metrics, recallGate: gate});
      const release = yield* Deferred.make<void>();
      const allRunning = yield* Deferred.make<void>();
      let started = 0;
      const blocked = wrap(
        'recall_context',
        Effect.gen(function* () {
          started += 1;
          if (started === DEFAULT_TEAM_MEMORY_LIMITS.recallConcurrency) yield* Deferred.succeed(allRunning, undefined);
          yield* Deferred.await(release);
          return ok('ranked');
        }),
      );
      // Each fiber starts at once and runs until it holds a permit or waits in the queue.
      const fibers = yield* Effect.forEach(
        Array.from({length: DEFAULT_TEAM_MEMORY_LIMITS.recallConcurrency + DEFAULT_TEAM_MEMORY_LIMITS.recallQueue}),
        () => Effect.forkChild(blocked, {startImmediately: true}),
      );
      yield* Deferred.await(allRunning);
      expect(yield* gate.snapshot).toEqual({queued: 16, running: 16});

      // The refusal needs no time: it completes without any test clock advance.
      const refusal = yield* Effect.forkChild(wrap('recall_context', Effect.succeed(ok('never runs'))));
      yield* Effect.yieldNow;
      const exit = refusal.pollUnsafe();
      expect(exit !== undefined && Exit.isSuccess(exit)).toBe(true);
      const refused = yield* Fiber.join(refusal);
      expect(refused).toMatchObject({isError: true, structuredContent: {failureCode: 'busy', retryAfterSeconds: 2}});
      expect(JSON.stringify(refused.content)).toContain('Retry after 2 seconds');
      // Other tools are not queued behind recall.
      expect(yield* wrap('read_context', Effect.succeed(ok('read')))).toEqual(ok('read'));

      yield* Deferred.succeed(release, undefined);
      for (const fiber of fibers) expect(yield* Fiber.join(fiber)).toEqual(ok('ranked'));
      expect(yield* gate.snapshot).toEqual({queued: 0, running: 0});
      const text = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(text).toContain('threadnote_recall_rejected_total{reason="queue-full"} 1');
    }),
  );

  it.effect('the deadline bounds a write with a safe same-write retry hint, and the write status read', () =>
    Effect.gen(function* () {
      const wrap = teamMemoryToolHandlerWrapper({
        deadlineSeconds: 50,
        metrics: makeTeamMemoryMetrics(),
        recallGate: yield* makeTeamMemoryRecallGate({concurrency: 1, queue: 1}),
      });
      const write = yield* Effect.forkChild(
        wrap('remember_context', Effect.sleep(55_000).pipe(Effect.as(ok('stored')))),
      );
      const status = yield* Effect.forkChild(
        wrap('memory_write_status', Effect.sleep(55_000).pipe(Effect.as(ok('status')))),
      );
      yield* TestClock.adjust(55_000);
      const stopped = yield* Fiber.join(write);
      expect(stopped).toMatchObject({structuredContent: {failureCode: 'deadline-exceeded'}});
      expect(JSON.stringify(stopped.content)).toContain('Sending the same durable write again is safe');
      expect(yield* Fiber.join(status)).toMatchObject({structuredContent: {failureCode: 'deadline-exceeded'}});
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

  it.effect('a server recall gives server guidance for local CLI advice, and a failed tool is logged as such', () =>
    Effect.gen(function* () {
      const wrap = teamMemoryToolHandlerWrapper({
        deadlineSeconds: 50,
        metrics: makeTeamMemoryMetrics(),
        recallGate: yield* makeTeamMemoryRecallGate({concurrency: 1, queue: 1}),
      });
      const laptopWarning = {
        code: 'lexical_index_unavailable',
        message: 'The lexical memory index has no readable ready snapshot.',
        remediation: 'Run `threadnote repair` for explicit maintenance.',
      };
      const memoryLine = '1. Upgrade warning: run threadnote repair after an upgrade · threadnote://memory/upgrade';
      const recalled = yield* wrap(
        'recall_context',
        Effect.succeed({
          content: [
            {
              type: 'text',
              text: `Local AI recall warning: lexical recall continued. Run threadnote doctor --dry-run.\n${memoryLine}\n   Warning: The memory has a conflict. Run threadnote repair.`,
            },
          ],
          structuredContent: {
            notices: ['Local AI recall warning: blocked. Run threadnote doctor --dry-run.', memoryLine],
            results: [
              {
                reason: memoryLine,
                uri: 'threadnote://memory/upgrade',
                warnings: [
                  {code: 'memory_identity_conflict', message: 'Conflict.', remediation: 'Run threadnote repair.'},
                ],
              },
            ],
            warnings: [laptopWarning],
          },
        }),
      );
      const first: unknown = recalled.content[0];
      const lines =
        Predicate.isObject(first) && typeof first.text === 'string' ? EffectString.split('\n')(first.text) : [];
      expect(lines[0]).toBe(`Local AI recall warning: lexical recall continued. ${TEAM_MEMORY_INDEX_PENDING_GUIDANCE}`);
      // A memory line that mentions a warning and a command is not a warning line, so it stays as it is.
      expect(lines[1]).toBe(memoryLine);
      expect(lines[2]).toBe(`   Warning: The memory has a conflict. ${TEAM_MEMORY_INDEX_PENDING_GUIDANCE}`);
      expect(recalled.structuredContent).toMatchObject({
        notices: [`Local AI recall warning: blocked. ${TEAM_MEMORY_INDEX_PENDING_GUIDANCE}`, memoryLine],
        results: [{reason: memoryLine, warnings: [{remediation: TEAM_MEMORY_INDEX_PENDING_GUIDANCE}]}],
        warnings: [{remediation: TEAM_MEMORY_INDEX_PENDING_GUIDANCE}],
      });

      const entry: TeamMemoryRequestLogEntry = {requestId: 'failed-call'};
      yield* Effect.exit(
        wrap('read_context', Effect.die(new Error('handler defect'))).pipe(
          Effect.provideService(CurrentTeamMemoryRequestLogEntry, entry),
        ),
      );
      expect(entry).toMatchObject({outcome: 'internal-error', tool: 'read_context'});
    }),
  );
});
