import {it as effectIt} from '@effect/vitest';
import {Duration, Effect, Exit, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  changeFeedKey,
  decodeChangeFeedRecord,
  writeChangeFeedCursor,
} from '@threadnote/threadnote/team_memory_server/change_feed';
import {runTeamMemoryServer} from '@threadnote/threadnote/team_memory_server/cli';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeLocalDirectoryObjectStore,
  type TeamMemoryObjectStore,
} from '@threadnote/threadnote/team_memory_server/object_store';
import {startTeamMemoryWriterRole} from '@threadnote/threadnote/team_memory_server/recovery';
import {makeTeamMemoryWriteJournal} from '@threadnote/threadnote/team_memory_server/write_journal';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  fakeSharedWrite,
  gitResult,
  makeScriptedShareGit,
  untilTrue,
  writeTeamMemoryFixtureConfig,
} from '../helpers/team-memory-server.js';

const USER = 'feed-user';
const ROOT = `threadnote://user/${USER}/memories/shared/docs`;
const HANDOFF = `threadnote://user/${USER}/memories/handoffs/active/demo/feed-run.md`;

/** A data home with one share worktree and a local object store beside it. */
const makeHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-feed-'});
  const home = path.join(root, 'home');
  const worktree = path.join(home, 'shared', 'docs');
  yield* fs.makeDirectory(path.join(worktree, 'durable', 'projects', 'demo'), {recursive: true});
  const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
  const runtime = {account: 'local', agentContextHome: home, agentId: 'threadnote', user: USER};
  return {home, objectStore, root, runtime, worktree};
});

const startRole = (home: Effect.Success<ReturnType<typeof makeHome>>) =>
  startTeamMemoryWriterRole({
    batchWindowMilliseconds: 0,
    git: makeScriptedShareGit(() => Effect.succeed(gitResult())).runner,
    metrics: makeTeamMemoryMetrics(),
    objectStore: home.objectStore,
    runtime: home.runtime,
    shares: [{id: 'docs', worktree: home.worktree}],
  });

const recordAt = (objectStore: TeamMemoryObjectStore, sequence: number) =>
  Effect.map(objectStore.get(changeFeedKey(sequence)), bytes =>
    bytes === undefined ? undefined : decodeChangeFeedRecord(bytes),
  );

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
});
