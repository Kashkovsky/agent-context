import {describe, expect, it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Logger,
  Path,
  Record as EffectRecord,
  Ref,
} from 'effect';
import {GRAPH_PUBLISHER_CYCLE_WAIT_MESSAGE, withPublisherCycleLock} from '@threadnote/graph/sharing/coordinator_lock';
import {TestClock} from 'effect/testing';
import {makeIdempotentFixtureTempDirectoryScoped} from '@threadnote/testing/fixture-temp-directory';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {runCommandEffect} from '@threadnote/platform/command';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {runGraphShareJoin} from '@threadnote/graph/sharing/client';
import {graphShareControlGetStatus} from '@threadnote/graph/sharing/control/client';
import {
  type GraphSharePublishedFrontier,
  loadGraphShareCoordinatorState,
  recordPublishedFrontier,
} from '@threadnote/graph/sharing/control/server';
import {advanceGraphPublisherFrontier} from '@threadnote/graph/sharing/publisher/cycle';
import {
  runGraphPublisherBootstrap,
  runGraphPublisherListen,
  runGraphPublisherServe,
  runGraphShareInit,
} from '@threadnote/threadnote/code_graph/sharing/publisher';

describe('graph share publisher freeze cycle', () => {
  effectIt.effect(
    'freezes two contributor receipts, hydrates, exports, and walks status phases',
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeIdempotentFixtureTempDirectoryScoped(fs, 'threadnote-graph-share-freeze-');
          const repository = path.join(root, 'repository');
          const cas = path.join(root, 'cas');
          const publisherHome = path.join(root, 'publisher-home');
          const contributorA = path.join(root, 'contributor-a');
          const contributorB = path.join(root, 'contributor-b');
          yield* fs.makeDirectory(path.join(repository, 'src'), {recursive: true});
          yield* fs.writeFileString(
            path.join(repository, 'package.json'),
            '{"name":"graph-share-freeze","private":true,"type":"module"}\n',
          );
          yield* fs.writeFileString(path.join(repository, 'src', 'index.py'), 'shared = 1\n');
          yield* git(repository, ['init', '-q', '--initial-branch=main']);
          yield* git(repository, ['remote', 'add', 'origin', 'https://github.com/acme/graph-share-freeze.git']);
          yield* git(repository, ['add', '.']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'base',
          ]);
          const indexer = yield* CodeGraphIndexer;
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: publisherHome});
          const ready = yield* Deferred.make<{readonly coordinatorUrl: string}>();
          yield* runGraphShareInit(config(publisherHome), {
            cas,
            cwd: repository,
            organization: 'acme',
            writeConfig: true,
          });
          yield* git(repository, ['add', '.threadnote/graph-share.json']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'enroll',
          ]);
          yield* indexer.index({
            cwd: repository,
            ensureVectors: false,
            force: true,
            threadnoteHome: publisherHome,
          });
          yield* runGraphPublisherBootstrap(config(publisherHome), {cas, cwd: repository});
          const listener = yield* Effect.forkScoped(
            runGraphPublisherListen(config(publisherHome), {
              cas,
              cwd: repository,
              listen: '127.0.0.1:0',
              onReady: output => Deferred.succeed(ready, {coordinatorUrl: output.coordinatorUrl}).pipe(Effect.asVoid),
            }),
          );
          const {coordinatorUrl} = yield* Deferred.await(ready);
          yield* runGraphShareJoin(config(contributorA), {cas, coordinator: coordinatorUrl, cwd: repository});
          yield* runGraphShareJoin(config(contributorB), {cas, coordinator: coordinatorUrl, cwd: repository});
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: contributorA});
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: contributorB});
          const afterJoin = yield* graphShareControlGetStatus(coordinatorUrl);
          expect(afterJoin.receipts.length).toBeGreaterThan(0);
          yield* fs.writeFileString(path.join(repository, 'src', 'next.py'), 'next = 2\n');
          yield* git(repository, ['add', 'src/next.py']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'advance',
          ]);
          yield* indexer.index({
            cwd: repository,
            ensureVectors: false,
            force: true,
            threadnoteHome: publisherHome,
          });
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: contributorA});
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: contributorB});
          // Receipts make the listener republish in the background, and its cycle could publish
          // generation 2 before the explicit advance that this test observes. Stop the listener
          // first, and read the stored state after the advance.
          yield* Fiber.interrupt(listener);
          const phases = yield* Ref.make<string[]>([]);
          const advanced = yield* advanceGraphPublisherFrontier(config(publisherHome), {
            cas,
            cwd: repository,
            forceFreeze: true,
            onMachine: machine => Ref.update(phases, current => [...current, machine.phase]),
          });
          expect(advanced.published).toBe(true);
          expect(advanced.generation).toBe(2);
          expect(advanced.checkpointDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
          const walked = yield* Ref.get(phases);
          expect(walked).toContain('frozen');
          expect(walked).toContain('assembling');
          expect(walked).toContain('verifying');
          expect(walked.at(-1) === 'published' || walked.at(-1) === 'collecting').toBe(true);
          const coordinator = yield* loadGraphShareCoordinatorState({
            organization: 'acme',
            repositoryId: (yield* resolveRepositoryIdentity(repository)).repositoryId,
            threadnoteHome: publisherHome,
          });
          expect(coordinator.machine.generation).toBe(2);
        }).pipe(provideTestLayer(ApplicationLayer)),
      ),
    180_000,
  );

  effectIt.effect(
    'serializes concurrent publisher cycles in one home',
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeIdempotentFixtureTempDirectoryScoped(fs, 'threadnote-graph-share-concurrent-');
          const repository = path.join(root, 'repository');
          const cas = path.join(root, 'cas');
          const publisherHome = path.join(root, 'publisher-home');
          const commit = (message: string) =>
            git(repository, [
              '-c',
              'user.name=Threadnote Test',
              '-c',
              'user.email=test@threadnote.local',
              'commit',
              '-qm',
              message,
            ]);
          yield* fs.makeDirectory(path.join(repository, 'src'), {recursive: true});
          yield* fs.writeFileString(
            path.join(repository, 'package.json'),
            '{"name":"graph-share-concurrent","private":true,"type":"module"}\n',
          );
          yield* fs.writeFileString(path.join(repository, 'src', 'index.py'), 'shared = 1\n');
          yield* git(repository, ['init', '-q', '--initial-branch=main']);
          yield* git(repository, ['remote', 'add', 'origin', 'https://github.com/acme/graph-share-concurrent.git']);
          yield* git(repository, ['add', '.']);
          yield* commit('base');
          const indexer = yield* CodeGraphIndexer;
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: publisherHome});
          yield* runGraphShareInit(config(publisherHome), {
            cas,
            cwd: repository,
            organization: 'acme',
            writeConfig: true,
          });
          yield* git(repository, ['add', '.threadnote/graph-share.json']);
          yield* commit('enroll');
          yield* indexer.index({cwd: repository, ensureVectors: false, force: true, threadnoteHome: publisherHome});
          // Bootstrap takes the publisher cycle lock and reports that it waits while another cycle holds it.
          const logs: string[] = [];
          const logger = Logger.make<unknown, void>(options => {
            logs.push(String(options.message));
          });
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* withPublisherCycleLock(
            {threadnoteHome: publisherHome},
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(held);
          const bootstrapping = yield* runGraphPublisherBootstrap(config(publisherHome), {cas, cwd: repository}).pipe(
            Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
            Effect.forkChild,
          );
          yield* Effect.sleep('100 millis').pipe(
            Effect.repeat({until: () => EffectArray.contains(logs, GRAPH_PUBLISHER_CYCLE_WAIT_MESSAGE)}),
            Effect.timeout('30 seconds'),
          );
          expect(yield* fs.exists(path.join(cas, 'frontiers'))).toBe(false);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          const bootstrapped = yield* Fiber.join(bootstrapping);
          expect(EffectArray.filter(logs, line => line === GRAPH_PUBLISHER_CYCLE_WAIT_MESSAGE)).toHaveLength(1);
          yield* fs.writeFileString(path.join(repository, 'src', 'next.py'), 'next = 2\n');
          yield* git(repository, ['add', 'src/next.py']);
          yield* commit('advance');
          // Without serialization the cycle that promotes first fails because the other moved the ready pointer.
          const results = yield* Effect.all(
            [
              advanceGraphPublisherFrontier(config(publisherHome), {cas, cwd: repository, forceFreeze: true}),
              advanceGraphPublisherFrontier(config(publisherHome), {cas, cwd: repository, forceFreeze: true}),
            ],
            {concurrency: 'unbounded'},
          );
          // The second cycle waits, then finds HEAD already published by the first.
          expect(EffectArray.filter(results, result => result.published === true)).toHaveLength(1);
          expect(EffectArray.map(results, result => result.generation)).toEqual([2, 2]);
          expect(results[0].manifestDigest).toBe(results[1].manifestDigest);
          const repositoryId = (yield* resolveRepositoryIdentity(repository)).repositoryId;
          const recordOptions = {casRoot: cas, organization: 'acme', repositoryId, threadnoteHome: publisherHome};
          const frontier = (
            published: Omit<GraphSharePublishedFrontier, 'branch' | 'published' | 'repositoryId'>,
          ): GraphSharePublishedFrontier => ({
            branch: 'refs/heads/main',
            descriptorDigest: published.descriptorDigest,
            envelopeDigest: published.envelopeDigest,
            generation: published.generation,
            manifestDigest: published.manifestDigest,
            repositoryId,
            sourceCommit: published.sourceCommit,
          });
          const winner = EffectArray.filter(results, result => result.published === true)[0];
          const readCoordinator = loadGraphShareCoordinatorState({
            organization: 'acme',
            repositoryId,
            threadnoteHome: publisherHome,
          });
          // The record of the current frontier writes; a late record of an older one changes nothing.
          yield* recordPublishedFrontier(recordOptions, frontier(winner));
          const recorded = yield* readCoordinator;
          yield* recordPublishedFrontier(recordOptions, frontier(bootstrapped));
          const coordinator = yield* readCoordinator;
          expect(coordinator.machine.generation).toBe(2);
          expect(EffectRecord.values(coordinator.frontierByBranch)).toEqual([
            {envelopeDigest: winner.envelopeDigest, manifestDigest: winner.manifestDigest},
          ]);
          expect(coordinator).toEqual(recorded);
        }).pipe(provideTestLayer(ApplicationLayer)),
      ),
    180_000,
  );

  effectIt.effect(
    'keeps the last signed frontier when HEAD is unrelated',
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeIdempotentFixtureTempDirectoryScoped(fs, 'threadnote-graph-share-unrelated-');
          const repository = path.join(root, 'repository');
          const cas = path.join(root, 'cas');
          const publisherHome = path.join(root, 'publisher-home');
          yield* fs.makeDirectory(path.join(repository, 'src'), {recursive: true});
          yield* fs.writeFileString(
            path.join(repository, 'package.json'),
            '{"name":"graph-share-unrelated","private":true,"type":"module"}\n',
          );
          yield* fs.writeFileString(path.join(repository, 'src', 'index.py'), 'shared = 1\n');
          yield* git(repository, ['init', '-q', '--initial-branch=main']);
          yield* git(repository, ['remote', 'add', 'origin', 'https://github.com/acme/graph-share-unrelated.git']);
          yield* git(repository, ['add', '.']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'base',
          ]);
          const indexer = yield* CodeGraphIndexer;
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: publisherHome});
          yield* runGraphShareInit(config(publisherHome), {
            cas,
            cwd: repository,
            organization: 'acme',
            writeConfig: true,
          });
          yield* git(repository, ['add', '.threadnote/graph-share.json']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'enroll',
          ]);
          yield* indexer.index({
            cwd: repository,
            ensureVectors: false,
            force: true,
            threadnoteHome: publisherHome,
          });
          const bootstrapped = yield* runGraphPublisherBootstrap(config(publisherHome), {cas, cwd: repository});
          yield* git(repository, ['checkout', '--orphan', 'other']);
          yield* fs.writeFileString(path.join(repository, 'src', 'index.py'), 'other = 1\n');
          yield* git(repository, ['add', '.']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'unrelated',
          ]);
          const served = yield* runGraphPublisherServe(config(publisherHome), {cas, cwd: repository});
          expect(served.generation).toBe(bootstrapped.generation);
          expect(served.manifestDigest).toBe(bootstrapped.manifestDigest);
          expect(served.type).toBe('code-graph-publisher-serve');
          if (served.type === 'code-graph-publisher-serve') expect(served.published).toBe(false);
        }).pipe(provideTestLayer(ApplicationLayer)),
      ),
    180_000,
  );

  effectIt.effect(
    'publishes a descendant freeze from an incremental ready snapshot without a prior full index',
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeIdempotentFixtureTempDirectoryScoped(fs, 'threadnote-graph-share-clean-export-');
          const repository = path.join(root, 'repository');
          const cas = path.join(root, 'cas');
          const publisherHome = path.join(root, 'publisher-home');
          yield* fs.makeDirectory(path.join(repository, 'src'), {recursive: true});
          yield* fs.writeFileString(
            path.join(repository, 'package.json'),
            '{"name":"graph-share-clean-export","private":true,"type":"module"}\n',
          );
          yield* fs.writeFileString(path.join(repository, 'src', 'index.py'), 'shared = 1\n');
          yield* git(repository, ['init', '-q', '--initial-branch=main']);
          yield* git(repository, ['remote', 'add', 'origin', 'https://github.com/acme/graph-share-clean-export.git']);
          yield* git(repository, ['add', '.']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'base',
          ]);
          const indexer = yield* CodeGraphIndexer;
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: publisherHome});
          yield* runGraphShareInit(config(publisherHome), {
            cas,
            cwd: repository,
            organization: 'acme',
            writeConfig: true,
          });
          yield* git(repository, ['add', '.threadnote/graph-share.json']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'enroll',
          ]);
          yield* indexer.index({
            cwd: repository,
            ensureVectors: false,
            force: true,
            threadnoteHome: publisherHome,
          });
          const bootstrapped = yield* runGraphPublisherBootstrap(config(publisherHome), {cas, cwd: repository});
          yield* fs.writeFileString(path.join(repository, 'src', 'next.py'), 'next = 2\n');
          yield* git(repository, ['add', 'src/next.py']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'advance',
          ]);
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: publisherHome});
          const advanced = yield* advanceGraphPublisherFrontier(config(publisherHome), {
            cas,
            cwd: repository,
            forceFreeze: true,
          });
          expect(advanced.published).toBe(true);
          expect(advanced.generation).toBe(bootstrapped.generation + 1);
          expect(advanced.phase === 'published' || advanced.phase === 'collecting').toBe(true);
        }).pipe(provideTestLayer(ApplicationLayer)),
      ),
    180_000,
  );

  effectIt.effect(
    'fails a frozen batch instead of leaving verifying when checkpoint export cannot run',
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeIdempotentFixtureTempDirectoryScoped(fs, 'threadnote-graph-share-export-fail-');
          const repository = path.join(root, 'repository');
          const cas = path.join(root, 'cas');
          const publisherHome = path.join(root, 'publisher-home');
          yield* fs.makeDirectory(path.join(repository, 'src'), {recursive: true});
          yield* fs.writeFileString(
            path.join(repository, 'package.json'),
            '{"name":"graph-share-export-fail","private":true,"type":"module"}\n',
          );
          yield* fs.writeFileString(path.join(repository, 'src', 'index.py'), 'shared = 1\n');
          yield* git(repository, ['init', '-q', '--initial-branch=main']);
          yield* git(repository, ['remote', 'add', 'origin', 'https://github.com/acme/graph-share-export-fail.git']);
          yield* git(repository, ['add', '.']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'base',
          ]);
          const indexer = yield* CodeGraphIndexer;
          yield* indexer.index({cwd: repository, ensureVectors: false, threadnoteHome: publisherHome});
          yield* runGraphShareInit(config(publisherHome), {
            cas,
            cwd: repository,
            organization: 'acme',
            writeConfig: true,
          });
          yield* git(repository, ['add', '.threadnote/graph-share.json']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'enroll',
          ]);
          yield* indexer.index({
            cwd: repository,
            ensureVectors: false,
            force: true,
            threadnoteHome: publisherHome,
          });
          const bootstrapped = yield* runGraphPublisherBootstrap(config(publisherHome), {cas, cwd: repository});
          yield* fs.writeFileString(path.join(repository, 'src', 'next.py'), 'next = 2\n');
          yield* git(repository, ['add', 'src/next.py']);
          yield* git(repository, [
            '-c',
            'user.name=Threadnote Test',
            '-c',
            'user.email=test@threadnote.local',
            'commit',
            '-qm',
            'advance',
          ]);
          yield* fs.writeFileString(path.join(repository, 'src', 'dirty.py'), 'dirty = 1\n');
          const phases = yield* Ref.make<string[]>([]);
          const failed = yield* advanceGraphPublisherFrontier(config(publisherHome), {
            cas,
            cwd: repository,
            forceFreeze: true,
            onMachine: machine => Ref.update(phases, current => [...current, machine.phase]),
          }).pipe(Effect.exit);
          expect(failed._tag).toBe('Failure');
          const walked = yield* Ref.get(phases);
          expect(walked).toContain('frozen');
          expect(walked.at(-1)).toBe('failed');
          expect(walked).not.toContain('published');
          expect(walked).not.toContain('verifying');
          const identity = yield* resolveRepositoryIdentity(repository);
          const coordinator = yield* loadGraphShareCoordinatorState({
            organization: 'acme',
            repositoryId: identity.repositoryId,
            threadnoteHome: publisherHome,
          });
          expect(coordinator.machine.phase).toBe('failed');
          expect(coordinator.machine.generation).toBe(bootstrapped.generation);
          expect(coordinator.machine.publishedFrontier).toBe(bootstrapped.sourceCommit);
        }).pipe(provideTestLayer(ApplicationLayer)),
      ),
    180_000,
  );
});

function config(home: string) {
  return {
    account: 'local' as const,
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: `${home}/seed-manifest.yaml`,
    user: 'local',
  };
}

function git(repo: string, args: readonly string[]) {
  return runCommandEffect('git', ['-C', repo, ...args]);
}
