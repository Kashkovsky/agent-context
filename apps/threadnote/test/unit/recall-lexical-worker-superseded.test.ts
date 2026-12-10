import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Deferred, Effect, Fiber, FileSystem, Layer, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {SystemInfo} from '@threadnote/platform/system';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {ResourceStore} from '@threadnote/store/resource-store';
import {recallResourceInvalidationLayer} from '@threadnote/recall/resource-invalidation';
import {loadRecallIndexData, readRecallIndexData} from '@threadnote/recall/index';
import {RecallDiagnosticsPort} from '@threadnote/recall/diagnostics';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {readRecallLexicalDemand, requestRecallLexicalRefresh} from '@threadnote/recall/background/lexical-demand';
import {runRecallLexicalWorkerUnit} from '../../src/recall/embedding_worker.js';

const system = SystemInfo.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: import.meta.path}),
      Layer.succeed(ChildEnvironmentPolicy, {preserveIntendedChild: env => env, sanitizeExternal: env => env}),
    ),
  ),
);
const platform = Layer.mergeAll(BunServices.layer, cryptoLayer, system, recallResourceInvalidationLayer);
const services = ResourceStore.layer.pipe(Layer.provideMerge(platform));

effectIt.layer(services)(it => {
  for (const mutation of ['write-other', 'delete-hydrated'] as const)
    for (const newerDemand of [false, true])
      it.effect(`retains ${newerDemand ? 'newer' : 'same'} demand without failure backoff after ${mutation}`, () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const store = yield* ResourceStore;
          const temporaryHome = yield* fs.makeTempDirectoryScoped({prefix: 'lexical-worker-superseded-'});
          const home = yield* fs.realPath(temporaryHome);
          const scope = {account: 'local', user: 'me', agentContextHome: home, includeInactive: false};
          const location = {account: 'local', user: 'me', home};
          const write = (id: number, body: string) =>
            store.mutateChecked(
              location,
              [
                {
                  type: 'write',
                  uri: `threadnote://user/me/memories/durable/${id}.md`,
                  content: `MEMORY\nkind: durable\nstatus: active\nmemory_id: tn_${id}\nsource_agent_client: test\ntimestamp: 2026-11-03T00:00:00.000Z\n\n${body}`,
                  options: {mode: 'upsert'},
                },
              ],
              Effect.void,
            );
          yield* write(0, 'old');
          yield* loadRecallIndexData(scope, {includeInactive: false, memoryIds: []});
          yield* write(0, 'prepared');
          yield* requestRecallLexicalRefresh(scope);
          const original = yield* readRecallLexicalDemand(scope);
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const target = path.join(home, 'data', 'local', 'user', 'me', 'memories', 'durable', '0.md');
          let calls = 0;
          const observed = FileSystem.FileSystem.of({
            ...fs,
            realPath: filename => {
              if (filename !== target || ++calls !== (mutation === 'delete-hydrated' ? 2 : 1))
                return fs.realPath(filename);
              return Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(fs.realPath(filename)),
              );
            },
          });
          const worker = yield* runRecallLexicalWorkerUnit(scope).pipe(
            Effect.provideService(FileSystem.FileSystem, observed),
            Effect.forkScoped,
          );
          let latest = original;
          yield* Effect.gen(function* () {
            yield* Deferred.await(entered).pipe(Effect.timeout('3 seconds'));
            if (mutation === 'delete-hydrated')
              yield* store.mutateChecked(
                location,
                [{type: 'remove', uri: 'threadnote://user/me/memories/durable/0.md'}],
                Effect.void,
              );
            else yield* write(1, 'new canonical revision');
            if (newerDemand) yield* requestRecallLexicalRefresh(scope);
            latest = yield* readRecallLexicalDemand(scope);
            if (newerDemand) expect(latest?.revision).not.toBe(original?.revision);
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
          expect(yield* Fiber.join(worker)).toMatchObject({state: 'checkpointed', reason: 'source-changed'});
          const pending = yield* readRecallLexicalDemand(scope);
          expect(pending?.revision).toBe(latest?.revision);
          expect(pending?.revision).toBeDefined();
          expect(pending?.failures).toBe(0);
          expect(pending?.notBefore).toBeUndefined();
          expect(pending?.completedAt).toBeUndefined();
          expect(yield* runRecallLexicalWorkerUnit(scope)).toMatchObject({state: 'complete'});
          expect((yield* readRecallLexicalDemand(scope))?.revision).toBeUndefined();
        }).pipe(TestClock.withLive),
      );

  it.effect('keeps one revision across same-generation requests so a running pass completes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* ResourceStore;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'lexical-demand-coalesce-'}));
      const scope = {account: 'local', user: 'me', agentContextHome: home, includeInactive: false};
      const location = {account: 'local', user: 'me', home};
      const write = (id: number, body: string) =>
        store.mutateChecked(
          location,
          [
            {
              type: 'write',
              uri: `threadnote://user/me/memories/durable/${id}.md`,
              content: `MEMORY\nkind: durable\nstatus: active\nmemory_id: tn_${id}\nsource_agent_client: test\ntimestamp: 2026-11-03T00:00:00.000Z\n\n${body}`,
              options: {mode: 'upsert'},
            },
          ],
          Effect.void,
        );
      yield* write(0, 'old');
      yield* loadRecallIndexData(scope, {includeInactive: false, memoryIds: []});
      yield* write(0, 'prepared');
      yield* requestRecallLexicalRefresh(scope);
      const original = yield* readRecallLexicalDemand(scope);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const target = path.join(home, 'data', 'local', 'user', 'me', 'memories', 'durable', '0.md');
      let calls = 0;
      const observed = FileSystem.FileSystem.of({
        ...fs,
        realPath: filename => {
          if (filename !== target || ++calls !== 1) return fs.realPath(filename);
          return Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(fs.realPath(filename)),
          );
        },
      });
      const worker = yield* runRecallLexicalWorkerUnit(scope).pipe(
        Effect.provideService(FileSystem.FileSystem, observed),
        Effect.forkScoped,
      );
      yield* Deferred.await(entered).pipe(Effect.timeout('15 seconds'));
      // Reads that find the index stale keep asking while the pass runs; no canonical write happened since.
      for (let read = 0; read < 3; read++) yield* requestRecallLexicalRefresh(scope, {coalesce: true});
      expect((yield* readRecallLexicalDemand(scope))?.revision).toBe(original?.revision);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(worker)).toMatchObject({state: 'complete'});
      expect((yield* readRecallLexicalDemand(scope))?.revision).toBeUndefined();

      // A writer's request is one-shot and always rotates the pending revision.
      yield* requestRecallLexicalRefresh(scope, {coalesce: true});
      const queued = yield* readRecallLexicalDemand(scope);
      yield* requestRecallLexicalRefresh(scope);
      expect((yield* readRecallLexicalDemand(scope))?.revision).not.toBe(queued?.revision);
    }).pipe(TestClock.withLive),
  );

  it.effect('reindexes only the stale documents a read named, not the whole corpus', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'lexical-targeted-'}));
      const config = {account: 'local', user: 'me', agentContextHome: home};
      const scope = {...config, includeInactive: false};
      const directory = path.join(home, 'data', 'local', 'user', 'me', 'memories', 'durable');
      const uriOf = (id: number) => `threadnote://user/me/memories/durable/${id}.md`;
      const document = (id: number, text: string) =>
        formatMemoryDocument(
          'MEMORY',
          {
            kind: 'durable',
            status: 'active',
            memoryId: `tn_${id}`,
            sourceAgentClient: 'test',
            timestamp: '2026-11-03T00:00:00.000Z',
          },
          `# Note ${id}\nsentinel ${text}`,
        );
      const store = yield* ResourceStore;
      const total = 40;
      yield* store.mutateChecked(
        {account: 'local', user: 'me', home},
        EffectArray.makeBy(total, id => ({
          type: 'write' as const,
          uri: uriOf(id),
          content: document(id, 'old'),
          options: {mode: 'upsert' as const},
        })),
        Effect.void,
      );
      yield* loadRecallIndexData(config, {includeInactive: false, memoryIds: []});
      // Out of band, so no invalidation marker names them: two edits and one document that moved away.
      yield* fs.writeFileString(path.join(directory, '3.md'), document(3, 'edited three'));
      yield* fs.writeFileString(path.join(directory, '7.md'), document(7, 'edited seven'));
      yield* fs.remove(path.join(directory, '11.md'));

      const stale = yield* readRecallIndexData(config, {includeInactive: false, query: 'sentinel', limit: 100});
      expect(stale.readState).toEqual({freshness: 'stale', maintenance: 'queued'});
      const demand = yield* readRecallLexicalDemand(scope);
      expect(demand?.reconcile).not.toBe(true);
      expect([...(demand?.staleUris ?? [])].sort()).toEqual([uriOf(11), uriOf(3), uriOf(7)].sort());

      const refreshes: {reasons: readonly string[]; decision: string; changed: number; removed: number}[] = [];
      const worker = yield* runRecallLexicalWorkerUnit(scope).pipe(
        Effect.provideService(RecallDiagnosticsPort, (_home, diagnostic) =>
          Effect.sync(() => {
            if (diagnostic.event === 'recall.lexical-refresh')
              refreshes.push({
                decision: diagnostic.decision,
                reasons: diagnostic.reasons,
                changed: diagnostic.changedSourceCount ?? -1,
                removed: diagnostic.removedSourceCount ?? -1,
              });
          }),
        ),
      );
      expect(worker).toMatchObject({state: 'complete'});
      expect(refreshes).toEqual([{decision: 'incremental', reasons: [], changed: 3, removed: 1}]);

      const fresh = yield* readRecallIndexData(config, {includeInactive: false, query: 'sentinel', limit: 100});
      expect(fresh.readState).toEqual({freshness: 'current', maintenance: 'unneeded'});
      const uris = EffectArray.map(fresh.candidates, candidate => candidate.uri);
      expect(uris).toHaveLength(total - 1);
      expect(uris).not.toContain(uriOf(11));
      expect(uris).toContain(uriOf(3));
    }).pipe(TestClock.withLive),
  );

  it.effect('falls back to a forced reconcile when the stale set is too large to name', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'lexical-stale-overflow-'}));
      const scope = {account: 'local', user: 'me', agentContextHome: home, includeInactive: false};
      const uris = (count: number) => EffectArray.makeBy(count, id => `threadnote://user/me/memories/durable/${id}.md`);
      yield* requestRecallLexicalRefresh(scope, {staleUris: uris(32)});
      expect((yield* readRecallLexicalDemand(scope))?.staleUris).toHaveLength(32);
      expect((yield* readRecallLexicalDemand(scope))?.reconcile).toBe(false);
      yield* requestRecallLexicalRefresh(scope, {staleUris: uris(33)});
      const overflowed = yield* readRecallLexicalDemand(scope);
      expect(overflowed?.reconcile).toBe(true);
      expect(overflowed?.staleUris).toBeUndefined();
    }).pipe(TestClock.withLive),
  );
});
