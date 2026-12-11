import {Array as EffectArray} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {Clock, DateTime, Deferred, Effect, Fiber, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, vi} from 'vitest';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {attachCodeGraphStatusObservation} from '@threadnote/graph/query/contract';
import {makeCodeGraphBuildReporter} from '@threadnote/graph/build_status';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {
  CODE_GRAPH_BUILDER_ADMISSION_CLASS_ENV,
  withCodeGraphBuilderAdmission,
} from '@threadnote/graph/builder/admission';
import {CodeGraphStoreBusyError, type CodeGraphStatus} from '@threadnote/graph/types';
import {
  makeWorkflowGraphAdapter,
  requireWorkflowGraphScope,
  warmWorkflowDeliveredCommitGraph,
} from '../../src/workflow_automation/graph.js';
import type {WorkflowBinding} from '../../src/workflow_memory/protocol.js';
import {nativeFixture, provideNative} from './native-automation-fixture.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const build = vi.hoisted(() => ({standalone: false}));
vi.mock('@threadnote/workspace/runtime-version', async importOriginal => ({
  ...(await importOriginal<typeof import('@threadnote/workspace/runtime-version')>()),
  isStandaloneThreadnoteBuild: () => build.standalone,
}));

const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(TestClock.withLive, provideNative);
const released = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.sync(() => (build.standalone = true)).pipe(
    Effect.andThen(effect),
    Effect.ensuring(Effect.sync(() => (build.standalone = false))),
  );

const graphStatus = (
  repo: string,
  options: {
    stale?: boolean;
    staleReason?: CodeGraphStatus['staleReason'];
    wrongRoot?: boolean;
    wrongHead?: boolean;
  } = {},
) => {
  const identity = {
    caseMode: 'sensitive' as const,
    checkoutId: 'checkout-fixture',
    displayName: 'fixture',
    gitCommonDirectory: `${repo}/.git`,
    headCommit: options.wrongHead
      ? Effect2.pipe('b', EffectString.repeat(40))
      : Effect2.pipe('a', EffectString.repeat(40)),
    objectFormat: 'sha1' as const,
    repoRoot: options.wrongRoot ? `${repo}-other` : repo,
    repositoryId: 'repo-fixture',
    worktreeId: 'worktree-fixture',
  };
  return {
    databasePath: '/private/test-home/code-graph/fixture.sqlite',
    freshness: options.stale ? 'stale' : 'current',
    identity,
    languagePacks: [],
    readySnapshot: {
      commit: options.wrongHead ? Effect2.pipe('c', EffectString.repeat(40)) : identity.headCommit,
      dirty: false,
      edgeCount: 1,
      extractorSet: 'native-test',
      fileCount: 1,
      graphContentId: 'graph-content-fixture',
      id: 'snapshot-fixture',
      repositoryId: identity.repositoryId,
      state: 'ready' as const,
      symbolCount: 1,
      worktreeId: identity.worktreeId,
    },
    stale: options.stale ?? false,
    ...(options.staleReason === undefined ? {} : {staleReason: options.staleReason}),
  } satisfies CodeGraphStatus;
};

const bindingFor = (f: Effect.Success<ReturnType<typeof nativeFixture>>): WorkflowBinding => ({
  bindingId: Effect2.pipe('1', EffectString.repeat(64)),
  workflowRunId: 'native-v1-graph-test',
  profile: 'desktop',
  project: 'fixture',
  featureId: 'feature',
  generation: 'generation-v1',
  home: f.home,
  repo: f.repo,
  account: 'local',
  user: 'tester',
  agentId: 'test',
  sharedRoots: [],
  artifactLifetime: 'local-home',
});

/** The adapter over a fixed status sequence; detached spawns are recorded, never run. */
const makeReady = Effect.fn('test.workflowAutomationGraph.makeReady')(function* (
  f: Effect.Success<ReturnType<typeof nativeFixture>>,
  statusSequence: readonly CodeGraphStatus[],
  binding: WorkflowBinding = bindingFor(f),
) {
  const query = yield* CodeGraphQueryService;
  const commands = yield* CommandExecutor;
  let statusCalls = 0;
  const spawned: (readonly string[])[] = [];
  const admissionClasses: (string | undefined)[] = [];
  const observedQuery = CodeGraphQueryService.of({
    ...query,
    status: () => {
      const status = statusSequence[Math.min(statusCalls, statusSequence.length - 1)];
      statusCalls++;
      return Effect.succeed(status);
    },
  });
  const adapter = yield* makeWorkflowGraphAdapter(f.config, binding).pipe(
    Effect.provideService(CodeGraphQueryService, observedQuery),
    Effect.provideService(
      CommandExecutor,
      CommandExecutor.of({
        ...commands,
        spawnDetached: (_executable, args, options) =>
          Effect.sync(() => {
            spawned.push(args);
            admissionClasses.push(options?.env?.[CODE_GRAPH_BUILDER_ADMISSION_CLASS_ENV]);
          }).pipe(Effect.as(true)),
      }),
    ),
  );
  return {adapter, admissionClasses, spawned, statusCalls: () => statusCalls};
});

/** A stale status whose identity has the hex ids a build status layout requires. */
const hexStale = (repo: string) => {
  const base = graphStatus(repo, {stale: true});
  return {
    ...base,
    identity: {
      ...base.identity,
      checkoutId: Effect2.pipe('c', EffectString.repeat(64)),
      repositoryId: Effect2.pipe('b', EffectString.repeat(64)),
      worktreeId: Effect2.pipe('d', EffectString.repeat(64)),
    },
  };
};

const reporterFor = Effect.fn('test.workflowAutomationGraph.reporter')(function* (
  f: Effect.Success<ReturnType<typeof nativeFixture>>,
  status: CodeGraphStatus,
  scopeId?: string,
) {
  const path = yield* Path.Path;
  const layout = codeGraphLayout(
    path,
    f.config.agentContextHome,
    status.identity.checkoutId,
    status.identity.worktreeId,
    scopeId,
  );
  return yield* makeCodeGraphBuildReporter(status.identity, layout);
});

describe('native workflow graph adapter', () => {
  effectIt.effect('names the failed readiness condition and the command that clears it', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const stale = graphStatus(f.repo, {stale: true, staleReason: 'extractor-changed'});
      const fixture = yield* makeReady(f, [stale]);
      const result = yield* fixture.adapter.ready(f.repo).pipe(Effect.flip);
      // A source build cannot start a background build, so the refusal names the command to run first.
      expect(result).toMatchObject({code: 'evidence-not-ready', retryable: true, retryAfterMilliseconds: 15_000});
      expect(result.message).toContain('stale (extractor-changed)');
      expect(result.message).toContain('`threadnote graph index --no-vectors`');
      expect(fixture.spawned).toEqual([]);
      expect(fixture.statusCalls()).toBe(1);
    }).pipe(run),
  );

  effectIt.effect('requires selected-project observation even for full coverage', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* runCommandEffect('git', [
        '-C',
        f.repo,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      ]);
      yield* f.fs.writeFileString(
        f.config.manifestPath,
        JSON.stringify({
          version: 1,
          projects: [
            {name: 'Alpha', path: f.repo, seed: [], uri: 'threadnote://resources/repos/alpha'},
            {name: 'Beta', path: f.repo, seed: [], uri: 'threadnote://resources/repos/beta'},
          ],
        }),
      );
      const binding = {...bindingFor(f), graphProject: 'Alpha'};
      const full = graphStatus(f.repo);
      const wrong = yield* makeReady(f, [full], binding);
      expect(yield* wrong.adapter.ready(f.repo).pipe(Effect.result)).toMatchObject({
        failure: {code: 'evidence-not-ready'},
      });
      const selected = attachCodeGraphStatusObservation(
        {...full},
        {
          identity: full.identity,
          projectScopeObserved: true,
          projectScope: {project: {name: 'Alpha', uri: 'threadnote://resources/repos/alpha'}},
        },
      );
      const right = yield* makeReady(f, [selected], binding);
      expect(yield* right.adapter.ready(f.repo)).toMatchObject({state: 'ready'});
    }).pipe(run),
  );

  effectIt.effect('refuses an unready bound project without indexing and when its manifest entry disappears', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* runCommandEffect('git', [
        '-C',
        f.repo,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      ]);
      yield* f.fs.writeFileString(
        f.config.manifestPath,
        JSON.stringify({
          version: 1,
          projects: EffectArray.map(['Alpha', 'Beta'], name => ({
            name,
            path: f.repo,
            seed: [],
            uri: `threadnote://resources/repos/${EffectString.toLowerCase(name)}`,
            graph: {closure: 'dependencies', roots: [EffectString.toLowerCase(name)]},
          })),
        }),
      );
      const binding = {...bindingFor(f), graphProject: 'Alpha'};
      const stale = graphStatus(f.repo, {stale: true});
      const fixture = yield* makeReady(f, [stale], binding);
      const refused = yield* fixture.adapter.ready(f.repo).pipe(released, Effect.flip);
      expect(refused).toMatchObject({code: 'evidence-not-ready'});
      expect(fixture.spawned).toEqual([['graph', 'index', '--no-vectors', '--project', 'Alpha']]);
      yield* f.fs.writeFileString(
        f.config.manifestPath,
        JSON.stringify({
          version: 1,
          projects: [{name: 'Beta', path: f.repo, seed: [], uri: 'threadnote://resources/repos/beta'}],
        }),
      );
      expect(yield* makeWorkflowGraphAdapter(f.config, binding).pipe(Effect.result)).toMatchObject({
        failure: {code: 'graph-scope-unavailable'},
      });
    }).pipe(run),
  );

  effectIt.effect(
    'admits a standard run without a ready graph, warms it in the background and keeps strict exact',
    () =>
      Effect.gen(function* () {
        const f = yield* nativeFixture().pipe(TestClock.withLive);
        const projectName = 'Alpha Beta;printf injected';
        yield* f.fs.writeFileString(
          f.config.manifestPath,
          JSON.stringify({
            version: 1,
            projects: [{name: projectName, path: f.repo, seed: [], uri: 'threadnote://resources/repos/alpha'}],
          }),
        );
        const query = yield* CodeGraphQueryService;
        const commands = yield* CommandExecutor;
        const system = yield* SystemInfo;
        let status: CodeGraphStatus = graphStatus(f.repo, {stale: true});
        const spawned: {
          readonly executable: string;
          readonly args: readonly string[];
          readonly cwd?: string;
          readonly home?: string;
        }[] = [];
        let spawn = (executable: string, args: readonly string[], cwd?: string, home?: string) =>
          Effect.sync(() => spawned.push({executable, args, cwd, home})).pipe(Effect.as(true));
        const scope = (policy: 'standard' | 'strict') =>
          requireWorkflowGraphScope(f.config, {
            checkout: f.repo,
            runId: 'graph-test',
            project: 'fixture',
            featureId: 'feature',
            generation: 'generation-v1',
            profile: 'desktop',
            policy,
            graphProject: projectName,
          });
        const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(
              CodeGraphQueryService,
              CodeGraphQueryService.of({...query, status: () => Effect.succeed(status)}),
            ),
            Effect.provideService(
              CommandExecutor,
              CommandExecutor.of({
                ...commands,
                spawnDetached: (executable, args, options) =>
                  spawn(executable, args, options?.cwd, options?.env?.THREADNOTE_HOME),
              }),
            ),
            Effect.provideService(SystemInfo, {...system, currentDirectory: () => f.repo}),
          );
        const start = provide(scope('standard'));
        yield* start;
        expect(spawned).toEqual([]);
        expect(yield* provide(scope('strict')).pipe(Effect.result)).toMatchObject({
          failure: {code: 'evidence-unavailable'},
        });
        // A spawn failure never fails start, and it does not hold back the next warm-up.
        const succeed = spawn;
        spawn = () => Effect.die('spawn failed');
        yield* released(start);
        spawn = succeed;
        yield* released(start);
        expect(spawned).toEqual([
          {
            executable: system.executablePath,
            args: ['graph', 'index', '--no-vectors', '--project', projectName],
            cwd: f.repo,
            home: f.config.agentContextHome,
          },
        ]);
        // Repeated starts in the same 30 seconds share the first background index.
        yield* released(start);
        expect(spawned).toHaveLength(1);
        expect(yield* scope('strict').pipe(provide, released, Effect.result)).toMatchObject({
          failure: {code: 'evidence-unavailable', retryable: true},
        });
        expect(spawned).toHaveLength(1);
        // After 30 seconds a start warms the graph again.
        yield* TestClock.adjust(30_001);
        yield* released(start);
        expect(spawned).toHaveLength(2);
        status = attachCodeGraphStatusObservation(graphStatus(f.repo), {
          identity: status.identity,
          projectScopeObserved: true,
          projectScope: {project: {name: projectName, uri: 'threadnote://resources/repos/alpha'}},
        });
        spawn = () => Effect.die('a ready graph needs no warm-up');
        yield* released(start);
        yield* provide(scope('strict'));
      }).pipe(provideNative),
  );

  effectIt.effect('uses exact current ready source identity without indexing', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const current = graphStatus(f.repo);
      const fixture = yield* makeReady(f, [current]);
      const ready = yield* fixture.adapter.ready(f.repo);
      expect(ready).toEqual({
        state: 'ready',
        snapshotId: 'snapshot-fixture',
        head: Effect2.pipe('a', EffectString.repeat(40)),
        graphContentId: 'graph-content-fixture',
        repositoryRoot: f.repo,
        dirty: false,
      });
      expect(fixture.spawned).toEqual([]);
      expect(fixture.statusCalls()).toBe(1);
    }).pipe(run),
  );

  effectIt.effect('starts one background build for a stale graph and refuses at once with its wait', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const fixture = yield* makeReady(f, [graphStatus(f.repo, {stale: true})]);
      const refused = yield* fixture.adapter.ready(f.repo).pipe(released, Effect.flip);
      expect(refused).toMatchObject({code: 'evidence-not-ready', retryable: true, retryAfterMilliseconds: 15_000});
      expect(refused.message).toContain('A background graph build started');
      expect(fixture.spawned).toEqual([['graph', 'index', '--no-vectors']]);
      // Background admission keeps one background builder per repository.
      expect(fixture.admissionClasses).toEqual(['background']);
      // Within 30 seconds no second build starts, and with no live build the refusal does not claim one runs.
      const again = yield* fixture.adapter.ready(f.repo).pipe(released, Effect.flip);
      expect(again.message).toContain('does not run now');
      expect(again.message).toContain('`threadnote graph index --no-vectors`');
      expect(fixture.spawned).toHaveLength(1);
    }).pipe(run),
  );

  effectIt.effect('reuses a live builder of the worktree and reports its queued wait', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const stale = hexStale(f.repo);
      const builder = yield* reporterFor(f, stale);
      const enqueuedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* builder.admission({admissionClass: 'background', enqueuedAt, position: 3, size: 4});
      yield* builder.progress({phase: 'waiting', reason: 'database-writer'});
      const fixture = yield* makeReady(f, [stale]);
      const refused = yield* fixture.adapter.ready(f.repo).pipe(released, Effect.flip);
      // Three places in the queue at one 15-second poll each.
      expect(refused).toMatchObject({code: 'evidence-not-ready', retryable: true, retryAfterMilliseconds: 45_000});
      expect(refused.message).toContain('A background graph build runs');
      expect(JSON.stringify(refused)).not.toContain('PID');
      expect(fixture.spawned).toEqual([]);
    }).pipe(run),
  );

  effectIt.effect('reports a failed background build with the command to run instead of starting it again', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture().pipe(TestClock.withLive);
      const stale = hexStale(f.repo);
      const fixture = yield* makeReady(f, [stale]);
      expect(yield* fixture.adapter.ready(f.repo).pipe(released, Effect.flip)).toMatchObject({
        code: 'evidence-not-ready',
      });
      expect(fixture.spawned).toHaveLength(1);
      // The started build fails after the start; later refusals report it, also after the 30-second spacing.
      yield* TestClock.adjust(1);
      const builder = yield* reporterFor(f, stale);
      yield* builder.fail(new Error('synthetic extractor failure'));
      yield* TestClock.adjust(30_001);
      const refused = yield* fixture.adapter.ready(f.repo).pipe(released, Effect.flip);
      expect(refused).toMatchObject({code: 'evidence-not-ready', retryable: true, retryAfterMilliseconds: 15_000});
      expect(refused.message).toContain('did not finish: it failed');
      expect(refused.message).toContain(`Run \`threadnote graph index --no-vectors\` in ${f.repo} first.`);
      expect(refused.message).not.toContain('runs for this checkout');
      expect(fixture.spawned).toHaveLength(1);
    }).pipe(provideNative),
  );

  effectIt.effect('waits for a live build of another worktree and does not report a refused builder as failed', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture().pipe(TestClock.withLive);
      const stale = hexStale(f.repo);
      const fixture = yield* makeReady(f, [stale]);
      yield* fixture.adapter.ready(f.repo).pipe(released, Effect.flip);
      expect(fixture.spawned).toHaveLength(1);
      yield* TestClock.adjust(30_001);
      // A linked worktree runs a scoped background build of the same repository; the checkout read does not see it.
      const other = {...stale, identity: {...stale.identity, worktreeId: Effect2.pipe('e', EffectString.repeat(64))}};
      const otherBuild = yield* reporterFor(f, other, `code-graph-scope:${Effect2.pipe('f', EffectString.repeat(64))}`);
      const admitted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const admission = (worktreeId: string, effect: Effect.Effect<void>) =>
        withCodeGraphBuilderAdmission(
          {
            admissionClass: 'background',
            identity: {checkoutId: stale.identity.checkoutId, worktreeId},
            threadnoteHome: f.config.agentContextHome,
          },
          effect,
        ).pipe(TestClock.withLive);
      const otherAdmission = yield* admission(
        other.identity.worktreeId,
        Deferred.succeed(admitted, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(admitted);
      // The builder this worktree started is refused by builder admission and records that refusal.
      const refusal = yield* admission(stale.identity.worktreeId, Effect.void).pipe(Effect.flip);
      yield* (yield* reporterFor(f, stale)).fail(refusal);
      const waiting = yield* fixture.adapter.ready(f.repo).pipe(released, Effect.flip);
      expect(waiting).toMatchObject({code: 'evidence-not-ready', retryable: true, retryAfterMilliseconds: 15_000});
      expect(waiting.message).toContain('A graph build of this repository runs in another worktree');
      expect(waiting.message).toContain('retry in about 15 seconds');
      expect(waiting.message).not.toContain('did not finish');
      expect(fixture.spawned).toHaveLength(1);
      // When the other build ends, the refused builder does not read as a failure and a new build starts.
      yield* otherBuild.fail(new Error('synthetic other worktree failure'));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(otherAdmission);
      const restarted = yield* fixture.adapter.ready(f.repo).pipe(released, Effect.flip);
      expect(restarted.message).toContain('A background graph build started');
      expect(fixture.spawned).toHaveLength(2);
    }).pipe(provideNative),
  );

  effectIt.effect('surfaces typed graph store contention as retryable evidence-busy with a wait', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const query = yield* CodeGraphQueryService;
      const adapter = yield* makeWorkflowGraphAdapter(f.config, bindingFor(f)).pipe(
        Effect.provideService(
          CodeGraphQueryService,
          CodeGraphQueryService.of({...query, status: () => Effect.fail(CodeGraphStoreBusyError.of('synthetic busy'))}),
        ),
      );
      expect(yield* adapter.ready(f.repo).pipe(Effect.flip)).toMatchObject({
        _tag: 'WorkflowAutomationError',
        code: 'evidence-busy',
        retryable: true,
        retryAfterMilliseconds: 15_000,
      });
    }).pipe(run),
  );
});

const deliveredCommit = Effect2.pipe('a', EffectString.repeat(40));

describe('delivered commit background index', () => {
  /** Detached spawns are recorded, never run; the test writes what the job would write. */
  const warmDelivered = (f: Effect.Success<ReturnType<typeof nativeFixture>>, spawned: (readonly string[])[]) =>
    Effect.gen(function* () {
      const commands = yield* CommandExecutor;
      return yield* warmWorkflowDeliveredCommitGraph(f.config, f.repo, undefined, deliveredCommit).pipe(
        released,
        Effect.provideService(
          CommandExecutor,
          CommandExecutor.of({
            ...commands,
            spawnDetached: (executable, args) =>
              Effect.sync(() => spawned.push([executable, ...args])).pipe(Effect.as(true)),
          }),
        ),
      );
    });

  effectIt.effect('starts one job for a delivered commit and reports it done when it exits with status 0', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawned: (readonly string[])[] = [];
      const started = yield* warmDelivered(f, spawned);
      expect(started).toMatchObject({state: 'started', retryAfterMilliseconds: 15_000});
      expect(spawned).toHaveLength(1);
      expect(spawned[0]).toEqual(
        expect.arrayContaining(['/bin/sh', f.repo, deliveredCommit, 'graph', 'index', '--no-vectors']),
      );
      if (started.state !== 'started') return expect(started.state).toBe('started');
      yield* fs.writeFileString(path.join(path.dirname(started.statusPath), 'exit'), '0\n');
      expect(yield* warmDelivered(f, spawned)).toEqual({state: 'done', statusPath: started.statusPath});
      expect(spawned).toHaveLength(1);
    }).pipe(run),
  );

  effectIt.effect('reuses a running job on retry and reports an interrupted one with no second start', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawned: (readonly string[])[] = [];
      const started = yield* warmDelivered(f, spawned);
      if (started.state !== 'started') return expect(started.state).toBe('started');
      const state = path.dirname(started.statusPath);
      // Before the job records its process id, and while that process lives, a retry reuses the job.
      expect(yield* warmDelivered(f, spawned)).toMatchObject({state: 'live'});
      yield* fs.writeFileString(path.join(state, 'pid'), String(process.pid));
      expect(yield* warmDelivered(f, spawned)).toMatchObject({state: 'live', statusPath: started.statusPath});
      // A job whose process is gone without an exit status was interrupted.
      yield* fs.writeFileString(path.join(state, 'pid'), '2147483646');
      expect(yield* warmDelivered(f, spawned)).toMatchObject({
        state: 'failed',
        reason: expect.stringContaining('stopped'),
      });
      expect(yield* warmDelivered(f, spawned)).toMatchObject({state: 'failed'});
      expect(spawned).toHaveLength(1);
    }).pipe(run),
  );
});
