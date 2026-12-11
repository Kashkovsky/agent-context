import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Clock,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Predicate,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import type {SharedMemoryServerMode} from '@threadnote/threadnote/effect/share/lock';
import {registerMemoryWriteStatusTool} from '@threadnote/threadnote/mcp/server/store';
import {makeTeamMemoryMetrics, type TeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {makeTeamMemoryWriteJournal} from '@threadnote/threadnote/team_memory_server/write_journal';
import {
  classifyPushFailure,
  makeTeamMemoryWriter,
  type ShareGitRunner,
} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {gitResult, makeScriptedShareGit} from '../helpers/team-memory-server.js';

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
) {
  const {home, worktrees} = yield* makeHome();
  const writer = yield* makeTeamMemoryWriter({
    batchWindowMilliseconds: 0,
    git,
    metrics,
    runtime: runtimeFor(home),
    shares: EffectArray.map(SHARES, id => ({id, worktree: worktrees[id]})),
  });
  return {home, metrics, worktrees, writer};
});

/** The durable write that `writeCursorCloudSharedMemory` runs, reduced to its server-mode steps. */
const fakeSharedWrite = (worktree: string, topic: string, root: string) => (mode: SharedMemoryServerMode) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const relativePath = `durable/projects/demo/${topic}.md`;
    return yield* mode.lock(
      Effect.gen(function* () {
        yield* fs.writeFileString(`${worktree}/${relativePath}`, `MEMORY\ntopic: ${topic}\n`);
        const lines = yield* mode.commit(worktree, relativePath, `cloud: store ${relativePath}`);
        return {
          content: [{type: 'text' as const, text: EffectArray.join(lines, '\n')}],
          structuredContent: {memoryUri: `${root}/${relativePath}`, persistence: 'shared-git-committed'},
        };
      }),
    );
    // Like the real write, a failure becomes an error result.
  }).pipe(
    Effect.catch(error =>
      Effect.succeed({content: [{type: 'text' as const, text: String(error)}], isError: true as const}),
    ),
  );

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

/** True while a share waits in a push backoff, from the public share status. */
const backingOff = (writer: Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>) =>
  Effect.map(writer.shareStatuses, statuses => EffectArray.some(statuses, status => status.retryAt !== undefined));

/** Waits until a share is in a push backoff and the condition holds, then lets its wait start on the test clock. */
const untilBackoff = (
  what: string,
  writer: Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>,
  condition: () => boolean,
) =>
  Effect.andThen(
    until(
      what,
      Effect.map(backingOff(writer), waiting => waiting && condition()),
    ),
    TestClock.withLive(Effect.sleep('5 millis')),
  );

const stateOf = (writer: Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>, operationId: string) =>
  Effect.map(writer.writeStatus(operationId), result => (result === undefined ? undefined : structured(result).state));

describe('team memory write pipeline', () => {
  effectIt.effect('a receipt waits for the fsync of the memory file and names a pending push', () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem;
      const gate = yield* Deferred.make<void>();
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
          EffectString.endsWith('.md')(file) && options?.flag === 'r+'
            ? Effect.succeed(fakeFile(file))
            : real.open(file, options),
      });
      const git = makeScriptedShareGit(() => never);
      const {writer, worktrees} = yield* Effect.provideService(
        startWriter(git.runner),
        FileSystem.FileSystem,
        scripted,
      );
      const receipt = yield* Effect.forkChild(write(writer, worktrees, 'docs', 'cache'));
      yield* until(
        'the commit',
        Effect.sync(() => git.commits.length === 1),
      );
      expect(receipt.pollUnsafe()).toBeUndefined();
      expect(events).toEqual([]);
      yield* Deferred.succeed(gate, undefined);
      const result = yield* Fiber.join(receipt);
      expect(events).toEqual([`fsync ${worktrees.docs}/durable/projects/demo/cache.md`]);
      expect(structured(result)).toMatchObject({
        operationId: 'tm-1',
        pushState: 'pending',
        sequence: 1,
        share: 'docs',
        shareHealth: 'healthy',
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
      const {writer, worktrees, home, metrics} = yield* startWriter(git.runner);
      const status = statusTool(writer, home);
      const receipt = yield* write(writer, worktrees, 'docs', 'cache');
      const operationId = String(structured(receipt).operationId);
      const backoffAfter = (count: number) =>
        untilBackoff(`backoff after push ${count}`, writer, () => attempts.length === count);
      yield* backoffAfter(1);
      expect(yield* status(operationId)).toBe('pending');
      expect((yield* writer.shareStatuses)[0]).toMatchObject({share: 'docs', state: 'degraded'});
      expect(structured(yield* write(writer, worktrees, 'docs', 'during-outage'))).toMatchObject({
        shareHealth: 'degraded',
      });
      yield* TestClock.adjust(2000);
      yield* backoffAfter(2);
      yield* TestClock.adjust(4000);
      yield* backoffAfter(3);
      expect(yield* status(operationId)).toBe('pending');
      yield* TestClock.adjust(8000);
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
      const {writer, worktrees, metrics} = yield* startWriter(git.runner);
      const first = yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'the first write in Git',
        Effect.map(stateOf(writer, String(structured(first).operationId)), state => state === 'pushed'),
      );
      expect(git.pushes()).toBe(2);
      yield* write(writer, worktrees, 'docs', 'second');
      yield* untilBackoff('the backoff after two 401 answers', writer, () => git.pushes() === 4);
      yield* TestClock.adjust(2000);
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
        'log',
        'status',
        'log',
        'status',
        'push',
        'fetch',
        'merge-base',
        'rebase',
        'rev-list',
        'push',
      ]);
      expect((yield* writer.shareStatuses)[0]).toMatchObject({lastPushResult: 'ok', state: 'healthy'});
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
      expect(yield* backingOff(writer)).toBe(false);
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

  effectIt.effect('the journal keeps only the latest record of a URI once its writes are pushed', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => ok);
      const {home, writer, worktrees} = yield* startWriter(git.runner);
      for (let index = 0; index < 5; index += 1) yield* write(writer, worktrees, 'docs', 'cache');
      yield* until(
        'the last write in Git',
        Effect.map(stateOf(writer, 'tm-5'), state => state === 'pushed'),
      );
      expect(writer.journal.retainedRecords()).toBe(1);
      expect(writer.journal.unpushedWrites('docs')).toEqual([]);
      expect(yield* stateOf(writer, 'tm-1')).toBe('settled');
      expect(yield* stateOf(writer, 'tm-6')).toBeUndefined();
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
      // docs: the remote branch is missing, so both local commits are unpushed. mobile: the ref exists, but the
      // backlog query fails, so one push of HEAD must settle it.
      const git = makeScriptedShareGit(
        () => never,
        call => {
          if (call.args[0] === 'log' && call.args[2] === 'HEAD') return Effect.succeed(gitResult('2\n1\n'));
          if (call.args[0] === 'log') return fails('fatal: bad revision');
          if (call.args[0] === 'rev-parse' && call.args[1] === '--verify')
            return EffectString.endsWith('docs')(call.worktree) ? fails('') : ok;
          return undefined;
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
      expect(yield* stateOf(writer, 'tm-1')).toBe('pending');
      expect(yield* stateOf(writer, 'tm-2')).toBe('pending');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
