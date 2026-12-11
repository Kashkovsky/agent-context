import {Effect, FileSystem, Path, Predicate} from 'effect';
import {runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {runWorkflowAutomation} from '../../src/workflow_automation/index.js';
import {readNativeWorkflowState} from '../../src/workflow_automation/store.js';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {resolveCodeGraphScopeRoute} from '@threadnote/graph/scope/routing';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  classifyNativeProgress,
  CurrentNativeProgress,
  makeNativeProgressDiagnostics,
  nativeProgressMethod,
  nativeProgressFacades,
  observeNativeBody,
  reportNativeFailure,
} from './native-authoring-progress-diagnostics.js';

export const provideNative = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const observer = makeNativeProgressDiagnostics(yield* Effect.tracer);
    const inner = observeNativeBody(program, observer).pipe(Effect.provideService(CurrentNativeProgress, observer));
    return yield* reportNativeFailure(
      inner.pipe(provideTestLayer(ApplicationLayer), Effect.withTracer(observer.tracer)),
      observer,
    );
  });

export const nativeFixture = Effect.fn('test.nativeAutomation.fixture')(function* (
  environment: Readonly<Record<string, string | undefined>> = {},
  cleanupRoot?: (root: string) => Effect.Effect<void>,
) {
  const observer = yield* CurrentNativeProgress;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const store = yield* ResourceStore;
  const options = {prefix: 'threadnote-native-automation-'};
  const root = yield* cleanupRoot
    ? Effect.acquireRelease(fs.makeTempDirectory(options), cleanupRoot)
    : fs.makeTempDirectoryScoped(options);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(repo);
  yield* fs.writeFileString(path.join(repo, 'source.ts'), 'export const fixture = true;\n');
  yield* runCommandEffect('git', ['init', '--initial-branch=main', repo]);
  const config = {
    account: 'local',
    user: 'tester',
    agentId: 'test',
    agentContextHome: home,
    manifestPath: path.join(home, 'manifest.json'),
  };
  const scopedSystem = {...system, currentDirectory: () => repo, environment: () => environment};
  const automation = (input: unknown, current: typeof config) =>
    runWorkflowAutomation(current, input).pipe(Effect.provideService(SystemInfo, scopedSystem));
  // graph-ready never indexes in the call. A source runtime has no background builder, so the fixture runs the
  // graph index the refusal names, as a caller would, and repeats the call once.
  const playGraphBuild = (current: typeof config, runId: string) =>
    Effect.gen(function* () {
      const graphProject = (yield* readNativeWorkflowState(current, runId))?.state.graphProject;
      const route = yield* resolveCodeGraphScopeRoute(current.manifestPath, repo, graphProject);
      yield* (yield* CodeGraphIndexer).index({
        cwd: repo,
        threadnoteHome: current.agentContextHome,
        ensureVectors: false,
        ...(route.state === 'selected' ? {project: route.project} : {}),
      });
    }).pipe(Effect.orDie);
  const originalCall = (input: unknown, current = config) => {
    const runId = Predicate.isObject(input) && input.action === 'graph-ready' ? input.runId : undefined;
    return typeof runId !== 'string'
      ? automation(input, current)
      : automation(input, current).pipe(
          Effect.catchIf(
            error => error.code === 'evidence-not-ready',
            () => playGraphBuild(current, runId).pipe(Effect.andThen(automation(input, current))),
          ),
        );
  };
  const call = observer
    ? nativeProgressMethod(undefined, originalCall, classifyNativeProgress, observer)
    : originalCall;
  const base = (action: string, runId = 'native-run', generation = 'skill-generation-v1') => ({
    protocolVersion: 1,
    executorVersion: 1,
    action,
    runId,
    generation,
  });
  const init = (
    runId = 'native-run',
    generation = 'skill-generation-v1',
    project = 'fixture',
    policy?: 'standard' | 'strict',
  ) =>
    call({
      ...base('init', runId, generation),
      project,
      featureId: 'feature',
      profile: 'desktop',
      ...(policy === undefined ? {} : {policy}),
    }).pipe(
      Effect.map(result => {
        if (!('bindingId' in result)) throw new Error('Expected initialized native run');
        return result;
      }),
    );
  const write = (changes: Record<string, unknown> = {}) => ({
    ...base('write'),
    operationId: 'write-1',
    artifactKey: 'plan-root',
    role: 'root',
    body: 'A Unicode plan — 日本語 and 🌊.\n',
    expectedRevision: null,
    storageKind: 'durable',
    ...changes,
  });
  const statePath = (runId = 'native-run') => path.join(home, 'workflow-automations', 'native-v1', `${runId}.json`);
  const journalPath = (bindingId: string) => path.join(home, 'workflow-memory', `${bindingId}.json`);
  const location = {account: config.account, home, user: config.user};
  const returned = nativeProgressFacades(store, fs, statePath(), observer);
  return {
    base,
    call,
    config,
    fs: returned.fs,
    home,
    init,
    journalPath,
    location,
    path,
    repo,
    root,
    statePath,
    store: returned.store,
    write,
  };
});
