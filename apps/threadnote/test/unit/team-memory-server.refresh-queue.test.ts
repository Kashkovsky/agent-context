import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Path,
  Predicate,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {runShareInit} from '@threadnote/threadnote/share/admin';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  makeTeamMemoryConfigSource,
  makeTeamMemoryOnboarding,
  teamMemoryScope,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeTeamMemoryRecallGate,
  teamMemoryToolHandlerWrapper,
} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {
  markShareOnboarding,
  TEAM_MEMORY_STORE_SYNC_PATH,
  TEAM_MEMORY_UNRESOLVED_REMOTE_PATH,
} from '@threadnote/threadnote/team_memory_server/reconcile';
import {
  DEFAULT_RECONCILE_INTERVAL_MILLISECONDS,
  DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS,
  MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS,
} from '@threadnote/threadnote/team_memory_server/refresh_queue';
import {makeTeamMemoryWriter} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {runCommand} from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  gitResult,
  makeScriptedShareGit,
  scriptedSha,
  writeTeamMemoryFixtureConfig,
} from '../helpers/team-memory-server.js';

const USER = 'refresh-user';

/**
 * A data home with one empty share worktree; Git is scripted. `prepare` runs on the data home before the writer
 * starts.
 */
const startScriptedWriter = Effect.fnUntraced(function* (
  git: ReturnType<typeof makeScriptedShareGit>,
  prepare: (home: string) => Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path> = () => Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-refresh-'});
  const worktree = path.join(home, 'shared', 'docs');
  yield* fs.makeDirectory(path.join(worktree, 'durable', 'projects'), {recursive: true});
  yield* prepare(home);
  return yield* makeTeamMemoryWriter({
    batchWindowMilliseconds: 0,
    git: git.runner,
    metrics: makeTeamMemoryMetrics(),
    runtime: {account: 'local', agentContextHome: home, agentId: 'threadnote', user: USER},
    shares: [{id: 'docs', worktree}],
  });
});

const fetchesOf = (git: ReturnType<typeof makeScriptedShareGit>) =>
  EffectArray.filter(git.calls, call => call.args[0] === 'fetch').length;

/** Lets the forked fibers run, without moving the test clock. */
const settle = Effect.gen(function* () {
  for (let attempt = 0; attempt < 20; attempt += 1) yield* TestClock.withLive(Effect.sleep('2 millis'));
});

/** Waits until a condition holds, without moving the test clock. */
const until = (what: string, check: () => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      if (check()) return;
      yield* TestClock.withLive(Effect.sleep('5 millis'));
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
  });

describe('team memory share refresh queue', () => {
  effectIt.effect(
    'ten notifications in one second cause one fetch, and notifications during a refresh leave one pending refresh',
    () =>
      Effect.gen(function* () {
        // The first fetch waits until the test releases it.
        const hold = yield* Deferred.make<void>();
        const git = makeScriptedShareGit(
          () => Effect.succeed(gitResult()),
          call =>
            call.args[0] === 'fetch' ? Effect.andThen(Deferred.await(hold), Effect.succeed(gitResult())) : undefined,
        );
        const writer = yield* startScriptedWriter(git);

        for (let index = 0; index < 10; index += 1) {
          expect(yield* writer.requestRefresh('docs')).toBe(true);
          yield* TestClock.adjust(Duration.millis(100));
        }
        yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
        yield* until('the first fetch', () => fetchesOf(git) === 1);

        // The fetch waits; notifications meanwhile become one pending refresh.
        for (let index = 0; index < 5; index += 1) yield* writer.requestRefresh('docs');
        yield* settle;
        expect(fetchesOf(git)).toBe(1);
        yield* Deferred.succeed(hold, undefined);
        yield* settle;
        // The notification route needs no token, so a flood refreshes a share at most once per minimum interval.
        yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
        yield* settle;
        expect(fetchesOf(git)).toBe(1);
        yield* TestClock.adjust(Duration.millis(MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS));
        yield* until('the pending fetch', () => fetchesOf(git) === 2);
        for (let index = 0; index < 50; index += 1) {
          yield* writer.requestRefresh('docs');
          yield* TestClock.adjust(Duration.millis(500));
        }
        yield* settle;
        expect(fetchesOf(git)).toBe(2);
        yield* TestClock.adjust(Duration.millis(MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS));
        yield* until('the third fetch', () => fetchesOf(git) === 3);
        yield* TestClock.adjust(Duration.millis(MIN_SIGNAL_REFRESH_INTERVAL_MILLISECONDS));
        yield* settle;
        expect(fetchesOf(git)).toBe(3);
        // A share that the writer does not serve is not queued.
        expect(yield* writer.requestRefresh('unknown')).toBe(false);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('without a notification, the reconcile check refreshes a share whose remote head changed', () =>
    Effect.gen(function* () {
      let remote = scriptedSha(7);
      let tracked = scriptedSha(7);
      const git = makeScriptedShareGit(
        () => Effect.succeed(gitResult()),
        call => {
          if (call.args[0] === 'ls-remote') return Effect.succeed(gitResult(`${remote}\trefs/heads/main\n`));
          if (call.args[0] === 'rev-parse' && call.args.includes('refs/remotes/origin/main'))
            return Effect.succeed(gitResult(`${tracked}\n`));
          if (call.args[0] === 'fetch')
            return Effect.sync(() => {
              tracked = remote;
              return gitResult();
            });
          return undefined;
        },
      );
      yield* startScriptedWriter(git);
      const checks = () => EffectArray.filter(git.calls, call => call.args[0] === 'ls-remote').length;

      // An unchanged remote head fetches nothing.
      yield* TestClock.adjust(Duration.millis(DEFAULT_RECONCILE_INTERVAL_MILLISECONDS));
      yield* until('the first reconcile check', () => checks() === 1);
      yield* settle;
      expect(fetchesOf(git)).toBe(0);

      // A laptop pushed, and no notification reached the writer.
      remote = scriptedSha(8);
      yield* TestClock.adjust(Duration.millis(DEFAULT_RECONCILE_INTERVAL_MILLISECONDS));
      yield* until('the second reconcile check', () => checks() === 2);
      yield* settle;
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      yield* until('the refresh fetch', () => fetchesOf(git) === 1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('an operator retry does not wait for the minimum signal interval', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => Effect.succeed(gitResult()));
      const writer = yield* startScriptedWriter(git);
      yield* writer.requestRefresh('docs');
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      yield* until('the first fetch', () => fetchesOf(git) === 1);
      yield* writer.requestRefresh('docs');
      yield* settle;
      yield* writer.retryShare('docs');
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      yield* until('the retry fetch', () => fetchesOf(git) === 2);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a share that left the config takes no signal and runs no reconcile check', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => Effect.succeed(gitResult()));
      const writer = yield* startScriptedWriter(git);
      const checks = () => EffectArray.filter(git.calls, call => call.args[0] === 'ls-remote').length;
      yield* writer.retainRefreshes(new Set());
      expect(yield* writer.requestRefresh('docs')).toBe(false);
      yield* TestClock.adjust(Duration.millis(2 * DEFAULT_RECONCILE_INTERVAL_MILLISECONDS));
      yield* settle;
      expect(checks()).toBe(0);
      expect(fetchesOf(git)).toBe(0);
      // Back in the config, the share refreshes again.
      yield* writer.retainRefreshes(new Set(['docs']));
      expect(yield* writer.requestRefresh('docs')).toBe(true);
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      yield* until('the fetch', () => fetchesOf(git) === 1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a share is not served until its lane read its store sync state', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hold = yield* Deferred.make<void>();
      const git = makeScriptedShareGit(
        () => Effect.succeed(gitResult()),
        call =>
          call.args[0] === 'rev-parse' &&
          call.args[1] === '--abbrev-ref' &&
          EffectString.endsWith('mobile')(call.worktree)
            ? Effect.andThen(Deferred.await(hold), Effect.succeed(gitResult('main\n')))
            : undefined,
      );
      const writer = yield* startScriptedWriter(git);
      const worktree = path.join(yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-lane-'}), 'mobile');
      yield* fs.makeDirectory(worktree, {recursive: true});
      const adding = yield* Effect.forkChild(writer.addShare({id: 'mobile', worktree}));
      yield* until('the lane preparation', () =>
        EffectArray.some(git.calls, call => EffectString.endsWith('mobile')(call.worktree)),
      );
      expect(writer.hasShare('mobile')).toBe(false);
      expect(writer.lockFor('mobile')).toBeUndefined();
      expect(yield* writer.requestRefresh('mobile')).toBe(false);
      yield* Deferred.succeed(hold, undefined);
      yield* Fiber.join(adding);
      expect(writer.hasShare('mobile')).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a corrupt unresolved remote file makes the store follow all of HEAD over a marker with a start',
    () =>
      Effect.gen(function* () {
        const git = makeScriptedShareGit(() => Effect.succeed(gitResult()));
        yield* startScriptedWriter(git, home =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const markers = path.join(home, ...TEAM_MEMORY_STORE_SYNC_PATH);
            const unresolved = path.join(home, ...TEAM_MEMORY_UNRESOLVED_REMOTE_PATH);
            yield* fs.makeDirectory(markers, {recursive: true});
            yield* fs.makeDirectory(unresolved, {recursive: true});
            yield* fs.writeFileString(
              path.join(markers, 'docs.json'),
              JSON.stringify({from: scriptedSha(9), since: 1}),
            );
            yield* fs.writeFileString(path.join(unresolved, 'docs.json'), '{not json');
          }),
        );
        // A full follow lists every owned memory path instead of the changes since the marker start.
        expect(
          EffectArray.some(git.calls, call => call.args[0] === 'ls-files' && call.args.includes('durable/projects')),
        ).toBe(true);
        expect(EffectArray.some(git.calls, call => call.args[0] === 'diff' && call.args.includes(scriptedSha(9)))).toBe(
          false,
        );
      }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

const git = (cwd: string, ...args: readonly string[]) =>
  Effect.map(runCommand('git', ['-C', cwd, ...args]), result => EffectString.trim(result.stdout));

const identity = (cwd: string) =>
  Effect.andThen(git(cwd, 'config', 'user.email', 'writer@example.test'), git(cwd, 'config', 'user.name', 'Writer'));

/** A local bare remote on branch `main` with one memory file. */
const makeBareRemote = Effect.fnUntraced(function* (root: string, name: string, memory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bare = path.join(root, 'remote', `${name}.git`);
  yield* fs.makeDirectory(bare, {recursive: true});
  yield* git(bare, 'init', '--bare', '-b', 'main');
  const seed = path.join(root, `seed-${name}`);
  yield* runCommand('git', ['clone', bare, seed]);
  yield* identity(seed);
  yield* fs.makeDirectory(path.join(seed, 'durable', 'projects', 'mobile-app'), {recursive: true});
  yield* fs.writeFileString(path.join(seed, 'durable', 'projects', 'mobile-app', 'release-train.md'), memory);
  yield* git(seed, 'add', '.');
  yield* git(seed, 'commit', '-m', 'seed');
  yield* git(seed, 'push', 'origin', 'HEAD:main');
  return bare;
});

const structured = (result: {readonly structuredContent?: unknown}): Readonly<Record<string, unknown>> =>
  Predicate.isObject(result.structuredContent) ? result.structuredContent : {};

describe('team memory config onboarding', () => {
  effectIt.live(
    'a new share entry in the config file is cloned and serves writes and recall without a restart',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-onboarding-'});
        const docs = yield* makeBareRemote(
          root,
          'docs',
          'MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: docs-index\nmemory_id: tn_docs_index\n\nThe docs index lives in the wiki.\n',
        );
        const mobile = yield* makeBareRemote(
          root,
          'mobile',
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
        const configPath = path.join(root, 'config.json');
        yield* fs.writeFileString(path.join(root, 'token'), 'fixture-token\n');
        yield* writeTeamMemoryFixtureConfig(configPath, [{id: 'docs', remote: docs}]);
        const configSource = yield* makeTeamMemoryConfigSource(configPath);

        // The serve command: a writer, one onboarding pass, and tools registered once that resolve their shares
        // from the config on each call, so the catalog never changes.
        const metrics = makeTeamMemoryMetrics();
        const writer = yield* makeTeamMemoryWriter({batchWindowMilliseconds: 0, metrics, runtime, shares: []});
        const pass = yield* makeTeamMemoryOnboarding(runtime, writer);
        const onboard = Effect.flatMap(Effect.flatMap(configSource.current, pass), Fiber.joinAll);
        const marker = (share: string) => path.join(home, ...TEAM_MEMORY_STORE_SYNC_PATH, `${share}.json`);
        yield* onboard;
        expect(writer.hasShare('docs')).toBe(true);
        // A finished ingest clears the onboarding marker, so the store does not follow all of HEAD again.
        expect(yield* fs.exists(marker('docs'))).toBe(false);
        const registry = new EffectMcpServerRegistry(
          teamMemoryToolHandlerWrapper({
            deadlineSeconds: 50,
            metrics,
            recallGate: yield* makeTeamMemoryRecallGate({concurrency: 4, queue: 4}),
            stuckShares: writer.stuckShareNotices,
          }),
        );
        registerTeamMemoryTools(registry, runtime, {
          label: 'Team memory',
          resolve: () => Effect.map(configSource.current, config => teamMemoryScope(config, USER)),
          writer,
        });

        // The operator adds one share entry to the config file.
        yield* writeTeamMemoryFixtureConfig(configPath, [
          {id: 'docs', remote: docs},
          {id: 'mobile', remote: mobile},
        ]);
        yield* Effect.sleep(Duration.millis(1100));
        yield* onboard;
        expect(writer.hasShare('mobile')).toBe(true);

        const recalled = yield* registry.invokeTool('recall_context', {
          project: 'mobile-app',
          query: 'mobile release train Thursday',
        });
        expect(JSON.stringify(recalled)).toContain(
          'memories/shared/mobile/durable/projects/mobile-app/release-train.md',
        );

        const remoteBefore = Number(yield* git(mobile, 'rev-list', '--count', 'main'));
        const written = yield* registry.invokeTool('remember_context', {
          kind: 'durable',
          project: 'mobile-app',
          share: 'mobile',
          text: 'The mobile release train freezes on Wednesday evening.',
          topic: 'release-freeze',
        });
        expect(structured(written)).toMatchObject({share: 'mobile', persistence: 'shared-git-committed'});
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if (Number(yield* git(mobile, 'rev-list', '--count', 'main')) > remoteBefore) break;
          yield* Effect.sleep(Duration.millis(100));
        }
        expect(yield* git(mobile, 'show', 'main:durable/projects/mobile-app/release-freeze.md')).toContain(
          'The mobile release train freezes on Wednesday evening.',
        );

        // A laptop pushes an edit; its publish notification refreshes the share, and the store and the journal
        // follow only that memory.
        const laptop = path.join(root, 'laptop');
        yield* runCommand('git', ['clone', mobile, laptop]);
        yield* identity(laptop);
        const file = path.join(laptop, 'durable', 'projects', 'mobile-app', 'release-train.md');
        yield* fs.writeFileString(
          file,
          EffectString.replace('every Thursday at noon', 'every Friday at nine')(yield* fs.readFileString(file)),
        );
        yield* git(laptop, 'commit', '-am', 'laptop update');
        yield* git(laptop, 'push', 'origin', 'HEAD:main');
        const sequenceBefore = writer.journal.lastSequence();
        expect(yield* writer.requestRefresh('mobile')).toBe(true);
        const uri = `threadnote://user/${USER}/memories/shared/mobile/durable/projects/mobile-app/release-train.md`;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if (writer.journal.lastWriteForUri(uri)?.kind === 'remote') break;
          yield* Effect.sleep(Duration.millis(100));
        }
        expect(writer.journal.lastWriteForUri(uri)).toMatchObject({
          kind: 'remote',
          path: 'durable/projects/mobile-app/release-train.md',
          share: 'mobile',
        });
        expect(writer.journal.lastSequence()).toBe(sequenceBefore + 1);
        expect(JSON.stringify(yield* registry.invokeTool('read_context', {uri}))).toContain('every Friday at nine');
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'an onboarding interrupted after the share was registered makes the store follow all of HEAD on the next pass',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-onboarding-crash-'});
        const mobile = yield* makeBareRemote(
          root,
          'mobile',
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
        // The last run wrote the marker and registered the share, and the ingest never finished.
        yield* markShareOnboarding(home, 'mobile');
        yield* runShareInit(runtime, mobile, {push: false, setDefault: false, team: 'mobile'});
        const stored = path.join(
          home,
          'data',
          'local',
          'user',
          USER,
          'memories',
          'shared',
          'mobile',
          'durable',
          'projects',
          'mobile-app',
          'release-train.md',
        );
        expect(yield* fs.exists(stored)).toBe(true);
        yield* fs.remove(stored);

        const writer = yield* makeTeamMemoryWriter({
          batchWindowMilliseconds: 0,
          metrics: makeTeamMemoryMetrics(),
          runtime,
          shares: [],
        });
        const pass = yield* makeTeamMemoryOnboarding(runtime, writer);
        yield* Fiber.joinAll(
          yield* pass({
            bearerTokenFile: 'token',
            limits: DEFAULT_TEAM_MEMORY_LIMITS,
            shares: [{id: 'mobile', remote: mobile}],
          }),
        );
        expect(writer.hasShare('mobile')).toBe(true);
        expect(yield* fs.readFileString(stored)).toContain('every Thursday at noon');
        expect(yield* fs.exists(path.join(home, ...TEAM_MEMORY_STORE_SYNC_PATH, 'mobile.json'))).toBe(false);
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );
});
