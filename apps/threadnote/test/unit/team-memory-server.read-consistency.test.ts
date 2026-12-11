import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Clock,
  Console,
  Deferred,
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
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {DEFAULT_TEAM_MEMORY_LIMITS, teamMemoryScope} from '@threadnote/threadnote/team_memory_server/config';
import {serverHandoffUri} from '@threadnote/threadnote/team_memory_server/handoffs';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeTeamMemoryReadConsistency,
  recallAtSequence,
} from '@threadnote/threadnote/team_memory_server/read_consistency';
import {makeTeamMemoryWriter} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {gitIn, makeTeamMemoryFixture, teamMemoryJsonRpc} from '../helpers/team-memory-server.js';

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
      const consistency = makeTeamMemoryReadConsistency(() => 1);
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
        const consistency = makeTeamMemoryReadConsistency(() => 1);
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
    'an update that started before a batch registered never marks it indexed, and a recall without a running update does not wait',
    () =>
      Effect.gen(function* () {
        let last = 2;
        const consistency = makeTeamMemoryReadConsistency(() => last);
        const second = yield* Deferred.make<void>();
        const first = yield* Deferred.make<void>();
        // The update of batch 2 starts first; batch 1 registers later, and its update is deferred before the
        // lexical step.
        const updateTwo = yield* Effect.forkChild(
          consistency.track(2, Effect.as(Deferred.await(second), {state: 'current' as const})),
        );
        yield* Effect.yieldNow;
        const updateOne = yield* Effect.forkChild(
          consistency.track(
            1,
            Effect.as(Deferred.await(first), {
              lexicalPending: true as const,
              repair: 'queued',
              state: 'deferred' as const,
            }),
          ),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(second, undefined);
        yield* Fiber.join(updateTwo);
        yield* Deferred.succeed(first, undefined);
        yield* Fiber.join(updateOne);

        // Batch 1 is not indexed, and no update runs, so the recall answers at once with the notice.
        const stale = yield* Effect.zip(consistency.awaitSequence(1), Clock.currentTimeMillis);
        expect(stale).toEqual(['stale', 0]);
        // A later update that finishes its lexical step covers batch 1.
        last = 3;
        yield* consistency.track(3, Effect.succeed({state: 'current' as const}));
        expect(yield* consistency.awaitSequence(1)).toBe('current');
        expect(yield* consistency.awaitSequence(3)).toBe('current');
      }),
  );

  effectIt.effect(
    'a step that applies a range of sequences keeps every sequence in it unindexed until its update ends',
    () =>
      Effect.gen(function* () {
        let last = 5;
        const consistency = makeTeamMemoryReadConsistency(() => last);
        const indexed = yield* Deferred.make<void>();
        // A reader step applies sequences 6 to 10 at once and registers one index update for them.
        const update = consistency.register(10, 6)(Effect.as(Deferred.await(indexed), {state: 'current' as const}));
        last = 10;
        const running = yield* Effect.forkChild(update);
        const inside = yield* Effect.forkChild(consistency.awaitSequence(7));
        yield* Effect.yieldNow;
        expect(inside.pollUnsafe()).toBeUndefined();
        expect(yield* consistency.awaitSequence(5)).toBe('current');
        yield* Deferred.succeed(indexed, undefined);
        yield* Fiber.join(running);
        expect(yield* Fiber.join(inside)).toBe('current');
      }),
  );

  effectIt.live(
    'server reads are current after a receipt, and a handoff is recalled only for its project and exact handoffScope, even for topics that look alike',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* ResourceStore;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-consistency-'});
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
        // Handoffs stay on the writer volume, so this case needs no share remote and no Git.
        const config = {
          bearerTokenFile: 'token',
          limits: DEFAULT_TEAM_MEMORY_LIMITS,
          shares: [{id: 'docs', remote: path.join(root, 'unused.git')}],
        };
        const writer = yield* makeTeamMemoryWriter({
          batchWindowMilliseconds: 0,
          metrics: makeTeamMemoryMetrics(),
          runtime,
          shares: [],
        });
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
        const handoff = (topic: string, text: string) =>
          call('remember_context', {kind: 'handoff', project: 'docs', text, topic});

        // Three agents save handoffs whose topics differ only in case and separators.
        const slash = yield* handoff('feature/x', 'task: slash branch parser work\nnext_step: finish the parser tests');
        const upper = yield* handoff('Feature-X', 'task: upper branch layout work\nnext_step: review the layout');
        const dash = yield* handoff('feature-x', 'task: dash branch docs work\nnext_step: publish the docs');
        const uris = EffectArray.map([slash, upper, dash], written => String(written.structured.memoryUri));
        const [uriSlash, uriUpper, uriDash] = uris;
        expect(new Set(uris).size).toBe(3);
        expect(uriSlash).toBe(serverHandoffUri(USER, 'docs', 'feature/x'));

        // Read after write: read_context and list_context are current at once, with or without minSequence.
        const sequence = Number(dash.structured.sequence);
        expect(sequence).toBeGreaterThan(0);
        expect((yield* call('read_context', {minSequence: sequence, uri: uriSlash})).text).toContain(
          'slash branch parser work',
        );
        // list_context reads the store too, so a memory that the store holds is listed at once; it accepts the receipt
        // sequence, so a client can pass it to every read.
        yield* store.write(
          {account: 'local', home, user: USER},
          NEW_URI,
          'MEMORY\nkind: durable\nstatus: active\nproject: docs\ntopic: new-note\n\nA new note.\n',
          {mode: 'upsert'},
        );
        const listed = yield* call('list_context', {
          minSequence: sequence,
          uri: EffectString.replace(/\/[^/]*$/u, '')(NEW_URI),
        });
        expect(listed.text).toContain('new-note.md');

        // Each exact scope returns only its own handoff.
        for (const [scope, own] of [
          ['feature/x', uriSlash],
          ['Feature-X', uriUpper],
          ['feature-x', uriDash],
        ] as const) {
          const scoped = yield* call('recall_context', {
            handoffScope: scope,
            minSequence: sequence,
            project: 'docs',
            query: 'branch work',
          });
          expect(scoped.text).not.toContain('Staleness notice');
          for (const uri of uris) {
            if (uri === own) expect(scoped.text).toContain(uri);
            else expect(scoped.text).not.toContain(uri);
          }
        }
        const unscoped = yield* call('recall_context', {project: 'docs', query: 'branch work'});
        expect(unscoped.text).not.toContain('handoffs/active/docs');
        // A scope must equal the topic exactly, and the project must match.
        const prefix = yield* call('recall_context', {handoffScope: 'feature/x ', project: 'docs', query: 'branch'});
        expect(prefix.text).not.toContain('handoffs/active/docs');
        const otherProject = yield* call('recall_context', {
          handoffScope: 'feature/x',
          project: 'web',
          query: 'branch',
        });
        expect(otherProject.text).not.toContain('handoffs/active/docs');

        // A server handoff never replaces a file that holds the active handoff of another topic.
        const taken = serverHandoffUri(USER, 'docs', 'taken');
        const other = 'MEMORY\nkind: handoff\nstatus: active\nproject: docs\ntopic: other\n\ntask: other work\n';
        yield* store.write({account: 'local', home, user: USER}, taken, other, {mode: 'upsert'});
        const refused = yield* call('remember_context', {
          kind: 'handoff',
          project: 'docs',
          replaceUri: taken,
          text: 'task: taken work',
          topic: 'taken',
        });
        expect(refused.text).toContain('holds the active handoff of another project or topic');
        expect(yield* store.read({account: 'local', home, user: USER}, taken)).toBe(other);

        // The agent of feature/x archives its handoff at closeout; the other two stay.
        const archived = yield* call('remember_context', {
          kind: 'handoff',
          project: 'docs',
          status: 'archived',
          text: 'task: slash branch parser work\nstatus: merged',
          topic: 'feature/x',
        });
        expect(String(archived.structured.memoryUri)).toContain('/handoffs/archived/docs/');
        const afterArchive = yield* call('recall_context', {
          handoffScope: 'feature/x',
          project: 'docs',
          query: 'branch',
        });
        expect(afterArchive.text).not.toContain('handoffs/active/docs');
        expect(
          (yield* call('recall_context', {handoffScope: 'Feature-X', project: 'docs', query: 'branch'})).text,
        ).toContain(uriUpper);
        // The old pointer reads the archived copy.
        expect((yield* call('read_context', {uri: uriSlash})).text).toContain('Relocated memory');
        // The archive and the removal of the active handoff are one journal batch, so the feed deletes it.
        expect(writer.journal.lastWriteForUri(uriSlash ?? '')).toMatchObject({
          kind: 'handoff',
          sequence: Number(archived.structured.sequence),
        });
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a server handoff infers no project from a callerCwd that is a repository on the server, and refuses codeRefs',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* ResourceStore;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-caller-cwd-'});
        const home = path.join(root, 'home');
        // A Git repository on the server file system at the path that the client sends as its callerCwd.
        const repository = path.join(root, 'server-side-repo');
        yield* fs.makeDirectory(home, {recursive: true});
        yield* fs.makeDirectory(repository, {recursive: true});
        yield* gitIn(repository, 'init', '-b', 'main');
        const runtime = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: USER,
        };
        yield* loadRecallIndexData(runtime, {includeInactive: false, validateNow: true});
        const config = {
          bearerTokenFile: 'token',
          limits: DEFAULT_TEAM_MEMORY_LIMITS,
          shares: [{id: 'docs', remote: path.join(root, 'unused.git')}],
        };
        const writer = yield* makeTeamMemoryWriter({
          batchWindowMilliseconds: 0,
          metrics: makeTeamMemoryMetrics(),
          runtime,
          shares: [],
        });
        const lines: string[] = [];
        const console = yield* Console.Console;
        const fixture = yield* makeTeamMemoryFixture({
          registerTools: server =>
            registerTeamMemoryTools(server, runtime, {
              label: 'Team memory',
              resolve: () => Effect.succeed(teamMemoryScope(config, USER)),
              writer,
            }),
          shares: ['docs'],
          writer,
        }).pipe(Effect.provideService(Console.Console, {...console, log: (...args) => lines.push(String(args[0]))}));
        const call = (args: Readonly<Record<string, unknown>>) =>
          Effect.map(
            fixture.stateless('tools/call', {arguments: args, name: 'remember_context'}, 'remember_context'),
            response => {
              const envelope = teamMemoryJsonRpc(response.body);
              const result = Predicate.isObject(envelope) ? envelope.result : undefined;
              return Predicate.isObject(result) ? result : {};
            },
          );
        const written = yield* call({
          callerCwd: repository,
          kind: 'handoff',
          text: 'task: project-less handoff\nnext_step: none',
          topic: 'caller-cwd',
        });
        expect(written.isError).not.toBe(true);
        const structured = Predicate.isObject(written.structuredContent) ? written.structuredContent : {};
        const uri = String(structured.memoryUri);
        expect(uri).not.toContain('server-side-repo');
        const stored = yield* store.read({account: 'local', home, user: USER}, uri);
        expect(stored).not.toContain('server-side-repo');
        expect(stored).not.toMatch(/^project:/mu);
        // The request log names the tool, the outcome and the change-feed sequence of the write.
        expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
          method: 'tools/call',
          outcome: 'ok',
          sequence: structured.sequence,
          tool: 'remember_context',
        });
        expect(lines[0]).not.toContain('project-less handoff');

        const cited = yield* call({
          callerCwd: repository,
          codeRefs: ['src/index.ts'],
          kind: 'handoff',
          text: 'task: cited handoff',
          topic: 'caller-cwd-cited',
        });
        expect(cited.isError).toBe(true);
        expect(JSON.stringify(cited.content)).toContain('codeRefs are not supported by the team memory server');
      }).pipe(provideTestLayer(ApplicationLayer)),
    60_000,
  );
});
