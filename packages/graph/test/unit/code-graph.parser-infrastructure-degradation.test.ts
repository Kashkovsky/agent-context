import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Context, Effect, FileSystem, Layer, Path} from 'effect';
import {TestClock} from 'effect/testing';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import {describe, expect} from 'vitest';
import {CodeGraphEmbeddingIndex} from '@threadnote/graph/embedding';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {
  CODE_GRAPH_PARSER_EXIT_DEGRADATION_LIMIT,
  CODE_GRAPH_PARSER_REPEATED_EXIT_LIMIT,
} from '@threadnote/graph/indexer/parser_extraction';
import {CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {CodeGraphMaintenanceCoordinator} from '@threadnote/graph/maintenance/coordinator';
import {
  CodeGraphParserPool,
  codeGraphParserPoolLayer,
  type CodeGraphParserPoolShape,
  type CodeGraphParserResult,
} from '@threadnote/graph/parser_worker';
import {CodeGraphObservability, CodeGraphProcessActivity} from '@threadnote/graph/runtime_ports';
import {CodeGraphStore} from '@threadnote/graph/store';
import {TreeSitterRuntime} from '@threadnote/graph/tree_sitter/runtime';
import {runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

const platform = Layer.effect(
  SystemInfo,
  Effect.gen(function* () {
    const system = yield* SystemInfo;
    const path = yield* Path.Path;
    return SystemInfo.of({
      ...system,
      developmentEntrypoint: yield* path.fromFileUrl(
        new URL('../../../../apps/threadnote/src/standalone.ts', import.meta.url),
      ),
      environment: () => ({...system.environment(), THREADNOTE_CODE_GRAPH_PARSER_WORKERS: '1'}),
    });
  }),
).pipe(Layer.provideMerge(citationPlatformLayer));
const ports = Layer.mergeAll(
  Layer.succeed(CodeGraphProcessActivity, {withActivity: (_role, _operation, program) => program}),
  Layer.succeed(CodeGraphObservability, {
    makeBuildReporter: () =>
      Effect.succeed({
        observeExtractedFactBytes: () => Effect.void,
        observeInventory: () => Effect.void,
        observeOverlay: () => Effect.void,
        progress: () => Effect.void,
        terminal: () => Effect.void,
      }),
    makeWorksetReporter: Effect.succeed({
      failure: () => Effect.void,
      progress: () => Effect.void,
      terminal: () => Effect.void,
    }),
    backgroundFailure: () => Effect.void,
  }),
  Layer.succeed(CodeGraphEmbeddingIndex, {
    check: () => Effect.succeed({state: 'unavailable' as const, reason: 'vectors disabled in fixture'}),
    ensure: () => Effect.die('Structural fixture must not run embedding inference'),
    search: () => Effect.die('Structural fixture must not run query inference'),
  }),
  FetchHttpClient.layer,
);
const base = Layer.mergeAll(platform, ports);
const storeLayer = CodeGraphStore.layer.pipe(Layer.provideMerge(base));
const dependencies = Layer.mergeAll(
  CodeGraphMaintenanceCoordinator.layer.pipe(Layer.provideMerge(storeLayer)),
  CodeGraphParserPool.layer.pipe(Layer.provideMerge(base)),
  TreeSitterRuntime.layer.pipe(Layer.provideMerge(base)),
  CodeGraphLanguagePackRegistry.layer,
);

type File = Parameters<CodeGraphParserPoolShape['extract']>[0];
/** How a scripted worker treats each attempt of a file: `ok` parses it, a reason degrades it as that failure. */
type Attempt = 'ok' | 'spawn' | 'spawn-unproven' | 'spawn-native-refused' | 'spawn-native-asset' | 'exit';

const index = (fileCount: number, script: (path: string, attempt: number) => Attempt) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* CodeGraphStore;
    const parser = yield* CodeGraphParserPool;
    const root = yield* fs.makeTempDirectoryScoped({prefix: 'graph-parser-infrastructure-'});
    const repository = path.join(root, 'repository');
    const home = path.join(root, 'home');
    yield* fs.makeDirectory(repository);
    yield* fs.makeDirectory(home);
    // The broken pool locks its parser slots in its own home, so it never waits for a slot that the real pool holds.
    const brokenHome = path.join(root, 'broken-home');
    yield* fs.makeDirectory(brokenHome);
    const git = (args: readonly string[]) => runCommandEffect('git', ['-C', repository, ...args]);
    yield* git(['init', '--quiet']);
    for (let file = 0; file < fileCount; file++)
      yield* fs.writeFileString(
        path.join(repository, `module_${file}.py`),
        `def answer_${file}():\n    return ${file}\n`,
      );
    yield* git(['add', '.']);
    yield* git([
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'initial',
    ]);
    // A real pool whose workers never start gives the exact degraded result of a worker failure.
    const broken = Context.get(
      yield* Layer.build(
        codeGraphParserPoolLayer({
          capacity: 1,
          spawnWorker: () => {
            throw new Error('fixture worker cannot start');
          },
        }),
      ),
      CodeGraphParserPool,
    );
    const attempts = new Map<string, number>();
    const scripted =
      (extract: (file: File) => ReturnType<CodeGraphParserPoolShape['extract']>) =>
      (file: File): ReturnType<CodeGraphParserPoolShape['extract']> => {
        const attempt = attempts.get(file.path) ?? 0;
        attempts.set(file.path, attempt + 1);
        const outcome = script(file.path, attempt);
        return outcome === 'ok'
          ? extract(file)
          : broken
              .extract(file, brokenHome)
              .pipe(
                Effect.map(
                  result =>
                    (outcome === 'spawn-unproven'
                      ? {...result, degradationReason: 'spawn', startFailure: 'ownership-unknown:close-timeout'}
                      : outcome === 'spawn-native-refused'
                        ? {...result, degradationReason: 'spawn', startFailure: 'native-image-mismatch'}
                        : outcome === 'spawn-native-asset'
                          ? {...result, degradationReason: 'spawn', startFailure: 'native-missing-asset'}
                          : {...result, degradationReason: outcome}) satisfies CodeGraphParserResult,
                ),
              );
      };
    const scriptedParser = CodeGraphParserPool.of({
      ...parser,
      extract: (file, threadnoteHome) => scripted(value => parser.extract(value, threadnoteHome))(file),
      withParserSlot: (threadnoteHome, files, use, lane) =>
        parser.withParserSlot(threadnoteHome, files, extract => use(scripted(extract)), lane),
    });
    const indexer = Context.get(
      yield* Layer.build(Layer.fresh(CodeGraphIndexer.layer)).pipe(
        Effect.provideService(CodeGraphParserPool, scriptedParser),
      ),
      CodeGraphIndexer,
    );
    const summary = yield* indexer
      .index({cwd: repository, threadnoteHome: home, sourceOnly: true, vectorPolicy: 'off'})
      .pipe(Effect.result);
    if (summary._tag === 'Failure') return {_tag: 'Failed' as const, attempts, error: String(summary.failure)};
    const layout = codeGraphLayout(
      path,
      home,
      summary.success.identity.checkoutId,
      summary.success.identity.worktreeId,
    );
    const graph = yield* store.loadGraph(layout.databasePath, summary.success.snapshot.id);
    return {
      _tag: 'Published' as const,
      attempts,
      degraded: EffectArray.filter(graph.symbols, symbol => symbol.resolutionDomain === 'degraded').length,
    };
  });

describe('parser infrastructure degradation', () => {
  effectIt.layer(dependencies)('with the indexer dependencies', it => {
    it.effect.each([
      {
        name: 'an unproven earlier worker blocks every parser worker start',
        files: 3,
        script: () => 'spawn-unproven' as const,
        error: /could not start for \S+ \(ownership-unknown:close-timeout\).*Retry the index/su,
      },
      {
        name: 'a native compiler asset fault keeps the retry and then stops the build',
        files: 1,
        script: () => 'spawn-native-asset' as const,
        error: /could not start for \S+ \(native-missing-asset\).*Retry the index/su,
      },
      {
        name: 'more distinct files than the bound crash a worker that a fresh worker then parses',
        files: CODE_GRAPH_PARSER_EXIT_DEGRADATION_LIMIT + 1,
        script: (_path: string, attempt: number) => (attempt === 0 ? ('exit' as const) : ('ok' as const)),
        error: /exited unexpectedly for 17 distinct files that a fresh worker then parsed.*Retry the index/su,
      },
      {
        name: 'more distinct files than the repeated-crash bound crash every fresh worker',
        files: CODE_GRAPH_PARSER_REPEATED_EXIT_LIMIT + 1,
        script: () => 'exit' as const,
        error: /exited unexpectedly for 257 distinct files, also on a fresh worker.*Retry the index/su,
      },
    ])('fails the build retryably instead of publishing a degraded graph when $name', ({files, script, error}) =>
      Effect.gen(function* () {
        const result = yield* index(files, script);
        expect(result).toMatchObject({_tag: 'Failed', error: expect.stringMatching(error)});
      }).pipe(TestClock.withLive),
    );

    it.effect('retries a worker that could not start after a backoff and publishes complete facts', () =>
      Effect.gen(function* () {
        const result = yield* index(2, (path, attempt) => (path === 'module_0.py' && attempt < 2 ? 'spawn' : 'ok'));
        expect(result).toMatchObject({_tag: 'Published', degraded: 0});
        expect(result.attempts.get('module_0.py')).toBe(3);
      }).pipe(TestClock.withLive),
    );

    it.effect('retries a transient worker failure once and publishes complete facts', () =>
      Effect.gen(function* () {
        const result = yield* index(3, (path, attempt) =>
          attempt > 0 ? 'ok' : path === 'module_0.py' ? 'spawn' : path === 'module_1.py' ? 'exit' : 'ok',
        );
        expect(result).toMatchObject({_tag: 'Published', degraded: 0});
        expect(result.attempts.get('module_0.py')).toBe(2);
        expect(result.attempts.get('module_2.py')).toBe(1);
      }).pipe(TestClock.withLive),
    );

    it.effect('keeps a kernel-refused native compiler as a per-file degradation, also after a retry', () =>
      Effect.gen(function* () {
        // A first refusal is not retried; a retry that the compiler image refusal ends keeps its degradation.
        const result = yield* index(3, (path, attempt) =>
          path === 'module_0.py'
            ? 'spawn-native-refused'
            : path === 'module_1.py' && attempt === 0
              ? 'spawn'
              : path === 'module_1.py'
                ? 'spawn-native-refused'
                : 'ok',
        );
        expect(result).toMatchObject({_tag: 'Published', degraded: 2});
        expect(result.attempts.get('module_0.py')).toBe(1);
        expect(result.attempts.get('module_1.py')).toBe(2);
      }).pipe(TestClock.withLive),
    );

    it.effect('keeps files that crash a fresh worker again as recorded per-file degradations', () =>
      Effect.gen(function* () {
        const crashingFiles = CODE_GRAPH_PARSER_EXIT_DEGRADATION_LIMIT + 1;
        const result = yield* index(crashingFiles, () => 'exit');
        expect(result).toMatchObject({_tag: 'Published', degraded: crashingFiles});
      }).pipe(TestClock.withLive),
    );
  });
});
