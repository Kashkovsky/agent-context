import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Predicate,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ResourceStore} from '@threadnote/store/resource-store';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {
  CHANGE_FEED_PREFIX,
  changeFeedKey,
  decodeChangeFeedRecord,
} from '@threadnote/threadnote/team_memory_server/change_feed';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  makeTeamMemoryOnboarding,
  teamMemoryScope,
} from '@threadnote/threadnote/team_memory_server/config';
import {runTeamMemoryHandoffCleanup} from '@threadnote/threadnote/team_memory_server/handoff_cleanup';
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
import {
  encodeSnapshotArchive,
  SNAPSHOT_PREFIX,
  snapshotKey,
  snapshotPartKey,
} from '@threadnote/threadnote/team_memory_server/snapshots';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH} from '@threadnote/threadnote/team_memory_server/webhook';
import {makeDefaultShareGitRunner, type ShareGitRunner} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {runCommand} from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  gitIdentity,
  gitIn,
  gitResult,
  makeBareShareRemote,
  makeScriptedShareGit,
  makeTeamMemoryFixture,
  makeWriterRoleHome,
  settleFibers,
  startScriptedWriterRole,
  untilTrue,
} from '../helpers/team-memory-server.js';

const USER = 'recovery-user';
const ROOT = `threadnote://user/${USER}/memories/shared/docs`;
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
            expect(snapshot.manifest.sequence).toBe(3);

            git.state.blockPush = true;
            const missing = yield* first.remember(
              'durable',
              'missing-note',
              'This note waited for its push when the volume was lost.',
            );
            const after = yield* first.remember('handoff', 'recovery-after', 'Handoff written after the snapshot.');
            yield* uploadedThrough(first.role, Number(after.sequence));
            expect(Number(missing.sequence)).toBe(4);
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
        // Any caller reads a restored handoff by URI.
        expect(yield* second.read(handoffs.before)).toContain('Handoff written before the snapshot.');
        expect(yield* second.read(handoffs.after)).toContain('Handoff written after the snapshot.');
        expect(
          yield* second.read(`threadnote://user/${USER}/memories/shared/${SHARE}/${durablePath('missing-note')}`),
        ).toContain('This note waited for its push');
        // The feed continues after the restored sequence: the share clone of the new volume is the next batch, and the
        // sequence of the lost batch, which never reached the feed, goes to it. The clone batch leaves out the file
        // that recovery restores; the restored commit is the batch after it.
        yield* uploadedThrough(second.role, handoffs.lost + 1);
        const records = yield* feedRecords(objectStore);
        // Retention dropped the records that snapshot 3 covers.
        expect(EffectArray.map(records, record => record.sequence)).toEqual([4, 5, 6, 7]);
        expect(records[2]).toMatchObject({kind: 'remote'});
        expect(JSON.stringify(records[2])).not.toContain('missing-note');
        expect(records[3]).toMatchObject({changes: [{path: durablePath('missing-note')}], kind: 'durable'});
        const next = yield* second.remember('handoff', 'recovery-next', 'A handoff after the recovery.');
        expect(Number(next.sequence)).toBe(handoffs.lost + 2);
        // The new volume writes in a new epoch: the lost operation reports `lost`, never the state of the batch that
        // took its sequence, and the restored operation is settled.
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
        // Readers that follow the feed hold the restored version; a `remote` record moves them to the Git version that
        // the writer serves, since the clone batch left the restored path out.
        yield* uploadedThrough(second.role, second.role.writer.journal.lastSequence());
        const raced = EffectArray.filter(
          yield* feedRecords(objectStore),
          record =>
            record.kind === 'remote' &&
            EffectArray.some(record.changes, change => change.path === durablePath('raced-note')),
        );
        expect(raced).toHaveLength(1);
        expect(JSON.stringify(raced[0])).toContain('The raced note, laptop version.');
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
        // The writer pushed its onboarding commit, and the feed holds the clone batch, before the laptop clones.
        yield* eventually(
          'the onboarding push',
          Effect.map(writer.role.writer.shareStatuses, statuses =>
            EffectArray.every(statuses, status => status.unpushedCommits === 0),
          ),
        );
        yield* uploadedThrough(writer.role, writer.role.writer.journal.lastSequence());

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
        // A snapshot of the clone batch alone may publish before the laptop change; it is not counted.
        const laterSnapshots = Effect.map(objectStore.list(SNAPSHOT_PREFIX), keys =>
          EffectArray.filter(keys, key => key !== snapshotKey(feedBefore)),
        );
        yield* eventually(
          'one snapshot',
          Effect.map(laterSnapshots, keys => keys.length === 1),
        );
        // Wait past another debounce and snapshot window: nothing more happens.
        yield* Effect.sleep(Duration.millis(4000));
        expect(git.state.fetches - fetchesBefore).toBe(1);
        expect(writer.role.feed.uploadedThrough()).toBe(feedBefore + 1);
        const snapshots = yield* laterSnapshots;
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

  effectIt.effect(
    'volume recovery keeps retrying a failed recovery file write, reports its pending memories, and gives up the memories of a share that left the config',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* makeWriterRoleHome(USER);
        const otherRoot = `threadnote://user/${USER}/memories/shared/other`;
        const entry = (root: string) => ({
          content: 'MEMORY\ntopic: restored\n',
          path: 'durable/projects/demo/restored.md',
          unpushed: true,
          uri: `${root}/durable/projects/demo/restored.md`,
        });
        // The write of share other has sequence 1 on the lost volume, whose operation IDs had no epoch.
        const parts = [
          {entries: [entry(ROOT)], name: 'share/docs'},
          {entries: [{...entry(otherRoot), sequence: 1}], name: 'share/other'},
        ];
        const manifestParts = [];
        for (const part of parts) {
          const archive = encodeSnapshotArchive(part.entries);
          const hash = sha256HexSync(archive);
          yield* home.objectStore.put(snapshotPartKey(hash), archive);
          manifestParts.push({hash, name: part.name, size: archive.length});
        }
        yield* home.objectStore.put(
          snapshotKey(1),
          new TextEncoder().encode(JSON.stringify({createdAt: 0, format: 1, parts: manifestParts, sequence: 1})),
        );
        // The first restore of share docs cannot read Git, so it waits and retries.
        let logFailures = 1;
        const git = makeScriptedShareGit(
          () => Effect.succeed(gitResult()),
          call => {
            if (call.args[0] !== 'log' || logFailures === 0) return undefined;
            logFailures -= 1;
            return Effect.succeed(gitResult('', 128, 'fatal: cannot read the log'));
          },
        );
        const role = yield* startScriptedWriterRole(home, {git: git.runner});
        const recoveryFile = path.join(home.home, ...TEAM_MEMORY_RECOVERY_PATH);
        const durablesInFile = Effect.map(fs.readFileString(recoveryFile), text => JSON.parse(text).durables.length);
        yield* untilTrue('the first restore try', () => logFailures === 0);
        expect(role.recovery.pendingCount()).toBe(2);
        expect(structured(yield* role.writer.writeStatus('tm-1'))).toMatchObject({state: 'pending'});
        const http = yield* makeTeamMemoryFixture({pendingRestores: role.recovery.pendingCount, shares: ['docs']});
        expect(JSON.parse((yield* http.request({path: '/healthz/shares'})).body)).toMatchObject({pendingRestores: 2});

        // The recovery file cannot be replaced while the restore settles share docs; the restore keeps retrying.
        yield* fs.remove(recoveryFile);
        yield* fs.makeDirectory(path.join(recoveryFile, 'blocked'), {recursive: true});
        // The retry waits on the test clock; the clock moves until the step happened, however late the fiber sleeps.
        const advanceUntil = (what: string, check: Effect.Effect<boolean>) =>
          untilTrue(what, () => Effect.andThen(TestClock.adjust(Duration.seconds(5)), check));
        yield* advanceUntil(
          'the settled restore of share docs',
          Effect.sync(() => role.recovery.pendingCount() === 1),
        );
        yield* settleFibers;
        yield* fs.remove(recoveryFile, {recursive: true});
        yield* advanceUntil(
          'the recovery file',
          Effect.map(
            Effect.orElseSucceed(durablesInFile, () => 0),
            count => count === 1,
          ),
        );

        // Share other left the config: its memory is given up and kept for the operator.
        yield* role.onboarding.retainRefreshes(new Set(['docs']));
        expect(role.recovery.pendingCount()).toBe(0);
        expect(yield* fs.exists(recoveryFile)).toBe(false);
        // The given-up write is lost, never settled.
        expect(structured(yield* role.writer.writeStatus('tm-1'))).toMatchObject({state: 'lost'});
        const dropped = yield* fs.readFileString(
          path.join(home.home, 'threadnote', 'team-memory', 'recovery-dropped.json'),
        );
        expect(JSON.parse(dropped)).toMatchObject([{share: 'other', uri: entry(otherRoot).uri}]);
        expect(JSON.parse((yield* http.request({path: '/healthz/shares'})).body)).toMatchObject({pendingRestores: 0});
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.live(
    'the daily handoff cleanup journals its archive and delete, and a restored volume does not bring a removed handoff back',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* ResourceStore;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-recovery-cleanup-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const handoffs = `threadnote://user/${USER}/memories/handoffs`;
        const dated = (status: 'active' | 'archived', topic: string, days: number, body: string) =>
          `MEMORY\nkind: handoff\nstatus: ${status}\nproject: ${PROJECT}\ntopic: ${topic}\nsource_agent_client: cursor\ntimestamp: ${new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()}\n\n${body}\n`;
        const blocked = `${handoffs}/active/${PROJECT}/blocked-branch.md`;
        const expired = `${handoffs}/archived/${PROJECT}/threadnote-expired.md`;
        const kept = `${handoffs}/active/${PROJECT}/kept-branch.md`;

        const archive = yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* startWriter(root, 'volume-1', remote, objectStore, (yield* makeControlledGit).runner);
            const location = {account: 'local', home: first.home, user: USER};
            yield* store.write(location, blocked, dated('active', 'blocked-branch', 46, 'blockers: waiting for QA'), {
              mode: 'upsert',
            });
            yield* store.write(location, expired, dated('archived', 'expired', 31, 'task: done'), {mode: 'upsert'});
            yield* store.write(location, kept, dated('active', 'kept-branch', 1, 'task: still going'), {
              mode: 'upsert',
            });
            // The snapshot holds all three handoffs; the cleanup comes after it, in the change feed only.
            yield* first.role.snapshots.publish;
            const result = yield* runTeamMemoryHandoffCleanup(
              {account: 'local', agentContextHome: first.home, user: USER},
              first.role.writer,
            );
            expect(result).toEqual({archived: [blocked], deleted: [expired]});
            yield* uploadedThrough(first.role, first.role.writer.journal.lastSequence());
            const records = yield* feedRecords(objectStore);
            const changes = EffectArray.flatMap(records, record =>
              record.kind === 'handoff' ? EffectArray.map(record.changes, change => [change.uri, change.op]) : [],
            );
            expect(changes).toContainEqual([blocked, 'delete']);
            expect(changes).toContainEqual([expired, 'delete']);
            const upserts = EffectArray.filter(changes, ([uri, op]) => op === 'upsert' && uri !== kept);
            expect(upserts).toHaveLength(1);
            return String(upserts[0]?.[0]);
          }),
        );
        expect(archive).toContain(`/handoffs/archived/${PROJECT}/`);

        const second = yield* startWriter(root, 'volume-2', remote, objectStore, (yield* makeControlledGit).runner);
        const location = {account: 'local', home: second.home, user: USER};
        const read = (uri: string) => Effect.map(store.read(location, uri).pipe(Effect.option), Option.getOrUndefined);
        expect(yield* read(blocked)).toBeUndefined();
        expect(yield* read(expired)).toBeUndefined();
        expect(yield* read(archive)).toContain('blockers: waiting for QA');
        expect(yield* read(kept)).toContain('task: still going');
        // Any caller reads a restored handoff by URI.
        expect(yield* second.read(kept)).toContain('task: still going');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.effect(
    'a remote feed record with the content of an unpushed restored write keeps that write restorable',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* makeWriterRoleHome(USER);
        const relativePath = 'durable/projects/demo/restored.md';
        const content = 'MEMORY\ntopic: restored\n';
        const archive = encodeSnapshotArchive([
          {content, path: relativePath, sequence: 1, unpushed: true, uri: `${ROOT}/${relativePath}`},
        ]);
        const hash = sha256HexSync(archive);
        yield* home.objectStore.put(snapshotPartKey(hash), archive);
        yield* home.objectStore.put(
          snapshotKey(1),
          new TextEncoder().encode(
            JSON.stringify({
              createdAt: 0,
              format: 1,
              parts: [{hash, name: 'share/docs', size: archive.length}],
              sequence: 1,
            }),
          ),
        );
        // The writer lost its own store-follow marker and journaled the restored file as a remote change.
        yield* home.objectStore.put(
          changeFeedKey(2),
          new TextEncoder().encode(
            JSON.stringify({
              at: 0,
              changes: [
                {body: content, op: 'upsert', path: relativePath, share: 'docs', uri: `${ROOT}/${relativePath}`},
              ],
              format: 1,
              kind: 'remote',
              sequence: 2,
            }),
          ),
        );
        // Git cannot read the log, so the restore waits and the recovery file keeps the entry.
        const git = makeScriptedShareGit(
          () => Effect.succeed(gitResult()),
          call => (call.args[0] === 'log' ? Effect.succeed(gitResult('', 128, 'fatal: no log')) : undefined),
        );
        const role = yield* startScriptedWriterRole(home, {git: git.runner});
        expect(role.recovery.pendingSequence(1)).toBe(true);
        const file = JSON.parse(yield* fs.readFileString(path.join(home.home, ...TEAM_MEMORY_RECOVERY_PATH)));
        expect(file.durables).toMatchObject([{path: relativePath, sequence: 1}]);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
