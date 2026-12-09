import {nativeVectorTestsEnabled} from '@threadnote/testing/native-vector-fixture';
import {stepRecallVectorPreparation} from '../../src/background/vector-step.js';
import {readRecallEmbeddingDemand} from '../../src/background/demand.js';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {Array as EffectArray} from 'effect';
import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import fc from 'fast-check';
import type {RecallCandidate} from '@threadnote/recall/rank';
import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Database} from 'bun:sqlite';
import {Deferred, Effect, Fiber, FileSystem, Layer, Logger, Option, Path, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import {LocalModelRuntime} from '@threadnote/inference/engine/local-model-runtime';
import {BUILTIN_MODEL_MANIFESTS} from '@threadnote/inference/models/builtin';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {selectLocalModel} from '@threadnote/inference/models/selection';
import {LocalModelStore, type LocalModelStoreShape} from '@threadnote/inference/models/store';
import {
  currentRecallCorpusGeneration,
  expireRecallIndexValidation,
  loadRecallIndexData,
} from '@threadnote/recall/index';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import {loadMcpRecallSemanticScoresResult} from '@threadnote/recall/semantic_scores';
import {ensureVectorIndex, vectorIndexDatabaseFilename, vectorIndexStatus} from '@threadnote/recall/vector-index';
import {selectedSemanticScores, vectorIndexGenerationReadiness} from '@threadnote/recall/vector/semantic-read';
import {TestError} from '@threadnote/testing/test-error';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const platformServicesLayer = Layer.merge(BunServices.layer, cryptoLayer);

const manifest = Option.getOrUndefined(
  EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, model => model.id === 'bge-small-en-v1.5-q8'),
)!;
const systemLayer = SystemInfo.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'vector-scope-upgrade.test.ts'}),
      Layer.succeed(ChildEnvironmentPolicy, {
        preserveIntendedChild: environment => ({...environment}),
        sanitizeExternal: environment => ({...environment}),
      }),
    ),
  ),
);
const modelStore = Layer.succeed(
  LocalModelStore,
  LocalModelStore.of({
    install: () => Effect.die('Unexpected model installation'),
    path: home => `${home}/models/fake.gguf`,
    remove: () => Effect.succeed(false),
    status: home => Effect.succeed(installation(home)),
    verify: home => Effect.succeed(installation(home)),
  } satisfies LocalModelStoreShape),
);
const base = Layer.mergeAll(platformServicesLayer, systemLayer, LocalModelCatalog.layer([manifest]), modelStore);

function installation(home: string) {
  return {
    bytes: manifest.size,
    installed: true,
    modelId: manifest.id,
    partialBytes: 0,
    path: `${home}/models/fake.gguf`,
    verified: true,
  };
}
function database<A>(home: string, use: (database: Database) => A) {
  return Effect.acquireUseRelease(
    Effect.sync(() => new Database(`${home}/indexes/vectors/${manifest.id}/${vectorIndexDatabaseFilename()}`)),
    handle => Effect.sync(() => use(handle)),
    handle => Effect.sync(() => handle.close()),
  );
}
function legacyScopeMapping(home: string) {
  return database(home, handle => {
    const columns = handle.query<{name: string}, []>('PRAGMA table_info(vector_generations)').all();
    if (EffectArray.some(columns, column => column.name === 'scope_mapping_version')) {
      handle.exec('ALTER TABLE vector_generations DROP COLUMN scope_mapping_version');
    }
    handle.query('UPDATE vector_chunks SET project = ?').run('communication-style');
    handle.query('UPDATE vector_generations SET job_id = ?').run(Effect2.pipe('b', EffectString.repeat(64)));
  });
}
function withRuntime<A, E, R>(use: (embedded: string[]) => Effect.Effect<A, E, R>) {
  return Effect.scoped(
    Effect.gen(function* () {
      const embedded: string[] = [];
      const context = yield* Layer.build(
        Layer.succeed(
          LocalModelRuntime,
          LocalModelRuntime.of({
            diagnostics: Effect.succeed({backend: 'fake', buildType: 'prebuilt', cpuMathCores: 1}),
            embedMany: ({inputs}) =>
              Effect.sync(() => {
                embedded.push(...inputs);
                return EffectArray.map(inputs, () => [1, ...new Array<number>(manifest.dimensions - 1).fill(0)]);
              }),
            generate: () => Effect.die('Unexpected generation'),
            rerank: () => Effect.die('Unexpected reranking'),
          }),
        ),
      );
      return yield* use(embedded).pipe(Effect.provide(context));
    }),
  );
}

describe('vector scope mapping upgrades', () => {
  effectIt.layer(base)(it => {
    it.effect.skipIf(!nativeVectorTestsEnabled)(
      'refreshes a populated legacy generation through MCP with an unchanged lexical corpus',
      () =>
        withRuntime(embedded =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const home = yield* fs.makeTempDirectoryScoped({prefix: 'vector-scope-upgrade-'});
            const manifestPath = path.join(home, 'seed-manifest.yaml');
            yield* fs.writeFileString(manifestPath, JSON.stringify({version: 1, projects: []}));
            const relative = 'memories/preferences/communication-style/concise.md';
            const preferencePath = path.join(home, 'data/local/user/tester', relative);
            yield* fs.makeDirectory(path.dirname(preferencePath), {recursive: true});
            const content =
              'MEMORY\nkind: preference\nstatus: active\nproject: communication-style\ntopic: concise\nsource_agent_client: test\ntimestamp: 2026-08-01T00:00:00.000Z\n\nUse brief sentences.';
            yield* fs.writeFileString(preferencePath, content);
            const config = {account: 'local', agentContextHome: home, manifestPath, user: 'tester'};
            yield* selectLocalModel(home, yield* LocalModelCatalog, 'embedding', manifest.id);
            const index = yield* loadRecallIndexData(config, {includeInactive: false});
            expect(index.candidates).toHaveLength(1);
            const old = yield* ensureVectorIndex(config, manifest, index.candidates, {
              corpusGeneration: index.generation,
            });
            yield* legacyScopeMapping(home);
            expect(yield* currentRecallCorpusGeneration(config)).toEqual(Option.some(index.generation));
            expect(yield* vectorIndexGenerationReadiness(home, manifest, index.generation)).toBe('stale');
            expect(yield* vectorIndexStatus(home, manifest)).toMatchObject({ready: true, generation: old.generation});
            expect((yield* selectedSemanticScores(config, 'brief sentences'))?.size).toBe(1);
            const beforeRefresh = embedded.length;
            const eligibility = {
              kind: 'candidate-policy' as const,
              authority: 'any' as const,
              projects: {mode: 'allow-projects-and-projectless' as const, projects: ['workspace-project']},
            };
            const first = yield* loadMcpRecallSemanticScoresResult(config, 'brief sentences', 5, eligibility);
            expect(first.status).toBe('unavailable');
            expect(Option.getOrUndefined(first.result.warning)).toContain('refresh');
            expect((yield* readRecallEmbeddingDemand(config))?.desired).toBeDefined();
            for (let unit = 0; unit < 50; unit++) {
              if ((yield* stepRecallVectorPreparation(config, manifest, Effect.succeed(true))).state === 'current')
                break;
            }
            expect(yield* vectorIndexGenerationReadiness(home, manifest, index.generation)).toBe('current');
            expect(embedded).toHaveLength(beforeRefresh);
            const next = yield* loadMcpRecallSemanticScoresResult(config, 'brief sentences', 5, eligibility);
            expect(next.status).toBe('available');
            expect(Option.getOrUndefined(next.result.scores)?.size).toBe(1);
            expect(yield* database(home, handle => handle.query('SELECT project FROM vector_chunks').all())).toEqual([
              {project: null},
            ]);
            expect(yield* currentRecallCorpusGeneration(config)).toEqual(Option.some(index.generation));
            expect(yield* fs.readFileString(preferencePath)).toBe(content);
          }),
        ).pipe(TestClock.withLive),
    );

    it.effect.skipIf(!nativeVectorTestsEnabled)(
      'keeps version-zero vectors readable when a mapping upgrade fails before activation',
      () =>
        withRuntime(embedded =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const home = yield* fs.makeTempDirectoryScoped({prefix: 'vector-scope-upgrade-failure-'});
            const config = {agentContextHome: home};
            const candidates: RecallCandidate[] = [
              {
                kind: 'preference',
                fields: {project: 'communication-style'},
                text: 'Use brief sentences.',
                uri: 'threadnote://resources/repos/fixture/preference.md',
              },
            ];
            yield* selectLocalModel(home, yield* LocalModelCatalog, 'embedding', manifest.id);
            const old = yield* ensureVectorIndex(config, manifest, candidates, {corpusGeneration: 'unchanged'});
            yield* legacyScopeMapping(home);
            const embeddedBeforeUpgrade = embedded.length;
            const failed = yield* ensureVectorIndex(config, manifest, candidates, {
              corpusGeneration: 'unchanged',
              onProgress: progress =>
                progress.phase === 'activating'
                  ? Effect.fail(TestError.make({message: 'paused upgrade'}))
                  : Effect.void,
            }).pipe(Effect.result);
            expect(failed._tag).toBe('Failure');
            expect(embedded).toHaveLength(embeddedBeforeUpgrade);
            expect(
              yield* database(home, handle =>
                handle
                  .query('SELECT scope_mapping_version FROM vector_generations WHERE generation = ?')
                  .get(old.generation ?? null),
              ),
            ).toEqual({scope_mapping_version: 0});
            expect(yield* vectorIndexGenerationReadiness(home, manifest, 'unchanged')).toBe('stale');
            expect(yield* vectorIndexStatus(home, manifest)).toMatchObject({ready: true, generation: old.generation});
            expect((yield* selectedSemanticScores(config, 'brief sentences'))?.size).toBe(1);
          }),
        ).pipe(TestClock.withLive),
    );

    fcEffectProp(
      it,
      'legacy mapping migration equals a clean build and is idempotent without re-embedding',
      {
        entries: fc.array(
          fc.record({
            preference: fc.boolean(),
            project: fc.constantFrom('communication-style', 'coding-style', 'workflow-style'),
          }),
          {minLength: 1, maxLength: 4},
        ),
      },
      ({entries}) =>
        withRuntime(embedded =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const home = yield* fs.makeTempDirectoryScoped({prefix: 'vector-scope-upgrade-property-'});
            const cleanHome = yield* fs.makeTempDirectoryScoped({prefix: 'vector-scope-clean-property-'});
            const candidates: RecallCandidate[] = EffectArray.map(entries, (entry, index) => ({
              kind: entry.preference ? 'preference' : 'durable',
              fields: {project: entry.project},
              text: `# Entry ${index}\n\nStable source ${index}.`,
              uri: `threadnote://resources/repos/fixture/${index}.md`,
            }));
            const config = {agentContextHome: home};
            yield* selectLocalModel(home, yield* LocalModelCatalog, 'embedding', manifest.id);
            yield* selectLocalModel(cleanHome, yield* LocalModelCatalog, 'embedding', manifest.id);
            const before = yield* ensureVectorIndex(config, manifest, candidates, {
              corpusGeneration: 'unchanged-corpus',
            });
            yield* legacyScopeMapping(home);
            yield* database(home, handle => {
              for (const candidate of candidates)
                handle
                  .query('UPDATE vector_chunks SET project = ? WHERE uri = ?')
                  .run(candidate.fields!.project!, candidate.uri);
            });
            const embeddedBeforeMigration = embedded.length;
            const migrated = yield* ensureVectorIndex(config, manifest, candidates, {
              corpusGeneration: 'unchanged-corpus',
            });
            expect(migrated).toMatchObject({embeddedChunkCount: 0, reusedChunkCount: candidates.length});
            expect(migrated.generation).not.toBe(before.generation);
            const repeated = yield* ensureVectorIndex(config, manifest, candidates, {
              corpusGeneration: 'unchanged-corpus',
            });
            expect(repeated.generation).toBe(migrated.generation);
            expect(embedded).toHaveLength(embeddedBeforeMigration);
            expect(yield* vectorIndexGenerationReadiness(home, manifest, 'unchanged-corpus')).toBe('current');
            const rows = (directory: string) =>
              database(directory, handle =>
                handle
                  .query(
                    'SELECT chunks.uri, chunks.project, hex(value.vector) AS vector FROM vector_chunks AS chunks JOIN vector_values AS value ON value.id = chunks.vector_id ORDER BY chunks.uri',
                  )
                  .all(),
              );
            const actual = yield* rows(home);
            const actualRows = yield* Schema.decodeUnknownEffect(
              Schema.Array(Schema.Struct({project: Schema.NullOr(Schema.String)})),
            )(actual);
            const actualProjects = EffectArray.map(actualRows, row => row.project);
            expect(actualProjects).toEqual(
              EffectArray.map(entries, entry => (entry.preference ? null : entry.project)),
            );
            yield* ensureVectorIndex({agentContextHome: cleanHome}, manifest, candidates, {
              corpusGeneration: 'unchanged-corpus',
            });
            expect(actual).toEqual(yield* rows(cleanHome));
            expect(
              yield* database(home, handle => handle.query('SELECT COUNT(*) AS count FROM vector_generations').get()),
            ).toEqual({count: 1});
          }),
        ).pipe(TestClock.withLive),
      // Each case runs four vector index passes (three builds) in two fresh homes. Windows CI runners take 5-33 s for the
      // 12 cases (macOS: 1-6 s), so the 30 s default is too tight there.
      {fastCheck: {numRuns: 12}, timeout: 90_000},
    );
  });
});

describe('MCP recall generation races', () => {
  effectIt.layer(base)(it => {
    const generationRace = (updates: readonly string[]) =>
      withRuntime(embedded =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({prefix: 'mcp-corpus-query-race-'});
          const manifestPath = path.join(home, 'manifest.json');
          yield* fs.writeFileString(manifestPath, JSON.stringify({version: 1, projects: []}));
          const resource = path.join(home, 'data/local/resources/repos/fixture/fact.md');
          const uri = 'threadnote://resources/repos/fixture/fact.md';
          const original = '# Controlled fact\n\nOriginal synthetic evidence.\n';
          let changed = original;
          yield* fs.makeDirectory(path.dirname(resource), {recursive: true});
          yield* fs.writeFileString(resource, original);
          const config = {account: 'local', agentContextHome: home, manifestPath, user: 'tester'};
          yield* selectLocalModel(home, yield* LocalModelCatalog, 'embedding', manifest.id);
          const index = yield* loadRecallIndexData(config, {includeInactive: false});
          yield* ensureVectorIndex(config, manifest, index.candidates, {corpusGeneration: index.generation});
          const initialInputs = embedded.length;
          const runtime = yield* LocalModelRuntime;
          const embeddingStarted = yield* Deferred.make<void>();
          const releaseEmbedding = yield* Deferred.make<void>();
          let firstQuery = true;
          const queryRuntime = LocalModelRuntime.of({
            ...runtime,
            embedMany: args =>
              Effect.gen(function* () {
                if (firstQuery) {
                  firstQuery = false;
                  yield* Deferred.succeed(embeddingStarted, undefined);
                  yield* Deferred.await(releaseEmbedding);
                }
                return yield* runtime.embedMany(args);
              }),
          });
          const query = yield* loadMcpRecallSemanticScoresResult(config, 'synthetic evidence', 5).pipe(
            Effect.provideService(LocalModelRuntime, queryRuntime),
            Effect.forkChild,
          );
          yield* Deferred.await(embeddingStarted);
          for (const [index, update] of updates.entries()) {
            changed = `# Controlled fact\n\nChanged synthetic evidence ${index}: ${update}.\n`;
            yield* fs.writeFileString(resource, changed);
            yield* expireRecallIndexValidation(home, false, [uri]);
          }
          yield* Deferred.succeed(releaseEmbedding, undefined);
          const result = yield* Fiber.join(query);
          expect(result.status, Option.getOrUndefined(result.result.warning)).toBe('unavailable');
          expect(Option.isNone(result.result.scores)).toBe(true);
          // Query embedding may finish, but changed document vectors must stay queued.
          expect(embedded).toHaveLength(initialInputs + 1);
          expect((yield* readRecallEmbeddingDemand(config))?.desired).toBeDefined();
          // The isolated package fixture has no automatic worker. Drive its lexical
          // preparation and bounded vector units explicitly after the queued result.
          const current = yield* loadRecallIndexData(config, {includeInactive: false});
          expect(current.generation).not.toBe(index.generation);
          expect(yield* vectorIndexGenerationReadiness(home, manifest, current.generation)).toBe('stale');
          for (let unit = 0; unit < 50; unit++) {
            if ((yield* stepRecallVectorPreparation(config, manifest, Effect.succeed(true))).state === 'current') break;
          }
          expect(yield* vectorIndexGenerationReadiness(home, manifest, current.generation)).toBe('current');
          expect(Option.getOrUndefined(result.result.warning)).toContain('background refresh');
          expect((yield* loadMcpRecallSemanticScoresResult(config, 'synthetic evidence', 5)).status).toBe('available');
          expect(yield* fs.readFileString(resource)).toBe(changed);
        }),
      ).pipe(TestClock.withLive);
    describe.skipIf(!nativeVectorTestsEnabled)('native corpus race qualification', () => {
      it.effect('schedules current evidence when the corpus advances during query embedding', () =>
        generationRace(['controlled update']),
      );
      it.effect(
        'finite corpus mutations never return stale semantic scores and converge to the latest generation',
        () => generationRace(['alpha βeta 😀', '', '# Updated heading\n\nChanged evidence.', 'final delta 😀']),
      );
    });
    fcEffectProp(
      it,
      'canonical refresh warnings identify their emitter without exposing arbitrary failure payloads',
      {payload: fc.string({maxLength: 200})},
      ({payload}) =>
        withRuntime(() =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const home = yield* fs.makeTempDirectoryScoped({prefix: 'canonical-refresh-warning-'});
            yield* selectLocalModel(home, yield* LocalModelCatalog, 'embedding', manifest.id);
            const store = yield* LocalModelStore;
            const logs: string[] = [];
            const logger = Logger.make<unknown, void>(options => {
              logs.push(String(options.message));
            });
            const result = yield* refreshRecallDerivedIndexesAfterCanonicalMutation(
              {account: 'local', agentContextHome: home, user: 'tester'},
              [],
            ).pipe(
              Effect.provideService(LocalModelStore, LocalModelStore.of({...store, status: () => Effect.die(payload)})),
              Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
            );
            expect(result.state).toBe('deferred');
            expect(logs).toEqual([
              'Canonical memory was committed, but derived recall indexes could not be refreshed [recall-refresh:deferred]. Run threadnote repair.',
            ]);
          }),
        ).pipe(TestClock.withLive),
      {fastCheck: {numRuns: 10}},
    );
  });
});
