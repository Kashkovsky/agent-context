import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Duration, Effect, FileSystem, Path, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {CHANGE_FEED_PREFIX} from '@threadnote/threadnote/team_memory_server/change_feed';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeLocalDirectoryObjectStore,
  type TeamMemoryObjectStore,
} from '@threadnote/threadnote/team_memory_server/object_store';
import {startTeamMemoryWriterRole} from '@threadnote/threadnote/team_memory_server/recovery';
import {
  decodeSnapshotManifest,
  SNAPSHOT_PART_PREFIX,
  SNAPSHOT_PREFIX,
} from '@threadnote/threadnote/team_memory_server/snapshots';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {fakeSharedWrite, gitResult, makeScriptedShareGit, untilTrue} from '../helpers/team-memory-server.js';

const USER = 'snapshot-user';
const ROOT = `threadnote://user/${USER}/memories/shared/docs`;

/** A local object store that records the key of each put. */
const countingStore = (store: TeamMemoryObjectStore) => {
  const puts: string[] = [];
  const counted: TeamMemoryObjectStore = {
    ...store,
    put: (key, bytes) =>
      Effect.tap(
        store.put(key, bytes),
        Effect.sync(() => {
          puts.push(key);
        }),
      ),
  };
  return {counted, partPuts: () => EffectArray.filter(puts, key => EffectString.startsWith(SNAPSHOT_PART_PREFIX)(key))};
};

describe('team memory snapshots', () => {
  effectIt.effect(
    'a snapshot publishes at most once a minute and only after changes, sooner after 200 changes, uploads only changed parts, and retention keeps the last three',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-snapshots-'});
        const home = path.join(root, 'home');
        const worktree = path.join(home, 'shared', 'docs');
        yield* fs.makeDirectory(path.join(worktree, 'durable', 'projects', 'demo'), {recursive: true});
        const local = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const {counted, partPuts} = countingStore(local);
        const {writer} = yield* startTeamMemoryWriterRole({
          batchWindowMilliseconds: 0,
          git: makeScriptedShareGit(() => Effect.succeed(gitResult())).runner,
          metrics: makeTeamMemoryMetrics(),
          objectStore: counted,
          runtime: {account: 'local', agentContextHome: home, agentId: 'threadnote', user: USER},
          shares: [{id: 'docs', worktree}],
        });
        const snapshots = () => local.list(SNAPSHOT_PREFIX);
        const snapshotCount = (count: number) => Effect.map(snapshots(), keys => keys.length === count);
        const write = (topic: string) => writer.writeDurable('docs', undefined, fakeSharedWrite(worktree, topic, ROOT));
        const feedHas = (sequence: number) =>
          Effect.map(local.list(CHANGE_FEED_PREFIX), keys =>
            EffectString.endsWith(`${sequence}.json`)(keys.at(-1) ?? ''),
          );

        // No change, no snapshot.
        yield* TestClock.adjust(Duration.minutes(2));
        yield* Effect.yieldNow;
        expect(yield* snapshots()).toEqual([]);

        // A: after a quiet minute, the first change publishes once its record uploaded.
        yield* write('cache');
        yield* TestClock.adjust(Duration.millis(1100));
        yield* untilTrue('the first record', () => feedHas(1));
        yield* untilTrue('snapshot A', () => snapshotCount(1));
        // The share archive and the handoffs archive uploaded.
        expect(partPuts()).toHaveLength(2);

        // B: one more write waits a full minute after A.
        yield* write('runbook');
        yield* TestClock.adjust(Duration.millis(1100));
        yield* untilTrue('the second record', () => feedHas(2));
        yield* TestClock.adjust(Duration.seconds(50));
        yield* Effect.yieldNow;
        expect(yield* snapshots()).toHaveLength(1);
        yield* TestClock.adjust(Duration.seconds(10));
        yield* untilTrue('snapshot B', () => snapshotCount(2));
        // Only the share archive changed; the handoffs archive has the same hash.
        expect(partPuts()).toHaveLength(3);

        // C: more than 200 changed memories publish a snapshot sooner than the minute.
        yield* writer.journal.appendMany(
          EffectArray.makeBy(201, index => ({
            committed: false,
            kind: 'remote' as const,
            path: `durable/projects/demo/gone-${index}.md`,
            share: 'docs',
            uri: `${ROOT}/durable/projects/demo/gone-${index}.md`,
          })),
        );
        yield* TestClock.adjust(Duration.millis(1100));
        yield* untilTrue('the refresh record', () => feedHas(3));
        yield* TestClock.adjust(Duration.seconds(5));
        yield* untilTrue('snapshot C', () => snapshotCount(3));
        // The worktree did not change, so no part uploaded.
        expect(partPuts()).toHaveLength(3);

        // D: retention keeps the last three snapshots, their parts, and the records after the oldest kept one.
        yield* write('playbook');
        yield* TestClock.adjust(Duration.millis(1100));
        yield* untilTrue('the fourth record', () => feedHas(4));
        yield* TestClock.adjust(Duration.seconds(60));
        yield* untilTrue('snapshot D', () =>
          Effect.map(snapshots(), keys => EffectString.endsWith('4.json')(keys.at(-1) ?? '')),
        );
        const kept = yield* snapshots();
        expect(kept).toHaveLength(3);
        const manifests = yield* Effect.forEach(kept, key =>
          Effect.map(local.get(key), bytes => (bytes === undefined ? undefined : decodeSnapshotManifest(bytes))),
        );
        expect(EffectArray.map(manifests, manifest => manifest?.sequence)).toEqual([2, 3, 4]);
        const referenced = new Set(
          EffectArray.flatMap(manifests, manifest => EffectArray.map(manifest?.parts ?? [], part => part.hash)),
        );
        const parts = EffectArray.map(yield* local.list(SNAPSHOT_PART_PREFIX), key =>
          EffectString.slice(SNAPSHOT_PART_PREFIX.length)(key),
        );
        expect(new Set(parts)).toEqual(referenced);
        expect(parts).toHaveLength(3);
        expect(yield* local.list(CHANGE_FEED_PREFIX)).toEqual([
          'feed/0000000000000003.json',
          'feed/0000000000000004.json',
        ]);

        // Without new changes, no snapshot follows.
        yield* TestClock.adjust(Duration.minutes(3));
        yield* Effect.yieldNow;
        expect(yield* snapshots()).toEqual(kept);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
