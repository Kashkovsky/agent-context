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
  }).pipe(Effect.orDie);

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
 * Lets forked pipeline fibers run without moving the test clock. The journal and the fsync do real file I/O, so
 * this waits a little live time.
 */
const settle = TestClock.withLive(Effect.sleep('150 millis'));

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
      yield* settle;
      expect(git.commits).toHaveLength(1);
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
      yield* settle;
      expect(git.pushes(worktrees.docs)).toBe(1);
      const burst = yield* Effect.forkChild(
        Effect.forEach(EffectArray.range(1, 20), index => write(writer, worktrees, 'docs', `burst-${index}`), {
          concurrency: 'unbounded',
        }),
      );
      const started = yield* Clock.currentTimeMillis;
      const mobile = yield* write(writer, worktrees, 'mobile', 'sync');
      expect(yield* Clock.currentTimeMillis).toBe(started);
      expect(structured(mobile)).toMatchObject({pushState: 'pending', share: 'mobile'});
      yield* settle;
      expect(git.pushes(worktrees.mobile)).toBe(1);
      expect(yield* writer.writeStatus(String(structured(mobile).operationId))).toMatchObject({
        structuredContent: {state: 'pushed'},
      });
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
      yield* settle;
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
      yield* settle;
      expect(yield* status(operationId)).toBe('pending');
      expect((yield* writer.shareStatuses)[0]).toMatchObject({share: 'docs', state: 'degraded'});
      expect(structured(yield* write(writer, worktrees, 'docs', 'during-outage'))).toMatchObject({
        shareHealth: 'degraded',
      });
      yield* TestClock.adjust(2000);
      yield* settle;
      yield* TestClock.adjust(4000);
      yield* settle;
      expect(yield* status(operationId)).toBe('pending');
      yield* TestClock.adjust(8000);
      yield* settle;
      expect(attempts).toEqual([0, 2000, 6000, 14_000]);
      expect(yield* status(operationId)).toBe('pushed');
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
      yield* write(writer, worktrees, 'docs', 'first');
      yield* settle;
      expect(git.pushes()).toBe(2);
      yield* write(writer, worktrees, 'docs', 'second');
      yield* settle;
      expect(git.pushes()).toBe(4);
      yield* TestClock.adjust(2000);
      yield* settle;
      expect(git.pushes()).toBe(5);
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
      yield* settle;
      const commands = EffectArray.map(git.calls, call => call.args[0]);
      expect(EffectArray.filter(commands, command => command !== 'rev-parse')).toEqual([
        'log',
        'log',
        'push',
        'fetch',
        'merge-base',
        'rebase',
        'rev-list',
        'push',
      ]);
      expect(yield* writer.writeStatus(String(structured(receipt).operationId))).toMatchObject({
        structuredContent: {state: 'pushed'},
      });
      expect((yield* writer.shareStatuses)[0]).toMatchObject({state: 'healthy'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a permanent error makes the share stuck at once and stops retries', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => fails('remote: Repository not found.'));
      const {writer, worktrees} = yield* startWriter(git.runner);
      const receipt = yield* write(writer, worktrees, 'docs', 'cache');
      yield* settle;
      expect((yield* writer.shareStatuses)[0]).toMatchObject({reason: 'permanent-error', state: 'stuck'});
      yield* TestClock.adjust(60 * 60 * 1000);
      yield* settle;
      expect(git.pushes()).toBe(1);
      expect(yield* writer.writeStatus(String(structured(receipt).operationId))).toMatchObject({
        structuredContent: {state: 'stuck'},
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
