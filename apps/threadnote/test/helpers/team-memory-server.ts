import {Array as EffectArray, Effect, FileSystem, Path, type Scope, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import * as HttpEffect from 'effect/http/HttpEffect';
import type * as HttpServerRequest from 'effect/http/HttpServerRequest';
import type {EffectMcpServerAdapter} from '@threadnote/threadnote/effect/ai/mcp';
import type {SharedMemoryServerMode} from '@threadnote/threadnote/effect/share/lock';
import {writeSharedWorktreeFile} from '@threadnote/threadnote/share/git';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  makeTeamMemoryConfigSource,
  type TeamMemoryLimits,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryHttpApp, type TeamMemoryHttpAppOptions} from '@threadnote/threadnote/team_memory_server/http';
import type {CommandResult} from '@threadnote/platform/command';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {makeLocalDirectoryObjectStore} from '@threadnote/threadnote/team_memory_server/object_store';
import {
  startTeamMemoryWriterRole,
  type TeamMemoryWriterRoleOptions,
} from '@threadnote/threadnote/team_memory_server/recovery';
import {makeTeamMemoryWriter, type ShareGitRunner} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {runCommand} from '@threadnote/threadnote/utils';

export const TEAM_MEMORY_FIXTURE_TOKEN = 'fixture-gateway-token';
export const TEAM_MEMORY_IDENTITY_TOOL = 'identity_fixture';

const STATELESS_META = {
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': {name: 'team-memory-fixture', version: '1.0.0'},
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
};

export interface TeamMemoryFixtureResponse {
  readonly body: string;
  readonly headers: Headers;
  readonly status: number;
}

export interface TeamMemoryFixtureRequest {
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly method?: string;
  readonly path?: string;
  /** `null` sends no authorization header. */
  readonly token?: string | null;
}

/** Registers a read-only tool that echoes the resolved request identity. */
export function registerIdentityFixtureTool(server: EffectMcpServerAdapter): void {
  server.registerTool(
    TEAM_MEMORY_IDENTITY_TOOL,
    {annotations: {readOnlyHint: true}, description: 'Echo the request identity.', inputSchema: {}, nativeFree: true},
    (_arguments, {requestContext}) => ({
      content: [{type: 'text', text: JSON.stringify(requestContext.identity)}],
      structuredContent: {identity: requestContext.identity},
    }),
  );
}

/** A configured share: its ID, or its ID and Git remote. */
export type TeamMemoryFixtureShare = string | {readonly id: string; readonly remote: string};

export const writeTeamMemoryFixtureConfig = Effect.fnUntraced(function* (
  configPath: string,
  shares: readonly TeamMemoryFixtureShare[],
  limits: Partial<TeamMemoryLimits> = {},
  extra: Readonly<Record<string, unknown>> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(
    configPath,
    JSON.stringify({
      ...extra,
      bearerTokenFile: 'token',
      limits,
      shares: EffectArray.map(shares, share => (typeof share === 'string' ? {id: share} : share)),
      version: 1,
    }),
  );
});

/** A team memory HTTP app over a temporary config, driven in process through its Effect handler. */
export const makeTeamMemoryFixture = Effect.fnUntraced(function* (
  options: {
    readonly limits?: Partial<TeamMemoryLimits>;
    readonly pendingRestores?: TeamMemoryHttpAppOptions['pendingRestores'];
    readonly readiness?: TeamMemoryHttpAppOptions['readiness'];
    readonly readerRoute?: TeamMemoryHttpAppOptions['readerRoute'];
    readonly registerTools?: (server: EffectMcpServerAdapter) => void;
    readonly requestRefresh?: TeamMemoryHttpAppOptions['requestRefresh'];
    readonly shares?: readonly TeamMemoryFixtureShare[];
    /** A GitHub webhook secret, written to a file that the config names. */
    readonly webhookSecret?: string;
    readonly writer?: TeamMemoryHttpAppOptions['writer'];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-server-'});
  const configPath = path.join(directory, 'config.json');
  if (options.webhookSecret !== undefined)
    yield* fs.writeFileString(path.join(directory, 'webhook-secret'), `${options.webhookSecret}\n`);
  yield* writeTeamMemoryFixtureConfig(
    configPath,
    options.shares ?? ['docs', 'mobile'],
    options.limits,
    options.webhookSecret === undefined ? {} : {githubWebhookSecretFile: 'webhook-secret'},
  );
  yield* fs.writeFileString(path.join(directory, 'token'), `${TEAM_MEMORY_FIXTURE_TOKEN}\n`);
  const configSource = yield* makeTeamMemoryConfigSource(configPath);
  const app = yield* makeTeamMemoryHttpApp({
    configSource,
    instructions: 'Team memory fixture.',
    limits: {...DEFAULT_TEAM_MEMORY_LIMITS, ...options.limits},
    name: 'threadnote',
    ...(options.pendingRestores === undefined ? {} : {pendingRestores: options.pendingRestores}),
    ...(options.readiness === undefined ? {} : {readiness: options.readiness}),
    ...(options.readerRoute === undefined ? {} : {readerRoute: options.readerRoute}),
    ...(options.requestRefresh === undefined ? {} : {requestRefresh: options.requestRefresh}),
    registerTools: options.registerTools ?? registerIdentityFixtureTool,
    version: '1.0.0',
    ...(options.writer === undefined ? {} : {writer: options.writer}),
  });
  // A request root applies pre-response handlers, as the Bun server does; the test context keeps the test clock.
  const handle = HttpEffect.toWebHandlerWith<never, HttpServerRequest.HttpServerRequest | Scope.Scope>(
    yield* Effect.context<never>(),
  )(app.handler);
  const request = (input: TeamMemoryFixtureRequest) =>
    Effect.gen(function* () {
      const headers: Record<string, string> = {...input.headers};
      if (input.token !== null) headers.authorization = `Bearer ${input.token ?? TEAM_MEMORY_FIXTURE_TOKEN}`;
      if (input.body !== undefined) {
        headers['content-type'] = 'application/json';
        headers.accept = 'application/json, text/event-stream';
      }
      const web = new Request(`http://team-memory.test${input.path ?? '/mcp'}`, {
        body:
          input.body === undefined
            ? undefined
            : typeof input.body === 'string'
              ? input.body
              : JSON.stringify(input.body),
        headers,
        method: input.method ?? (input.body === undefined ? 'GET' : 'POST'),
      });
      const converted = yield* Effect.promise(() => handle(web));
      return {
        body: yield* Effect.promise(() => converted.text()),
        headers: converted.headers,
        status: converted.status,
      } satisfies TeamMemoryFixtureResponse;
    });
  const initialize = (protocolVersion = '2025-06-18') =>
    request({
      body: {
        id: 1,
        jsonrpc: '2.0',
        method: 'initialize',
        params: {capabilities: {}, clientInfo: {name: 'session-fixture', version: '1.0.0'}, protocolVersion},
      },
      headers: {'mcp-protocol-version': protocolVersion},
    });
  const stateless = (method: string, params: Readonly<Record<string, unknown>> = {}, name?: string) =>
    request({
      body: {id: 2, jsonrpc: '2.0', method, params: {...params, _meta: STATELESS_META}},
      headers: {
        'mcp-method': method,
        'mcp-protocol-version': '2026-07-28',
        ...(name === undefined ? {} : {'mcp-name': name}),
        'x-forwarded-user-agent': 'fixture-agent/1.0',
      },
    });
  return {app, configPath, directory, initialize, request, stateless};
});

/** The JSON-RPC payload of a JSON or single-event SSE response. */
export function teamMemoryJsonRpc(body: string): unknown {
  const trimmed = EffectString.trim(body);
  return JSON.parse(EffectString.startsWith('data:')(trimmed) ? EffectString.slice('data:'.length)(trimmed) : trimmed);
}

export const gitResult = (stdout = '', exitCode = 0, stderr = ''): CommandResult => ({exitCode, stderr, stdout});

/** One Git call that a scripted runner saw: the worktree and the arguments. */
export interface ScriptedGitCall {
  readonly worktree: string;
  readonly args: readonly string[];
}

/** A full object name for scripted commit `index`. */
export const scriptedSha = (index: number) => EffectString.padStart(40, '0')(index.toString(16));

/**
 * A scripted share Git runner. `push` answers each push; every other command gets a plausible success: branch
 * `main`, the commits since the last good push ahead of the remote, and a clean fetch and rebase.
 */
export function makeScriptedShareGit(
  push: (worktree: string, attempt: number) => Effect.Effect<CommandResult>,
  overrides: (call: ScriptedGitCall) => Effect.Effect<CommandResult> | undefined = () => undefined,
) {
  const calls: ScriptedGitCall[] = [];
  const commits: ScriptedGitCall[] = [];
  let pushes = 0;
  let unpushed = 0;
  const runner: ShareGitRunner = {
    commit: (worktree, relativePath, message) =>
      Effect.sync(() => {
        commits.push({args: [relativePath, message], worktree});
        unpushed += 1;
        return ['git commit: ok'];
      }),
    run: (worktree, args) =>
      Effect.suspend(() => {
        const call = {args, worktree};
        calls.push(call);
        const scripted = overrides(call);
        if (scripted !== undefined) return scripted;
        const command = EffectArray.join(args, ' ');
        if (args[0] === 'push') {
          pushes += 1;
          return Effect.tap(push(worktree, pushes), result =>
            Effect.sync(() => {
              if (result.exitCode === 0) unpushed = 0;
            }),
          );
        }
        if (command === 'rev-parse --abbrev-ref HEAD') return Effect.succeed(gitResult('main\n'));
        if (command === 'rev-parse HEAD') return Effect.succeed(gitResult(`${scriptedSha(commits.length)}\n`));
        if (args[0] === 'rev-list') return Effect.succeed(gitResult(`${unpushed}\n`));
        if (args[0] === 'merge-base') return Effect.succeed(gitResult(`${scriptedSha(0)}\n`));
        if (args[0] === 'rev-parse' && args.length === 2) return Effect.succeed(gitResult(`${scriptedSha(0)}\n`));
        return Effect.succeed(gitResult());
      }),
  };
  return {
    calls,
    commits,
    pushes: (worktree?: string) =>
      EffectArray.filter(
        calls,
        call => call.args[0] === 'push' && (worktree === undefined || call.worktree === worktree),
      ).length,
    runner,
  };
}

/** The index update of a scripted writer: its fake writes never touch the store, so the index has nothing to follow. */
const scriptedIndexUpdate = () => Effect.succeed({state: 'current' as const});

/**
 * A writer over a data home with one empty share worktree `docs`; Git is scripted. `prepare` runs on the data home
 * before the writer starts.
 */
export const startScriptedWriter = Effect.fnUntraced(function* (
  git: ReturnType<typeof makeScriptedShareGit>,
  prepare: (home: string) => Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path> = () => Effect.void,
  user = 'refresh-user',
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-refresh-'});
  const worktree = path.join(home, 'shared', 'docs');
  yield* fs.makeDirectory(path.join(worktree, 'durable', 'projects'), {recursive: true});
  yield* prepare(home);
  return yield* makeTeamMemoryWriter({
    batchWindowMilliseconds: 0,
    git: git.runner,
    indexUpdate: scriptedIndexUpdate,
    metrics: makeTeamMemoryMetrics(),
    runtime: {account: 'local', agentContextHome: home, agentId: 'threadnote', user},
    shares: [{id: 'docs', worktree}],
  });
});

/** A writer data home with one empty share worktree `docs` and a local object store beside it. */
export const makeWriterRoleHome = Effect.fnUntraced(function* (user: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-role-'});
  const home = path.join(root, 'home');
  const worktree = path.join(home, 'shared', 'docs');
  yield* fs.makeDirectory(path.join(worktree, 'durable', 'projects', 'demo'), {recursive: true});
  const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
  const runtime = {account: 'local', agentContextHome: home, agentId: 'threadnote', user};
  return {home, objectStore, root, runtime, worktree};
});

export type WriterRoleHome = Effect.Success<ReturnType<typeof makeWriterRoleHome>>;

/** The writer role over a role home, with scripted Git that succeeds; `overrides` replace its options. */
export const startScriptedWriterRole = (home: WriterRoleHome, overrides: Partial<TeamMemoryWriterRoleOptions> = {}) =>
  startTeamMemoryWriterRole({
    batchWindowMilliseconds: 0,
    git: makeScriptedShareGit(() => Effect.succeed(gitResult())).runner,
    indexUpdate: scriptedIndexUpdate,
    metrics: makeTeamMemoryMetrics(),
    objectStore: home.objectStore,
    runtime: home.runtime,
    shares: [{id: 'docs', worktree: home.worktree}],
    ...overrides,
  });

/** Lets the forked fibers run, without moving the test clock. */
export const settleFibers = Effect.gen(function* () {
  for (let attempt = 0; attempt < 20; attempt += 1) yield* TestClock.withLive(Effect.sleep('2 millis'));
});

/** Waits until a condition holds, without moving the test clock; the pipeline fibers do real file I/O. */
export const untilTrue = <E = never, R = never>(what: string, check: () => boolean | Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const checked = check();
      if (typeof checked === 'boolean' ? checked : yield* checked) return;
      yield* TestClock.withLive(Effect.sleep('5 millis'));
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
  });

/** Runs Git in a directory and returns its trimmed standard output. */
export const gitIn = (cwd: string, ...args: readonly string[]) =>
  Effect.map(runCommand('git', ['-C', cwd, ...args]), result => EffectString.trim(result.stdout));

/** Sets a commit identity in a clone. */
export const gitIdentity = (cwd: string) =>
  Effect.andThen(
    gitIn(cwd, 'config', 'user.email', 'writer@example.test'),
    gitIn(cwd, 'config', 'user.name', 'Writer'),
  );

/** The image Git config of the team memory server (`deploy/team-memory/gitconfig`) with the build's App values filled. */
export const renderImageGitConfig = Effect.fnUntraced(function* (appSlug = 'team-memory', appId = '1234') {
  const fs = yield* FileSystem.FileSystem;
  const template = yield* fs.readFileString('deploy/team-memory/gitconfig');
  return EffectString.replaceAll('<APP_ID>', appId)(EffectString.replaceAll('<APP_SLUG>', appSlug)(template));
});

/** Points `GIT_CONFIG_GLOBAL` at `value` (or unsets it) and returns the previous value. */
function swapGlobalGitConfig(value: string | undefined): string | undefined {
  const previous = process.env.GIT_CONFIG_GLOBAL;
  if (value === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = value;
  return previous;
}

/**
 * Gives the Git commands of the server's own clones the image identity for the scope, as production does through
 * /etc/gitconfig. CI runners have no global Git identity, so a server commit would fail there without it.
 */
export const useServerGitIdentity = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = path.join(root, 'server-gitconfig');
  yield* fs.writeFileString(config, yield* renderImageGitConfig());
  yield* Effect.acquireRelease(
    Effect.sync(() => swapGlobalGitConfig(config)),
    previous => Effect.sync(() => void swapGlobalGitConfig(previous)),
  );
});

/** A local bare remote on branch `main` with one memory file `durable/projects/mobile-app/release-train.md`. */
export const makeBareShareRemote = Effect.fnUntraced(function* (root: string, name: string, memory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* useServerGitIdentity(root);
  const bare = path.join(root, 'remote', `${name}.git`);
  yield* fs.makeDirectory(bare, {recursive: true});
  yield* gitIn(bare, 'init', '--bare', '-b', 'main');
  const seed = path.join(root, `seed-${name}`);
  yield* runCommand('git', ['clone', bare, seed]);
  yield* gitIdentity(seed);
  yield* fs.makeDirectory(path.join(seed, 'durable', 'projects', 'mobile-app'), {recursive: true});
  yield* fs.writeFileString(path.join(seed, 'durable', 'projects', 'mobile-app', 'release-train.md'), memory);
  yield* gitIn(seed, 'add', '.');
  yield* gitIn(seed, 'commit', '-m', 'seed');
  yield* gitIn(seed, 'push', 'origin', 'HEAD:main');
  return bare;
});

/** The durable write that `writeCursorCloudSharedMemory` runs, reduced to its server-mode steps. */
export const fakeSharedWrite = (worktree: string, topic: string, root: string) => (mode: SharedMemoryServerMode) =>
  Effect.gen(function* () {
    const relativePath = `durable/projects/demo/${topic}.md`;
    return yield* mode.lock(
      Effect.gen(function* () {
        yield* writeSharedWorktreeFile(worktree, relativePath, `MEMORY\ntopic: ${topic}\n`);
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
