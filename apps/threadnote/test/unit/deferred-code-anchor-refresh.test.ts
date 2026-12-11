import {Array as EffectArray} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, Path, PlatformError} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {CodeGraphWatcher} from '@threadnote/graph/watcher';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import type {CodeGraphStatus, RepositoryIdentity} from '@threadnote/graph/types';
import {runCommandEffect} from '@threadnote/platform/command';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {
  deferredCodeAnchorDoctorCheck,
  hasDeferredCodeAnchorIntent,
  stageDeferredCodeAnchorIntent,
  type DeferredCodeAnchorWriteRequest,
} from '@threadnote/threadnote/memory/deferred/code_anchor';
import {
  DeferredCodeAnchorRefreshScheduler,
  deferredCodeAnchorRefreshSchedulerLayer,
  listDeferredCodeAnchorWorkspaceRefreshTargets,
  refreshPendingDeferredCodeAnchorWorkspaces,
  scheduleDeferredCodeAnchorWorkspaceRefresh,
} from '@threadnote/threadnote/memory/deferred/code_anchor_refresh';
import {formatMemoryDocument, parseMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {provideTestLayer} from '../helpers/effect-layer.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const PRESENT_URI = 'threadnote://user/tester/memories/durable/projects/threadnote/present.md';
const MISSING_URI = 'threadnote://user/tester/memories/durable/projects/threadnote/missing.md';
const SECOND_URI = 'threadnote://user/tester/memories/durable/projects/threadnote/second.md';

describe('deferred code-anchor workspace refresh', () => {
  effectIt.effect('lists still-present matching worktrees and skips a deleted checkout', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRefreshFixture();
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: memoryContent(fixture.metadata, 'Present workspace.'),
          memoryMetadata: {...fixture.metadata, memoryId: 'tn_present', topic: 'present'},
          memoryUri: PRESENT_URI,
          request: deferredRequest(fixture.present),
        });
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: memoryContent(
            {...fixture.metadata, memoryId: 'tn_missing', topic: 'missing'},
            'Deleted workspace.',
          ),
          memoryMetadata: {...fixture.metadata, memoryId: 'tn_missing', topic: 'missing'},
          memoryUri: MISSING_URI,
          request: deferredRequest(fixture.missing),
        });
        yield* fixture.fs.remove(fixture.missing, {recursive: true});

        const targets = yield* listDeferredCodeAnchorWorkspaceRefreshTargets(fixture.config);
        expect(targets).toEqual([
          expect.objectContaining({
            cwd: fixture.present,
          }),
        ]);
        expect(EffectArray.some(targets, target => target.cwd === fixture.missing)).toBe(false);
      }),
    ).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('discards missing-cwd intents during workspace refresh without citing another checkout', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRefreshFixture();
        const presentContent = memoryContent(fixture.metadata, 'Present workspace.');
        const missingMetadata = {...fixture.metadata, memoryId: 'tn_missing', topic: 'missing'};
        const missingContent = memoryContent(missingMetadata, 'Deleted workspace.');
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: presentContent,
          memoryMetadata: fixture.metadata,
          memoryUri: PRESENT_URI,
          request: deferredRequest(fixture.present),
        });
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: missingContent,
          memoryMetadata: missingMetadata,
          memoryUri: MISSING_URI,
          request: deferredRequest(fixture.missing),
        });
        const store = yield* ResourceStore;
        const location = {
          account: fixture.config.account,
          home: fixture.config.agentContextHome,
          user: fixture.config.user,
        } as const;
        yield* store.write(location, PRESENT_URI, presentContent, {mode: 'create'});
        yield* store.write(location, MISSING_URI, missingContent, {mode: 'create'});
        yield* fixture.fs.remove(fixture.missing, {recursive: true});

        yield* refreshPendingDeferredCodeAnchorWorkspaces(fixture.config).pipe(
          Effect.provideService(
            DeferredCodeAnchorRefreshScheduler,
            DeferredCodeAnchorRefreshScheduler.of({
              schedule: () => Effect.void,
            }),
          ),
        );

        expect(yield* hasDeferredCodeAnchorIntent(fixture.config, PRESENT_URI)).toBe(true);
        expect(yield* hasDeferredCodeAnchorIntent(fixture.config, MISSING_URI)).toBe(false);
        expect(
          parseMemoryDocument(MISSING_URI, yield* store.read(location, MISSING_URI))?.metadata.codeCitations?.length ??
            0,
        ).toBe(0);
        const doctor = yield* deferredCodeAnchorDoctorCheck(fixture.config);
        expect(doctor.status).toBe('warn');
        expect(doctor.detail).toMatch(
          /^1 private code-anchor intent\(s\) are pending finalization across 1 worktree\(s\): [a-f0-9]{12} present matching; run `threadnote finalize-code-refs`$/,
        );
      }),
    ).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('schedules only still-present matching worktrees', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRefreshFixture();
        const scheduled: {readonly cwd: string; readonly key: string; readonly threadnoteHome: string}[] = [];
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: memoryContent(fixture.metadata, 'Present workspace.'),
          memoryMetadata: {...fixture.metadata, memoryId: 'tn_present', topic: 'present'},
          memoryUri: PRESENT_URI,
          request: deferredRequest(fixture.present),
        });
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: memoryContent(
            {...fixture.metadata, memoryId: 'tn_missing', topic: 'missing'},
            'Deleted workspace.',
          ),
          memoryMetadata: {...fixture.metadata, memoryId: 'tn_missing', topic: 'missing'},
          memoryUri: MISSING_URI,
          request: deferredRequest(fixture.missing),
        });
        yield* fixture.fs.remove(fixture.missing, {recursive: true});

        yield* refreshPendingDeferredCodeAnchorWorkspaces(fixture.config).pipe(
          Effect.provideService(
            DeferredCodeAnchorRefreshScheduler,
            DeferredCodeAnchorRefreshScheduler.of({
              schedule: options => Effect.sync(() => scheduled.push(options)),
            }),
          ),
        );

        expect(scheduled).toEqual([
          {
            cwd: fixture.present,
            key: (yield* listDeferredCodeAnchorWorkspaceRefreshTargets(fixture.config))[0]?.worktreeId,
            manifestPath: fixture.config.manifestPath,
            threadnoteHome: fixture.config.agentContextHome,
          },
        ]);
      }),
    ).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('skips a repeated startup refresh until the refresh targets change or ten minutes pass', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRefreshFixture().pipe(TestClock.withLive);
        const {refresh, scheduled} = recordScheduledRefreshes(fixture.config);
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: memoryContent(fixture.metadata, 'Present workspace.'),
          memoryMetadata: fixture.metadata,
          memoryUri: PRESENT_URI,
          request: deferredRequest(fixture.present),
        });

        yield* refresh;
        yield* TestClock.adjust('9 minutes');
        yield* refresh;
        expect(scheduled).toEqual([fixture.present]);

        const secondMetadata = {...fixture.metadata, memoryId: 'tn_second', topic: 'second'};
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: memoryContent(secondMetadata, 'Second intent in another workspace.'),
          memoryMetadata: secondMetadata,
          memoryUri: SECOND_URI,
          request: deferredRequest(fixture.missing),
        });
        yield* refresh;
        yield* refresh;
        expect(scheduled).toEqual([fixture.present, fixture.present, fixture.missing]);

        yield* TestClock.adjust('10 minutes');
        yield* refresh;
        expect(scheduled).toEqual([
          fixture.present,
          fixture.present,
          fixture.missing,
          fixture.present,
          fixture.missing,
        ]);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('refreshes again when an unobserved checkout becomes present with the same intents', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRefreshFixture();
        const {refresh, scheduled} = recordScheduledRefreshes(fixture.config);
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: memoryContent(fixture.metadata, 'Present workspace.'),
          memoryMetadata: fixture.metadata,
          memoryUri: PRESENT_URI,
          request: deferredRequest(fixture.present),
        });
        const secondMetadata = {...fixture.metadata, memoryId: 'tn_second', topic: 'second'};
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: memoryContent(secondMetadata, 'Temporarily unobserved workspace.'),
          memoryMetadata: secondMetadata,
          memoryUri: SECOND_URI,
          request: deferredRequest(fixture.missing),
        });
        const unobservedFs = FileSystem.FileSystem.of({
          ...fixture.fs,
          realPath: target =>
            Effect2.pipe(target, EffectString.endsWith('/missing'))
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: 'PermissionDenied',
                    description: 'permission denied',
                    method: 'realPath',
                    module: 'FileSystem',
                    pathOrDescriptor: target,
                  }),
                )
              : fixture.fs.realPath(target),
        });

        yield* refresh.pipe(Effect.provideService(FileSystem.FileSystem, unobservedFs));
        expect(scheduled).toEqual([fixture.present]);
        yield* refresh;
        expect(scheduled).toEqual([fixture.present, fixture.present, fixture.missing]);
      }),
    ).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('lets only one of two concurrent startup refreshes schedule', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRefreshFixture();
        const {refresh, scheduled} = recordScheduledRefreshes(fixture.config);
        yield* stageDeferredCodeAnchorIntent(fixture.config, {
          memoryContent: memoryContent(fixture.metadata, 'Present workspace.'),
          memoryMetadata: fixture.metadata,
          memoryUri: PRESENT_URI,
          request: deferredRequest(fixture.present),
        });

        yield* Effect.all([refresh, refresh], {concurrency: 'unbounded'});
        expect(scheduled).toEqual([fixture.present]);
      }),
    ).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('schedules still-present worktrees as structural-only background builder admission', () =>
    Effect.gen(function* () {
      const fixture = yield* makeRefreshFixture();
      yield* fixture.fs.writeFileString(
        fixture.config.manifestPath,
        `version: 1\nprojects:\n  - name: selected\n    path: ${JSON.stringify(fixture.present)}\n    uri: threadnote://resources/repos/selected\n    seed: []\n    graph:\n      roots: [src]\n      closure: dependencies\n      include: []\n`,
      );
      const scheduled: Array<{
        readonly admissionClass?: string;
        readonly cwd: string;
        readonly project?: string;
        readonly vectorPolicy?: string;
      }> = [];
      yield* scheduleDeferredCodeAnchorWorkspaceRefresh(fixture.config, {
        cwd: fixture.present,
        worktreeId: Effect2.pipe('a', EffectString.repeat(64)),
        project: 'selected',
      }).pipe(
        Effect.provideService(CodeGraphQueryService, queryServiceWithStatus(statusForFixture(fixture.present))),
        provideTestLayer(
          deferredCodeAnchorRefreshSchedulerLayer.pipe(
            Layer.provide(
              Layer.succeed(
                CodeGraphWatcher,
                CodeGraphWatcher.of({
                  cachedStatus: () => Effect.succeedNone,
                  ensure: () => Effect.void,
                  metrics: Effect.succeed({
                    activeRefreshKeys: 0,
                    activeWatches: 0,
                    executingRefreshes: 0,
                    executingRefreshHighWater: 0,
                    idleSweepFibers: 0,
                    maximumWatchers: 0,
                    pendingTrailingRefreshes: 0,
                    retainedStatuses: 0,
                  }),
                  refresh: options =>
                    Effect.sync(() => {
                      scheduled.push({
                        admissionClass: options.admissionClass,
                        vectorPolicy: options.vectorPolicy,
                        cwd: options.cwd,
                        project: options.project?.name,
                      });
                      return true;
                    }),
                  request: () => Effect.die('Unexpected graph request.'),
                  status: () => Effect.succeedNone,
                  watch: () => Effect.void,
                }),
              ),
            ),
            Layer.provideMerge(ApplicationLayer),
          ),
        ),
      );
      expect(scheduled).toEqual([
        {admissionClass: 'background', vectorPolicy: 'off', cwd: fixture.present, project: 'selected'},
      ]);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  effectIt.effect('does not schedule when the refresh scheduler is absent', () =>
    Effect.gen(function* () {
      const scheduled: string[] = [];
      yield* scheduleDeferredCodeAnchorWorkspaceRefresh(
        {agentContextHome: '/threadnote-home', manifestPath: '/missing-manifest.yaml'},
        {cwd: '/repo', worktreeId: Effect2.pipe('a', EffectString.repeat(64))},
      );
      expect(scheduled).toEqual([]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

const makeRefreshFixture = Effect.fn('deferredCodeAnchorRefreshTest.makeFixture')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-deferred-anchor-refresh-'});
  const present = path.join(home, 'present');
  const missing = path.join(home, 'missing');
  yield* Effect.forEach([present, missing], cwd => initializeGitCheckout(cwd), {concurrency: 1});
  const manifestPath = path.join(home, 'seed-manifest.yaml');
  yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath,
    user: 'tester',
  };
  const metadata: MemoryMetadata = {
    kind: 'durable',
    memoryId: 'tn_present',
    project: 'threadnote',
    schemaVersion: MEMORY_SCHEMA_VERSION,
    sourceAgentClient: 'test',
    status: 'active',
    timestamp: '2026-09-10T00:00:00.000Z',
    topic: 'present',
    visibility: 'personal',
  };
  return {config, fs, metadata, missing, path, present};
});

const initializeGitCheckout = Effect.fn('deferredCodeAnchorRefreshTest.initGit')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(cwd);
  yield* runCommandEffect('git', ['init', '--quiet'], {cwd});
  yield* runCommandEffect(
    'git',
    [
      '-c',
      'user.name=Threadnote Test',
      '-c',
      'user.email=test@threadnote.local',
      'commit',
      '--allow-empty',
      '--quiet',
      '--message',
      'fixture',
    ],
    {cwd},
  );
});

function recordScheduledRefreshes(config: RuntimeConfig) {
  const scheduled: string[] = [];
  const refresh = refreshPendingDeferredCodeAnchorWorkspaces(config).pipe(
    Effect.provideService(
      DeferredCodeAnchorRefreshScheduler,
      DeferredCodeAnchorRefreshScheduler.of({schedule: options => Effect.sync(() => scheduled.push(options.cwd))}),
    ),
  );
  return {refresh, scheduled};
}

function deferredRequest(callerCwd: string): DeferredCodeAnchorWriteRequest {
  return {
    callerCwd,
    codeRefs: ['src/index.ts'],
    recovery: {
      code: 'ready-graph-unavailable',
      indexingStarted: false,
      observedGraph: {freshness: 'stale', readySnapshot: 'absent', stale: true},
      preparation: {
        action: 'index-current-graph',
        arguments: [],
        command: 'threadnote graph index --no-vectors',
        target: 'callerCwd',
      },
      recovery: 'prepare-current-graph',
      retryCondition: 'after-current-graph-ready',
      retryable: true,
      type: 'memory-code-citation-capture-recovery',
      version: 1,
    },
  };
}

function memoryContent(metadata: MemoryMetadata, body: string): string {
  return formatMemoryDocument('MEMORY', metadata, body);
}

function statusForFixture(repoRoot: string): CodeGraphStatus {
  const identity: RepositoryIdentity = {
    caseMode: 'sensitive',
    checkoutId: Effect2.pipe('a', EffectString.repeat(64)),
    displayName: 'selected',
    gitCommonDirectory: `${repoRoot}/.git`,
    headCommit: Effect2.pipe('b', EffectString.repeat(40)),
    objectFormat: 'sha1',
    repoRoot,
    repositoryId: Effect2.pipe('c', EffectString.repeat(64)),
    worktreeId: Effect2.pipe('d', EffectString.repeat(64)),
  };
  return {
    databasePath: `${repoRoot}/.threadnote/code-graph.sqlite`,
    freshness: 'current',
    identity,
    languagePacks: [],
    stale: false,
  };
}

function queryServiceWithStatus(status: CodeGraphStatus) {
  return CodeGraphQueryService.of({
    attachSharedReadySnapshot: () => Effect.die('unused query operation'),
    inspect: () => Effect.die('unused query operation'),
    purge: () => Effect.die('unused query operation'),
    status: () => Effect.succeed(status),
    statusForIdentity: () => Effect.die('unused query operation'),
    statusForPublishedIdentity: () => Effect.die('unused query operation'),
  });
}
