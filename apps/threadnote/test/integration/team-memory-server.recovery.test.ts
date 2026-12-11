import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Path,
  Predicate,
  String as EffectString,
} from 'effect';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ResourceStore} from '@threadnote/store/resource-store';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {CHANGE_FEED_PREFIX, decodeChangeFeedRecord} from '@threadnote/threadnote/team_memory_server/change_feed';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  makeTeamMemoryOnboarding,
  teamMemoryScope,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeLocalDirectoryObjectStore,
  type TeamMemoryObjectStore,
} from '@threadnote/threadnote/team_memory_server/object_store';
import {
  makeTeamMemoryRecallGate,
  teamMemoryToolHandlerWrapper,
} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {
  startTeamMemoryWriterRole,
  TEAM_MEMORY_RECOVERY_PATH,
  type TeamMemoryWriterRole,
  type TeamMemoryWriterRoleOptions,
} from '@threadnote/threadnote/team_memory_server/recovery';
import {SNAPSHOT_PREFIX} from '@threadnote/threadnote/team_memory_server/snapshots';
import {TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH} from '@threadnote/threadnote/team_memory_server/webhook';
import {makeDefaultShareGitRunner, type ShareGitRunner} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {runCommand} from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  gitIdentity,
  gitIn,
  gitResult,
  makeBareShareRemote,
  makeTeamMemoryFixture,
} from '../helpers/team-memory-server.js';

const USER = 'recovery-user';
const SHARE = 'docs';
const PROJECT = 'mobile-app';
const SEED =
  'MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: release-train\nmemory_id: tn_mobile_release_train\n\nThe mobile release train leaves every Thursday at noon.\n';

const structured = (result: {readonly structuredContent?: unknown} | undefined): Readonly<Record<string, unknown>> =>
  Predicate.isObject(result?.structuredContent) ? result.structuredContent : {};

/** Polls a live condition every 100 ms, at most 60 seconds. */
const eventually = <E, R>(what: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (yield* check) return;
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
  });

/** A share Git runner that counts fetches and can hold every push, as a lost network would. */
const makeControlledGit = Effect.gen(function* () {
  const real = yield* makeDefaultShareGitRunner();
  const state = {blockPush: false, fetches: 0};
  const runner: ShareGitRunner = {
    ...real,
    run: (worktree, args, input) =>
      Effect.suspend(() => {
        if (args[0] === 'fetch') state.fetches += 1;
        if (args[0] === 'push' && state.blockPush)
          return Effect.succeed(gitResult('', 1, 'fatal: unable to access remote: Could not resolve host'));
        return real.run(worktree, args, input);
      }),
  };
  return {runner, state};
});

/** One writer role over its own data home, onboarded from the configured remote, with the team memory tools. */
const startWriter = Effect.fnUntraced(function* (
  root: string,
  name: string,
  remote: string,
  objectStore: TeamMemoryObjectStore,
  git: ShareGitRunner,
  tuning: TeamMemoryWriterRoleOptions['tuning'] = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(root, name);
  yield* fs.makeDirectory(home, {recursive: true});
  const runtime = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: USER,
  };
  const metrics = makeTeamMemoryMetrics();
  const role: TeamMemoryWriterRole = yield* startTeamMemoryWriterRole({
    backoff: {initialMilliseconds: 100, maxMilliseconds: 400},
    batchWindowMilliseconds: 0,
    git,
    metrics,
    objectStore,
    runtime,
    tuning,
  });
  yield* loadRecallIndexData(runtime, {includeInactive: false, validateNow: true});
  const config = {
    bearerTokenFile: 'token',
    limits: DEFAULT_TEAM_MEMORY_LIMITS,
    shares: [{id: SHARE, remote}],
  };
  const pass = yield* makeTeamMemoryOnboarding(runtime, role.onboarding);
  yield* Fiber.joinAll(yield* pass(config));
  expect(role.writer.hasShare(SHARE)).toBe(true);
  const registry = new EffectMcpServerRegistry(
    teamMemoryToolHandlerWrapper({
      deadlineSeconds: 50,
      metrics,
      recallGate: yield* makeTeamMemoryRecallGate({concurrency: 4, queue: 4}),
      stuckShares: role.writer.stuckShareNotices,
    }),
  );
  registerTeamMemoryTools(registry, runtime, {
    label: 'Team memory',
    resolve: () => Effect.succeed(teamMemoryScope(config, USER)),
    writer: role.writer,
  });
  const remember = (kind: 'durable' | 'handoff', topic: string, text: string) =>
    Effect.map(
      registry.invokeTool('remember_context', {
        kind,
        project: PROJECT,
        text,
        topic,
        ...(kind === 'durable' ? {share: SHARE} : {}),
      }),
      structured,
    );
  const read = (uri: string) => Effect.map(registry.invokeTool('read_context', {uri}), JSON.stringify);
  const status = (operationId: unknown) => Effect.map(role.writer.writeStatus(String(operationId)), structured);
  return {home, read, remember, role, status};
});

const remoteHas = (remote: string, file: string) =>
  Effect.map(
    runCommand('git', ['-C', remote, 'cat-file', '-e', `main:${file}`], {allowFailure: true}),
    result => result.exitCode === 0,
  );

/** Waits until the change feed holds the record of a sequence. */
const uploadedThrough = (role: TeamMemoryWriterRole, sequence: number) =>
  eventually(
    `change-feed record ${sequence}`,
    Effect.sync(() => role.feed.uploadedThrough() >= sequence),
  );

const feedRecords = (objectStore: TeamMemoryObjectStore) =>
  Effect.gen(function* () {
    const keys = yield* objectStore.list(CHANGE_FEED_PREFIX);
    return EffectArray.flatMap(yield* Effect.forEach(keys, key => objectStore.get(key)), bytes => {
      const record = bytes === undefined ? undefined : decodeChangeFeedRecord(bytes);
      return record === undefined ? [] : [record];
    });
  });

describe('team memory volume recovery', () => {
  effectIt.live(
    'a new empty volume restores the snapshot, replays the feed, pushes the durable writes that Git lacks, and restores the handoffs',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-recovery-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const durablePath = (topic: string) => `durable/projects/${PROJECT}/${topic}.md`;

        // The first volume: a pushed write and a handoff before the snapshot; after it, a write that never reaches
        // Git and a second handoff, both in the feed; then a write that is acknowledged but never uploaded.
        const handoffs = yield* Effect.scoped(
          Effect.gen(function* () {
            const git = yield* makeControlledGit;
            const first = yield* startWriter(root, 'volume-1', remote, objectStore, git.runner);
            yield* first.remember('durable', 'pushed-note', 'The pushed note reached Git before the snapshot.');
            yield* eventually('the pushed note in Git', remoteHas(remote, durablePath('pushed-note')));
            const before = yield* first.remember('handoff', 'recovery-before', 'Handoff written before the snapshot.');
            const snapshot = yield* first.role.snapshots.publish;
            expect(snapshot.manifest.sequence).toBe(2);

            git.state.blockPush = true;
            const missing = yield* first.remember(
              'durable',
              'missing-note',
              'This note waited for its push when the volume was lost.',
            );
            const after = yield* first.remember('handoff', 'recovery-after', 'Handoff written after the snapshot.');
            yield* uploadedThrough(first.role, Number(after.sequence));
            expect(Number(missing.sequence)).toBe(3);
            const lost = yield* first.remember(
              'durable',
              'lost-note',
              'This note was acknowledged but never uploaded.',
            );
            // The volume is lost at once, before the feed uploads the last batch.
            expect(first.role.feed.uploadedThrough()).toBeLessThan(Number(lost.sequence));
            return {
              after: String(after.memoryUri),
              before: String(before.memoryUri),
              lost: Number(lost.sequence),
              lostOperation: lost.operationId,
              missingOperation: missing.operationId,
            };
          }),
        );
        expect(yield* remoteHas(remote, durablePath('missing-note'))).toBe(false);

        // A new empty volume with the same object store and remote.
        const second = yield* startWriter(root, 'volume-2', remote, objectStore, (yield* makeControlledGit).runner);
        yield* eventually('the missing note in Git', remoteHas(remote, durablePath('missing-note')));
        expect(yield* remoteHas(remote, durablePath('pushed-note'))).toBe(true);
        expect(yield* remoteHas(remote, durablePath('lost-note'))).toBe(false);
        expect(yield* gitIn(remote, 'show', `main:${durablePath('missing-note')}`)).toContain(
          'This note waited for its push when the volume was lost.',
        );
        yield* eventually(
          'the recovery file to settle',
          Effect.map(fs.exists(path.join(second.home, ...TEAM_MEMORY_RECOVERY_PATH)), exists => !exists),
        );
        // Server tools do not read handoffs by URI yet; the store of the new volume holds both.
        const store = yield* ResourceStore;
        const location = {account: 'local', home: second.home, user: USER};
        expect(yield* store.read(location, handoffs.before)).toContain('Handoff written before the snapshot.');
        expect(yield* store.read(location, handoffs.after)).toContain('Handoff written after the snapshot.');
        expect(
          yield* second.read(`threadnote://user/${USER}/memories/shared/${SHARE}/${durablePath('missing-note')}`),
        ).toContain('This note waited for its push');
        // The feed continues after the restored sequence: the restored commit is the next batch, and the sequence
        // of the lost batch, which never reached the feed, goes to it.
        yield* uploadedThrough(second.role, handoffs.lost);
        const records = yield* feedRecords(objectStore);
        // Retention dropped the records that snapshot 2 covers.
        expect(EffectArray.map(records, record => record.sequence)).toEqual([3, 4, 5]);
        expect(records[2]).toMatchObject({changes: [{path: durablePath('missing-note')}], kind: 'durable'});
        const next = yield* second.remember('handoff', 'recovery-next', 'A handoff after the recovery.');
        expect(Number(next.sequence)).toBe(handoffs.lost + 1);
        // The new volume writes in a new epoch: the lost operation reports `lost`, never the state of the restored
        // commit that took its sequence, and the restored operation is settled.
        expect(next.operationId).toMatch(/^tm-[0-9a-f]{8}-\d+$/u);
        expect(yield* second.status(handoffs.lostOperation)).toMatchObject({state: 'lost'});
        expect(yield* second.status(handoffs.missingOperation)).toMatchObject({state: 'settled'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'an update that was committed but not pushed restores when Git still has the pushed version, and is a conflict when Git changed it since',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-recovery-update-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const durablePath = (topic: string) => `durable/projects/${PROJECT}/${topic}.md`;

        // The first volume pushes two memories, then updates both while the share cannot push, publishes a snapshot
        // that covers the updates, and is lost.
        const updates = yield* Effect.scoped(
          Effect.gen(function* () {
            const git = yield* makeControlledGit;
            const first = yield* startWriter(root, 'volume-1', remote, objectStore, git.runner);
            yield* first.remember('durable', 'kept-note', 'The kept note, first version.');
            yield* first.remember('durable', 'raced-note', 'The raced note, first version.');
            yield* eventually('both notes in Git', remoteHas(remote, durablePath('raced-note')));
            yield* eventually(
              'the pushes to settle',
              Effect.map(first.role.writer.shareStatuses, statuses =>
                EffectArray.every(statuses, status => status.unpushedCommits === 0),
              ),
            );
            git.state.blockPush = true;
            const kept = yield* first.remember('durable', 'kept-note', 'The kept note, second version.');
            const raced = yield* first.remember('durable', 'raced-note', 'The raced note, second version.');
            yield* first.role.snapshots.publish;
            return {kept: kept.operationId, raced: raced.operationId};
          }),
        );
        expect(yield* gitIn(remote, 'show', `main:${durablePath('kept-note')}`)).toContain('first version');

        // A laptop changes the raced note in Git after the snapshot.
        const laptop = path.join(root, 'laptop');
        yield* runCommand('git', ['clone', remote, laptop]);
        yield* gitIdentity(laptop);
        const racedFile = path.join(laptop, ...EffectString.split('/')(durablePath('raced-note')));
        yield* fs.writeFileString(
          racedFile,
          EffectString.replace(
            'The raced note, first version.',
            'The raced note, laptop version.',
          )(yield* fs.readFileString(racedFile)),
        );
        yield* gitIn(laptop, 'commit', '-am', 'laptop edit');
        yield* gitIn(laptop, 'push', 'origin', 'HEAD:main');

        const second = yield* startWriter(root, 'volume-2', remote, objectStore, (yield* makeControlledGit).runner);
        yield* eventually(
          'the kept update in Git',
          Effect.map(
            runCommand('git', ['-C', remote, 'show', `main:${durablePath('kept-note')}`], {allowFailure: true}),
            result => EffectString.includes('The kept note, second version.')(result.stdout),
          ),
        );
        yield* eventually(
          'the recovery file to settle',
          Effect.map(fs.exists(path.join(second.home, ...TEAM_MEMORY_RECOVERY_PATH)), exists => !exists),
        );
        // Git keeps the laptop version; the restored update is a share conflict, and its operation says so.
        expect(yield* gitIn(remote, 'show', `main:${durablePath('raced-note')}`)).toContain('laptop version');
        expect(yield* second.status(updates.raced)).toMatchObject({state: 'conflict'});
        expect(yield* second.status(updates.kept)).toMatchObject({state: 'settled'});
        const conflicts = yield* second.role.writer.shareConflicts(SHARE);
        expect(JSON.stringify(conflicts)).toContain('raced-note');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'an unpushed update whose remote change was fetched but not integrated before the snapshot restores as a conflict',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-recovery-fetched-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const notePath = `durable/projects/${PROJECT}/fetched-note.md`;

        const update = yield* Effect.scoped(
          Effect.gen(function* () {
            const git = yield* makeControlledGit;
            const first = yield* startWriter(root, 'volume-1', remote, objectStore, git.runner);
            yield* first.remember('durable', 'fetched-note', 'The fetched note, first version.');
            yield* eventually('the note in Git', remoteHas(remote, notePath));
            yield* eventually(
              'the push to settle',
              Effect.map(first.role.writer.shareStatuses, statuses =>
                EffectArray.every(statuses, status => status.unpushedCommits === 0),
              ),
            );
            git.state.blockPush = true;
            const written = yield* first.remember('durable', 'fetched-note', 'The fetched note, writer version.');

            // A laptop changes the note; the writer fetches it but does not integrate it before the snapshot.
            const laptop = path.join(root, 'laptop');
            yield* runCommand('git', ['clone', remote, laptop]);
            yield* gitIdentity(laptop);
            const file = path.join(laptop, ...EffectString.split('/')(notePath));
            yield* fs.writeFileString(
              file,
              EffectString.replace(
                'The fetched note, first version.',
                'The fetched note, laptop version.',
              )(yield* fs.readFileString(file)),
            );
            yield* gitIn(laptop, 'commit', '-am', 'laptop edit');
            yield* gitIn(laptop, 'push', 'origin', 'HEAD:main');
            const worktree = first.role.writer.shareWorktree(SHARE);
            if (worktree === undefined) return yield* Effect.die(new Error('The share is not served.'));
            yield* gitIn(worktree, 'fetch', 'origin', 'main');
            yield* first.role.snapshots.publish;
            return written.operationId;
          }),
        );

        const second = yield* startWriter(root, 'volume-2', remote, objectStore, (yield* makeControlledGit).runner);
        yield* eventually(
          'the recovery file to settle',
          Effect.map(fs.exists(path.join(second.home, ...TEAM_MEMORY_RECOVERY_PATH)), exists => !exists),
        );
        // Git keeps the laptop version, and the writer version is a share conflict, never committed over it.
        expect(yield* gitIn(remote, 'show', `main:${notePath}`)).toContain('laptop version');
        expect(yield* second.status(update)).toMatchObject({state: 'conflict'});
        expect(JSON.stringify(yield* second.role.writer.shareConflicts(SHARE))).toContain('fetched-note');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'ten publish notifications in one second cause one fetch, one change-feed record, and one snapshot, and the new memory reads at once',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-notify-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const local = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        // Retention deletes a record once a snapshot covers it, so the test keeps every uploaded record.
        const uploads: {readonly key: string; readonly bytes: Uint8Array}[] = [];
        const objectStore: TeamMemoryObjectStore = {
          ...local,
          put: (key, bytes) =>
            Effect.tap(
              local.put(key, bytes),
              Effect.sync(() => uploads.push({bytes, key})),
            ),
        };
        const git = yield* makeControlledGit;
        const writer = yield* startWriter(root, 'volume', remote, objectStore, git.runner, {
          snapshotIntervalMilliseconds: 3000,
        });
        const fixture = yield* makeTeamMemoryFixture({
          requestRefresh: writer.role.writer.requestRefresh,
          shares: [SHARE],
        });
        // The writer pushed its onboarding commit before the laptop clones.
        yield* eventually(
          'the onboarding push',
          Effect.map(writer.role.writer.shareStatuses, statuses =>
            EffectArray.every(statuses, status => status.unpushedCommits === 0),
          ),
        );

        // A laptop publishes a new memory and an edit from a second clone of the remote.
        const laptop = path.join(root, 'laptop');
        yield* runCommand('git', ['clone', remote, laptop]);
        yield* gitIdentity(laptop);
        const newPath = `durable/projects/${PROJECT}/release-freeze.md`;
        yield* fs.writeFileString(
          path.join(laptop, newPath),
          'MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: release-freeze\nmemory_id: tn_mobile_release_freeze\n\nThe release train freezes on Wednesday evening.\n',
        );
        const trainPath = path.join(laptop, 'durable', 'projects', PROJECT, 'release-train.md');
        yield* fs.writeFileString(
          trainPath,
          EffectString.replace('every Thursday at noon', 'every Friday at nine')(SEED),
        );
        yield* gitIn(laptop, 'add', '.');
        yield* gitIn(laptop, 'commit', '-m', 'laptop publish');
        yield* gitIn(laptop, 'push', 'origin', 'HEAD:main');

        const fetchesBefore = git.state.fetches;
        const feedBefore = writer.role.feed.uploadedThrough();
        for (let index = 0; index < 10; index += 1) {
          const response = yield* fixture.request({
            body: {share: SHARE},
            path: TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH,
            token: null,
          });
          expect(response.status).toBe(202);
          yield* Effect.sleep(Duration.millis(90));
        }
        yield* uploadedThrough(writer.role, feedBefore + 1);
        yield* eventually(
          'one snapshot',
          Effect.map(objectStore.list(SNAPSHOT_PREFIX), keys => keys.length === 1),
        );
        // Wait past another debounce and snapshot window: nothing more happens.
        yield* Effect.sleep(Duration.millis(4000));
        expect(git.state.fetches - fetchesBefore).toBe(1);
        expect(writer.role.feed.uploadedThrough()).toBe(feedBefore + 1);
        const snapshots = yield* objectStore.list(SNAPSHOT_PREFIX);
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toMatch(new RegExp(`${feedBefore + 1}\\.json$`, 'u'));
        const records = EffectArray.flatMap(uploads, upload => {
          const record = EffectString.startsWith(CHANGE_FEED_PREFIX)(upload.key)
            ? decodeChangeFeedRecord(upload.bytes)
            : undefined;
          return record !== undefined && record.sequence > feedBefore ? [record] : [];
        });
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({kind: 'remote'});
        expect(EffectArray.map(records[0]?.changes ?? [], change => change.path).sort()).toEqual(
          [newPath, `durable/projects/${PROJECT}/release-train.md`].sort(),
        );
        expect(yield* writer.read(`threadnote://user/${USER}/memories/shared/${SHARE}/${newPath}`)).toContain(
          'The release train freezes on Wednesday evening.',
        );
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );
});
