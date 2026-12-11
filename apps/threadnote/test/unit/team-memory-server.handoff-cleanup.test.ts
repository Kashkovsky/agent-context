import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Option, Record, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {runTeamMemoryHandoffCleanup} from '@threadnote/threadnote/team_memory_server/handoff_cleanup';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {makeTeamMemoryWriter} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {gitResult, makeScriptedShareGit, makeWriterRoleHome} from '../helpers/team-memory-server.js';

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

describe('team memory daily handoff cleanup', () => {
  effectIt.effect(
    'archives a blocked handoff at 45 days, deletes a handoff archived for 30 days, and changes no durable memory',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const home = yield* makeWriterRoleHome(USER);
        const store = yield* ResourceStore;
        const location = {account: 'local', home: home.home, user: USER};
        const writer = yield* makeTeamMemoryWriter({
          batchWindowMilliseconds: 0,
          git: makeScriptedShareGit(() => Effect.succeed(gitResult())).runner,
          indexUpdate: () => Effect.succeed({state: 'current' as const}),
          metrics: makeTeamMemoryMetrics(),
          runtime: home.runtime,
          shares: [{id: 'docs', worktree: home.worktree}],
        });
        const fixtures = {
          blocked: {
            content: document({
              body: 'task: release\nblockers: waiting for the store review',
              daysOld: 45,
              kind: 'handoff',
              status: 'active',
              topic: 'blocked-branch',
            }),
            uri: `${HANDOFFS}/active/docs/blocked-branch.md`,
          },
          recentBlocked: {
            content: document({
              body: 'task: release\nblockers: waiting for the store review',
              daysOld: 44,
              kind: 'handoff',
              status: 'active',
              topic: 'recent-branch',
            }),
            uri: `${HANDOFFS}/active/docs/recent-branch.md`,
          },
          archived: {
            content: document({body: 'task: done', daysOld: 30, kind: 'handoff', status: 'archived', topic: 'old'}),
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
        for (const fixture of Record.values(fixtures))
          yield* store.write(location, fixture.uri, fixture.content, {mode: 'upsert'});
        const before = writer.journal.lastSequence();

        const result = yield* runTeamMemoryHandoffCleanup(home.runtime, writer);
        expect(result).toEqual({archived: [fixtures.blocked.uri], deleted: [fixtures.archived.uri]});

        const read = (uri: string) => Effect.map(store.read(location, uri).pipe(Effect.option), Option.getOrUndefined);
        expect(yield* read(fixtures.blocked.uri)).toBeUndefined();
        expect(yield* read(fixtures.archived.uri)).toBeUndefined();
        expect(yield* read(fixtures.recentBlocked.uri)).toBe(fixtures.recentBlocked.content);
        expect(yield* read(fixtures.durable.uri)).toBe(fixtures.durable.content);
        const archives = yield* store.list(location, `${HANDOFFS}/archived/docs`);
        const files = EffectArray.filter(archives, entry => entry.type === 'file');
        expect(files).toHaveLength(1);
        const archiveUri = files[0]?.uri ?? '';
        const archivedContent = (yield* read(archiveUri)) ?? '';
        expect(archivedContent).toContain('status: archived');
        expect(archivedContent).toContain('waiting for the store review');

        // Each step is one journal batch of handoff records: the archive removes the active URI and adds the copy.
        expect(writer.journal.lastSequence()).toBe(before + 2);
        expect(writer.journal.lastWriteForUri(fixtures.blocked.uri)).toMatchObject({kind: 'handoff'});
        expect(writer.journal.lastWriteForUri(archiveUri)).toMatchObject({
          kind: 'handoff',
          sequence: writer.journal.lastWriteForUri(fixtures.blocked.uri)?.sequence,
        });
        expect(writer.journal.lastWriteForUri(fixtures.archived.uri)).toMatchObject({kind: 'handoff'});
        expect(writer.journal.lastWriteForUri(fixtures.durable.uri)).toBeUndefined();
        expect(EffectString.includes('/handoffs/archived/docs/')(archiveUri)).toBe(true);

        // A second pass on the same day changes nothing.
        expect(yield* runTeamMemoryHandoffCleanup(home.runtime, writer)).toEqual({archived: [], deleted: []});
        expect(writer.journal.lastSequence()).toBe(before + 2);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
