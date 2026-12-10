import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Order} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeTeamMemoryFixture, teamMemoryJsonRpc} from '../helpers/team-memory-server.js';

const DAY_MILLISECONDS = 24 * 60 * 60 * 1000;

describe('team memory server sessions', () => {
  effectIt.effect('serves stateless calls without a session and expires a 2025 session idle for 24 hours', () =>
    Effect.gen(function* () {
      const fixture = yield* makeTeamMemoryFixture();
      const stateless = yield* fixture.stateless('tools/list');
      expect(stateless.status).toBe(200);
      expect(stateless.headers.get('mcp-session-id')).toBeNull();
      expect(yield* fixture.app.sessions.count).toBe(0);

      const opened = yield* fixture.initialize();
      expect(opened.status).toBe(200);
      const sessionId = opened.headers.get('mcp-session-id') ?? '';
      expect(sessionId).not.toBe('');
      expect(yield* fixture.app.sessions.count).toBe(1);
      const sessionCall = {
        body: {id: 2, jsonrpc: '2.0', method: 'tools/list', params: {}},
        headers: {'mcp-protocol-version': '2025-06-18', 'mcp-session-id': sessionId},
      };
      expect((yield* fixture.request(sessionCall)).status).toBe(200);

      // Activity resets the idle time; only a full idle day ends the session.
      yield* TestClock.adjust(DAY_MILLISECONDS - 1);
      expect(yield* fixture.app.sessions.expireIdle).toBe(0);
      yield* TestClock.adjust(1);
      expect(yield* fixture.app.sessions.expireIdle).toBe(1);
      expect(yield* fixture.app.sessions.count).toBe(0);
      expect((yield* fixture.request(sessionCall)).status).toBe(404);
      expect((yield* fixture.stateless('tools/list')).status).toBe(200);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('never exceeds the cap: expires idle sessions first, then refuses with a retry hint', () =>
    Effect.gen(function* () {
      const fixture = yield* makeTeamMemoryFixture({limits: {sessionCap: 2}});
      const first = yield* fixture.initialize();
      yield* TestClock.adjust(DAY_MILLISECONDS / 2);
      const second = yield* fixture.initialize('2025-11-25');
      expect([first.status, second.status]).toEqual([200, 200]);

      const refused = yield* fixture.initialize();
      expect(refused.status).toBe(503);
      expect(refused.headers.get('retry-after')).toBe('2');
      expect(teamMemoryJsonRpc(refused.body)).toMatchObject({
        error: {data: {failureCode: 'busy', retryAfterSeconds: 2}},
        id: 1,
      });
      expect(yield* fixture.app.sessions.count).toBe(2);
      expect((yield* fixture.stateless('tools/list')).status).toBe(200);

      // The first session is now idle for a day: a new initialize expires it and takes its place.
      yield* TestClock.adjust(DAY_MILLISECONDS / 2);
      const admitted = yield* fixture.initialize();
      expect(admitted.status).toBe(200);
      expect(yield* fixture.app.sessions.count).toBe(2);
      const firstCall = yield* fixture.request({
        body: {id: 3, jsonrpc: '2.0', method: 'tools/list', params: {}},
        headers: {'mcp-protocol-version': '2025-06-18', 'mcp-session-id': first.headers.get('mcp-session-id') ?? ''},
      });
      expect(firstCall.status).toBe(404);
      const secondCall = yield* fixture.request({
        body: {id: 4, jsonrpc: '2.0', method: 'tools/list', params: {}},
        headers: {'mcp-protocol-version': '2025-11-25', 'mcp-session-id': second.headers.get('mcp-session-id') ?? ''},
      });
      expect(secondCall.status).toBe(200);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('concurrent initializes never pass the cap', () =>
    Effect.gen(function* () {
      const fixture = yield* makeTeamMemoryFixture({limits: {sessionCap: 2}});
      const responses = yield* Effect.all(
        Array.from({length: 5}, () => fixture.initialize()),
        {concurrency: 'unbounded'},
      );
      const statuses = EffectArray.sort(
        EffectArray.map(responses, response => response.status),
        Order.Number,
      );
      expect(statuses).toEqual([200, 200, 503, 503, 503]);
      expect(yield* fixture.app.sessions.count).toBe(2);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
