import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Path,
  Predicate,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  changeFeedKey,
  decodeChangeFeedRecord,
  foldChangeFeedAfter,
  writeChangeFeedCursor,
} from '@threadnote/threadnote/team_memory_server/change_feed';
import {
  runTeamMemoryServer,
  TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE_ENV,
} from '@threadnote/threadnote/team_memory_server/cli';
import type {TeamMemoryObjectStore} from '@threadnote/threadnote/team_memory_server/object_store';
import {
  TEAM_MEMORY_RECOVERY_DROPPED_PATH,
  TEAM_MEMORY_RECOVERY_PATH,
} from '@threadnote/threadnote/team_memory_server/recovery';
import {encodeSnapshotArchive, snapshotKey, snapshotPartKey} from '@threadnote/threadnote/team_memory_server/snapshots';
import {makeTeamMemoryWriteJournal} from '@threadnote/threadnote/team_memory_server/write_journal';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  fakeSharedWrite,
  gitResult,
  makeScriptedShareGit,
  makeTeamMemoryFixture,
  makeWriterRoleHome,
  settleFibers,
  startScriptedWriterRole,
  untilTrue,
  writeTeamMemoryFixtureConfig,
} from '../helpers/team-memory-server.js';

const USER = 'feed-user';
const ROOT = `threadnote://user/${USER}/memories/shared/docs`;
const HANDOFF = `threadnote://user/${USER}/memories/handoffs/active/demo/feed-run.md`;

const makeHome = () => makeWriterRoleHome(USER);
const startRole = startScriptedWriterRole;

const recordAt = (objectStore: TeamMemoryObjectStore, sequence: number) =>
  Effect.map(objectStore.get(changeFeedKey(sequence)), bytes =>
    bytes === undefined ? undefined : decodeChangeFeedRecord(bytes),
  );

const structured = (result: {readonly structuredContent?: unknown} | undefined) =>
  Predicate.isObject(result?.structuredContent) ? result.structuredContent : {};

const uploaded = (objectStore: TeamMemoryObjectStore, sequence: number) =>
  Effect.map(recordAt(objectStore, sequence), record => record !== undefined);

describe('team memory change feed', () => {
  effectIt.effect(
    'each write batch, durable, handoff or refresh, uploads one record 1 to 2 seconds later with the next sequence',
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome();
        const role = yield* startRole(home);
        const {writer} = role;

        const durable = yield* writer.writeDurable('docs', undefined, fakeSharedWrite(home.worktree, 'cache', ROOT));
        expect(durable.structuredContent).toMatchObject({sequence: 1});
        // The receipt never waits for the upload.
        yield* TestClock.adjust(Duration.millis(900));
        yield* Effect.yieldNow;
        expect(yield* uploaded(home.objectStore, 1)).toBe(false);
        yield* TestClock.adjust(Duration.millis(200));
        yield* untilTrue('the durable record', () => uploaded(home.objectStore, 1));
        expect(yield* recordAt(home.objectStore, 1)).toEqual({
          at: expect.any(Number),
          changes: [
            {
              body: 'MEMORY\ntopic: cache\n',
              op: 'upsert',
              path: 'durable/projects/demo/cache.md',
              share: 'docs',
              uri: `${ROOT}/durable/projects/demo/cache.md`,
            },
          ],
          epoch: writer.journal.epoch(),
          format: 1,
          kind: 'durable',
          sequence: 1,
        });

        const store = yield* ResourceStore;
        const location = {account: 'local', home: home.home, user: USER};
        yield* store.write(location, HANDOFF, 'MEMORY\nkind: handoff\ntopic: feed-run\n', {mode: 'upsert'});
        const handoff = yield* writer.journalHandoff({
          content: [],
          structuredContent: {contentHash: 'handoff-hash', memoryUri: HANDOFF},
        });
        expect(handoff.structuredContent).toMatchObject({sequence: 2});
        yield* TestClock.adjust(Duration.millis(1100));
        yield* untilTrue('the handoff record', () => uploaded(home.objectStore, 2));
        expect(yield* recordAt(home.objectStore, 2)).toMatchObject({
          changes: [{body: 'MEMORY\nkind: handoff\ntopic: feed-run\n', op: 'upsert', uri: HANDOFF}],
          kind: 'handoff',
          sequence: 2,
        });

        // A refresh journals the files that the store followed as one batch: one record, one sequence.
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${home.worktree}/durable/projects/demo/laptop.md`, 'MEMORY\ntopic: laptop\n');
        yield* writer.journal.appendMany([
          {
            committed: false,
            kind: 'remote',
            path: 'durable/projects/demo/laptop.md',
            share: 'docs',
            uri: `${ROOT}/durable/projects/demo/laptop.md`,
          },
          {
            committed: false,
            kind: 'remote',
            path: 'durable/projects/demo/gone.md',
            share: 'docs',
            uri: `${ROOT}/durable/projects/demo/gone.md`,
          },
        ]);
        yield* TestClock.adjust(Duration.millis(1100));
        yield* untilTrue('the refresh record', () => uploaded(home.objectStore, 3));
        expect(yield* recordAt(home.objectStore, 3)).toMatchObject({
          changes: [
            {body: 'MEMORY\ntopic: laptop\n', op: 'upsert', uri: `${ROOT}/durable/projects/demo/laptop.md`},
            {op: 'delete', uri: `${ROOT}/durable/projects/demo/gone.md`},
          ],
          kind: 'remote',
          sequence: 3,
        });
        expect(yield* uploaded(home.objectStore, 4)).toBe(false);
        // The next write continues the sequence.
        const next = yield* writer.writeDurable('docs', undefined, fakeSharedWrite(home.worktree, 'runbook', ROOT));
        expect(next.structuredContent).toMatchObject({sequence: 4});
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('at a normal start, the writer uploads every journaled record that is not in the feed yet', () =>
    Effect.gen(function* () {
      const home = yield* makeHome();
      // The last run journaled three batches, uploaded the first, and stopped before the others uploaded.
      const journal = yield* makeTeamMemoryWriteJournal(home.home);
      for (const topic of ['one', 'two', 'three'])
        yield* journal.append({committed: false, digest: topic, kind: 'handoff', uri: `${HANDOFF}-${topic}`});
      yield* writeChangeFeedCursor(home.home, 1);

      yield* startRole(home);
      // No clock move: the start pass uploads them.
      yield* untilTrue('the missing records', () => uploaded(home.objectStore, 3));
      expect(yield* uploaded(home.objectStore, 1)).toBe(false);
      expect(yield* recordAt(home.objectStore, 2)).toMatchObject({kind: 'handoff', sequence: 2});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'after a volume recovery, the feed continues above the floor without lost records, and write status tells the lost volume apart',
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome();
        // Recovery restored records 1 to 3 and kept write 2 of the lost volume as a share conflict; the cursor file
        // is gone.
        for (const sequence of [1, 2, 3])
          yield* home.objectStore.put(
            changeFeedKey(sequence),
            new TextEncoder().encode(JSON.stringify({at: 0, changes: [], format: 1, kind: 'handoff', sequence})),
          );
        const journal = yield* makeTeamMemoryWriteJournal(home.home);
        yield* journal.raiseFloor(3, undefined);
        yield* journal.markRestoredConflict([2]);

        const {writer} = yield* startRole(home);
        const epoch = writer.journal.epoch();
        expect(epoch).toMatch(/^[0-9a-f]{8}$/u);
        const status = (operationId: string) => Effect.map(writer.writeStatus(operationId), structured);
        expect(yield* status('tm-2')).toMatchObject({state: 'conflict'});
        expect(yield* status('tm-3')).toMatchObject({state: 'settled'});
        // Write 4 of the lost volume never reached the feed: it is lost, never the new write 4.
        expect(yield* status('tm-4')).toMatchObject({state: 'lost'});
        expect(yield* status(`tm-${epoch}-2`)).toMatchObject({failureCode: 'unknown-operation'});

        const next = yield* writer.writeDurable('docs', undefined, fakeSharedWrite(home.worktree, 'cache', ROOT));
        expect(structured(next)).toMatchObject({operationId: `tm-${epoch}-4`, sequence: 4});
        expect(yield* status(`tm-${epoch}-4`)).not.toMatchObject({state: 'lost'});
        yield* TestClock.adjust(Duration.millis(1100));
        yield* untilTrue('the next record', () => uploaded(home.objectStore, 4));
        expect(yield* recordAt(home.objectStore, 4)).toMatchObject({epoch, kind: 'durable', sequence: 4});
        // The restored records stay as they were.
        for (const sequence of [1, 2, 3])
          expect(yield* recordAt(home.objectStore, sequence)).toMatchObject({kind: 'handoff'});
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'volume recovery falls back from a damaged snapshot to the older one, and restores only handoffs under the handoff root',
    () =>
      Effect.gen(function* () {
        const home = yield* makeHome();
        const put = (key: string, value: unknown) =>
          home.objectStore.put(key, new TextEncoder().encode(JSON.stringify(value)));
        const outside = `${ROOT}/durable/projects/demo/planted.md`;
        const archive = encodeSnapshotArchive([
          {content: 'MEMORY\nkind: handoff\ntopic: feed-run\n', uri: HANDOFF},
          {content: 'MEMORY\ntopic: planted\n', uri: outside},
        ]);
        const hash = sha256HexSync(archive);
        yield* home.objectStore.put(snapshotPartKey(hash), archive);
        yield* put(snapshotKey(1), {
          createdAt: 0,
          format: 1,
          parts: [{hash, name: 'handoffs', size: archive.length}],
          sequence: 1,
        });
        // The newest snapshot names a part that is gone; the feed keeps the records after the older one.
        yield* put(snapshotKey(2), {
          createdAt: 0,
          format: 1,
          parts: [{hash: EffectString.repeat(64)('f'), name: 'handoffs', size: 1}],
          sequence: 2,
        });
        const later = `${HANDOFF}-later`;
        yield* put(changeFeedKey(2), {
          at: 0,
          changes: [{body: 'MEMORY\nkind: handoff\ntopic: later\n', op: 'upsert', uri: later}],
          format: 1,
          kind: 'handoff',
          sequence: 2,
        });

        const {writer} = yield* startRole(home);
        const store = yield* ResourceStore;
        const location = {account: 'local', home: home.home, user: USER};
        expect(yield* store.read(location, HANDOFF)).toContain('topic: feed-run');
        expect(yield* store.read(location, later)).toContain('topic: later');
        expect(yield* Effect.exit(store.read(location, outside))).toMatchObject({_tag: 'Failure'});
        expect(writer.journal.recovered()).toMatchObject({floor: 2});
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('volume recovery refuses to start when a change-feed record is missing', () =>
    Effect.gen(function* () {
      const home = yield* makeHome();
      for (const sequence of [1, 3])
        yield* home.objectStore.put(
          changeFeedKey(sequence),
          new TextEncoder().encode(JSON.stringify({at: 0, changes: [], format: 1, kind: 'lost', sequence})),
        );
      const exit = yield* Effect.exit(startRole(home));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain('no record 2');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the uploader survives a defect in an upload and uploads the record on the next pass', () =>
    Effect.gen(function* () {
      const home = yield* makeHome();
      let defects = 1;
      const objectStore: TeamMemoryObjectStore = {
        ...home.objectStore,
        put: (key, bytes) =>
          Effect.suspend(() => {
            if (defects === 0) return home.objectStore.put(key, bytes);
            defects -= 1;
            return Effect.die(new Error('object store defect'));
          }),
      };
      const {writer} = yield* startRole(home, {objectStore});
      yield* writer.writeDurable('docs', undefined, fakeSharedWrite(home.worktree, 'cache', ROOT));
      yield* TestClock.adjust(Duration.millis(1100));
      yield* untilTrue('the defect', () => defects === 0);
      yield* TestClock.adjust(Duration.millis(1100));
      yield* untilTrue('the record after the defect', () => uploaded(home.objectStore, 1));
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the writer role refuses a local directory object store without the opt-in', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* makeHome();
      const config = path.join(home.root, 'config.json');
      yield* writeTeamMemoryFixtureConfig(config, ['docs'], {}, {objectStore: {directory: 'bucket'}});
      yield* fs.writeFileString(path.join(home.root, 'token'), 'fixture-token\n');
      const exit = yield* Effect.exit(
        runTeamMemoryServer(
          {...home.runtime, manifestPath: path.join(home.home, 'manifest.yaml')},
          {adminPort: 0, config, host: '127.0.0.1', http: true, port: 0, role: 'all'},
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain(TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE_ENV);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('without an object store in the config, the writer role refuses to start', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* makeHome();
      const config = path.join(home.root, 'config.json');
      yield* writeTeamMemoryFixtureConfig(config, ['docs']);
      yield* fs.writeFileString(path.join(home.root, 'token'), 'fixture-token\n');
      const exit = yield* Effect.exit(
        runTeamMemoryServer(
          {...home.runtime, manifestPath: path.join(home.home, 'manifest.yaml')},
          {adminPort: 0, config, host: '127.0.0.1', http: true, port: 0, role: 'all'},
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain('objectStore');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a remote record over the record cap uploads without its bodies, and a server write keeps its body',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* makeHome();
        const {feed, writer} = yield* startRole(home, {tuning: {feedMaxRecordBytes: 600}});
        const large = `MEMORY\ntopic: large\n\n${EffectString.repeat(400)('x')}\n`;
        for (const topic of ['first', 'second'])
          yield* fs.writeFileString(`${home.worktree}/durable/projects/demo/${topic}.md`, large);
        yield* writer.journal.appendMany(
          EffectArray.map(['first', 'second'], topic => ({
            committed: false,
            kind: 'remote' as const,
            path: `durable/projects/demo/${topic}.md`,
            share: 'docs',
            uri: `${ROOT}/durable/projects/demo/${topic}.md`,
          })),
        );
        yield* fs.writeFileString(`${home.worktree}/durable/projects/demo/cache.md`, large);
        yield* writer.journal.append({
          committed: true,
          digest: 'digest',
          kind: 'durable',
          path: 'durable/projects/demo/cache.md',
          share: 'docs',
          uri: `${ROOT}/durable/projects/demo/cache.md`,
        });
        expect(yield* feed.flush).toBe(2);
        const bytes = yield* home.objectStore.get(changeFeedKey(1));
        expect(bytes?.length).toBeLessThanOrEqual(600);
        const remote = yield* recordAt(home.objectStore, 1);
        expect(remote).toMatchObject({kind: 'remote', sequence: 1});
        expect(remote?.changes).toEqual([
          {
            op: 'upsert',
            path: 'durable/projects/demo/first.md',
            share: 'docs',
            uri: `${ROOT}/durable/projects/demo/first.md`,
          },
          {
            op: 'upsert',
            path: 'durable/projects/demo/second.md',
            share: 'docs',
            uri: `${ROOT}/durable/projects/demo/second.md`,
          },
        ]);
        expect(yield* recordAt(home.objectStore, 2)).toMatchObject({changes: [{body: large}], kind: 'durable'});
        // Volume recovery reads both.
        expect(yield* foldChangeFeedAfter(home.objectStore, 0, () => Effect.void)).toBe(2);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a new journal has an epoch, so an epoch-less ID of a lost volume that uploaded nothing is unknown, and a journal from before epochs keeps its IDs',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* makeHome();
        const {writer} = yield* startRole(home);
        expect(writer.journal.epoch()).toMatch(/^[0-9a-f]{8}$/u);
        const receipt = yield* writer.writeDurable('docs', undefined, fakeSharedWrite(home.worktree, 'cache', ROOT));
        expect(structured(receipt)).toMatchObject({operationId: `tm-${writer.journal.epoch()}-1`, sequence: 1});
        const status = (operationId: string) => Effect.map(writer.writeStatus(operationId), structured);
        expect(yield* status('tm-1')).toMatchObject({failureCode: 'unknown-operation'});
        expect(yield* status(`tm-${writer.journal.epoch()}-1`)).toMatchObject({sequence: 1});

        const legacy = yield* makeHome();
        yield* fs.makeDirectory(`${legacy.home}/threadnote/team-memory`, {recursive: true});
        yield* fs.writeFileString(
          `${legacy.home}/threadnote/team-memory/write-journal.jsonl`,
          `${JSON.stringify({at: 0, committed: false, digest: 'h', kind: 'handoff', sequence: 1, type: 'write', uri: HANDOFF})}\n`,
        );
        const journal = yield* makeTeamMemoryWriteJournal(legacy.home);
        expect(journal.epoch()).toBeUndefined();
        expect(journal.operationId(1)).toBe('tm-1');
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'volume recovery keeps retrying a failed recovery file write, reports its pending memories, and gives up the memories of a share that left the config',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* makeHome();
        const otherRoot = `threadnote://user/${USER}/memories/shared/other`;
        const entry = (root: string) => ({
          content: 'MEMORY\ntopic: restored\n',
          path: 'durable/projects/demo/restored.md',
          unpushed: true,
          uri: `${root}/durable/projects/demo/restored.md`,
        });
        const parts = [
          {entries: [entry(ROOT)], name: 'share/docs'},
          {entries: [entry(otherRoot)], name: 'share/other'},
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
        const role = yield* startRole(home, {git: git.runner});
        const recoveryFile = path.join(home.home, ...TEAM_MEMORY_RECOVERY_PATH);
        const durablesInFile = Effect.map(fs.readFileString(recoveryFile), text => JSON.parse(text).durables.length);
        yield* untilTrue('the first restore try', () => logFailures === 0);
        expect(role.recovery.pendingCount()).toBe(2);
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
        expect(role.recovery.pending()).toBe(false);
        expect(yield* fs.exists(recoveryFile)).toBe(false);
        const dropped = yield* fs.readFileString(path.join(home.home, ...TEAM_MEMORY_RECOVERY_DROPPED_PATH));
        expect(JSON.parse(dropped)).toMatchObject([{share: 'other', uri: entry(otherRoot).uri}]);
        expect(JSON.parse((yield* http.request({path: '/healthz/shares'})).body)).toMatchObject({pendingRestores: 0});
      }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
