import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Path,
  Predicate,
  Scope,
  String as EffectString,
} from 'effect';
import * as BunHttpServer from '@effect/platform-bun/BunHttpServer';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {runShareInit} from '@threadnote/threadnote/share/admin';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  makeTeamMemoryOnboarding,
  teamMemoryScope,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryForwarder, makeTeamMemoryReaderRoute} from '@threadnote/threadnote/team_memory_server/forward';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeLocalDirectoryObjectStore,
  type TeamMemoryObjectStore,
} from '@threadnote/threadnote/team_memory_server/object_store';
import {makeTeamMemoryReader} from '@threadnote/threadnote/team_memory_server/reader';
import {startTeamMemoryWriterRole} from '@threadnote/threadnote/team_memory_server/recovery';
import {listSnapshotKeys, readSnapshotManifest} from '@threadnote/threadnote/team_memory_server/snapshots';
import {makeDefaultShareGitRunner} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeBareShareRemote, makeTeamMemoryFixture, teamMemoryJsonRpc} from '../helpers/team-memory-server.js';

const USER = 'scaled-user';
const SHARE = 'docs';
const NOTES = 'notes';
const PROJECT = 'mobile-app';
const SEED =
  'MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: release-train\nmemory_id: tn_mobile_release_train\n\nThe mobile release train leaves every Thursday at noon.\n';
const READER_META = 'threadnote.io/team-memory-reader';

type Fields = Readonly<Record<string, unknown>>;
const fields = (value: unknown): Fields => (Predicate.isObject(value) ? value : {});

/** Polls a live condition every 100 ms, at most 60 seconds. */
const eventually = <E, R>(what: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (yield* check) return;
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
  });

const runtimeAt = (home: string) => ({
  account: 'local',
  agentContextHome: home,
  agentId: 'threadnote',
  manifestPath: `${home}/seed-manifest.yaml`,
  user: USER,
});

const config = (remote: string, notes?: string) => ({
  bearerTokenFile: 'token',
  limits: DEFAULT_TEAM_MEMORY_LIMITS,
  shares: [{id: SHARE, remote}, ...(notes === undefined ? [] : [{id: NOTES, remote: notes}])],
});

/** The writer role, onboarded from the remote, behind a real HTTP server that `stop` closes. */
const startWriter = Effect.fnUntraced(function* (root: string, remote: string, objectStore: TeamMemoryObjectStore) {
  const path = yield* Path.Path;
  const runtime = runtimeAt(path.join(root, 'writer'));
  const role = yield* startTeamMemoryWriterRole({
    backoff: {initialMilliseconds: 100, maxMilliseconds: 400},
    batchWindowMilliseconds: 0,
    git: yield* makeDefaultShareGitRunner(),
    metrics: makeTeamMemoryMetrics(),
    objectStore,
    runtime,
    tuning: {feedUploadDelayMilliseconds: 50, snapshotIntervalMilliseconds: 3_600_000},
  });
  yield* loadRecallIndexData(runtime, {includeInactive: false, validateNow: true});
  // A configured share that is not served yet, as after a failed onboarding pass, blocks the start snapshot.
  expect(yield* role.publishStartSnapshot([SHARE])).toBe('shares-pending');
  yield* Fiber.joinAll(yield* (yield* makeTeamMemoryOnboarding(runtime, role.onboarding))(config(remote)));
  expect(role.writer.hasShare(SHARE)).toBe(true);
  const fixture = yield* makeTeamMemoryFixture({
    registerTools: server =>
      registerTeamMemoryTools(server, runtime, {
        label: 'Team memory',
        resolve: () => Effect.succeed(teamMemoryScope(config(remote), USER)),
        writer: role.writer,
      }),
    shares: [{id: SHARE, remote}],
    writer: role.writer,
  });
  const scope = yield* Scope.make();
  const server = yield* Scope.provide(scope)(BunHttpServer.make({hostname: '127.0.0.1', idleTimeout: 30, port: 0}));
  yield* Scope.provide(scope)(server.serve(fixture.app.handler));
  const address = server.address;
  const port = 'port' in address ? address.port : 0;
  return {role, stop: Scope.close(scope, Exit.void), url: `http://127.0.0.1:${port}`};
});

/**
 * One reader over its own data home, in its own scope so that a test can restart it. `followMilliseconds` is the
 * background follow interval; a read with `minSequence` follows the feed at once.
 */
const startReader = Effect.fnUntraced(function* (
  home: string,
  remote: string,
  notes: string,
  objectStore: TeamMemoryObjectStore,
  writerUrl: string,
  followMilliseconds = 100,
) {
  const scope = yield* Scope.make();
  const runtime = runtimeAt(home);
  const started = yield* Scope.provide(scope)(
    Effect.gen(function* () {
      const reader = yield* makeTeamMemoryReader({followMilliseconds, objectStore, runtime});
      yield* reader.start;
      yield* Effect.forkScoped(reader.run);
      const fixture = yield* makeTeamMemoryFixture({
        readerRoute: makeTeamMemoryReaderRoute({
          forwarder: makeTeamMemoryForwarder(writerUrl, 10_000),
          minSequenceWaitMilliseconds: 500,
          reader,
          user: USER,
        }),
        registerTools: server =>
          registerTeamMemoryTools(server, runtime, {
            label: 'Team memory',
            reader,
            resolve: () => Effect.succeed(teamMemoryScope(config(remote, notes), USER)),
          }),
        shares: config(remote, notes).shares,
      });
      return {fixture, reader};
    }),
  );
  /** One stateless tool call; returns the JSON-RPC result. */
  const call = (name: string, input: Fields) =>
    Effect.map(started.fixture.stateless('tools/call', {arguments: input, name}, name), response => {
      expect(response.status).toBe(200);
      return fields(fields(teamMemoryJsonRpc(response.body)).result);
    });
  return {...started, call, stop: Scope.close(scope, Exit.void)};
});

const structured = (result: Fields) => fields(result.structuredContent);
const text = (result: Fields) => JSON.stringify(result.content);
const readerMeta = (result: Fields) => fields(fields(result._meta)[READER_META]);

describe('team memory scaled-deployment readers', () => {
  effectIt.live(
    'readers serve read-your-writes, forward writes, restart statelessly, and degrade while the writer is down',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-scaled-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        // Runs once when the writer clears the store sync marker of the notes share: after its journal batch, before
        // the writer serves it.
        const markerCleared: {hook?: Effect.Effect<void>} = {};
        const hookedFs: FileSystem.FileSystem = {
          ...fs,
          remove: (file, options) =>
            Effect.gen(function* () {
              const hook = markerCleared.hook;
              if (hook !== undefined && EffectString.endsWith(`/store-sync/${NOTES}.json`)(file)) {
                markerCleared.hook = undefined;
                yield* hook;
              }
              return yield* fs.remove(file, options);
            }),
        };
        const writer = yield* startWriter(root, remote, objectStore).pipe(
          Effect.provideService(FileSystem.FileSystem, hookedFs),
        );
        // S-NEW-READER: before any write, the start snapshot holds the share clone, so a new reader is ready from it.
        // Once a later pass has onboarded it, the start snapshot publishes, and only once.
        expect(yield* writer.role.publishStartSnapshot([SHARE])).toBe('published');
        expect(yield* writer.role.publishStartSnapshot([SHARE])).toBe('current');
        const snapshot = {
          manifest: yield* readSnapshotManifest(objectStore, (yield* listSnapshotKeys(objectStore))[0] ?? ''),
        };
        if (snapshot.manifest === undefined) return yield* Effect.die(new Error('the start snapshot does not parse'));
        expect(EffectArray.some(snapshot.manifest.parts, part => EffectString.startsWith('index/')(part.name))).toBe(
          true,
        );

        const notes = yield* makeBareShareRemote(root, NOTES, EffectString.replace('tn_mobile_', 'tn_notes_')(SEED));
        const a = yield* startReader(path.join(root, 'reader-a'), remote, notes, objectStore, writer.url);
        // Reader B follows the feed in the background only after an hour, so it lags until a read with minSequence.
        const b = yield* startReader(path.join(root, 'reader-b'), remote, notes, objectStore, writer.url, 3_600_000);
        const seedUri = `threadnote://user/${USER}/memories/shared/${SHARE}/durable/projects/${PROJECT}/release-train.md`;
        const seed = yield* b.call('read_context', {responseFormat: 'dual', uri: seedUri});
        expect(text(seed)).toContain('every Thursday at noon');
        expect(readerMeta(seed)).toMatchObject({snapshotSequence: snapshot.manifest.sequence});

        // A share that the writer volume registered in an earlier run comes back to the config at runtime: onboarding
        // serves it without a clone. Before the next pass checks the start snapshot, a write to another share and a
        // scheduled snapshot hold the share at the feed head: its memories reach reader A, which follows the feed,
        // only through the change feed.
        yield* runShareInit(runtimeAt(path.join(root, 'writer')), notes, {push: false, setDefault: false, team: NOTES});
        // A snapshot that starts after the journal batch of the share and before the writer serves it waits for the
        // serve: a manifest whose sequence covers the batch without a part for the share would lose its memories.
        const testScope = yield* Effect.scope;
        const publish = writer.role.snapshots.publish;
        const racing: {fiber?: Fiber.Fiber<Effect.Success<typeof publish>, Effect.Error<typeof publish>>} = {};
        markerCleared.hook = Effect.gen(function* () {
          racing.fiber = yield* Effect.forkIn(publish, testScope);
          // With the lock, the publish waits for the serve; without it, it would finish here.
          yield* Effect.ignore(Effect.timeoutOption(Fiber.await(racing.fiber), Duration.seconds(1)));
        });
        yield* Fiber.joinAll(
          yield* (yield* makeTeamMemoryOnboarding(runtimeAt(path.join(root, 'writer')), writer.role.onboarding))(
            config(remote, notes),
          ),
        );
        if (racing.fiber === undefined) return yield* Effect.die(new Error('the notes share journaled no batch'));
        const raced = (yield* Fiber.join(racing.fiber)).manifest;
        expect(
          EffectArray.some(raced.parts, part => part.name === `share/${NOTES}`) ||
            raced.sequence < writer.role.writer.journal.lastSequence(NOTES),
        ).toBe(true);
        const unrelated = structured(
          yield* a.call('remember_context', {
            kind: 'durable',
            project: PROJECT,
            share: SHARE,
            text: 'Release notes are drafted on Wednesday.',
            topic: 'release-notes',
          }),
        );
        yield* eventually(
          'reader A to reach the unrelated write',
          Effect.sync(() => a.reader.sequences().overlaySequence >= Number(unrelated.sequence)),
        );
        const scheduled = yield* writer.role.snapshots.publish;
        expect(EffectArray.map(scheduled.manifest.parts, part => part.name)).toContain(`share/${NOTES}`);
        expect(yield* writer.role.publishStartSnapshot([SHARE, NOTES])).toBe('current');
        yield* eventually(
          'reader A to recall the memory of the new share',
          Effect.map(a.call('recall_context', {project: PROJECT, query: 'mobile release train Thursday'}), recalled =>
            EffectString.includes(`shared/${NOTES}/`)(text(recalled)),
          ),
        );

        // P8-A1: a write through reader A, then a read with its receipt sequence through reader B.
        const receipt = structured(
          yield* a.call('remember_context', {
            kind: 'durable',
            project: PROJECT,
            share: SHARE,
            text: 'Hotfixes ship from the release branch within two hours.',
            topic: 'hotfix-policy',
          }),
        );
        const sequence = Number(receipt.sequence);
        const uri = String(receipt.memoryUri);
        expect(sequence).toBeGreaterThan(snapshot.manifest.sequence);
        const read = yield* b.call('read_context', {minSequence: sequence, responseFormat: 'dual', uri});
        expect(text(read)).toContain('within two hours');
        // B reached the sequence with its overlay and served the read from its copy.
        expect(Number(readerMeta(read).overlaySequence)).toBeGreaterThanOrEqual(sequence);
        const recall = yield* b.call('recall_context', {
          minSequence: sequence,
          project: PROJECT,
          query: 'hotfix release branch',
        });
        expect(text(recall)).toContain('hotfix-policy');
        // Without minSequence, a read by URI is current once the overlay reaches the sequence.
        yield* eventually(
          'reader A to reach the write',
          Effect.sync(() => a.reader.sequences().overlaySequence >= sequence),
        );
        expect(text(yield* a.call('read_context', {uri}))).toContain('within two hours');

        // P8-A5: reader B lags behind a second write; a write with its old hash gets memory-conflict with the writer
        // sequence, and a reread with that sequence as minSequence returns the current hash.
        const oldHash = structured(yield* b.call('read_context', {responseFormat: 'dual', uri})).contentHash;
        expect(typeof oldHash).toBe('string');
        const second = structured(
          yield* a.call('remember_context', {
            expectedContentHash: oldHash,
            kind: 'durable',
            project: PROJECT,
            replaceUri: uri,
            share: SHARE,
            text: 'Hotfixes ship from the release branch within one hour.',
            topic: 'hotfix-policy',
          }),
        );
        expect(second.failureCode).toBeUndefined();
        expect(structured(yield* b.call('read_context', {responseFormat: 'dual', uri})).contentHash).toBe(oldHash);
        const conflict = structured(
          yield* b.call('remember_context', {
            expectedContentHash: oldHash,
            kind: 'durable',
            project: PROJECT,
            replaceUri: uri,
            share: SHARE,
            text: 'Hotfixes ship from the release branch within three hours.',
            topic: 'hotfix-policy',
          }),
        );
        expect(conflict).toMatchObject({failureCode: 'memory-conflict', sequence: Number(second.sequence)});
        const reread = yield* b.call('read_context', {minSequence: conflict.sequence, responseFormat: 'dual', uri});
        expect(structured(reread).contentHash).toBe(conflict.contentHash);
        expect(text(reread)).toContain('within one hour');

        // P8-A4: consecutive stateless calls work across a reader restart and on a new reader that starts from the
        // newest snapshot.
        yield* a.stop;
        const restarted = yield* startReader(path.join(root, 'reader-a'), remote, notes, objectStore, writer.url);
        expect(text(yield* restarted.call('read_context', {minSequence: Number(second.sequence), uri}))).toContain(
          'within one hour',
        );
        const latest = yield* writer.role.snapshots.publish;
        const fresh = yield* startReader(path.join(root, 'reader-c'), remote, notes, objectStore, writer.url);
        expect(fresh.reader.sequences().snapshotSequence).toBe(latest.manifest.sequence);
        expect(yield* fs.exists(path.join(root, 'reader-c', 'indexes', 'lexical'))).toBe(true);
        expect(text(yield* fresh.call('recall_context', {project: PROJECT, query: 'hotfix release branch'}))).toContain(
          'hotfix-policy',
        );

        // P8-A3: while the writer is down, a read that needs it returns the reader copy with a staleness notice.
        yield* writer.stop;
        const degraded = yield* fresh.call('read_context', {minSequence: latest.manifest.sequence + 100, uri});
        expect(text(degraded)).toContain('Staleness notice');
        expect(text(degraded)).toContain('within one hour');
        yield* Effect.all([b.stop, restarted.stop, fresh.stop]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );
});
