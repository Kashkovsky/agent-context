import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Clock,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Queue,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import type {SharedMemoryServerMode} from '@threadnote/threadnote/effect/share/lock';
import {registerMemoryWriteStatusTool} from '@threadnote/threadnote/mcp/server/store';
import {ShareOperationError} from '@threadnote/threadnote/share/core';
import {ResourceStore} from '@threadnote/store/resource-store';
import {makeTeamMemoryMetrics, type TeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {TEAM_MEMORY_STORE_SYNC_PATH} from '@threadnote/threadnote/team_memory_server/reconcile';
import {DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS} from '@threadnote/threadnote/team_memory_server/refresh_queue';
import {makeTeamMemoryWriteJournal} from '@threadnote/threadnote/team_memory_server/write_journal';
import {
  classifyPushFailure,
  makeTeamMemoryWriter,
  type PushBackoffSleep,
  type ShareGitRunner,
} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {TEAM_MEMORY_INDEX_PENDING_GUIDANCE} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {fakeSharedWrite, gitResult, makeScriptedShareGit, scriptedSha} from '../helpers/team-memory-server.js';

const USER = 'pipeline-user';
const SHARES = ['docs', 'mobile'] as const;

const runtimeFor = (home: string) => ({
  account: 'local',
  agentContextHome: home,
  agentId: 'threadnote',
  manifestPath: `${home}/manifest.yaml`,
  user: USER,
});

/** A data home with one worktree directory per share and one memory file in each. */
const makeHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-pipeline-'});
  const worktrees: Record<string, string> = {};
  for (const share of SHARES) {
    const worktree = path.join(home, 'shared', share);
    yield* fs.makeDirectory(path.join(worktree, 'durable', 'projects', 'demo'), {recursive: true});
    worktrees[share] = worktree;
  }
  return {home, worktrees};
});

const startWriter = Effect.fnUntraced(function* (
  git: ShareGitRunner,
  metrics: TeamMemoryMetrics = makeTeamMemoryMetrics(),
  backoffSleep?: PushBackoffSleep,
) {
  const {home, worktrees} = yield* makeHome();
  const writer = yield* makeTeamMemoryWriter({
    ...(backoffSleep === undefined ? {} : {backoffSleep}),
    batchWindowMilliseconds: 0,
    git,
    // The fake writes never touch the store, so the recall index has nothing to follow.
    indexUpdate: () => Effect.succeed({state: 'current' as const}),
    metrics,
    runtime: runtimeFor(home),
    shares: EffectArray.map(SHARES, id => ({id, worktree: worktrees[id]})),
  });
  return {home, metrics, worktrees, writer};
});

const rootOf = (share: string) => `threadnote://user/${USER}/memories/shared/${share}`;

const write = (
  writer: Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>,
  worktrees: Record<string, string>,
  share: string,
  topic: string,
) => writer.writeDurable(share, undefined, fakeSharedWrite(worktrees[share], topic, rootOf(share)));

const structured = (result: {readonly structuredContent?: unknown}): Readonly<Record<string, unknown>> =>
  Predicate.isObject(result.structuredContent) ? result.structuredContent : {};

const never = Effect.never;
const ok = Effect.succeed(gitResult('', 0));
const fails = (stderr: string) => Effect.succeed(gitResult('', 1, stderr));

/**
 * Waits until a condition holds, without moving the test clock. The pipeline fibers do real file I/O for the journal
 * and the fsync, so the check runs again after a short live wait, at most 1000 times.
 */
const until = <E, R>(what: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      if (yield* check) return;
      yield* TestClock.withLive(Effect.sleep('5 millis'));
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
  });

/** One push backoff that the lane waits in: its length, and the signal that ends it. */
interface Backoff {
  readonly milliseconds: number;
  readonly done: Deferred.Deferred<void>;
}

/**
 * Backoff waits that the test controls: the lane offers each wait once it waits, and the wait ends only when the
 * test moves the test clock by its length and completes it, so no live time is needed.
 */
const makeBackoffs = Effect.map(Queue.unbounded<Backoff>(), queue => ({
  sleep: (_share: string, milliseconds: number) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      yield* Queue.offer(queue, {done, milliseconds});
      yield* Deferred.await(done);
    }),
  next: Queue.take(queue),
  /** Ends a backoff: moves the test clock by its length, then lets the lane go on. */
  end: (backoff: Backoff) =>
    Effect.andThen(TestClock.adjust(backoff.milliseconds), Deferred.succeed(backoff.done, undefined)),
}));

const stateOf = (writer: Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>, operationId: string) =>
  Effect.map(writer.writeStatus(operationId), result => (result === undefined ? undefined : structured(result).state));

describe('team memory write pipeline', () => {
  effectIt.effect('a receipt waits for the fsync of the memory file and names a pending push', () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem;
      const gate = yield* Deferred.make<void>();
      const opened = yield* Deferred.make<void>();
      const events: string[] = [];
      const fakeFile = (file: string): FileSystem.File => ({
        [FileSystem.FileTypeId]: FileSystem.FileTypeId,
        read: () => Effect.die('unused'),
        readAlloc: () => Effect.die('unused'),
        seek: () => Effect.die('unused'),
        stat: Effect.die('unused'),
        sync: Effect.andThen(
          Deferred.await(gate),
          Effect.sync(() => events.push(`fsync ${file}`)),
        ),
        truncate: () => Effect.die('unused'),
        write: () => Effect.die('unused'),
        writeAll: () => Effect.die('unused'),
      });
      const scripted = FileSystem.FileSystem.of({
        ...real,
        open: (file, options) =>
          EffectString.includes('/durable/projects/demo/cache.md.')(file) && options?.flag === 'r+'
            ? Effect.andThen(Deferred.succeed(opened, undefined), Effect.succeed(fakeFile(file)))
            : real.open(file, options),
      });
      const git = makeScriptedShareGit(() => never);
      const {writer, worktrees} = yield* Effect.provideService(
        startWriter(git.runner),
        FileSystem.FileSystem,
        scripted,
      );
      const receipt = yield* Effect.forkChild(
        Effect.provideService(write(writer, worktrees, 'docs', 'cache'), FileSystem.FileSystem, scripted),
      );
      yield* Deferred.await(opened);
      // The file is fsynced once, before its rename and the commit.
      expect(git.commits).toHaveLength(0);
      expect(receipt.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(gate, undefined);
      const result = yield* Fiber.join(receipt);
      expect(events).toHaveLength(1);
      expect(events[0]).toContain(`fsync ${worktrees.docs}/durable/projects/demo/cache.md.`);
      expect(git.commits).toHaveLength(1);
      expect(structured(result)).toMatchObject({
        operationId: writer.journal.operationId(1),
        pushState: 'pending',
        sequence: 1,
        share: 'docs',
        shareHealth: 'healthy',
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the index update of a write that moved a memory covers the replaced URI too', () =>
    Effect.gen(function* () {
      const {home, worktrees} = yield* makeHome();
      const updates: (readonly string[])[] = [];
      const writer = yield* makeTeamMemoryWriter({
        batchWindowMilliseconds: 0,
        git: makeScriptedShareGit(() => ok).runner,
        indexUpdate: uris => Effect.sync(() => updates.push(uris)).pipe(Effect.as({state: 'current' as const})),
        metrics: makeTeamMemoryMetrics(),
        runtime: runtimeFor(home),
        shares: EffectArray.map(SHARES, id => ({id, worktree: worktrees[id]})),
      });
      const replaced = `${rootOf('docs')}/durable/projects/demo/old-cache.md`;
      const result = yield* writer.writeDurable(
        'docs',
        undefined,
        fakeSharedWrite(worktrees.docs, 'cache', rootOf('docs')),
        replaced,
      );
      expect(updates).toEqual([[structured(result).memoryUri, replaced]]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a blocked index update gives server guidance, never a local repair command', () =>
    Effect.gen(function* () {
      const {home, worktrees} = yield* makeHome();
      const writer = yield* makeTeamMemoryWriter({
        batchWindowMilliseconds: 0,
        git: makeScriptedShareGit(() => ok).runner,
        indexUpdate: () => Effect.succeed({repair: 'threadnote repair', state: 'blocked' as const}),
        metrics: makeTeamMemoryMetrics(),
        runtime: runtimeFor(home),
        shares: EffectArray.map(SHARES, id => ({id, worktree: worktrees[id]})),
      });
      const result = yield* write(writer, worktrees, 'docs', 'cache');
      const text = JSON.stringify(result.content);
      expect(structured(result).recallReadiness).toBe('lexical-pending');
      expect(text).toContain(TEAM_MEMORY_INDEX_PENDING_GUIDANCE);
      expect(text).not.toContain('threadnote repair');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a write to a configured share that is still starting gets the retryable share-starting', () =>
    Effect.gen(function* () {
      const {writer, worktrees} = yield* startWriter(makeScriptedShareGit(() => ok).runner);
      const result = yield* writer.writeDurable(
        'ops',
        undefined,
        fakeSharedWrite(worktrees.docs, 'cache', rootOf('ops')),
      );
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {failureCode: 'share-starting', retrySafe: true, share: 'ops', state: 'failed'},
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a write that refuses a diverged worktree file gets worktree-diverged by its failure code', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => ok);
      const {writer} = yield* startWriter(git.runner);
      const refuse = (reason?: 'worktree-diverged') => (mode: SharedMemoryServerMode) =>
        mode
          .lock(Effect.fail(ShareOperationError.make({message: 'Refusing the write.', ...(reason ? {reason} : {})})))
          .pipe(
            Effect.catch(error =>
              Effect.succeed({content: [{type: 'text' as const, text: String(error)}], isError: true as const}),
            ),
          );
      const diverged = yield* writer.writeDurable('docs', undefined, refuse('worktree-diverged'));
      expect(diverged).toMatchObject({isError: true, structuredContent: {failureCode: 'worktree-diverged'}});
      // The recovery reads again and writes with the new hash; it never resends the content read before.
      expect(JSON.stringify(diverged.content)).toContain('Read the memory again');
      expect(yield* writer.writeDurable('docs', undefined, refuse())).toMatchObject({
        structuredContent: {failureCode: 'write-rejected'},
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a blocked push, a burst and a stuck share do not delay a write to another share', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(worktree => (EffectString.endsWith('docs')(worktree) ? never : ok));
      const {writer, worktrees} = yield* startWriter(git.runner);
      yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'the docs push',
        Effect.sync(() => git.pushes(worktrees.docs) === 1),
      );
      const burst = yield* Effect.forkChild(
        Effect.forEach(EffectArray.range(1, 20), index => write(writer, worktrees, 'docs', `burst-${index}`), {
          concurrency: 'unbounded',
        }),
      );
      const started = yield* Clock.currentTimeMillis;
      const mobile = yield* write(writer, worktrees, 'mobile', 'sync');
      expect(yield* Clock.currentTimeMillis).toBe(started);
      expect(structured(mobile)).toMatchObject({pushState: 'pending', share: 'mobile'});
      yield* until(
        'the mobile push',
        Effect.map(stateOf(writer, String(structured(mobile).operationId)), state => state === 'pushed'),
      );
      expect(git.pushes(worktrees.mobile)).toBe(1);
      yield* Fiber.join(burst);
      expect(git.pushes(worktrees.docs)).toBe(1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a write to a stuck share fails with share-stuck while another share still writes', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(worktree =>
        EffectString.endsWith('docs')(worktree)
          ? fails(
              'remote: Permission to team/docs.git denied.\nfatal: unable to access: The requested URL returned error: 403',
            )
          : ok,
      );
      const {writer, worktrees} = yield* startWriter(git.runner);
      yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'a stuck docs share',
        Effect.map(writer.shareStatuses, statuses => statuses[0]?.state === 'stuck'),
      );
      expect(yield* write(writer, worktrees, 'docs', 'second')).toMatchObject({
        isError: true,
        structuredContent: {failureCode: 'share-stuck', share: 'docs'},
      });
      expect(structured(yield* write(writer, worktrees, 'mobile', 'sync'))).toMatchObject({share: 'mobile'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('an operator retry keeps rebase-stuck while the rebase still cannot be aborted', () =>
    Effect.gen(function* () {
      let midRebase = false;
      const git = makeScriptedShareGit(
        worktree => (EffectString.endsWith('docs')(worktree) ? fails(' ! [rejected] main -> main (fetch first)') : ok),
        call => {
          if (!EffectString.endsWith('docs')(call.worktree)) return undefined;
          if (call.args[0] === 'rebase')
            return Effect.sync(() => {
              midRebase = true;
              return gitResult('', 1, 'error: could not apply');
            });
          if (midRebase && EffectArray.join(call.args, ' ') === 'rev-parse --abbrev-ref HEAD')
            return Effect.succeed(gitResult('HEAD\n'));
          return undefined;
        },
      );
      const {writer, worktrees} = yield* startWriter(git.runner);
      yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'a rebase-stuck docs share',
        Effect.map(writer.shareStatuses, statuses => statuses[0]?.reason === 'rebase-stuck'),
      );
      expect(yield* writer.retryShare('docs')).toMatchObject({reason: 'rebase-stuck', state: 'stuck'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

effectIt.layer(TestSystemInfoLayer)('push failure classes', it => {
  it.effect('classifies push output', () =>
    Effect.sync(() => {
      expect(classifyPushFailure('fatal: unable to access: The requested URL returned error: 503')).toBe('transient');
      expect(classifyPushFailure('fatal: unable to access: Could not resolve host: github.com')).toBe('transient');
      expect(classifyPushFailure('fatal: Authentication failed for https://github.com/team/docs.git/')).toBe('auth');
      expect(classifyPushFailure(' ! [rejected]        main -> main (fetch first)')).toBe('rejected');
      expect(classifyPushFailure('remote: Repository not found.')).toBe('permanent');
      expect(classifyPushFailure(' ! [remote rejected] main -> main (protected branch hook declined)')).toBe(
        'permanent',
      );
      expect(classifyPushFailure(' ! [remote rejected] main -> main (cannot lock ref)')).toBe('transient');
      expect(classifyPushFailure('remote: access denied\nfatal: The requested URL returned error: 403')).toBe(
        'permanent',
      );
      expect(classifyPushFailure('remote: access denied\nfatal: The requested URL returned error: 401')).toBe('auth');
      expect(classifyPushFailure('remote: API rate limit exceeded\nfatal: The requested URL returned error: 403')).toBe(
        'transient',
      );
    }),
  );
});

describe('push retry by class', () => {
  const statusTool = (writer: Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>, home: string) => {
    const registry = new EffectMcpServerRegistry();
    registerMemoryWriteStatusTool(registry, runtimeFor(home), writer);
    return (operationId: string) =>
      Effect.map(registry.invokeTool('memory_write_status', {operationId}), result => structured(result).state);
  };

  effectIt.effect('a transient outage backs off from 2 seconds; the write is pending, then pushed', () =>
    Effect.gen(function* () {
      const attempts: number[] = [];
      const git = makeScriptedShareGit((_worktree, attempt) =>
        Effect.gen(function* () {
          attempts.push(yield* Clock.currentTimeMillis);
          return attempt <= 3
            ? gitResult('', 1, 'fatal: unable to access: The requested URL returned error: 503')
            : gitResult();
        }),
      );
      const backoffs = yield* makeBackoffs;
      const {writer, worktrees, home, metrics} = yield* startWriter(git.runner, undefined, backoffs.sleep);
      const status = statusTool(writer, home);
      const receipt = yield* write(writer, worktrees, 'docs', 'cache');
      const operationId = String(structured(receipt).operationId);
      const first = yield* backoffs.next;
      expect(attempts).toHaveLength(1);
      expect(first.milliseconds).toBe(2000);
      expect(yield* status(operationId)).toBe('pending');
      expect((yield* writer.shareStatuses)[0]).toMatchObject({retryAt: 2000, share: 'docs', state: 'degraded'});
      expect(structured(yield* write(writer, worktrees, 'docs', 'during-outage'))).toMatchObject({
        shareHealth: 'degraded',
      });
      yield* backoffs.end(first);
      const second = yield* backoffs.next;
      expect(attempts).toHaveLength(2);
      expect(second.milliseconds).toBe(4000);
      yield* backoffs.end(second);
      const third = yield* backoffs.next;
      expect(attempts).toHaveLength(3);
      expect(yield* status(operationId)).toBe('pending');
      yield* backoffs.end(third);
      yield* until(
        'the push after recovery',
        Effect.map(status(operationId), state => state === 'pushed'),
      );
      expect(attempts).toEqual([0, 2000, 6000, 14_000]);
      expect((yield* writer.shareStatuses)[0]).toMatchObject({share: 'docs', state: 'healthy', unpushedCommits: 0});
      const scraped = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(scraped).toContain('threadnote_share_push_total{push_result="transient",share="docs"} 3');
    }).pipe(provideTestLayer(Layer.merge(ApplicationLayer, TestSystemInfoLayer))),
  );

  effectIt.effect('a 401 retries once at once; a second 401 counts a token failure and backs off', () =>
    Effect.gen(function* () {
      const answers = ['401', 'ok', '401', '401', 'ok'];
      const git = makeScriptedShareGit((_worktree, attempt) =>
        answers[attempt - 1] === '401'
          ? fails('fatal: Authentication failed for https://github.com/team/docs.git/')
          : ok,
      );
      const backoffs = yield* makeBackoffs;
      const {writer, worktrees, metrics} = yield* startWriter(git.runner, undefined, backoffs.sleep);
      const first = yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'the first write in Git',
        Effect.map(stateOf(writer, String(structured(first).operationId)), state => state === 'pushed'),
      );
      expect(git.pushes()).toBe(2);
      yield* write(writer, worktrees, 'docs', 'second');
      const backoff = yield* backoffs.next;
      expect(git.pushes()).toBe(4);
      expect(backoff.milliseconds).toBe(2000);
      yield* backoffs.end(backoff);
      yield* until(
        'the push after the backoff',
        Effect.sync(() => git.pushes() === 5),
      );
      const scraped = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(scraped).toContain('threadnote_share_push_token_failures_total{share="docs"} 1');
    }).pipe(provideTestLayer(Layer.merge(ApplicationLayer, TestSystemInfoLayer))),
  );

  effectIt.effect('a non-fast-forward push fetches, rebases and pushes again', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit((_worktree, attempt) =>
        attempt === 1 ? fails(' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs') : ok,
      );
      const {writer, worktrees} = yield* startWriter(git.runner);
      const receipt = yield* write(writer, worktrees, 'docs', 'cache');
      yield* until(
        'the push after the rebase',
        Effect.map(stateOf(writer, String(structured(receipt).operationId)), state => state === 'pushed'),
      );
      const commands = EffectArray.map(git.calls, call => call.args[0]);
      expect(EffectArray.filter(commands, command => command !== 'rev-parse')).toEqual([
        'rev-list',
        'status',
        'rev-list',
        'status',
        'push',
        'fetch',
        'rebase',
        'rev-list',
        'push',
      ]);
      expect((yield* writer.shareStatuses)[0]).toMatchObject({lastPushResult: 'ok', state: 'healthy'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('Git output that does not parse never pushes an empty source and never marks a write pushed', () =>
    Effect.gen(function* () {
      const broken = {head: true, count: false};
      const git = makeScriptedShareGit(
        (_worktree, attempt) => (attempt === 1 ? fails(' ! [rejected]        main -> main (fetch first)') : ok),
        call => {
          if (broken.head && EffectArray.join(call.args, ' ') === 'rev-parse HEAD') return ok;
          if (broken.count && call.args[0] === 'rev-list') return fails('fatal: bad revision');
          return undefined;
        },
      );
      const backoffs = yield* makeBackoffs;
      const {writer, worktrees} = yield* startWriter(git.runner, undefined, backoffs.sleep);
      const operationId = String(structured(yield* write(writer, worktrees, 'docs', 'cache')).operationId);
      // An empty HEAD is never pushed: the refspec would delete the remote branch.
      const first = yield* backoffs.next;
      expect(git.pushes()).toBe(0);
      expect(yield* stateOf(writer, operationId)).toBe('pending');
      broken.head = false;
      broken.count = true;
      // The rebase cannot count the backlog: it stays whole, and nothing is marked pushed.
      yield* backoffs.end(first);
      const second = yield* backoffs.next;
      expect(git.pushes()).toBe(1);
      expect((yield* writer.shareStatuses)[0]).toMatchObject({unpushedCommits: 1});
      expect(yield* stateOf(writer, operationId)).toBe('pending');
      broken.count = false;
      yield* backoffs.end(second);
      yield* until(
        'the push after the backoff',
        Effect.map(stateOf(writer, operationId), state => state === 'pushed'),
      );
      for (const call of git.calls)
        if (call.args[0] === 'push') expect(call.args[2]).toMatch(/^[0-9a-f]{40}:refs\/heads\/main$/u);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a permanent error makes the share stuck at once and stops retries', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => fails('remote: Repository not found.'));
      const {writer, worktrees} = yield* startWriter(git.runner);
      const receipt = yield* write(writer, worktrees, 'docs', 'cache');
      yield* until(
        'a stuck docs share',
        Effect.map(writer.shareStatuses, statuses => statuses[0]?.state === 'stuck'),
      );
      expect((yield* writer.shareStatuses)[0]).toMatchObject({
        lastPushResult: 'permanent',
        reason: 'permanent-error',
        state: 'stuck',
      });
      yield* TestClock.adjust(60 * 60 * 1000);
      expect((yield* writer.shareStatuses)[0]?.retryAt).toBeUndefined();
      expect(git.pushes()).toBe(1);
      expect(yield* writer.writeStatus(String(structured(receipt).operationId))).toMatchObject({
        structuredContent: {state: 'stuck'},
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a fetch that waits on the network does not block writes to its share', () =>
    Effect.gen(function* () {
      const network = yield* Deferred.make<void>();
      const git = makeScriptedShareGit(
        (_worktree, attempt) => (attempt === 1 ? fails(' ! [rejected]        main -> main (fetch first)') : ok),
        call => (call.args[0] === 'fetch' ? Effect.as(Deferred.await(network), gitResult()) : undefined),
      );
      const {writer, worktrees} = yield* startWriter(git.runner);
      yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'the fetch',
        Effect.sync(() => EffectArray.some(git.calls, call => call.args[0] === 'fetch')),
      );
      const second = yield* write(writer, worktrees, 'docs', 'second');
      expect(structured(second)).toMatchObject({pushState: 'pending', share: 'docs'});
      yield* Deferred.succeed(network, undefined);
      yield* until(
        'the second write in Git',
        Effect.map(stateOf(writer, String(structured(second).operationId)), state => state === 'pushed'),
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a commit whose journal append fails still pushes, counts in health, and says it is committed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const network = yield* Deferred.make<void>();
      const git = makeScriptedShareGit(() => Effect.as(Deferred.await(network), gitResult()));
      const {writer, worktrees} = yield* startWriter(git.runner);
      // A directory in place of the journal file makes every append fail.
      yield* fs.remove(writer.journal.file, {force: true});
      yield* fs.makeDirectory(writer.journal.file);
      const result = yield* write(writer, worktrees, 'docs', 'cache');
      expect(result).toMatchObject({isError: true, structuredContent: {failureCode: 'journal-unavailable'}});
      expect(JSON.stringify(result.content)).toContain('committed');
      expect((yield* writer.shareStatuses)[0]).toMatchObject({
        oldestUnpushedAgeSeconds: 0,
        share: 'docs',
        unpushedCommits: 1,
      });
      yield* Deferred.succeed(network, undefined);
      yield* until(
        'the push of the unjournaled commit',
        Effect.map(writer.shareStatuses, statuses => statuses[0]?.unpushedCommits === 0),
      );
      expect(git.pushes(worktrees.docs)).toBe(1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a refresh fetch waits for a push in flight of the same share, and writes do not', () =>
    Effect.gen(function* () {
      const network = yield* Deferred.make<void>();
      const git = makeScriptedShareGit(() => Effect.as(Deferred.await(network), gitResult()));
      const {writer, worktrees} = yield* startWriter(git.runner);
      const fetches = () =>
        EffectArray.filter(git.calls, call => call.args[0] === 'fetch' && call.worktree === worktrees.docs).length;
      yield* write(writer, worktrees, 'docs', 'cache');
      yield* until(
        'the push in flight',
        Effect.sync(() => git.pushes(worktrees.docs) === 1),
      );
      expect(yield* writer.requestRefresh('docs')).toBe(true);
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      for (let attempt = 0; attempt < 20; attempt += 1) yield* TestClock.withLive(Effect.sleep('2 millis'));
      // Both update the remote-tracking ref, so the fetch waits; a write takes only the share lock and goes on.
      expect(fetches()).toBe(0);
      expect(structured(yield* write(writer, worktrees, 'docs', 'runbook')).persistence).toBe('shared-git-committed');
      yield* Deferred.succeed(network, undefined);
      yield* until(
        'the refresh fetch',
        Effect.sync(() => fetches() === 1),
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the journal keeps only the latest record of a URI once its writes are pushed', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => ok);
      const {home, writer, worktrees} = yield* startWriter(git.runner);
      for (let index = 0; index < 5; index += 1) yield* write(writer, worktrees, 'docs', 'cache');
      yield* until(
        'the last write in Git',
        Effect.map(stateOf(writer, writer.journal.operationId(5)), state => state === 'pushed'),
      );
      expect(writer.journal.retainedRecords()).toBe(1);
      expect(writer.journal.unpushedWrites('docs')).toEqual([]);
      expect(yield* stateOf(writer, writer.journal.operationId(1))).toBe('settled');
      expect(yield* stateOf(writer, writer.journal.operationId(6))).toBeUndefined();
      const reloaded = yield* makeTeamMemoryWriteJournal(home);
      expect(reloaded.retainedRecords()).toBe(1);
      expect(reloaded.lastSequence()).toBe(5);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a backlog that Git cannot list never marks journaled writes pushed', () =>
    Effect.gen(function* () {
      const {home, worktrees} = yield* makeHome();
      const before = yield* makeTeamMemoryWriteJournal(home);
      for (const share of SHARES)
        yield* before.append({
          committed: true,
          digest: 'digest',
          kind: 'durable',
          path: 'durable/projects/demo/cache.md',
          share,
          uri: `${rootOf(share)}/durable/projects/demo/cache.md`,
        });
      // docs: the remote branch is missing, so the local commits that no remote ref reaches are unpushed. mobile:
      // the ref exists, but the backlog query prints no count, so one push of HEAD must settle it.
      const git = makeScriptedShareGit(
        () => never,
        call => {
          if (call.args[0] === 'rev-parse' && call.args[1] === '--verify')
            return EffectString.endsWith('docs')(call.worktree) ? fails('') : undefined;
          if (call.args[0] !== 'rev-list') return undefined;
          if (EffectArray.contains(call.args, '--remotes')) return Effect.succeed(gitResult('2\n'));
          if (EffectString.endsWith('docs')(call.worktree)) return fails('fatal: bad revision');
          return Effect.succeed(gitResult(''));
        },
      );
      const writer = yield* makeTeamMemoryWriter({
        batchWindowMilliseconds: 0,
        git: git.runner,
        metrics: makeTeamMemoryMetrics(),
        runtime: runtimeFor(home),
        shares: EffectArray.map(SHARES, id => ({id, worktree: worktrees[id]})),
      });
      expect(EffectArray.map(yield* writer.shareStatuses, status => status.unpushedCommits)).toEqual([2, 1]);
      expect(yield* stateOf(writer, writer.journal.operationId(1))).toBe('pending');
      expect(yield* stateOf(writer, writer.journal.operationId(2))).toBe('pending');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a volume recovery restore makes the store sync marker durable before its commit, so the next start makes the store follow after a stop',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* ResourceStore;
        const {home, worktrees} = yield* makeHome();
        const relativePath = 'durable/projects/demo/restored.md';
        const content = 'MEMORY\ntopic: restored\n';
        const uri = `${rootOf('docs')}/${relativePath}`;
        const location = {account: 'local', home, user: USER};
        const marker = path.join(home, ...TEAM_MEMORY_STORE_SYNC_PATH, 'docs.json');
        // After the commit, the process stops before the store follows: Git can no longer read HEAD.
        const state = {committed: false, stopped: false};
        const scripted = makeScriptedShareGit(
          () => ok,
          call => {
            const [command] = call.args;
            if (command === 'show')
              return Effect.succeed(
                state.committed
                  ? gitResult(content)
                  : gitResult('', 128, `fatal: path '${relativePath}' does not exist in 'HEAD'\n`),
              );
            if (command === 'diff' && call.args.includes('--name-only'))
              return Effect.succeed(gitResult(state.committed ? `${relativePath}\0` : ''));
            if (command === 'rev-parse' && call.args[1] === 'HEAD' && state.stopped)
              return fails('fatal: the process stopped');
            return undefined;
          },
        );
        const markerAtCommit: boolean[] = [];
        const git: ShareGitRunner = {
          ...scripted.runner,
          commit: (worktree, file, message) =>
            Effect.gen(function* () {
              markerAtCommit.push(yield* Effect.orDie(fs.exists(marker)));
              const output = yield* scripted.runner.commit(worktree, file, message);
              state.committed = true;
              state.stopped = true;
              return output;
            }),
        };
        const makeWriter = makeTeamMemoryWriter({
          batchWindowMilliseconds: 0,
          git,
          metrics: makeTeamMemoryMetrics(),
          runtime: runtimeFor(home),
          shares: [{id: 'docs', worktree: worktrees.docs}],
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* makeWriter;
            expect(yield* writer.restoreDurable('docs', relativePath, [content])).toBe('committed');
          }),
        );
        expect(markerAtCommit).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(true);
        expect(yield* Effect.exit(store.read(location, uri))).toMatchObject({_tag: 'Failure'});

        // The next start completes the marker before the share accepts writes: the store follows the restored commit.
        state.stopped = false;
        const restart = scripted.calls.length;
        yield* makeWriter;
        expect(
          EffectArray.some(
            scripted.calls.slice(restart),
            call =>
              call.args[0] === 'diff' &&
              call.args.includes(scriptedSha(0)) &&
              call.args.includes(scriptedSha(1)) &&
              call.args.includes('durable/projects'),
          ),
        ).toBe(true);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
