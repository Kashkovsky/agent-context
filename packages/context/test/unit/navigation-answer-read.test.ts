import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Record as EffectRecord,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import {describe, expect, it as plainIt} from 'vitest';
import {CodeGraphEmbeddingIndex} from '@threadnote/graph/embedding';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {CodeGraphQueryService, observationFromCodeGraphStatus} from '@threadnote/graph/query';
import {CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {CodeGraphMaintenanceCoordinator} from '@threadnote/graph/maintenance/coordinator';
import {CodeGraphParserPool} from '@threadnote/graph/parser_worker';
import {CodeGraphObservability, CodeGraphProcessActivity} from '@threadnote/graph/runtime_ports';
import {CodeGraphStore} from '@threadnote/graph/store';
import {TreeSitterRuntime} from '@threadnote/graph/tree_sitter/runtime';
import {runCommandEffect} from '@threadnote/platform/command';
import {makeReadDeadline} from '@threadnote/platform/read_deadline';
import {SystemInfo} from '@threadnote/platform/system';
import {citationPlatformLayer} from '../helpers/citation-platform.js';
import {assembleNavigationAnswer} from '../../src/navigation/assemble.js';
import {admitNavigationRead, namedSeedIds, readNavigationEvidence} from '../../src/navigation/read.js';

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
    check: () => Effect.succeed({state: 'unavailable' as const, reason: 'fixture vectors disabled'}),
    ensure: () => Effect.die('No model in navigation read fixture'),
    search: () => Effect.succeed(new Map()),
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

/** A repository with no project manifest, where `hub` has more than eight structural neighbours. */
const CALLERS = 10;
const source = EffectArray.join(
  [
    'def hub(path):',
    '    return path',
    '',
    ...EffectArray.flatMap(EffectArray.range(0, CALLERS - 1), index => [
      `def caller_${index}(path):`,
      '    return hub(path)',
      '',
    ]),
  ],
  '\n',
);

/** A committed repository with these files, indexed once into a fresh home. */
const prepared = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({prefix: 'navigation-read-'});
    const cwd = path.join(root, 'repository');
    const home = path.join(root, 'home');
    yield* fs.makeDirectory(cwd);
    yield* fs.makeDirectory(home);
    for (const [name, text] of EffectRecord.toEntries(files)) yield* fs.writeFileString(path.join(cwd, name), text);
    const git = (args: readonly string[]) => runCommandEffect('git', ['-C', cwd, ...args]);
    yield* git(['init', '--quiet']);
    yield* git(['add', '.']);
    yield* git([
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fixture',
    ]);
    const indexer = Context.get(yield* Layer.build(CodeGraphIndexer.layer), CodeGraphIndexer);
    yield* indexer.index({cwd, threadnoteHome: home, sourceOnly: true, vectorPolicy: 'off'});
    const query = Context.get(
      yield* Layer.build(CodeGraphQueryService.layer).pipe(Effect.provideService(CodeGraphIndexer, indexer)),
      CodeGraphQueryService,
    );
    const config = {
      account: 'local',
      agentContextHome: home,
      agentId: 'fixture',
      manifestPath: path.join(home, 'manifest.yaml'),
      user: 'fixture',
    };
    const read = (
      task: string,
      codeRefs: readonly string[] = [],
      followUp?: readonly {readonly nodeId: string; readonly path: string}[],
    ) =>
      Effect.gen(function* () {
        const deadline = yield* makeReadDeadline(30_000);
        const baseDeadline = yield* makeReadDeadline(30_000);
        return yield* readNavigationEvidence(
          config,
          {
            scope: {kind: 'repository', callerCwd: cwd},
            task,
            codeRefs,
            maximumEstimatedTokens: 1250,
            ...(followUp === undefined ? {} : {followUp}),
          },
          deadline,
          baseDeadline,
        ).pipe(Effect.provideService(CodeGraphQueryService, query));
      });
    return {cwd, home, query, read};
  });

/** A Go route: two commands call a guarded write; one test calls it and one test only shares the name. */
const GO = {
  'go.mod': 'module example.test/notes\n\ngo 1.27.0\n',
  'store.go':
    'package notes\n\nimport "os"\n\nfunc SaveNote(path string, text string, persist bool) error {\n\tif persist {\n\t\tif err := os.WriteFile(path, []byte(text), 0o600); err != nil {\n\t\t\treturn err\n\t\t}\n\t}\n\treturn nil\n}\n',
  'commands.go':
    'package notes\n\nfunc SaveCommand(path string, text string) error {\n\treturn SaveNote(path, text, true)\n}\n\nfunc PreviewCommand(path string, text string) error {\n\treturn SaveNote(path, text, false)\n}\n',
  'labels.go': 'package notes\n\nfunc SaveNoteLabel(text string) string {\n\treturn "label: " + text\n}\n',
  'store_test.go':
    'package notes\n\nimport "testing"\n\nfunc TestNoteIsSaved(t *testing.T) {\n\tif SaveNote("unused", "note", false) != nil {\n\t\tt.Fatal("saved")\n\t}\n}\n',
  'labels_test.go':
    'package notes\n\nimport "testing"\n\nfunc TestSaveNoteLabel(t *testing.T) {\n\tif SaveNoteLabel("x") == "" {\n\t\tt.Fatal("label")\n\t}\n}\n',
};

effectIt.layer(dependencies)('navigation read from a prepared graph', it => {
  describe('readNavigationEvidence', () => {
    it.effect('answers a project-less request and a code ref with more than eight neighbours', () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const {cwd, home, query, read} = yield* prepared({'hub.py': source});
          const status = yield* query.status(home, cwd, {requestMaintenance: false});
          const found = yield* query.inspect({
            cwd,
            threadnoteHome: home,
            operation: 'query',
            query: 'hub',
            nodeLimit: 4,
            edgeLimit: 4,
            refresh: false,
            requestMaintenance: false,
            strictFreshness: false,
            statusObservation: observationFromCodeGraphStatus(status),
          });
          const hub = Option.getOrThrow(EffectArray.findFirst(found.nodes, node => node.name === 'hub'));
          const task = 'Which function returns the path for every caller?';
          const taskOnly = yield* read(task);
          expect(taskOnly.status).toBe('ok');
          if (taskOnly.status !== 'ok') return;
          expect(taskOnly.input.scope.project).toBe('repository');
          // Ten callers fit the edge budget: the discovery is not cut after its first edges.
          expect(taskOnly.input.gaps ?? []).not.toContain('task-edge-cap-reached');
          // A cleanly parsed Python file without a write call is a complete answer, not a missing capability.
          expect(taskOnly.input.gaps ?? []).not.toContain('navigation-fact-capability-missing');
          // The fixture has no Git remote: the strict worker reply must not carry an undefined optional key.
          expect(taskOnly.identity).not.toHaveProperty('remoteIdentity');
          expect(taskOnly.repositoryIdentityKind).toBe('local');
          // The lane derives the read's size-scaled deadline from the ready snapshot's symbol count.
          expect(taskOnly.readySymbolCount).toBe(status.readySnapshot?.symbolCount);
          expect(admitNavigationRead(taskOnly)).toBe(taskOnly);
          const anchored = yield* read(task, [hub.id]);
          expect(anchored.status).toBe('ok');
          if (anchored.status !== 'ok') return;
          expect(anchored.input.candidates.length).toBeGreaterThan(8);
          expect(anchored.input.target).toEqual({kind: 'anchors', candidateIds: [hub.id]});
          expect(admitNavigationRead(anchored)).toBe(anchored);
        }),
      ),
    );

    it.effect('keeps the fact capability gap when the parser recovered from a syntax error', () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const {read} = yield* prepared({'hub.py': `${source}\ndef broken(:\n    return\n`});
          const evidence = yield* read('Which function returns the path for every caller?');
          expect(evidence.status).toBe('ok');
          if (evidence.status !== 'ok') return;
          expect(evidence.input.gaps ?? []).toContain('navigation-fact-capability-missing');
        }),
      ),
    );

    it.effect('keeps tests out of production roles, finds the entrypoints and proves the guarded write', () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const {read} = yield* prepared(GO);
          const evidence = yield* read('How does the save command reach the stored note file?');
          expect(evidence.status).toBe('ok');
          if (evidence.status !== 'ok') return;
          const answer = assembleNavigationAnswer(evidence.input);
          const paths = (role: string) => {
            const result = EffectArray.findFirst(answer.roles, entry => entry.role === role);
            if (Option.isNone(result)) return [];
            return EffectArray.flatMap(result.value.nodeIds, id => {
              const node = EffectArray.findFirst(answer.nodes, entry => entry.id === id);
              if (Option.isNone(node)) return [];
              const file = EffectArray.findFirst(answer.sources, entry => entry.id === node.value.sourceId);
              return Option.isNone(file) ? [] : [`${file.value.path}:${node.value.startLine}`];
            });
          };
          for (const role of ['entrypoint', 'implementation', 'effects'])
            expect(EffectArray.filter(paths(role), at => EffectString.includes('_test.go')(at))).toEqual([]);
          expect(paths('entrypoint')).toEqual(expect.arrayContaining(['commands.go:3', 'commands.go:7']));
          expect(paths('implementation')[0]).toBe('store.go:5');
          expect(paths('tests')[0]).toBe('store_test.go:5');
          // The write call has no resolved target, yet its proof closes and survives the parent's admission.
          expect(paths('effects')).toEqual(['store.go:5']);
          expect(evidence.input.gaps ?? []).not.toContain('navigation-fact-capability-missing');
          expect(EffectArray.map(evidence.proofLocators, locator => locator.accepted.proof.local)).toEqual([
            'os.WriteFile',
          ]);
          expect(admitNavigationRead(evidence)).toBe(evidence);
          // A warm follow-up reads only the effect owner, and still finds the write proof on its library call.
          const owner = evidence.proofLocators[0].accepted.proof.ownerId;
          const followUp = yield* read('', [], [{nodeId: owner, path: 'store.go'}]);
          expect(followUp.status).toBe('ok');
          if (followUp.status !== 'ok') return;
          expect(EffectArray.map(followUp.proofLocators, locator => locator.accepted.proof.ownerId)).toEqual([owner]);
          expect(admitNavigationRead(followUp)).toBe(followUp);
        }),
      ),
    );
  });
});

plainIt('keeps the brief seed order for named seeds: score first, then id, and the top four', () => {
  const node = (id: string, score: number) => ({id, score});
  expect(namedSeedIds([node('e', 1), node('c', 3), node('b', 3), node('a', 2), node('d', 5), node('f', 0.5)])).toEqual([
    'd',
    'b',
    'c',
    'a',
  ]);
});
