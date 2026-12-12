import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Duration, Effect, FileSystem, Option, Path, Queue, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {CHANGE_FEED_PREFIX, changeFeedKey} from '@threadnote/threadnote/team_memory_server/change_feed';
import {
  makeLocalDirectoryObjectStore,
  type TeamMemoryObjectStore,
} from '@threadnote/threadnote/team_memory_server/object_store';
import {
  collectTeamMemorySnapshotParts,
  decodeSnapshotArchive,
  decodeSnapshotManifest,
  makeTeamMemorySnapshots,
  SNAPSHOT_PART_PREFIX,
  SNAPSHOT_PREFIX,
  type TeamMemoryFeedUpload,
  type TeamMemorySnapshotPart,
  type TeamMemorySnapshotsOptions,
} from '@threadnote/threadnote/team_memory_server/snapshots';
import {provideTestLayer} from '../helpers/effect-layer.js';

const encode = (text: string) => new TextEncoder().encode(text);

/**
 * Lets the scheduler fiber run until it waits on the feed queue or on the test clock; its steps between those waits
 * do no I/O, so a bounded number of yields reaches the wait.
 */
const settle = Effect.repeat(Effect.yieldNow, {times: 100});

/**
 * The snapshot publisher over a local object store, with a stub feed and stub parts: `feed.sequence` is what a flush
 * returns, `parts` is what a snapshot collects, and `report` sends an upload pass of the feed. With `flushUploads`,
 * each flush uploads one more record and reports its pass before it returns, as the feed does.
 */
const makeStubSnapshots = Effect.fnUntraced(function* (
  overrides: Partial<Omit<TeamMemorySnapshotsOptions, 'flush' | 'objectStore' | 'uploads'>> = {},
  flushUploads = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-snapshots-'});
  const local = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
  const partPuts: string[] = [];
  const objectStore: TeamMemoryObjectStore = {
    ...local,
    put: (key, bytes) =>
      Effect.tap(
        local.put(key, bytes),
        Effect.sync(() => {
          if (EffectString.startsWith(SNAPSHOT_PART_PREFIX)(key)) partPuts.push(key);
        }),
      ),
  };
  const uploads = yield* Queue.unbounded<TeamMemoryFeedUpload>();
  const results = yield* Queue.unbounded<'error' | 'ok'>();
  const state = {
    feed: {sequence: 0},
    parts: [{bytes: encode('handoffs-1'), name: 'handoffs'}] as TeamMemorySnapshotPart[],
  };
  /** The feed uploaded records through `through`, with `changes` changed memories. */
  const report = (changes: number, through = state.feed.sequence + 1) =>
    Effect.gen(function* () {
      state.feed.sequence = through;
      yield* Queue.offer(uploads, {changes, through});
    });
  const snapshots = yield* makeTeamMemorySnapshots({
    collect: Effect.sync(() => state.parts),
    flush: Effect.suspend(() =>
      flushUploads
        ? Effect.andThen(
            report(1),
            Effect.sync(() => state.feed.sequence),
          )
        : Effect.succeed(state.feed.sequence),
    ),
    objectStore,
    onResult: result => Queue.offer(results, result),
    uploads,
    ...overrides,
  });
  // The scheduler reads its start time before the first clock move.
  yield* settle;
  const snapshotKeys = () => local.list(SNAPSHOT_PREFIX);
  const snapshotCount = (count: number) => Effect.map(snapshotKeys(), keys => keys.length === count);
  /**
   * The result of the next scheduled publish. The scheduler reports it after it records the publish time, so a clock
   * move after it counts from that time.
   */
  const nextResult = Effect.tap(Queue.take(results), () => settle);
  return {local, nextResult, partPuts, report, snapshotCount, snapshotKeys, snapshots, state, uploads};
});

describe('team memory snapshots', () => {
  effectIt.effect('a snapshot publishes only after changes, and at most once in the interval', () =>
    Effect.gen(function* () {
      const stub = yield* makeStubSnapshots();
      // No change, no snapshot.
      yield* TestClock.adjust(Duration.minutes(2));
      yield* settle;
      expect(yield* stub.snapshotKeys()).toEqual([]);

      // After a quiet interval, the first change publishes at once.
      yield* stub.report(1);
      expect(yield* stub.nextResult).toBe('ok');
      expect(yield* stub.snapshotKeys()).toHaveLength(1);

      // The next change waits until the interval since the last snapshot ends.
      yield* stub.report(1);
      yield* settle;
      yield* TestClock.adjust(Duration.seconds(50));
      yield* settle;
      expect(yield* stub.snapshotKeys()).toHaveLength(1);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* stub.nextResult).toBe('ok');
      expect(yield* stub.snapshotKeys()).toHaveLength(2);

      // Without new changes, no snapshot follows.
      yield* TestClock.adjust(Duration.minutes(3));
      yield* settle;
      expect(yield* stub.snapshotKeys()).toHaveLength(2);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('more than the early count of changed memories publishes a snapshot before the interval ends', () =>
    Effect.gen(function* () {
      const stub = yield* makeStubSnapshots({earlyChanges: 200});
      yield* TestClock.adjust(Duration.minutes(2));
      yield* stub.report(1);
      expect(yield* stub.nextResult).toBe('ok');
      yield* stub.report(150);
      yield* stub.report(51);
      // No clock move: 201 changed memories publish at once.
      expect(yield* stub.nextResult).toBe('ok');
      expect(yield* stub.snapshotCount(2)).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the changes that the snapshot flush uploads itself do not cause another snapshot', () =>
    Effect.gen(function* () {
      const stub = yield* makeStubSnapshots({}, true);
      yield* TestClock.adjust(Duration.minutes(2));
      yield* stub.report(1);
      expect(yield* stub.nextResult).toBe('ok');
      yield* TestClock.adjust(Duration.minutes(3));
      yield* settle;
      expect(yield* stub.snapshotKeys()).toHaveLength(1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a snapshot uploads only the parts whose hash changed', () =>
    Effect.gen(function* () {
      const stub = yield* makeStubSnapshots();
      stub.state.parts = [
        {bytes: encode('share-1'), name: 'share/docs'},
        {bytes: encode('handoffs-1'), name: 'handoffs'},
      ];
      stub.state.feed.sequence = 1;
      expect((yield* stub.snapshots.publish).uploaded).toBe(2);
      stub.state.parts = [
        {bytes: encode('share-2'), name: 'share/docs'},
        {bytes: encode('handoffs-1'), name: 'handoffs'},
      ];
      stub.state.feed.sequence = 2;
      const second = yield* stub.snapshots.publish;
      expect(second.uploaded).toBe(1);
      expect(EffectArray.map(second.manifest.parts, part => part.name)).toEqual(['share/docs', 'handoffs']);
      stub.state.feed.sequence = 3;
      expect((yield* stub.snapshots.publish).uploaded).toBe(0);
      expect(stub.partPuts).toHaveLength(3);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'retention keeps the last snapshots, their parts, and the feed records after the oldest kept one',
    () =>
      Effect.gen(function* () {
        const stub = yield* makeStubSnapshots({keep: 3});
        for (let sequence = 1; sequence <= 4; sequence += 1) {
          yield* stub.local.put(changeFeedKey(sequence), encode('{}'));
          stub.state.feed.sequence = sequence;
          stub.state.parts = [{bytes: encode(`share-${sequence}`), name: 'share/docs'}];
          yield* stub.snapshots.publish;
        }
        const kept = yield* stub.snapshotKeys();
        const manifests = yield* Effect.forEach(kept, key =>
          Effect.map(stub.local.get(key), bytes => (bytes === undefined ? undefined : decodeSnapshotManifest(bytes))),
        );
        expect(EffectArray.map(manifests, manifest => manifest?.sequence)).toEqual([2, 3, 4]);
        const referenced = new Set(
          EffectArray.flatMap(manifests, manifest => EffectArray.map(manifest?.parts ?? [], part => part.hash)),
        );
        const parts = EffectArray.map(yield* stub.local.list(SNAPSHOT_PART_PREFIX), key =>
          EffectString.slice(SNAPSHOT_PART_PREFIX.length)(key),
        );
        expect(new Set(parts)).toEqual(referenced);
        expect(parts).toHaveLength(3);
        expect(yield* stub.local.list(CHANGE_FEED_PREFIX)).toEqual([changeFeedKey(3), changeFeedKey(4)]);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the scheduler survives a defective snapshot, and waits while it is paused', () =>
    Effect.gen(function* () {
      const control = {defects: 1, paused: false};
      const collect = Effect.suspend(() => {
        if (control.defects === 0) return Effect.succeed([]);
        control.defects -= 1;
        return Effect.die(new Error('collect defect'));
      });
      const scheduled = yield* makeStubSnapshots({collect, paused: () => control.paused});
      yield* TestClock.adjust(Duration.minutes(2));
      yield* scheduled.report(1);
      expect(yield* scheduled.nextResult).toBe('error');
      control.paused = true;
      yield* scheduled.report(1);
      yield* settle;
      yield* TestClock.adjust(Duration.minutes(3));
      yield* settle;
      expect(yield* scheduled.snapshotKeys()).toEqual([]);
      control.paused = false;
      yield* TestClock.adjust(Duration.minutes(1));
      expect(yield* scheduled.nextResult).toBe('ok');
      expect(yield* scheduled.snapshotCount(1)).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a share archive leaves out a memory file that is a symbolic link', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-snapshot-link-'});
      const home = path.join(root, 'home');
      const worktree = path.join(home, 'shared', 'docs');
      const directory = path.join(worktree, 'durable', 'projects', 'demo');
      yield* fs.makeDirectory(directory, {recursive: true});
      yield* fs.writeFileString(path.join(directory, 'cache.md'), 'MEMORY\ntopic: cache\n');
      const secret = path.join(root, 'credentials');
      yield* fs.writeFileString(secret, 'token=do-not-upload\n');
      yield* fs.symlink(secret, path.join(directory, 'leak.md'));
      const parts = yield* collectTeamMemorySnapshotParts(
        {account: 'local', agentContextHome: home, agentId: 'threadnote', user: 'snapshot-user'},
        [{id: 'docs', root: 'threadnote://user/snapshot-user/memories/shared/docs', worktree}],
      );
      const archive = Option.getOrUndefined(EffectArray.findFirst(parts, part => part.name === 'share/docs'));
      const entries = archive === undefined ? undefined : decodeSnapshotArchive(archive.bytes);
      expect(EffectArray.map(entries ?? [], entry => entry.path)).toEqual(['durable/projects/demo/cache.md']);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
