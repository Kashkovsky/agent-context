import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Predicate,
  Record as EffectRecord,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ResourceStore} from '@threadnote/store/resource-store';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {CHANGE_FEED_PREFIX, changeFeedKey} from '@threadnote/threadnote/team_memory_server/change_feed';
import {DEFAULT_TEAM_MEMORY_LIMITS, teamMemoryScope} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics, type TeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeLocalDirectoryObjectStore,
  type TeamMemoryObjectStore,
  TeamMemoryObjectStoreError,
} from '@threadnote/threadnote/team_memory_server/object_store';
import {makeTeamMemoryReader} from '@threadnote/threadnote/team_memory_server/reader';
import {
  makeTeamMemoryRecallGate,
  teamMemoryToolHandlerWrapper,
} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {
  encodeSnapshotArchive,
  SNAPSHOT_PART_PREFIX,
  snapshotKey,
  snapshotPartKey,
  type TeamMemorySnapshotArchiveEntry,
} from '@threadnote/threadnote/team_memory_server/snapshots';
import {provideTestLayer} from '../helpers/effect-layer.js';

const USER = 'reader-user';
const SHARE = 'docs';
const ROOT = `threadnote://user/${USER}/memories/shared/${SHARE}`;
const HANDOFF = `threadnote://user/${USER}/memories/handoffs/active/mobile-app/train-0123456789.md`;
const encode = (text: string) => new TextEncoder().encode(text);

const memory = (topic: string, body: string) =>
  `MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: ${topic}\nmemory_id: tn_${EffectString.replaceAll('-', '_')(topic)}\n\n${body}\n`;
const durable = (topic: string) => ({
  path: `durable/projects/mobile-app/${topic}.md`,
  uri: `${ROOT}/durable/projects/mobile-app/${topic}.md`,
});

/** A snapshot of the docs share and the handoffs at a sequence, in a manifest of the given format. */
const putSnapshot = (
  objectStore: TeamMemoryObjectStore,
  sequence: number,
  memories: Readonly<Record<string, string>>,
  format: 1 | 2 = 1,
) =>
  Effect.gen(function* () {
    const entries: TeamMemorySnapshotArchiveEntry[] = EffectArray.map(
      EffectRecord.toEntries(memories),
      ([topic, content]) => ({
        ...durable(topic),
        content,
      }),
    );
    // The next format only adds fields; a reader reads it with the fields of the current one.
    const archive = (items: readonly TeamMemorySnapshotArchiveEntry[]) =>
      format === 1
        ? encodeSnapshotArchive(items)
        : Bun.gzipSync(encode(JSON.stringify({entries: items, format: 2, compression: 'none'})));
    const parts = [
      {bytes: archive(entries), name: `share/${SHARE}`},
      {bytes: archive([{content: memory('train', 'Handoff of the train.'), uri: HANDOFF}]), name: 'handoffs'},
    ];
    for (const part of parts) yield* objectStore.put(snapshotPartKey(sha256HexSync(part.bytes)), part.bytes);
    yield* objectStore.put(
      snapshotKey(sequence),
      encode(
        JSON.stringify({
          createdAt: 0,
          format,
          parts: EffectArray.map(parts, part => ({
            hash: sha256HexSync(part.bytes),
            name: part.name,
            size: part.bytes.length,
          })),
          sequence,
          ...(format === 2 ? {writerVersion: 'next'} : {}),
        }),
      ),
    );
  });

/** One durable change-feed record; `body: undefined` is a `remote` upsert that the feed left the body out of. */
const putRecord = (
  objectStore: TeamMemoryObjectStore,
  sequence: number,
  topic: string,
  body: string | undefined,
  kind: 'durable' | 'remote' = 'durable',
) =>
  objectStore.put(
    changeFeedKey(sequence),
    encode(
      JSON.stringify({
        at: 0,
        changes: [{op: 'upsert', share: SHARE, ...durable(topic), ...(body === undefined ? {} : {body})}],
        format: 1,
        kind,
        sequence,
      }),
    ),
  );

/** A reader over its own data home, with the team memory tools over the reader. */
const makeReader = Effect.fnUntraced(function* (
  root: string,
  name: string,
  objectStore: TeamMemoryObjectStore,
  metrics?: Pick<TeamMemoryMetrics, 'readerFollowFailure'>,
) {
  const path = yield* Path.Path;
  const home = path.join(root, name);
  const runtime = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: USER,
  };
  const reader = yield* makeTeamMemoryReader({objectStore, runtime, ...(metrics === undefined ? {} : {metrics})});
  const registry = new EffectMcpServerRegistry(
    teamMemoryToolHandlerWrapper({
      deadlineSeconds: 50,
      metrics: makeTeamMemoryMetrics(),
      recallGate: yield* makeTeamMemoryRecallGate({concurrency: 2, queue: 2}),
    }),
  );
  const config = {bearerTokenFile: 'token', limits: DEFAULT_TEAM_MEMORY_LIMITS, shares: [{id: SHARE}]};
  registerTeamMemoryTools(registry, runtime, {
    label: 'Team memory',
    reader,
    resolve: () => Effect.succeed(teamMemoryScope(config, USER)),
  });
  const store = yield* ResourceStore;
  const content = (topic: string) =>
    Effect.map(
      store.read({account: 'local', home, user: USER}, durable(topic).uri).pipe(Effect.option),
      Option.getOrUndefined,
    );
  const recall = (query: string) =>
    Effect.map(registry.invokeTool('recall_context', {project: 'mobile-app', query}), result =>
      JSON.stringify(Predicate.isObject(result) ? result : {}),
    );
  const write = (uri: string, text: string) =>
    store.write({account: 'local', home, user: USER}, uri, text, {mode: 'upsert'});
  const exists = (uri: string) =>
    Effect.map(store.read({account: 'local', home, user: USER}, uri).pipe(Effect.option), Option.isSome);
  return {content, exists, reader, recall, write};
});

describe('team memory reader', () => {
  effectIt.live(
    'follows later records and newer snapshots without moving backward, and a body-less remote record waits for its body',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-reader-'});
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        yield* putSnapshot(objectStore, 2, {'release-train': memory('release-train', 'Trains leave on Monday.')});
        yield* putRecord(objectStore, 3, 'release-train', memory('release-train', 'Trains leave on Tuesday.'));
        yield* putRecord(objectStore, 4, 'cache-policy', memory('cache-policy', 'Caches expire after a day.'));
        const {content, reader} = yield* makeReader(root, 'reader', objectStore);
        yield* reader.start;
        expect(reader.ready()).toBe(true);
        expect(reader.sequences()).toEqual({overlaySequence: 4, snapshotSequence: 2});
        expect(yield* content('release-train')).toContain('Tuesday');

        // A newer snapshot behind the overlay gives no older content and no older sequence.
        yield* putSnapshot(objectStore, 3, {'release-train': memory('release-train', 'Trains leave on Tuesday.')});
        expect(yield* reader.checkSnapshot).toBe(true);
        expect(reader.sequences()).toEqual({overlaySequence: 4, snapshotSequence: 3});
        expect(yield* content('cache-policy')).toContain('after a day');

        // A remote record without its body marks the memory stale; the reader keeps its copy until a snapshot has it.
        yield* putRecord(objectStore, 5, 'release-train', undefined, 'remote');
        yield* reader.follow;
        expect(reader.sequences().overlaySequence).toBe(5);
        expect(reader.staleUris()).toEqual([durable('release-train').uri]);
        expect(yield* content('release-train')).toContain('Tuesday');
        yield* putSnapshot(objectStore, 5, {
          'cache-policy': memory('cache-policy', 'Caches expire after a day.'),
          'release-train': memory('release-train', 'Trains leave on Friday.'),
        });
        yield* reader.checkSnapshot;
        expect(reader.staleUris()).toEqual([]);
        expect(yield* content('release-train')).toContain('Friday');
        expect(reader.sequences()).toEqual({overlaySequence: 5, snapshotSequence: 5});

        // A snapshot ahead of the overlay replaces the copy and moves both sequences forward.
        yield* putSnapshot(objectStore, 9, {'release-train': memory('release-train', 'Trains leave on Sunday.')});
        yield* reader.checkSnapshot;
        expect(reader.sequences()).toEqual({overlaySequence: 9, snapshotSequence: 9});
        expect(yield* content('release-train')).toContain('Sunday');
        expect(yield* content('cache-policy')).toBeUndefined();
        // An older snapshot never moves it back.
        yield* putSnapshot(objectStore, 7, {'release-train': memory('release-train', 'Trains leave on Monday.')});
        expect(yield* reader.checkSnapshot).toBe(false);
        expect(reader.sequences()).toEqual({overlaySequence: 9, snapshotSequence: 9});
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'a first snapshot behind the overlay of a reader that started without one fills stale bodies and memories older than the feed',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-reader-first-'});
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        yield* putRecord(objectStore, 1, 'release-train', memory('release-train', 'Trains leave on Monday.'));
        yield* putRecord(objectStore, 2, 'release-train', undefined, 'remote');
        yield* putRecord(objectStore, 3, 'cache-policy', memory('cache-policy', 'Caches expire after a day.'));
        const {content, reader} = yield* makeReader(root, 'reader', objectStore);
        yield* reader.start;
        expect(reader.sequences()).toEqual({overlaySequence: 3, snapshotSequence: 0});
        expect(reader.staleUris()).toEqual([durable('release-train').uri]);

        // The writer publishes its first snapshot at sequence 2, behind the overlay. It also holds a memory that the
        // writer had before its first feed record, from the clone of the share, and an older body of cache-policy.
        yield* putSnapshot(objectStore, 2, {
          'cache-policy': memory('cache-policy', 'Caches expire after an hour.'),
          'deploy-window': memory('deploy-window', 'Deploys only before noon.'),
          'release-train': memory('release-train', 'Trains leave on Friday.'),
        });
        expect(yield* content('deploy-window')).toBeUndefined();
        expect(yield* reader.checkSnapshot).toBe(true);
        expect(reader.sequences()).toEqual({overlaySequence: 3, snapshotSequence: 2});
        expect(reader.staleUris()).toEqual([]);
        expect(yield* content('release-train')).toContain('Friday');
        expect(yield* content('cache-policy')).toContain('after a day');
        expect(yield* content('deploy-window')).toContain('before noon');
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'an interrupted snapshot download keeps the old set and downloads only the changed parts',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-reader-download-'});
        const local = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const state = {failing: false, partGets: 0};
        const objectStore: TeamMemoryObjectStore = {
          ...local,
          get: key =>
            Effect.suspend(() => {
              if (!EffectString.startsWith(SNAPSHOT_PART_PREFIX)(key)) return local.get(key);
              state.partGets += 1;
              return state.failing
                ? Effect.fail(TeamMemoryObjectStoreError.make({key, message: 'connection reset', operation: 'get'}))
                : local.get(key);
            }),
        };
        yield* putSnapshot(objectStore, 2, {'release-train': memory('release-train', 'Trains leave on Monday.')});
        const {content, reader} = yield* makeReader(root, 'reader', objectStore);
        // A part file that an earlier run left goes when the reader adopts its first snapshot.
        const parts = path.join(root, 'reader', 'threadnote', 'team-memory', 'reader-parts');
        yield* fs.makeDirectory(parts, {recursive: true});
        yield* fs.writeFileString(path.join(parts, 'left-by-an-earlier-run.tmp'), 'old');
        yield* reader.start;
        expect(state.partGets).toBe(2);
        expect(yield* fs.exists(path.join(parts, 'left-by-an-earlier-run.tmp'))).toBe(false);
        expect(yield* fs.readDirectory(parts)).toHaveLength(2);

        yield* putSnapshot(objectStore, 6, {'release-train': memory('release-train', 'Trains leave on Friday.')});
        state.failing = true;
        expect(yield* reader.checkSnapshot).toBe(false);
        expect(reader.sequences()).toEqual({overlaySequence: 2, snapshotSequence: 2});
        expect(yield* content('release-train')).toContain('Monday');

        state.failing = false;
        state.partGets = 0;
        expect(yield* reader.checkSnapshot).toBe(true);
        // The handoffs part did not change, so only the share part downloads.
        expect(state.partGets).toBe(1);
        expect(reader.sequences()).toEqual({overlaySequence: 6, snapshotSequence: 6});
        expect(yield* content('release-train')).toContain('Friday');
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'recalls from a manifest of the current format and from one of the next format',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-reader-formats-'});
        for (const format of [1, 2] as const) {
          const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, `bucket-${format}`));
          yield* putSnapshot(objectStore, 4, {
            'release-train': memory('release-train', 'The mobile release train leaves every Thursday at noon.'),
          });
          if (format === 2)
            yield* putSnapshot(
              objectStore,
              5,
              {'release-train': memory('release-train', 'The mobile release train leaves every Thursday at noon.')},
              2,
            );
          const {reader, recall} = yield* makeReader(root, `reader-${format}`, objectStore);
          yield* reader.start;
          expect(reader.sequences().snapshotSequence).toBe(format === 1 ? 4 : 5);
          expect(yield* recall('mobile release train Thursday')).toContain('release-train');
        }
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'a start that cannot load a snapshot or reach the feed head fails and leaves the reader not ready',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-reader-start-'});

        // Snapshots exist, but none loads.
        const broken = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket-broken'));
        yield* putSnapshot(broken, 2, {'release-train': memory('release-train', 'Trains leave on Monday.')});
        for (const key of yield* broken.list(SNAPSHOT_PART_PREFIX)) yield* broken.delete(key);
        const withoutParts = yield* makeReader(root, 'reader-broken', broken);
        expect(Exit.isFailure(yield* Effect.exit(withoutParts.reader.start))).toBe(true);
        expect(withoutParts.reader.ready()).toBe(false);

        // No snapshot, and the feed does not start at sequence 1.
        const gap = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket-gap'));
        yield* putRecord(gap, 3, 'release-train', memory('release-train', 'Trains leave on Tuesday.'));
        const behindGap = yield* makeReader(root, 'reader-gap', gap);
        expect(Exit.isFailure(yield* Effect.exit(behindGap.reader.start))).toBe(true);
        expect(behindGap.reader.ready()).toBe(false);

        // No snapshot: the managed files of every share root and of the handoffs that a kept data home holds go.
        const empty = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket-empty'));
        yield* putRecord(empty, 1, 'cache-policy', memory('cache-policy', 'Caches expire after a day.'));
        const kept = yield* makeReader(root, 'reader-kept', empty);
        const leftover = `threadnote://user/${USER}/memories/shared/retired/durable/projects/mobile-app/old.md`;
        yield* kept.write(leftover, memory('old', 'A memory of a share that left.'));
        yield* kept.write(HANDOFF, memory('train', 'An old handoff.'));
        yield* kept.reader.start;
        expect(kept.reader.ready()).toBe(true);
        expect(yield* kept.exists(leftover)).toBe(false);
        expect(yield* kept.exists(HANDOFF)).toBe(false);
        expect(yield* kept.content('cache-policy')).toContain('after a day');
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.effect('a held reader lock does not delay a minSequence wait past its bound', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-reader-wait-'});
      const local = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
      const release = yield* Deferred.make<void>();
      const gate = {blocked: false};
      // While blocked, a feed list waits, so the follow that runs it holds the reader lock.
      const objectStore: TeamMemoryObjectStore = {
        ...local,
        list: prefix =>
          gate.blocked && prefix === CHANGE_FEED_PREFIX
            ? Effect.andThen(Deferred.await(release), local.list(prefix))
            : local.list(prefix),
      };
      yield* putSnapshot(objectStore, 2, {'release-train': memory('release-train', 'Trains leave on Monday.')});
      const {reader} = yield* makeReader(root, 'reader', objectStore);
      yield* TestClock.withLive(reader.start);
      gate.blocked = true;
      const holder = yield* Effect.forkChild(reader.follow);
      yield* Effect.yieldNow;
      const waiting = yield* Effect.forkChild(reader.reach(5, 2000));
      yield* TestClock.adjust(2000);
      expect(yield* Fiber.join(waiting)).toBe(false);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('concurrent minSequence waits share one feed poll and do not count its failures', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-reader-poll-'});
      const local = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
      const release = yield* Deferred.make<void>();
      const counts = {failures: 0, failing: false, lists: 0};
      // While failing, a feed list waits for the release and then fails.
      const objectStore: TeamMemoryObjectStore = {
        ...local,
        list: prefix =>
          counts.failing && prefix === CHANGE_FEED_PREFIX
            ? Effect.andThen(
                Effect.andThen(
                  Effect.sync(() => (counts.lists += 1)),
                  Deferred.await(release),
                ),
                Effect.fail(
                  TeamMemoryObjectStoreError.make({key: prefix, message: 'connection reset', operation: 'list'}),
                ),
              )
            : local.list(prefix),
      };
      yield* putSnapshot(objectStore, 2, {'release-train': memory('release-train', 'Trains leave on Monday.')});
      const {reader} = yield* makeReader(root, 'reader', objectStore, {
        readerFollowFailure: Effect.sync(() => (counts.failures += 1)),
      });
      yield* TestClock.withLive(reader.start);
      counts.failing = true;
      const waits = yield* Effect.forEach(EffectArray.range(1, 3), () => Effect.forkChild(reader.reach(5, 2000)));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      // The shared poll fails once, then sleeps on the test clock; separate polls would list once per wait.
      yield* TestClock.withLive(Effect.sleep('300 millis'));
      expect(counts.lists).toBe(1);
      yield* TestClock.adjust(2000);
      for (const wait of waits) expect(yield* Fiber.join(wait)).toBe(false);
      expect(counts.failures).toBe(0);
      // The background loop counts its failures.
      yield* reader.follow;
      expect(counts.failures).toBe(1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
