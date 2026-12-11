import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Order,
  Path,
  Predicate,
  Record as EffectRecord,
  String as EffectString,
} from 'effect';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {readTeamsFile} from '@threadnote/threadnote/share/index';
import {runShareInit} from '@threadnote/threadnote/share/admin';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  makeTeamMemoryConfigSource,
  makeTeamMemoryOnboarding,
  parseTeamMemoryServerConfig,
  teamMemoryScope,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeTeamMemoryRecallGate,
  teamMemoryToolHandlerWrapper,
} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {
  finishShareOnboarding,
  markShareOnboarding,
  TEAM_MEMORY_STORE_SYNC_PATH,
} from '@threadnote/threadnote/team_memory_server/reconcile';
import {makeTeamMemoryWriter} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {runCommand} from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  gitIdentity as identity,
  gitIn as git,
  makeBareShareRemote as makeBareRemote,
  writeTeamMemoryFixtureConfig,
} from '../helpers/team-memory-server.js';

const USER = 'refresh-user';

const structured = (result: {readonly structuredContent?: unknown}): Readonly<Record<string, unknown>> =>
  Predicate.isObject(result.structuredContent) ? result.structuredContent : {};

describe('team memory config onboarding', () => {
  effectIt.effect('refuses a plain http share remote, and accepts https and ssh remotes', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const parse = (remote: string) =>
        parseTeamMemoryServerConfig(
          JSON.stringify({bearerTokenFile: 'token', shares: [{id: 'docs', remote}], version: 1}),
          '/config',
          path,
        ).pipe(Effect.result);
      expect((yield* parse('http://github.com/team/docs.git'))._tag).toBe('Failure');
      expect((yield* parse('HTTP://github.com/team/docs.git'))._tag).toBe('Failure');
      expect((yield* parse('https://github.com/team/docs.git'))._tag).toBe('Success');
      expect((yield* parse('git@github.com:team/docs.git'))._tag).toBe('Success');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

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

        const written = yield* registry.invokeTool('remember_context', {
          kind: 'durable',
          project: 'mobile-app',
          share: 'mobile',
          text: 'The mobile release train freezes on Wednesday evening.',
          topic: 'release-freeze',
        });
        expect(structured(written)).toMatchObject({share: 'mobile', persistence: 'shared-git-committed'});
        // The onboarding setup commit may push first, so wait for the memory file itself.
        for (let attempt = 0; attempt < 300; attempt += 1) {
          const shown = yield* runCommand(
            'git',
            ['-C', mobile, 'cat-file', '-e', 'main:durable/projects/mobile-app/release-freeze.md'],
            {allowFailure: true},
          );
          if (shown.exitCode === 0) break;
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
        // The onboarding batch journaled the clone already, so wait for the next sequence.
        for (let attempt = 0; attempt < 200; attempt += 1) {
          if (writer.journal.lastSequence() > sequenceBefore) break;
          yield* Effect.sleep(Duration.millis(100));
        }
        expect(writer.journal.lastWriteForUri(uri)).toMatchObject({
          kind: 'remote',
          path: 'durable/projects/mobile-app/release-train.md',
          sequence: sequenceBefore + 1,
          share: 'mobile',
        });
        expect(writer.journal.lastSequence()).toBe(sequenceBefore + 1);
        expect(JSON.stringify(yield* registry.invokeTool('read_context', {uri}))).toContain('every Friday at nine');
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'two new shares onboarded in one pass both stay in the share registry',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-onboarding-two-'});
        const memory = (topic: string) =>
          `MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: ${topic}\nmemory_id: tn_${topic}\n\nSeed.\n`;
        const docs = yield* makeBareRemote(root, 'docs', memory('docs_index'));
        const mobile = yield* makeBareRemote(root, 'mobile', memory('release_train'));
        const home = path.join(root, 'home');
        yield* fs.makeDirectory(home, {recursive: true});
        const runtime = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: USER,
        };
        const writer = yield* makeTeamMemoryWriter({
          batchWindowMilliseconds: 0,
          metrics: makeTeamMemoryMetrics(),
          runtime,
          shares: [],
        });
        const pass = yield* makeTeamMemoryOnboarding(runtime, writer);
        // The server starts with both shares in the config, so their clones run in one pass at the same time.
        yield* Fiber.joinAll(
          yield* pass({
            bearerTokenFile: 'token',
            limits: DEFAULT_TEAM_MEMORY_LIMITS,
            shares: [
              {id: 'docs', remote: docs},
              {id: 'mobile', remote: mobile},
            ],
          }),
        );
        expect(EffectArray.sort(EffectRecord.keys((yield* readTeamsFile(runtime)).teams), Order.String)).toEqual([
          'docs',
          'mobile',
        ]);
        expect(writer.hasShare('docs')).toBe(true);
        expect(writer.hasShare('mobile')).toBe(true);
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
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

  effectIt.live(
    'a crash after the ingest journals the clone batch on the next start, without a path that recovery restores',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-onboarding-ingested-'});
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
        // The last run cloned and ingested the share and wrote the `ingested` marker, and stopped before the batch.
        yield* runShareInit(runtime, mobile, {push: false, setDefault: false, team: 'mobile'});
        const worktree = (yield* readTeamsFile(runtime)).teams.mobile?.worktree ?? '';
        const pending = 'durable/projects/mobile-app/restored.md';
        yield* fs.writeFileString(
          path.join(worktree, pending),
          'MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: restored\nmemory_id: tn_mobile_restored\n\nAn older version.\n',
        );
        yield* identity(worktree);
        yield* git(worktree, 'add', '.');
        yield* git(worktree, 'commit', '-m', 'older version');
        yield* finishShareOnboarding(home, 'mobile');

        const writer = yield* makeTeamMemoryWriter({
          batchWindowMilliseconds: 0,
          metrics: makeTeamMemoryMetrics(),
          restoredPendingPath: (share, file) => share === 'mobile' && file === pending,
          runtime,
          shares: [{id: 'mobile', worktree}],
        });
        const memories = `threadnote://user/${USER}/memories/shared/mobile`;
        expect(
          writer.journal.lastWriteForUri(`${memories}/durable/projects/mobile-app/release-train.md`),
        ).toMatchObject({kind: 'remote', path: 'durable/projects/mobile-app/release-train.md', share: 'mobile'});
        expect(writer.journal.lastWriteForUri(`${memories}/${pending}`)).toBeUndefined();
        expect(yield* fs.exists(path.join(home, ...TEAM_MEMORY_STORE_SYNC_PATH, 'mobile.json'))).toBe(false);
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );
});
