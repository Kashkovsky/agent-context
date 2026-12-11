import {Array as EffectArray, Effect, FileSystem, Path, type Scope, String as EffectString} from 'effect';
import * as HttpEffect from 'effect/http/HttpEffect';
import type * as HttpServerRequest from 'effect/http/HttpServerRequest';
import type {EffectMcpServerAdapter} from '@threadnote/threadnote/effect/ai/mcp';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  makeTeamMemoryConfigSource,
  type TeamMemoryLimits,
} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryHttpApp, type TeamMemoryHttpAppOptions} from '@threadnote/threadnote/team_memory_server/http';
import type {CommandResult} from '@threadnote/platform/command';
import type {ShareGitRunner} from '@threadnote/threadnote/team_memory_server/write_pipeline';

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
    readonly readiness?: TeamMemoryHttpAppOptions['readiness'];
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
    ...(options.readiness === undefined ? {} : {readiness: options.readiness}),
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
