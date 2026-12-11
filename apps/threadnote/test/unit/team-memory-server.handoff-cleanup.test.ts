import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Clock, Effect, Fiber, Option, Record, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {CHANGE_FEED_PREFIX, decodeChangeFeedRecord} from '@threadnote/threadnote/team_memory_server/change_feed';
import {
  runTeamMemoryHandoffCleanup,
  scheduleTeamMemoryHandoffCleanup,
} from '@threadnote/threadnote/team_memory_server/handoff_cleanup';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  makeWriterRoleHome,
  settleFibers,
  startScriptedWriterRole,
  type WriterRoleHome,
} from '../helpers/team-memory-server.js';

const USER = 'cleanup-user';
const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const HANDOFFS = `threadnote://user/${USER}/memories/handoffs`;

const document = (fields: {
  readonly kind: 'durable' | 'handoff';
  readonly status: 'active' | 'archived';
  readonly daysOld: number;
  readonly topic: string;
  readonly body: string;
}) =>
  EffectArray.join(
    [
      'MEMORY',
      `kind: ${fields.kind}`,
      `status: ${fields.status}`,
      'project: docs',
      `topic: ${fields.topic}`,
      'source_agent_client: cursor',
      `timestamp: ${new Date(NOW - fields.daysOld * DAY).toISOString()}`,
      '',
      fields.body,
      '',
    ],
    '\n',
  );

/** One handoff that the rule archives and one that it deletes, and a durable memory that it never touches. */
const fixtures = {
  blocked: {
    content: document({
      body: 'task: release\nblockers: waiting for the store review',
      daysOld: 46,
      kind: 'handoff',
      status: 'active',
      topic: 'blocked-branch',
    }),
    uri: `${HANDOFFS}/active/docs/blocked-branch.md`,
  },
  archived: {
    content: document({body: 'task: done', daysOld: 31, kind: 'handoff', status: 'archived', topic: 'old'}),
    uri: `${HANDOFFS}/archived/docs/threadnote-old.md`,
  },
  durable: {
    content: document({
      body: 'The docs cache keeps pages for nine minutes.',
      daysOld: 90,
      kind: 'durable',
      status: 'active',
      topic: 'page-cache',
    }),
    uri: `threadnote://user/${USER}/memories/shared/docs/durable/projects/docs/page-cache.md`,
  },
};

const location = (home: WriterRoleHome) => ({account: 'local', home: home.home, user: USER});

const writeFixtures = (home: WriterRoleHome) =>
  Effect.gen(function* () {
    const store = yield* ResourceStore;
    for (const fixture of Record.values(fixtures))
      yield* store.write(location(home), fixture.uri, fixture.content, {mode: 'upsert'});
  });

const read = (home: WriterRoleHome, uri: string) =>
  Effect.gen(function* () {
    const store = yield* ResourceStore;
    return Option.getOrUndefined(yield* store.read(location(home), uri).pipe(Effect.option));
  });

/** The archived handoff files in the store, other than the fixture that the rule deletes. */
const archiveFiles = (home: WriterRoleHome) =>
  Effect.gen(function* () {
    const store = yield* ResourceStore;
    const entries = yield* store.list(location(home), `${HANDOFFS}/archived/docs`);
    return EffectArray.map(
      EffectArray.filter(entries, entry => entry.type === 'file' && entry.uri !== fixtures.archived.uri),
      entry => entry.uri,
    );
  });

/** The `[uri, op]` changes of the uploaded change-feed handoff records, after a flush. */
const feedChanges = (home: WriterRoleHome, flush: Effect.Effect<number, unknown>) =>
  Effect.gen(function* () {
    yield* flush;
    const keys = yield* home.objectStore.list(CHANGE_FEED_PREFIX);
    const records = yield* Effect.forEach(keys, key => home.objectStore.get(key));
    return EffectArray.flatMap(records, bytes => {
      const record = bytes === undefined ? undefined : decodeChangeFeedRecord(bytes);
      return record?.kind === 'handoff' ? EffectArray.map(record.changes, change => [change.uri, change.op]) : [];
    });
  });

describe('team memory daily handoff cleanup', () => {
  effectIt.effect(
    'journals an archive and a delete as change-feed upsert and delete records and changes no durable memory',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const home = yield* makeWriterRoleHome(USER);
        const role = yield* startScriptedWriterRole(home);
        yield* writeFixtures(home);

        const result = yield* runTeamMemoryHandoffCleanup(home.runtime, role.writer);
        expect(result).toEqual({archived: [fixtures.blocked.uri], deleted: [fixtures.archived.uri]});

        const [archive] = yield* archiveFiles(home);
        expect(EffectString.includes('/handoffs/archived/docs/')(archive ?? '')).toBe(true);
        expect(yield* read(home, archive ?? '')).toContain('waiting for the store review');
        expect(yield* read(home, fixtures.blocked.uri)).toBeUndefined();
        expect(yield* read(home, fixtures.archived.uri)).toBeUndefined();
        expect(yield* read(home, fixtures.durable.uri)).toBe(fixtures.durable.content);

        // The archive is one batch: the feed deletes the active handoff and adds its copy.
        const changes = yield* feedChanges(home, role.feed.flush);
        expect(changes).toEqual([
          [fixtures.blocked.uri, 'delete'],
          [archive, 'upsert'],
          [fixtures.archived.uri, 'delete'],
        ]);
        expect(role.writer.journal.lastWriteForUri(fixtures.durable.uri)).toBeUndefined();

        // A second pass on the same day changes nothing.
        const last = role.writer.journal.lastSequence();
        expect(yield* runTeamMemoryHandoffCleanup(home.runtime, role.writer)).toEqual({archived: [], deleted: []});
        expect(role.writer.journal.lastSequence()).toBe(last);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a step whose journal append fails is journaled by the next pass, with one archive, and the feed follows the store',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const home = yield* makeWriterRoleHome(USER);
        const role = yield* startScriptedWriterRole(home);
        yield* writeFixtures(home);
        const before = role.writer.journal.lastSequence();

        // The store change finishes; the journal append of the step fails.
        const failing = {
          ...role.writer,
          journalHandoffChanges: (uris: readonly string[]) =>
            uris.length === 0 ? role.writer.journalHandoffChanges(uris) : Effect.die(new Error('journal down')),
        };
        expect(yield* runTeamMemoryHandoffCleanup(home.runtime, failing)).toEqual({archived: [], deleted: []});
        expect(role.writer.journal.lastSequence()).toBe(before);
        expect(yield* read(home, fixtures.blocked.uri)).toBeUndefined();
        expect(yield* archiveFiles(home)).toHaveLength(1);

        // The next pass journals the pending URIs from the store as it is, and writes no second archive.
        yield* runTeamMemoryHandoffCleanup(home.runtime, role.writer);
        const archives = yield* archiveFiles(home);
        expect(archives).toHaveLength(1);
        const changes = yield* feedChanges(home, role.feed.flush);
        expect(changes).toContainEqual([fixtures.blocked.uri, 'delete']);
        expect(changes).toContainEqual([archives[0], 'upsert']);
        expect(changes).toContainEqual([fixtures.archived.uri, 'delete']);
        // Every journaled URI that the store holds is an upsert, and every other one a delete.
        for (const [uri, op] of changes)
          expect(op).toBe((yield* read(home, String(uri))) === undefined ? 'delete' : 'upsert');
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the schedule keeps the time of the last pass, so a restart does not move the next pass', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const home = yield* makeWriterRoleHome(USER);
      const passes: number[] = [];
      const pass = Effect.flatMap(Clock.currentTimeMillis, at => Effect.sync(() => passes.push(at)));
      const run = Effect.forkChild(scheduleTeamMemoryHandoffCleanup(home.home, pass));
      const advance = (milliseconds: number) =>
        Effect.gen(function* () {
          yield* settleFibers;
          yield* TestClock.adjust(milliseconds);
          yield* settleFibers;
        });

      // A new volume: the first pass a minute after the start, then a day later.
      let fiber = yield* run;
      yield* advance(60_000);
      expect(passes).toEqual([NOW + 60_000]);
      yield* advance(DAY);
      expect(passes).toEqual([NOW + 60_000, NOW + 60_000 + DAY]);

      // Restarts every 30 minutes: no pass a minute after each start, and the next pass a day after the last one.
      for (let restart = 0; restart < 3; restart += 1) {
        yield* Fiber.interrupt(fiber);
        yield* advance(30 * 60_000);
        fiber = yield* run;
        yield* advance(60_000);
      }
      expect(passes).toHaveLength(2);
      const due = NOW + 60_000 + 2 * DAY - (yield* Clock.currentTimeMillis);
      yield* advance(due - 1);
      expect(passes).toHaveLength(2);
      yield* advance(1);
      expect(passes).toEqual([NOW + 60_000, NOW + 60_000 + DAY, NOW + 60_000 + 2 * DAY]);
      yield* Fiber.interrupt(fiber);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
