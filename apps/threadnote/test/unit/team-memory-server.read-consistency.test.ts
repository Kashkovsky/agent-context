import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Clock,
  Effect,
  Fiber,
  FileSystem,
  Path,
  Predicate,
  Ref,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  makeTeamMemoryOnboarding,
  teamMemoryScope,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeTeamMemoryReadConsistency,
  recallAtSequence,
} from '@threadnote/threadnote/team_memory_server/read_consistency';
import {makeTeamMemoryWriter} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {gitIn, makeBareShareRemote, makeTeamMemoryFixture, teamMemoryJsonRpc} from '../helpers/team-memory-server.js';

const USER = 'consistency-user';
const NEW_URI = 'threadnote://user/consistency-user/memories/shared/docs/durable/projects/docs/new-note.md';

/** A recall over a controllable index: it answers with the URIs that the index holds now. */
const indexedRecall = (index: Ref.Ref<readonly string[]>) =>
  Effect.map(Ref.get(index), uris => ({
    content: [{type: 'text' as const, text: EffectArray.join(uris, '\n')}],
    structuredContent: {results: uris},
  }));

/** The index update of one batch: it adds the new memory after `seconds` on the test clock. */
const indexUpdateAfter = (index: Ref.Ref<readonly string[]>, seconds: number) =>
  Effect.andThen(
    Effect.sleep(`${seconds} seconds`),
    Ref.update(index, uris => [...uris, NEW_URI]),
  ).pipe(Effect.as({state: 'current' as const}));

describe('team memory phase 1 read consistency', () => {
  effectIt.effect('a recall with the receipt sequence waits for an index update that finishes in time', () =>
    Effect.gen(function* () {
      const index = yield* Ref.make<readonly string[]>([]);
      const consistency = makeTeamMemoryReadConsistency({lastSequence: () => 1});
      yield* Effect.forkChild(consistency.track(1, indexUpdateAfter(index, 2)));
      const recall = yield* Effect.forkChild(
        Effect.zip(recallAtSequence(consistency, 1, indexedRecall(index)), Clock.currentTimeMillis),
      );
      // The forked fibers start their waits before the clock moves.
      yield* Effect.yieldNow;
      yield* TestClock.adjust('2 seconds');
      const [result, answeredAt] = yield* Fiber.join(recall);
      expect(answeredAt).toBeLessThan(5000);
      expect(result.structuredContent).toEqual({results: [NEW_URI]});
      expect(JSON.stringify(result)).not.toContain('Staleness notice');
    }),
  );

  effectIt.effect(
    'a recall answers from the current index with a staleness notice after 5 seconds and never rejects',
    () =>
      Effect.gen(function* () {
        const index = yield* Ref.make<readonly string[]>([]);
        const consistency = makeTeamMemoryReadConsistency({lastSequence: () => 1});
        const update = yield* Effect.forkChild(consistency.track(1, indexUpdateAfter(index, 7)));
        const recall = yield* Effect.forkChild(
          Effect.zip(recallAtSequence(consistency, 1, indexedRecall(index)), Clock.currentTimeMillis),
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust('5 seconds');
        const [stale, answeredAt] = yield* Fiber.join(recall);
        expect(answeredAt).toBe(5000);
        expect('isError' in stale).toBe(false);
        expect(stale.structuredContent).toEqual({indexFreshness: 'stale', minSequence: 1, results: []});
        expect(JSON.stringify(stale.content)).toContain('Staleness notice');

        // Once the update finishes, the same recall answers at once and finds the memory.
        yield* TestClock.adjust('2 seconds');
        yield* Fiber.join(update);
        const current = yield* recallAtSequence(consistency, 1, indexedRecall(index));
        expect(current.structuredContent).toEqual({results: [NEW_URI]});

        // A sequence that the journal never gave out is only stale, not an error.
        const unknown = yield* Effect.forkChild(recallAtSequence(consistency, 99, indexedRecall(index)));
        yield* Effect.yieldNow;
        yield* TestClock.adjust('5 seconds');
        expect((yield* Fiber.join(unknown)).structuredContent).toMatchObject({indexFreshness: 'stale'});
      }),
  );

  effectIt.effect(
    'an index update deferred before its lexical step stays unindexed until a later update finishes current',
    () =>
      Effect.gen(function* () {
        const consistency = makeTeamMemoryReadConsistency({lastSequence: () => 2});
        yield* consistency.track(
          1,
          Effect.succeed({lexicalPending: true as const, repair: 'queued', state: 'deferred' as const}),
        );
        expect(consistency.indexed(1)).toBe(false);
        expect(consistency.indexed(2)).toBe(false);
        yield* consistency.track(2, Effect.succeed({state: 'current' as const}));
        expect(consistency.indexed(1)).toBe(true);
        expect(consistency.indexed(2)).toBe(true);
      }),
  );

  effectIt.live(
    'server reads are current after a receipt, and a handoff is recalled only for its project and exact handoffScope',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-consistency-'});
        const remote = yield* makeBareShareRemote(
          root,
          'docs',
          'MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: release-train\nmemory_id: tn_mobile_release_train\n\nThe mobile release train leaves every Thursday at noon.\n',
        );
        const home = path.join(root, 'home');
        yield* fs.makeDirectory(home, {recursive: true});
        const runtime = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: USER,
        };
        yield* loadRecallIndexData(runtime, {includeInactive: false, validateNow: true});
        const config = {bearerTokenFile: 'token', limits: DEFAULT_TEAM_MEMORY_LIMITS, shares: [{id: 'docs', remote}]};
        const writer = yield* makeTeamMemoryWriter({
          batchWindowMilliseconds: 0,
          metrics: makeTeamMemoryMetrics(),
          runtime,
          shares: [],
        });
        const pass = yield* makeTeamMemoryOnboarding(runtime, writer);
        yield* Effect.flatMap(pass(config), Fiber.joinAll);
        // Every call goes through the HTTP surface, so each resolves to the shared `gateway` principal.
        const fixture = yield* makeTeamMemoryFixture({
          registerTools: server =>
            registerTeamMemoryTools(server, runtime, {
              label: 'Team memory',
              resolve: () => Effect.succeed(teamMemoryScope(config, USER)),
              writer,
            }),
          shares: ['docs'],
          writer,
        });
        const call = (name: string, args: Readonly<Record<string, unknown>>) =>
          Effect.map(fixture.stateless('tools/call', {arguments: args, name}, name), response => {
            const envelope = teamMemoryJsonRpc(response.body);
            const result = Predicate.isObject(envelope) ? envelope.result : undefined;
            return {
              structured:
                Predicate.isObject(result) && Predicate.isObject(result.structuredContent)
                  ? result.structuredContent
                  : {},
              text: JSON.stringify(envelope),
            };
          });

        // Read after write: read_context and list_context see the memory at once; recall with the receipt sequence
        // finds it without a staleness notice.
        const written = yield* call('remember_context', {
          kind: 'durable',
          project: 'docs',
          share: 'docs',
          text: 'The docs cache keeps rendered pages for nine minutes.',
          topic: 'page-cache',
        });
        const sequence = Number(written.structured.sequence);
        const uri = String(written.structured.memoryUri);
        expect(sequence).toBeGreaterThan(0);
        expect((yield* call('read_context', {minSequence: sequence, uri})).text).toContain('nine minutes');
        expect(
          (yield* call('list_context', {minSequence: sequence, uri: EffectString.replace(/\/[^/]*$/u, '')(uri)})).text,
        ).toContain('page-cache.md');
        const recalled = yield* call('recall_context', {
          minSequence: sequence,
          project: 'docs',
          query: 'docs cache rendered pages nine minutes',
        });
        expect(recalled.text).toContain('durable/projects/docs/page-cache.md');
        expect(recalled.text).not.toContain('Staleness notice');

        // Two agents saved handoffs for branches a and b of project docs.
        const handoffA = yield* call('remember_context', {
          kind: 'handoff',
          project: 'docs',
          text: 'task: branch a parser work\nnext_step: finish the parser tests',
          topic: 'a',
        });
        const handoffB = yield* call('remember_context', {
          kind: 'handoff',
          project: 'docs',
          text: 'task: branch b layout work\nnext_step: review the layout',
          topic: 'b',
        });
        const uriA = String(handoffA.structured.memoryUri);
        const uriB = String(handoffB.structured.memoryUri);
        expect(uriA).toBe(`threadnote://user/${USER}/memories/handoffs/active/docs/a.md`);

        const scoped = yield* call('recall_context', {handoffScope: 'a', project: 'docs', query: 'branch work'});
        expect(scoped.text).toContain(uriA);
        expect(scoped.text).not.toContain(uriB);
        const unscoped = yield* call('recall_context', {project: 'docs', query: 'branch work'});
        expect(unscoped.text).not.toContain('handoffs/active/docs');
        // A scope must equal the topic exactly.
        const prefix = yield* call('recall_context', {handoffScope: 'a ', project: 'docs', query: 'branch work'});
        expect(prefix.text).not.toContain(uriA);
        expect((yield* call('read_context', {uri: uriB})).text).toContain('branch b layout work');
        // Handoffs stay on the volume and never reach Git.
        expect(yield* gitIn(remote, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('handoffs');

        // The agent of branch a archives its handoff at closeout.
        const archived = yield* call('remember_context', {
          kind: 'handoff',
          project: 'docs',
          status: 'archived',
          text: 'task: branch a parser work\nstatus: merged',
          topic: 'a',
        });
        expect(String(archived.structured.memoryUri)).toContain('/handoffs/archived/docs/');
        const afterArchive = yield* call('recall_context', {handoffScope: 'a', project: 'docs', query: 'branch'});
        expect(afterArchive.text).not.toContain(uriA);
        // The old pointer reads the archived copy.
        expect((yield* call('read_context', {uri: uriA})).text).toContain('Relocated memory');
        // The archive and the removal of the active handoff are one journal batch, so the feed deletes it.
        expect(writer.journal.lastWriteForUri(uriA)).toMatchObject({
          kind: 'handoff',
          sequence: Number(archived.structured.sequence),
        });
        expect(EffectString.includes('handoffs')(yield* gitIn(remote, 'ls-tree', '-r', '--name-only', 'main'))).toBe(
          false,
        );
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );
});
