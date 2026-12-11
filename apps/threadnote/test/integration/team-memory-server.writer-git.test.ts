import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Path,
  Predicate,
  Schema,
  String as EffectString,
} from 'effect';
import {describe, expect} from 'vitest';
import {memoryRecordCallerContentHash} from '@threadnote/memory/content-hash';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {CommandExecutor, isGitExecutable} from '@threadnote/platform/command';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {EffectMcpServerRegistry, type McpRequestContext} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {listShareConflicts} from '@threadnote/threadnote/share/conflicts';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  teamMemoryRequestIdentity,
  teamMemoryScope,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics, type TeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  makeTeamMemoryRecallGate,
  teamMemoryToolHandlerWrapper,
} from '@threadnote/threadnote/team_memory_server/recall_gate';
import type {ShareHealthLimits} from '@threadnote/threadnote/team_memory_server/share_health';
import {
  makeDefaultShareGitRunner,
  makeTeamMemoryWriter,
  type ShareGitRunner,
  type TeamMemoryWriter,
} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {runCommand} from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeTeamMemoryFixture} from '../helpers/team-memory-server.js';

const USER = 'writer-git-user';
const SHARE = 'docs';

const git = (cwd: string, ...args: readonly string[]) =>
  Effect.map(runCommand('git', ['-C', cwd, ...args]), result => EffectString.trim(result.stdout));

const identity = (cwd: string) =>
  Effect.andThen(git(cwd, 'config', 'user.email', 'writer@example.test'), git(cwd, 'config', 'user.name', 'Writer'));

/** A data home whose `docs` share is a clone of a local bare remote, and a ready lexical index. */
const makeWriterHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-writer-git-'});
  const bare = path.join(root, 'remote', 'docs.git');
  yield* fs.makeDirectory(bare, {recursive: true});
  yield* git(bare, 'init', '--bare', '-b', 'main');
  const seed = path.join(root, 'seed');
  yield* runCommand('git', ['clone', bare, seed]);
  yield* identity(seed);
  yield* fs.writeFileString(path.join(seed, 'README.md'), 'Team docs share.\n');
  yield* git(seed, 'add', 'README.md');
  yield* git(seed, 'commit', '-m', 'seed');
  yield* git(seed, 'push', 'origin', 'HEAD:main');
  const home = path.join(root, 'home');
  const worktree = path.join(home, 'shared', SHARE);
  yield* fs.makeDirectory(path.dirname(worktree), {recursive: true});
  yield* runCommand('git', ['clone', bare, worktree]);
  yield* identity(worktree);
  yield* fs.makeDirectory(path.join(home, 'data', 'local', 'user', USER, 'memories', 'shared', SHARE), {
    recursive: true,
  });
  yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
  yield* fs.writeFileString(
    path.join(home, 'share', 'teams.json'),
    JSON.stringify({
      teams: {
        [SHARE]: {
          access: 'read-write',
          addedAt: '2026-12-01T00:00:00.000Z',
          gitdir: path.join(worktree, '.git'),
          name: SHARE,
          remote: bare,
          worktree,
        },
      },
      version: 1,
    }),
  );
  const runtime = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: USER,
  };
  yield* loadRecallIndexData(runtime, {includeInactive: false, validateNow: true});
  return {bare, home, root, runtime, worktree};
});

type WriterHome = Effect.Success<ReturnType<typeof makeWriterHome>>;

class WriterStopped extends Schema.TaggedError<WriterStopped, {readonly brand: unique symbol}>()('WriterStopped', {
  message: Schema.String,
}) {}

/**
 * Counts the pushes that the pipeline runs; `failCommits` makes the next commits fail, as a crash would. While
 * `failChangedFiles` is set, Git cannot list changed files; once `pushes` reaches `holdChangedFiles.afterPushes`,
 * listing them waits for its Deferred.
 */
const countingGit = Effect.gen(function* () {
  const base = yield* makeDefaultShareGitRunner();
  const counter: {
    failCommits: number;
    failChangedFiles: boolean;
    holdChangedFiles: {readonly afterPushes: number; readonly release: Deferred.Deferred<void>} | undefined;
    pushes: number;
  } = {failChangedFiles: false, failCommits: 0, holdChangedFiles: undefined, pushes: 0};
  const runner: ShareGitRunner = {
    commit: (worktree, relativePath, message) =>
      Effect.suspend((): Effect.Effect<readonly string[], unknown> => {
        if (counter.failCommits === 0) return base.commit(worktree, relativePath, message);
        counter.failCommits -= 1;
        return Effect.fail(WriterStopped.make({message: 'The writer stopped before the commit.'}));
      }),
    run: (worktree, args, input) =>
      Effect.suspend(() => {
        if (args[0] === 'push') counter.pushes += 1;
        const listsChanges = args[0] === 'diff' && args.includes('--name-only');
        if (listsChanges && counter.failChangedFiles)
          return Effect.succeed({exitCode: 128, stderr: 'fatal: simulated failure', stdout: ''});
        const hold = counter.holdChangedFiles;
        if (listsChanges && hold !== undefined && counter.pushes >= hold.afterPushes)
          return Effect.andThen(Deferred.await(hold.release), base.run(worktree, args, input));
        return base.run(worktree, args, input);
      }),
    ...(base.runBytes === undefined ? {} : {runBytes: base.runBytes}),
  };
  return {counter, runner};
});

/** The team memory tools over the writer, invoked in process through the server tool wrapper. */
const makeTools = Effect.fnUntraced(function* (
  fixture: WriterHome,
  writer: TeamMemoryWriter,
  metrics: TeamMemoryMetrics,
) {
  const registry = new EffectMcpServerRegistry(
    teamMemoryToolHandlerWrapper({
      deadlineSeconds: 50,
      metrics,
      recallGate: yield* makeTeamMemoryRecallGate({concurrency: 4, queue: 4}),
      stuckShares: writer.stuckShareNotices,
    }),
  );
  const config = {bearerTokenFile: 'token', limits: DEFAULT_TEAM_MEMORY_LIMITS, shares: [{id: SHARE}]};
  registerTeamMemoryTools(registry, fixture.runtime, {
    label: 'Team memory',
    resolve: () => Effect.succeed(teamMemoryScope(config, USER)),
    writer,
  });
  return (name: string, args: Record<string, unknown>, requestContext?: McpRequestContext) =>
    registry.invokeTool(name, args, requestContext);
});

const startWriter = Effect.fnUntraced(function* (
  fixture: WriterHome,
  options: {
    readonly batchWindowMilliseconds?: number;
    readonly healthLimits?: ShareHealthLimits;
    readonly metrics?: TeamMemoryMetrics;
    readonly refreshDebounceMilliseconds?: number;
  } = {},
) {
  const metrics = options.metrics ?? makeTeamMemoryMetrics();
  const {counter, runner} = yield* countingGit;
  const writer = yield* makeTeamMemoryWriter({
    batchWindowMilliseconds: options.batchWindowMilliseconds ?? 0,
    git: runner,
    ...(options.healthLimits === undefined ? {} : {healthLimits: options.healthLimits}),
    metrics,
    ...(options.refreshDebounceMilliseconds === undefined
      ? {}
      : {refreshDebounceMilliseconds: options.refreshDebounceMilliseconds}),
    runtime: fixture.runtime,
    shares: [{id: SHARE, worktree: fixture.worktree}],
  });
  return {counter, metrics, tool: yield* makeTools(fixture, writer, metrics), writer};
});

const structured = (result: {readonly structuredContent?: unknown}): Readonly<Record<string, unknown>> =>
  Predicate.isObject(result.structuredContent) ? result.structuredContent : {};

const remember = (topic: string, text: string, extra: Record<string, unknown> = {}) => ({
  kind: 'durable',
  project: 'demo',
  share: SHARE,
  text,
  topic,
  ...extra,
});

const remoteCommits = (bare: string) => Effect.map(git(bare, 'rev-list', '--count', 'main'), Number);
const worktreeCommits = (worktree: string) => Effect.map(git(worktree, 'rev-list', '--count', 'HEAD'), Number);

/** Polls with live time until the check passes, at most 20 seconds. */
const eventually = <A, E, R>(check: Effect.Effect<A, E, R>, done: (value: A) => boolean, what: string) =>
  Effect.gen(function* () {
    let last: A | undefined;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      last = yield* check;
      if (done(last)) return last;
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}: ${JSON.stringify(last)}`));
  });

const scrape = (metrics: TeamMemoryMetrics) => metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});

/** A laptop clone replaces text in the cache memory and pushes it first. */
const pushLaptopEdit = Effect.fnUntraced(function* (fixture: WriterHome, from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  const laptop = `${fixture.root}/laptop-${EffectString.slice(0, 12)(EffectString.replaceAll(' ', '-')(to))}`;
  yield* runCommand('git', ['clone', fixture.bare, laptop]);
  yield* identity(laptop);
  const file = `${laptop}/durable/projects/demo/cache.md`;
  yield* fs.writeFileString(file, EffectString.replace(from, to)(yield* fs.readFileString(file)));
  yield* git(laptop, 'commit', '-am', 'laptop update');
  yield* git(laptop, 'push', 'origin', 'HEAD:main');
});

/** The store sync marker of the share; the share refuses writes while it exists. */
const storeSyncMarkerOf = (fixture: WriterHome) => `${fixture.home}/threadnote/team-memory/store-sync/${SHARE}.json`;

/** Waits until the store followed Git and the share accepts writes again. */
const storeSynced = (fixture: WriterHome) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    eventually(fs.exists(storeSyncMarkerOf(fixture)), exists => !exists, 'the cleared store sync marker'),
  );

/** The native store copy of the cache memory. */
const storeFileOf = (fixture: WriterHome) =>
  `${fixture.home}/data/local/user/${USER}/memories/shared/${SHARE}/durable/projects/demo/cache.md`;

describe('team memory writer over a local bare Git remote', () => {
  effectIt.live(
    'returns receipts before one batched push, retries without new commits, journals handoffs, and reads without Git',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        const {counter, metrics, tool, writer} = yield* startWriter(fixture, {batchWindowMilliseconds: 1500});
        const remoteBefore = yield* remoteCommits(fixture.bare);

        // P3-A1: the receipt returns after the local commit, while the remote has no new commit.
        const first = yield* tool('remember_context', remember('cache', 'The cache evicts entries after ten minutes.'));
        expect(structured(first)).toMatchObject({
          operationId: writer.journal.operationId(1),
          persistence: 'shared-git-committed',
          pushState: 'pending',
          sequence: 1,
          share: SHARE,
          shareHealth: 'healthy',
        });
        expect(yield* remoteCommits(fixture.bare)).toBe(remoteBefore);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the batched push');
        // The remote has the commit before the push returns and the journal marks it.
        expect(
          yield* eventually(
            tool('memory_write_status', {operationId: writer.journal.operationId(1)}),
            result => structured(result).state === 'pushed',
            'the pushed mark',
          ),
        ).toMatchObject({structuredContent: {retrySafe: false}});
        expect(counter.pushes).toBe(1);

        // P3-A3: a same-content retry makes no commit and returns the original sequence.
        const commits = yield* worktreeCommits(fixture.worktree);
        const retry = yield* tool('remember_context', remember('cache', 'The cache evicts entries after ten minutes.'));
        expect(structured(retry)).toMatchObject({sequence: 1, unchanged: true});
        const created = yield* tool(
          'remember_context',
          remember('runbook', 'Page the on-call engineer first.', {expectedContentHash: 'absent'}),
        );
        expect(structured(created)).toMatchObject({sequence: 2});
        const createRetry = yield* tool(
          'remember_context',
          remember('runbook', 'Page the on-call engineer first.', {expectedContentHash: 'absent'}),
        );
        expect(structured(createRetry)).toMatchObject({sequence: 2, unchanged: true});
        expect(yield* worktreeCommits(fixture.worktree)).toBe(commits + 1);

        // An older client updates without a hash; a stale hash is rejected with the sequence that changed the file.
        const updated = yield* tool(
          'remember_context',
          remember('cache', 'The cache evicts entries after five minutes.'),
        );
        expect(structured(updated)).toMatchObject({sequence: 3});
        const h2 = String(structured(updated).contentHash);
        const agentA = yield* tool(
          'remember_context',
          remember('cache', 'The cache evicts entries after two minutes.', {
            expectedContentHash: h2,
            keywords: ['ttl'],
          }),
        );
        expect(structured(agentA)).toMatchObject({sequence: 4});
        const agentB = yield* tool(
          'remember_context',
          remember('cache', 'The cache never evicts entries.', {expectedContentHash: h2}),
        );
        expect(agentB).toMatchObject({
          isError: true,
          structuredContent: {contentHash: structured(agentA).contentHash, failureCode: 'memory-conflict', sequence: 4},
        });
        // A retry with the original hash and the same keyword arguments is unchanged, not a memory-conflict.
        const agentARetry = yield* tool(
          'remember_context',
          remember('cache', 'The cache evicts entries after two minutes.', {
            expectedContentHash: h2,
            keywords: ['ttl'],
          }),
        );
        expect(structured(agentARetry)).toMatchObject({sequence: 4, unchanged: true});
        expect(yield* worktreeCommits(fixture.worktree)).toBe(commits + 3);
        const scraped = yield* scrape(metrics);
        expect(scraped).toContain('threadnote_memory_update_without_hash_total 1');
        expect(scraped).toContain('threadnote_memory_conflict_total 1');

        // P3-A9: a handoff gets a sequence, stays on the volume, and never reaches the remote.
        const handoffText = 'Handoff marker: verify the eviction change.';
        const handoff = yield* tool('remember_context', {
          kind: 'handoff',
          project: 'demo',
          text: handoffText,
          topic: 'writer-branch',
        });
        expect(structured(handoff)).toMatchObject({pushState: 'local', sequence: 5});
        // A handoff retry names the stored handoff, so it is an in-place rewrite of the same content.
        const handoffRetry = yield* tool('remember_context', {
          kind: 'handoff',
          project: 'demo',
          replaceUri: structured(handoff).memoryUri,
          text: handoffText,
          topic: 'writer-branch',
        });
        expect(structured(handoffRetry)).toMatchObject({pushState: 'local', sequence: 5});
        const journal = yield* fs.readFileString(`${fixture.home}/threadnote/team-memory/write-journal.jsonl`);
        expect(journal).toContain('"kind":"handoff","uri":"');
        const handoffFiles = yield* runCommand('grep', ['-rl', 'Handoff marker', `${fixture.home}/data`]);
        expect(EffectString.trim(handoffFiles.stdout).length).toBeGreaterThan(0);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 4, 'the remaining pushes');
        const remoteLog = yield* git(fixture.bare, 'log', '--all', '-p');
        expect(remoteLog).not.toContain('Handoff marker');

        // P3-A10: server reads make no Git call and add no synchronization warning.
        const executor = yield* CommandExecutor;
        let gitCalls = 0;
        const counting = CommandExecutor.of({
          ...executor,
          execute: (executable, args, options) => {
            if (isGitExecutable(executable)) gitCalls += 1;
            return executor.execute(executable, args, options);
          },
        });
        const reads = yield* Effect.gen(function* () {
          const recall = yield* eventually(
            tool('recall_context', {project: 'demo', query: 'cache eviction', responseFormat: 'dual'}),
            result => EffectString.includes('durable/projects/demo/cache.md')(JSON.stringify(result)),
            'recall of the cache memory',
          );
          const uri = String(structured(first).memoryUri);
          const read = yield* tool('read_context', {uri});
          const list = yield* tool('list_context', {team: SHARE});
          return [recall, read, list];
        }).pipe(Effect.provideService(CommandExecutor, counting));
        expect(gitCalls).toBe(0);
        for (const result of reads) {
          expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
          expect(JSON.stringify(result)).not.toMatch(/synchroni[sz]ation|deferred/iu);
        }
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a share stuck by age refuses writes, reports stuck write status and health, and adds a recall notice',
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeWriterHome();
        const {tool, writer} = yield* startWriter(fixture, {
          healthLimits: {stuckAgeMilliseconds: 1000, stuckPendingCommits: 500},
        });
        yield* git(fixture.worktree, 'remote', 'set-url', 'origin', 'http://127.0.0.1:9/docs.git');
        const receipt = yield* tool(
          'remember_context',
          remember('cache', 'The cache evicts entries after ten minutes.'),
        );
        expect(structured(receipt)).toMatchObject({pushState: 'pending', sequence: 1});
        yield* eventually(
          writer.shareStatuses,
          statuses => statuses[0]?.state === 'stuck',
          'the share to become stuck by age',
        );
        expect(yield* tool('memory_write_status', {operationId: writer.journal.operationId(1)})).toMatchObject({
          structuredContent: {state: 'stuck'},
        });
        expect(yield* tool('remember_context', remember('other', 'Another note.'))).toMatchObject({
          isError: true,
          structuredContent: {failureCode: 'share-stuck'},
        });
        const recall = yield* eventually(
          tool('recall_context', {project: 'demo', query: 'cache eviction', responseFormat: 'dual'}),
          result => EffectString.includes('durable/projects/demo/cache.md')(JSON.stringify(result)),
          'recall of the cache memory',
        );
        expect(structured(recall).shareNotices).toEqual([{share: SHARE, shareHealth: 'stuck'}]);
        const http = yield* makeTeamMemoryFixture({shares: [SHARE], writer});
        const health = yield* http.request({path: '/healthz/shares'});
        expect(health.status).toBe(200);
        expect(JSON.parse(health.body)).toMatchObject({
          shares: [{reason: 'unpushed-age', share: SHARE, state: 'stuck'}],
        });
        expect((yield* http.request({path: '/healthz/shares', token: null})).status).toBe(401);
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a rebase conflict keeps both versions, marks the operation conflict, and later commits still push',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        // A long batch window: each push starts only when the operator retry ends the window.
        const {tool, writer} = yield* startWriter(fixture, {batchWindowMilliseconds: 600_000});
        const remoteBefore = yield* remoteCommits(fixture.bare);
        const first = yield* tool('remember_context', remember('cache', 'The cache evicts entries after ten minutes.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the first push');

        // The writer commits an update; a laptop clone pushes another update of the same file first.
        const update = yield* tool('remember_context', remember('cache', 'The cache evicts entries after one minute.'));
        const operationId = String(structured(update).operationId);
        const laptop = `${fixture.root}/laptop`;
        yield* runCommand('git', ['clone', fixture.bare, laptop]);
        yield* identity(laptop);
        const file = `${laptop}/durable/projects/demo/cache.md`;
        const laptopVersion = EffectString.replace(
          'The cache evicts entries after ten minutes.',
          'The laptop says the cache evicts entries after an hour.',
        )(yield* fs.readFileString(file));
        yield* fs.writeFileString(file, laptopVersion);
        yield* git(laptop, 'commit', '-am', 'laptop update');
        yield* git(laptop, 'push', 'origin', 'HEAD:main');
        yield* writer.retryShare(SHARE);

        yield* eventually(
          tool('memory_write_status', {operationId}),
          result => structured(result).state === 'conflict',
          'the conflict state',
        );
        // Server conflicts are server records: the laptop pending-conflict file stays untouched.
        expect(yield* listShareConflicts(fixture.runtime, {team: SHARE})).toEqual([]);
        // The store follows Git after the conflict record; the local version stays recoverable through the admin.
        yield* eventually(
          tool('read_context', {uri: String(structured(first).memoryUri)}),
          read =>
            EffectString.includes('The laptop says the cache evicts entries after an hour.')(JSON.stringify(read)),
          'the Git version in the store',
        );
        yield* storeSynced(fixture);
        const listed = yield* writer.shareConflicts(SHARE);
        expect(listed).toMatchObject({conflicts: [{relativePath: 'durable/projects/demo/cache.md'}], total: 1});
        expect(yield* writer.shareConflict(SHARE, String(listed?.conflicts[0]?.id))).toMatchObject({
          localContent: expect.stringContaining('The cache evicts entries after one minute.'),
          relativePath: 'durable/projects/demo/cache.md',
          sequences: [Number(structured(update).sequence)],
          sharedContent: expect.stringContaining('The laptop says the cache evicts entries after an hour.'),
        });

        const next = yield* tool('remember_context', remember('runbook', 'Page the on-call engineer first.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(
          tool('memory_write_status', {operationId: String(structured(next).operationId)}),
          result => structured(result).state === 'pushed',
          'the next push',
        );
        expect(yield* git(fixture.bare, 'show', 'main:durable/projects/demo/cache.md')).toContain(
          'The laptop says the cache evicts entries after an hour.',
        );
        expect(yield* git(fixture.bare, 'show', 'main:durable/projects/demo/runbook.md')).toContain(
          'Page the on-call engineer first.',
        );

        // The operator resolves the conflict: it leaves the open listing and the journal conflict set.
        const conflictId = String(listed?.conflicts[0]?.id);
        expect(yield* writer.resolveShareConflict(SHARE, conflictId)).toMatchObject({id: conflictId, share: SHARE});
        expect(yield* writer.shareConflicts(SHARE)).toMatchObject({conflicts: [], total: 0});
        // A retry of the resolve succeeds with a note.
        expect(yield* writer.resolveShareConflict(SHARE, conflictId)).toMatchObject({
          id: conflictId,
          note: expect.stringContaining('already resolved'),
        });
        expect(yield* writer.resolveShareConflict(SHARE, 'tc-000000000000000000000000')).toBeUndefined();
        expect(yield* tool('memory_write_status', {operationId})).toMatchObject({
          structuredContent: {state: 'settled'},
        });
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a write whose commit failed after the store write commits the stored content on a same-content retry',
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeWriterHome();
        const {counter, tool, writer} = yield* startWriter(fixture);
        const text = 'The cache evicts entries after ten minutes.';
        counter.failCommits = 1;
        expect(yield* tool('remember_context', remember('cache', text))).toMatchObject({
          isError: true,
          structuredContent: {failureCode: 'write-rejected'},
        });
        const commits = yield* worktreeCommits(fixture.worktree);
        const retry = yield* tool('remember_context', remember('cache', text));
        expect(structured(retry)).toMatchObject({sequence: 1, unchanged: true});
        expect(yield* worktreeCommits(fixture.worktree)).toBe(commits + 1);
        yield* eventually(
          tool('memory_write_status', {operationId: writer.journal.operationId(1)}),
          result => structured(result).state === 'pushed',
          'the recovered write in Git',
        );
        expect(yield* git(fixture.bare, 'show', 'main:durable/projects/demo/cache.md')).toContain(text);
        expect(structured(yield* tool('remember_context', remember('cache', text)))).toMatchObject({sequence: 1});
        expect(yield* worktreeCommits(fixture.worktree)).toBe(commits + 1);
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'after a restart on the same data home, the writer pushes the unpushed commits before the share is healthy',
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeWriterHome();
        const remoteBefore = yield* remoteCommits(fixture.bare);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const {tool} = yield* startWriter(fixture, {batchWindowMilliseconds: 600_000});
            for (const topic of ['one', 'two', 'three'])
              expect(structured(yield* tool('remember_context', remember(topic, `Note ${topic}.`)))).toMatchObject({
                pushState: 'pending',
              });
          }),
        );
        expect(yield* remoteCommits(fixture.bare)).toBe(remoteBefore);
        const {tool, writer} = yield* startWriter(fixture);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 3, 'the recovery push');
        yield* eventually(writer.shareStatuses, statuses => statuses[0]?.state === 'healthy', 'a healthy share');
        for (const operationId of EffectArray.map([1, 2, 3], sequence => writer.journal.operationId(sequence)))
          expect(yield* tool('memory_write_status', {operationId})).toMatchObject({
            structuredContent: {state: 'pushed'},
          });
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'when the store keeps a conflicted local version, a same-content retry gets memory-conflict and never commits it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        const {tool, writer} = yield* startWriter(fixture, {batchWindowMilliseconds: 600_000});
        const remoteBefore = yield* remoteCommits(fixture.bare);
        yield* tool('remember_context', remember('cache', 'The cache evicts entries after ten minutes.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the first push');
        const local = remember('cache', 'The cache evicts entries after one minute.');
        const operationId = String(structured(yield* tool('remember_context', local)).operationId);
        yield* pushLaptopEdit(fixture, 'after ten minutes', 'after an hour');
        yield* writer.retryShare(SHARE);
        yield* eventually(
          tool('memory_write_status', {operationId}),
          result => structured(result).state === 'conflict',
          'the conflict state',
        );
        yield* eventually(
          fs.readFileString(storeFileOf(fixture)),
          content => EffectString.includes('after an hour')(content),
          'the Git version in the store',
        );
        yield* storeSynced(fixture);
        // A store refresh that the canonical apply refused keeps the local version in the store.
        const listed = yield* writer.shareConflicts(SHARE);
        const conflict = yield* writer.shareConflict(SHARE, String(listed?.conflicts[0]?.id));
        yield* fs.writeFileString(storeFileOf(fixture), String(conflict?.localContent));
        const commits = yield* worktreeCommits(fixture.worktree);
        const retry = yield* tool('remember_context', local);
        expect(retry).toMatchObject({isError: true, structuredContent: {failureCode: 'memory-conflict'}});
        expect(yield* worktreeCommits(fixture.worktree)).toBe(commits);
        yield* eventually(
          fs.readFileString(storeFileOf(fixture)),
          content => EffectString.includes('after an hour')(content),
          'the Git version in the store',
        );
        yield* tool('remember_context', remember('runbook', 'Page the on-call engineer first.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 3, 'the next push');
        expect(yield* git(fixture.bare, 'show', 'main:durable/projects/demo/cache.md')).toContain('after an hour');
        expect(yield* tool('memory_write_status', {operationId})).toMatchObject({
          structuredContent: {state: 'conflict'},
        });
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a store sync marker survives a stop; the next start records the lost version and the store follows Git',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        const remoteBefore = yield* remoteCommits(fixture.bare);
        const marker = storeSyncMarkerOf(fixture);
        const operationId = yield* Effect.scoped(
          Effect.gen(function* () {
            const {counter, tool, writer} = yield* startWriter(fixture, {batchWindowMilliseconds: 600_000});
            yield* tool('remember_context', remember('cache', 'The cache evicts entries after ten minutes.'));
            yield* writer.retryShare(SHARE);
            yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the first push');
            const update = yield* tool(
              'remember_context',
              remember('cache', 'The cache evicts entries after one minute.'),
            );
            yield* pushLaptopEdit(fixture, 'after ten minutes', 'after an hour');
            // Neither the conflict capture nor the store follow can list the changed files.
            counter.failChangedFiles = true;
            yield* writer.retryShare(SHARE);
            // The conflict drops the local commit, so the rebase ends on the remote branch.
            const remoteHead = yield* git(fixture.bare, 'rev-parse', 'main');
            yield* eventually(git(fixture.worktree, 'rev-parse', 'HEAD'), head => head === remoteHead, 'the rebase');
            expect(yield* fs.exists(marker)).toBe(true);
            expect(
              yield* tool('remember_context', remember('runbook', 'Page the on-call engineer first.')),
            ).toMatchObject({isError: true, structuredContent: {failureCode: 'share-refreshing', retrySafe: true}});
            // The lost version is not recorded yet, so the write is not marked pushed.
            expect(
              yield* tool('memory_write_status', {operationId: String(structured(update).operationId)}),
            ).toMatchObject({structuredContent: {state: 'pending'}});
            return String(structured(update).operationId);
          }),
        );
        const {tool, writer} = yield* startWriter(fixture);
        expect(yield* fs.exists(marker)).toBe(false);
        expect(yield* tool('memory_write_status', {operationId})).toMatchObject({
          structuredContent: {state: 'conflict'},
        });
        expect((yield* writer.shareConflicts(SHARE))?.total).toBe(1);
        expect(yield* fs.readFileString(storeFileOf(fixture))).toContain('after an hour');
        const next = yield* tool('remember_context', remember('runbook', 'Page the on-call engineer first.'));
        // The share accepts the write; with no batch window its push may finish before the receipt.
        expect(['pending', 'pushed']).toContain(structured(next).pushState);
        yield* eventually(writer.shareStatuses, statuses => statuses[0]?.state === 'healthy', 'a healthy share');
        expect(yield* git(fixture.bare, 'show', 'main:durable/projects/demo/cache.md')).toContain('after an hour');
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'after a clean merge rebase, a retry while the store follows Git gets share-refreshing, and Git keeps the merge',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        // The retry queues a refresh too; it waits here, so only the push lane rebases and the push count holds.
        const {counter, tool, writer} = yield* startWriter(fixture, {
          batchWindowMilliseconds: 600_000,
          refreshDebounceMilliseconds: 600_000,
        });
        const remoteBefore = yield* remoteCommits(fixture.bare);
        const body = (last: string) => `Line one.\n\nLine two.\n\nLine three.\n\nLine four.\n\n${last}`;
        const first = yield* tool('remember_context', remember('cache', body('Line five.')));
        yield* writer.retryShare(SHARE);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the first push');
        const update = remember('cache', body('Line five from the server.'), {
          expectedContentHash: structured(first).contentHash,
        });
        const receipt = yield* tool('remember_context', update);
        // The laptop changes another part of the file, so the rebase merges both changes.
        yield* pushLaptopEdit(fixture, 'Line two.', 'Line two from the laptop.');
        const release = yield* Deferred.make<void>();
        counter.holdChangedFiles = {afterPushes: 3, release};
        yield* writer.retryShare(SHARE);
        // The merge is pushed before the store follows Git.
        yield* eventually(
          git(fixture.bare, 'show', 'main:durable/projects/demo/cache.md'),
          content =>
            EffectString.includes('Line two from the laptop.')(content) &&
            EffectString.includes('Line five from the server.')(content),
          'the merged push',
        );
        expect(yield* fs.readFileString(storeFileOf(fixture))).not.toContain('Line two from the laptop.');
        const commits = yield* worktreeCommits(fixture.worktree);
        expect(yield* tool('remember_context', update)).toMatchObject({
          isError: true,
          structuredContent: {failureCode: 'share-refreshing', retrySafe: true},
        });
        expect(yield* worktreeCommits(fixture.worktree)).toBe(commits);
        yield* Deferred.succeed(release, undefined);
        yield* eventually(
          fs.readFileString(storeFileOf(fixture)),
          content =>
            EffectString.includes('Line two from the laptop.')(content) &&
            EffectString.includes('Line five from the server.')(content),
          'the merged version in the store',
        );
        // A clean merge is no conflict: the write is pushed with the merge.
        yield* eventually(
          tool('memory_write_status', {operationId: String(structured(receipt).operationId)}),
          result => structured(result).state === 'pushed',
          'the pushed merge',
        );
        expect((yield* writer.shareConflicts(SHARE))?.total).toBe(0);
        yield* storeSynced(fixture);
        // The retry with the old base hash cannot revert the merge.
        expect(yield* tool('remember_context', update)).toMatchObject({
          isError: true,
          structuredContent: {failureCode: 'memory-conflict'},
        });
        const remote = yield* git(fixture.bare, 'show', 'main:durable/projects/demo/cache.md');
        expect(remote).toContain('Line two from the laptop.');
        expect(remote).toContain('Line five from the server.');
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a laptop delete wins over an unpushed server edit, and the server version stays recoverable',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        const {tool, writer} = yield* startWriter(fixture, {batchWindowMilliseconds: 600_000});
        const remoteBefore = yield* remoteCommits(fixture.bare);
        yield* tool('remember_context', remember('cache', 'The cache evicts entries after ten minutes.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the first push');
        const update = yield* tool('remember_context', remember('cache', 'The cache evicts entries after one minute.'));
        const laptop = `${fixture.root}/laptop-delete`;
        yield* runCommand('git', ['clone', fixture.bare, laptop]);
        yield* identity(laptop);
        yield* git(laptop, 'rm', '--quiet', 'durable/projects/demo/cache.md');
        yield* git(laptop, 'commit', '-m', 'laptop delete');
        yield* git(laptop, 'push', 'origin', 'HEAD:main');
        yield* writer.retryShare(SHARE);
        yield* eventually(
          tool('memory_write_status', {operationId: String(structured(update).operationId)}),
          result => structured(result).state === 'conflict',
          'the conflict state',
        );
        yield* eventually(fs.exists(storeFileOf(fixture)), exists => !exists, 'the delete in the store');
        expect(yield* git(fixture.bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('cache.md');
        expect(yield* fs.exists(`${fixture.worktree}/durable/projects/demo/cache.md`)).toBe(false);
        const listed = yield* writer.shareConflicts(SHARE);
        const conflict = yield* writer.shareConflict(SHARE, String(listed?.conflicts[0]?.id));
        expect(conflict).toMatchObject({localContent: expect.stringContaining('after one minute')});
        expect(conflict?.sharedContent).toBeUndefined();
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a laptop change to a memory the server never journaled reaches the store, and a stale same-content write never reverts it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        const remoteBefore = yield* remoteCommits(fixture.bare);
        const oldText = 'The cache evicts entries after ten minutes.';
        yield* Effect.scoped(
          Effect.gen(function* () {
            const {tool, writer} = yield* startWriter(fixture, {batchWindowMilliseconds: 600_000});
            yield* tool('remember_context', remember('cache', oldText));
            yield* writer.retryShare(SHARE);
            yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the first push');
          }),
        );
        // The server has no journal record of the memory, for example after a journal loss.
        yield* fs.remove(`${fixture.home}/threadnote/team-memory/write-journal.jsonl`);
        const oldStore = yield* fs.readFileString(storeFileOf(fixture));
        const {tool, writer} = yield* startWriter(fixture, {batchWindowMilliseconds: 600_000});
        yield* pushLaptopEdit(fixture, 'after ten minutes', 'after an hour');
        // Another write makes the writer push, rebase cleanly on the laptop change, and push again.
        const next = yield* tool('remember_context', remember('runbook', 'Page the on-call engineer first.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(
          tool('memory_write_status', {operationId: String(structured(next).operationId)}),
          result => structured(result).state === 'pushed',
          'the push after the rebase',
        );
        // Store follows Git after the rebase, then the share accepts writes again.
        yield* eventually(
          fs.readFileString(storeFileOf(fixture)),
          content => EffectString.includes('after an hour')(content),
          'the laptop version in the store',
        );
        yield* storeSynced(fixture);
        // A store copy that did not follow Git, and a client that resends it unchanged.
        yield* fs.writeFileString(storeFileOf(fixture), oldStore);
        const commits = yield* worktreeCommits(fixture.worktree);
        const stale = yield* tool('remember_context', remember('cache', oldText));
        const cacheUri = EffectString.replace('runbook', 'cache')(String(structured(next).memoryUri));
        const laptopRecord = parseMemoryDocument(
          cacheUri,
          yield* git(fixture.bare, 'show', 'main:durable/projects/demo/cache.md'),
        );
        expect(stale).toMatchObject({
          isError: true,
          structuredContent: {
            contentHash: laptopRecord === undefined ? 'unparsed' : memoryRecordCallerContentHash(laptopRecord),
            failureCode: 'memory-conflict',
          },
        });
        yield* eventually(
          tool('read_context', {uri: cacheUri}),
          result => EffectString.includes('after an hour')(JSON.stringify(result)),
          'the laptop version in the server read',
        );
        expect(yield* worktreeCommits(fixture.worktree)).toBe(commits);
        yield* writer.retryShare(SHARE);
        expect(yield* git(fixture.bare, 'show', 'main:durable/projects/demo/cache.md')).toContain('after an hour');
        expect(yield* fs.readFileString(storeFileOf(fixture))).toContain('after an hour');
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'on start, only an owned memory file that parses and matches the store is committed; the rest is reported',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        const commits = yield* worktreeCommits(fixture.worktree);
        yield* fs.makeDirectory(`${fixture.worktree}/durable/projects/demo`, {recursive: true});
        yield* fs.writeFileString(`${fixture.worktree}/durable/projects/demo/stray.md`, 'MEMORY\nnot stored\n');
        yield* fs.writeFileString(`${fixture.worktree}/notes.md`, 'Operator notes.\n');
        const {writer} = yield* startWriter(fixture);
        expect((yield* writer.shareStatuses)[0]).toMatchObject({
          operatorHint: expect.stringContaining(`threadnote serve admin retry-share ${SHARE}`),
          reason: 'unresolved-files',
          state: 'degraded',
          unresolvedFiles: ['durable/projects/demo/stray.md'],
          unresolvedFilesTotal: 1,
        });
        expect(yield* worktreeCommits(fixture.worktree)).toBe(commits);
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a laptop rename of a memory moves it in the server store: the old URI is gone and the new one reads',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        const {tool, writer} = yield* startWriter(fixture, {batchWindowMilliseconds: 600_000});
        const remoteBefore = yield* remoteCommits(fixture.bare);
        const first = yield* tool('remember_context', remember('cache', 'The cache evicts entries after ten minutes.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the first push');
        const laptop = `${fixture.root}/laptop-rename`;
        yield* runCommand('git', ['clone', fixture.bare, laptop]);
        yield* identity(laptop);
        yield* git(laptop, 'mv', 'durable/projects/demo/cache.md', 'durable/projects/demo/cache-policy.md');
        yield* git(laptop, 'commit', '-m', 'laptop rename');
        yield* git(laptop, 'push', 'origin', 'HEAD:main');
        // An unpushed server commit makes the next push integrate the rename.
        yield* tool('remember_context', remember('runbook', 'Page the on-call engineer first.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(
          remoteCommits(fixture.bare),
          count => count === remoteBefore + 3,
          'the push after the rename',
        );
        yield* storeSynced(fixture);
        const oldUri = String(structured(first).memoryUri);
        const newUri = EffectString.replace('/cache.md', '/cache-policy.md')(oldUri);
        expect(yield* fs.exists(storeFileOf(fixture))).toBe(false);
        expect(yield* tool('read_context', {uri: oldUri})).toMatchObject({isError: true});
        const read = yield* tool('read_context', {uri: newUri});
        expect(read.isError, JSON.stringify(read.content)).not.toBe(true);
        expect(JSON.stringify(read)).toContain('The cache evicts entries after ten minutes.');
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a remote file that the store cannot load does not block the share: other writes succeed and health names it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        const {tool, writer} = yield* startWriter(fixture, {batchWindowMilliseconds: 600_000});
        const remoteBefore = yield* remoteCommits(fixture.bare);
        const runbook = yield* tool('remember_context', remember('runbook', 'Page the on-call engineer first.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the first push');
        const laptop = `${fixture.root}/laptop-broken`;
        yield* runCommand('git', ['clone', fixture.bare, laptop]);
        yield* identity(laptop);
        yield* fs.writeFileString(`${laptop}/durable/projects/demo/runbook.md`, 'This is not a memory document.\n');
        yield* git(laptop, 'commit', '-am', 'laptop breaks the runbook');
        yield* git(laptop, 'push', 'origin', 'HEAD:main');
        yield* tool('remember_context', remember('cache', 'The cache evicts entries after ten minutes.'));
        yield* writer.retryShare(SHARE);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 3, 'the integrated push');
        yield* storeSynced(fixture);
        expect((yield* writer.shareStatuses)[0]).toMatchObject({
          operatorHint: expect.stringContaining(`threadnote serve admin retry-share ${SHARE}`),
          reason: 'unresolved-remote-files',
          state: 'degraded',
          unresolvedRemoteFiles: [{path: 'durable/projects/demo/runbook.md', reason: 'unparseable'}],
          unresolvedRemoteFilesTotal: 1,
        });
        // Another memory of the share accepts writes.
        const other = yield* tool('remember_context', remember('other', 'Another note.'));
        expect(other.isError, JSON.stringify(other.content)).not.toBe(true);
        // Reads of the unloadable memory serve the last good store copy; writes to it fail with a per-URI code.
        const uri = String(structured(runbook).memoryUri);
        expect(JSON.stringify(yield* tool('read_context', {uri}))).toContain('Page the on-call engineer first.');
        expect(yield* tool('remember_context', remember('runbook', 'Page the incident lead first.'))).toMatchObject({
          isError: true,
          structuredContent: {failureCode: 'remote-file-unresolved', memoryUri: uri, reason: 'unparseable'},
        });
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'a store sync marker or an unresolved remote list that does not parse makes the store follow all of HEAD before the share accepts writes',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fixture = yield* makeWriterHome();
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const {tool, writer} = yield* startWriter(fixture);
            const written = yield* tool(
              'remember_context',
              remember('cache', 'The cache evicts entries after ten minutes.'),
            );
            yield* writer.retryShare(SHARE);
            yield* eventually(
              tool('memory_write_status', {operationId: String(structured(written).operationId)}),
              result => structured(result).state === 'pushed',
              'the first push',
            );
            return written;
          }),
        );
        // Git has a memory that the store lost, and the marker file is torn.
        yield* fs.remove(storeFileOf(fixture));
        yield* fs.makeDirectory(`${fixture.home}/threadnote/team-memory/store-sync`, {recursive: true});
        yield* fs.writeFileString(storeSyncMarkerOf(fixture), '{"from":');
        yield* Effect.scoped(
          Effect.gen(function* () {
            const {tool} = yield* startWriter(fixture);
            expect(yield* fs.exists(storeSyncMarkerOf(fixture))).toBe(false);
            // The torn file stays as a copy for the operator.
            expect(yield* fs.readFileString(`${storeSyncMarkerOf(fixture)}.corrupt`)).toBe('{"from":');
            expect(JSON.stringify(yield* tool('read_context', {uri: String(structured(first).memoryUri)}))).toContain(
              'The cache evicts entries after ten minutes.',
            );
          }),
        );

        // A torn unresolved remote file list loses the list, so the store follows all of HEAD again.
        const unresolvedFile = `${fixture.home}/threadnote/team-memory/unresolved-remote/${SHARE}.json`;
        yield* fs.remove(storeFileOf(fixture));
        yield* fs.makeDirectory(`${fixture.home}/threadnote/team-memory/unresolved-remote`, {recursive: true});
        yield* fs.writeFileString(unresolvedFile, '[{"path":');
        const {tool} = yield* startWriter(fixture);
        expect(yield* fs.exists(storeSyncMarkerOf(fixture))).toBe(false);
        expect(yield* fs.exists(`${unresolvedFile}.corrupt`)).toBe(true);
        expect(JSON.stringify(yield* tool('read_context', {uri: String(structured(first).memoryUri)}))).toContain(
          'The cache evicts entries after ten minutes.',
        );
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'with the image Git config, a server commit has the GitHub App bot author and an unverified client name, and a laptop publish keeps its author',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixture = yield* makeWriterHome();
        // The writer clone gets the image config instead of its own identity, with the App values that the image
        // build substitutes.
        const imageConfig = path.join(fixture.root, 'image-gitconfig');
        yield* fs.writeFileString(
          imageConfig,
          EffectString.replaceAll(
            '<APP_ID>',
            '1234',
          )(
            EffectString.replaceAll(
              '<APP_SLUG>',
              'team-memory',
            )(yield* fs.readFileString('deploy/team-memory/gitconfig')),
          ),
        );
        yield* git(fixture.worktree, 'config', '--unset', 'user.name');
        yield* git(fixture.worktree, 'config', '--unset', 'user.email');
        yield* git(fixture.worktree, 'config', 'include.path', imageConfig);
        const bot = `${yield* git(fixture.worktree, 'config', '--file', imageConfig, 'user.name')} <${yield* git(fixture.worktree, 'config', '--file', imageConfig, 'user.email')}>`;
        expect(bot).toBe('team-memory[bot] <1234+team-memory[bot]@users.noreply.github.com>');
        const {tool} = yield* startWriter(fixture);
        const remoteBefore = yield* remoteCommits(fixture.bare);
        const gateway = {
          identity: teamMemoryRequestIdentity(
            {bearerTokenFile: 'token', limits: DEFAULT_TEAM_MEMORY_LIMITS, shares: [{id: SHARE}]},
            {'x-forwarded-user-agent': 'cursor-cloud-agent/1.2'},
          ),
          transport: 'http' as const,
        };
        const authors = Effect.map(git(fixture.bare, 'log', '--format=%an <%ae>', 'main'), EffectString.split('\n'));

        yield* tool('remember_context', remember('cache', 'The cache evicts entries after ten minutes.'), gateway);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 1, 'the server push');
        const stored = parseMemoryDocument(
          'threadnote://cache',
          yield* git(fixture.bare, 'show', 'main:durable/projects/demo/cache.md'),
        );
        expect(stored?.metadata.sourceAgentClient).toBe('unverified:cursor-cloud-agent/1.2');

        // A laptop publishes another memory with its own Git identity.
        const laptop = path.join(fixture.root, 'laptop-author');
        yield* runCommand('git', ['clone', fixture.bare, laptop]);
        yield* identity(laptop);
        yield* fs.writeFileString(
          path.join(laptop, 'durable', 'projects', 'demo', 'laptop.md'),
          'MEMORY\nkind: durable\nstatus: active\nproject: demo\ntopic: laptop\nsource_agent_client: codex\n\nThe laptop note.\n',
        );
        yield* git(laptop, 'add', '.');
        yield* git(laptop, 'commit', '-m', 'laptop publish');
        yield* git(laptop, 'push', 'origin', 'HEAD:main');

        // The next server commit rebases onto the laptop commit and keeps its author.
        yield* tool('remember_context', remember('runbook', 'Page the on-call engineer first.'), gateway);
        yield* eventually(remoteCommits(fixture.bare), count => count === remoteBefore + 3, 'the second server push');
        expect(EffectArray.take(yield* authors, 3)).toEqual([bot, 'Writer <writer@example.test>', bot]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );
});
