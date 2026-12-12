import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {
  CODE_GRAPH_EXPECTED_MANIFEST_REVISION_ENV,
  CODE_GRAPH_REFRESH_SCOPE_ROUTE_ENV,
  resolveCodeGraphRefreshRoute,
  resolveCodeGraphScopeRoute,
} from '@threadnote/graph/scope/routing';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import {codeGraphIndexVectors, runCodeGraphIndex} from '@threadnote/threadnote/code_graph/commands';
import {CliOutput} from '@threadnote/threadnote/effect/cli/output';
import {prepareManagerGraphIndexScope} from '@threadnote/threadnote/manager/graph/projects';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {TestCommandExecutorLayer, TestSystemInfoLayer} from '../helpers/system-layer.js';

const layer = TestCommandExecutorLayer.pipe(
  Layer.provideMerge(TestSystemInfoLayer),
  Layer.provideMerge(BunServices.layer),
);
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  yield* runBinaryCommandEffect('git', ['init', '-q', root]);
  const config: RuntimeConfig = {
    account: 'local',
    agentId: 'test',
    user: 'test',
    agentContextHome: path.join(root, 'home'),
    manifestPath: path.join(root, 'manifest.json'),
  };
  const project = {
    name: 'docs',
    seed: [],
    path: root,
    uri: 'threadnote://resources/repos/docs',
    graph: {roots: ['apps/docs'], closure: 'dependencies' as const},
  };
  const raw = JSON.stringify({version: 1, projects: [project]});
  yield* fs.writeFileString(config.manifestPath, raw);
  return {fs, root, config, project, raw};
});

describe('graph scope manifest revision fencing', () => {
  effectIt.effect('routes from the exact bytes whose revision was selected', () =>
    Effect.gen(function* () {
      const {config, project, root, raw} = yield* fixture;
      expect(yield* resolveCodeGraphScopeRoute(config.manifestPath, root, 'docs', sha256HexSync(raw))).toEqual({
        state: 'selected',
        project,
      });
    }).pipe(TestClock.withLive, provideTestLayer(layer)),
  );

  effectIt.effect('binds explicit full routes and rejects unnamed or changed project refresh inputs', () =>
    Effect.gen(function* () {
      const {config, fs, root, project, raw} = yield* fixture;
      const full = yield* resolveCodeGraphScopeRoute(config.manifestPath, root, undefined, sha256HexSync(raw), 'full');
      expect(full).toEqual({state: 'full'});
      const unnamed = yield* resolveCodeGraphRefreshRoute(config.manifestPath, root, {
        uri: project.uri,
        graph: project.graph,
      }).pipe(Effect.flip);
      expect(unnamed).toMatchObject({_tag: 'CodeGraphScopeRoutingError'});
      const changed = yield* resolveCodeGraphRefreshRoute(config.manifestPath, root, {
        ...project,
        graph: {...project.graph, roots: ['apps/other']},
      }).pipe(Effect.flip);
      expect(changed).toMatchObject({_tag: 'CodeGraphScopeRoutingError'});
      const selected = yield* resolveCodeGraphRefreshRoute(config.manifestPath, root, {
        ...project,
        graph: {closure: project.graph.closure, roots: [...project.graph.roots]},
      });
      expect(selected.route).toEqual({state: 'selected', project});
      yield* fs.remove(config.manifestPath);
      const absent = yield* resolveCodeGraphRefreshRoute(config.manifestPath, root);
      expect(absent.route).toEqual({state: 'full'});
      yield* fs.writeFileString(config.manifestPath, raw);
      const appeared = yield* resolveCodeGraphScopeRoute(
        config.manifestPath,
        root,
        undefined,
        absent.manifestRevision,
        'full',
      ).pipe(Effect.flip);
      expect(appeared).toMatchObject({_tag: 'CodeGraphScopeRoutingError'});
    }).pipe(TestClock.withLive, provideTestLayer(layer)),
  );

  effectIt.effect('keeps an isolated full route full when cwd would otherwise infer a configured project', () =>
    Effect.gen(function* () {
      const {config, root, raw} = yield* fixture;
      const system = yield* SystemInfo;
      let selectedProject: unknown = 'unobserved';
      const result = yield* runCodeGraphIndex(config, {cwd: root, json: true}).pipe(
        Effect.provideService(
          CodeGraphIndexer,
          CodeGraphIndexer.of({
            index: request =>
              Effect.sync(() => {
                selectedProject = request.project;
              }).pipe(Effect.andThen(Effect.fail('observed'))),
            ensureCommit: () => Effect.die('unexpected ensure'),
          }),
        ),
        Effect.provideService(
          CliOutput,
          CliOutput.of({
            drain: Effect.void,
            flush: Effect.void,
            enqueueError: () => {},
            enqueueOutput: () => {},
            writeError: () => Effect.void,
            writeFinal: () => Effect.void,
          }),
        ),
        Effect.provideService(SystemInfo, {
          ...system,
          environment: () => ({
            ...system.environment(),
            [CODE_GRAPH_EXPECTED_MANIFEST_REVISION_ENV]: sha256HexSync(raw),
            [CODE_GRAPH_REFRESH_SCOPE_ROUTE_ENV]: 'full',
          }),
        }),
        Effect.result,
      );
      expect(result._tag).toBe('Failure');
      expect(selectedProject).toBeUndefined();
    }).pipe(TestClock.withLive, provideTestLayer(layer)),
  );

  effectIt.effect('returns graph index at structure readiness by default and waits for vectors only when asked', () =>
    Effect.gen(function* () {
      const {config, root} = yield* fixture;
      const policyFor = (options: {
        readonly noVectors?: boolean;
        readonly waitVectors?: boolean;
        readonly backgroundVectors?: boolean;
      }) => {
        let policy: unknown = 'unobserved';
        return runCodeGraphIndex(config, {cwd: root, json: true, ...options}).pipe(
          Effect.provideService(
            CodeGraphIndexer,
            CodeGraphIndexer.of({
              index: request =>
                Effect.sync(() => {
                  policy = request.vectorPolicy;
                }).pipe(Effect.andThen(Effect.fail('observed'))),
              ensureCommit: () => Effect.die('unexpected ensure'),
            }),
          ),
          Effect.provideService(
            CliOutput,
            CliOutput.of({
              drain: Effect.void,
              flush: Effect.void,
              enqueueError: () => {},
              enqueueOutput: () => {},
              writeError: () => Effect.void,
              writeFinal: () => Effect.void,
            }),
          ),
          Effect.result,
          Effect.map(() => policy),
        );
      };
      expect(yield* policyFor({})).toBe('background');
      expect(yield* policyFor({backgroundVectors: true})).toBe('background');
      expect(yield* policyFor({waitVectors: true})).toBe('wait');
      expect(yield* policyFor({noVectors: true})).toBe('off');
      expect(codeGraphIndexVectors('background', {state: 'queued'})).toMatchObject({
        policy: 'background',
        state: 'queued',
        nextAction: expect.stringContaining('--wait-vectors'),
      });
      expect(codeGraphIndexVectors('background', {state: 'ready'})).toEqual({
        policy: 'background',
        state: 'ready',
      });
      expect(codeGraphIndexVectors('off', undefined)).toEqual({policy: 'off', state: 'not-requested'});
    }).pipe(TestClock.withLive, provideTestLayer(layer)),
  );

  effectIt.effect('rejects a manifest change between Manager catalog validation and scope routing', () =>
    Effect.gen(function* () {
      const {config, fs, root, raw, project} = yield* fixture;
      const changed = JSON.stringify({
        version: 1,
        projects: [{...project, graph: {...project.graph, roots: ['apps/other']}}],
      });
      let reads = 0;
      const failure = yield* prepareManagerGraphIndexScope(config, root, {
        project: 'docs',
        expectedRevision: sha256HexSync(raw),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            file === config.manifestPath
              ? Effect.sync(() => (++reads === 1 ? raw : changed))
              : fs.readFileString(file, encoding),
        }),
        Effect.flip,
      );
      expect(failure).toMatchObject({message: 'Configured graph manifest changed. Refresh Manager before indexing.'});
      expect(reads).toBe(2);
      expect(yield* fs.readFileString(config.manifestPath)).toBe(raw);
    }).pipe(TestClock.withLive, provideTestLayer(layer)),
  );

  effectIt.effect('rejects changed or deleted manifests before either Index or forced Reindex can mutate a graph', () =>
    Effect.gen(function* () {
      const {config, fs, root, raw, project} = yield* fixture;
      const system = yield* SystemInfo;
      let builds = 0;
      const unexpected = () =>
        Effect.sync(() => {
          builds++;
        }).pipe(Effect.andThen(Effect.die('unexpected index')));
      const indexer = CodeGraphIndexer.of({index: unexpected, ensureCommit: unexpected});
      const output = CliOutput.of({
        drain: Effect.void,
        flush: Effect.void,
        enqueueError: () => {},
        enqueueOutput: () => {},
        writeError: () => Effect.void,
        writeFinal: () => Effect.void,
      });
      for (const mode of ['changed', 'deleted'] as const) {
        const changed = JSON.stringify({
          version: 1,
          projects: [{...project, graph: {...project.graph, roots: ['apps/other']}}],
        });
        if (mode === 'changed') yield* fs.writeFileString(config.manifestPath, changed);
        else yield* fs.remove(config.manifestPath);
        for (const full of [false, true]) {
          const failure = yield* runCodeGraphIndex(config, {cwd: root, project: 'docs', full, json: true}).pipe(
            Effect.provideService(CodeGraphIndexer, indexer),
            Effect.provideService(CliOutput, output),
            Effect.provideService(SystemInfo, {
              ...system,
              environment: () => ({
                ...system.environment(),
                [CODE_GRAPH_EXPECTED_MANIFEST_REVISION_ENV]: sha256HexSync(raw),
              }),
            }),
            Effect.flip,
          );
          expect(failure).toMatchObject({
            message: 'Configured graph manifest changed. Refresh Manager before indexing.',
          });
          expect(builds).toBe(0);
        }
        expect(yield* fs.exists(config.agentContextHome)).toBe(false);
        if (mode === 'changed') expect(yield* fs.readFileString(config.manifestPath)).toBe(changed);
        else expect(yield* fs.exists(config.manifestPath)).toBe(false);
      }
    }).pipe(TestClock.withLive, provideTestLayer(layer)),
  );
});
