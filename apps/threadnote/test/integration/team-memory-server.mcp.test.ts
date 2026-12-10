import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Duration, Effect, FileSystem, Layer, Option, Path, Schedule, Schema} from 'effect';
import {McpClient, McpProtocol, McpSchema} from 'effect/ai';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {TEAM_MEMORY_TOOL_NAMES} from '@threadnote/threadnote/mcp/toolset';
import {provideTestLayer} from '../helpers/effect-layer.js';

const TOKEN = 'integration-gateway-token';
const USER = 'team-memory-user';
const SHARES = ['docs', 'mobile'] as const;
class RecallNotReady extends Schema.TaggedError<RecallNotReady, {readonly brand: unique symbol}>()('RecallNotReady', {
  content: Schema.String,
}) {}

const LISTENING = /listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/u;

const memoryDocument = (share: string) =>
  EffectArray.join(
    [
      'MEMORY',
      'kind: durable',
      'status: active',
      'project: demo',
      `topic: ${share}-cache`,
      '',
      `The ${share} share records the cache eviction contract for demo.`,
      '',
    ],
    '\n',
  );

/** A data home with two registered read-write shares, one memory each, and a ready lexical index. */
const makeTwoShareHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-mcp-'});
  const home = path.join(root, 'home');
  const teams: Record<string, unknown> = {};
  for (const share of SHARES) {
    const memoryDirectory = path.join(home, 'data', 'local', 'user', USER, 'memories', 'shared', share);
    const projectDirectory = path.join(memoryDirectory, 'durable', 'projects', 'demo');
    yield* fs.makeDirectory(projectDirectory, {recursive: true});
    yield* fs.makeDirectory(path.join(home, 'shared', share), {recursive: true});
    yield* fs.writeFileString(path.join(projectDirectory, `${share}-cache.md`), memoryDocument(share));
    teams[share] = {
      access: 'read-write',
      addedAt: '2026-12-01T00:00:00.000Z',
      gitdir: path.join(home, 'share', 'teams', `${share}.gitdir`),
      name: share,
      remote: `git@example.test:team/${share}.git`,
      worktree: path.join(home, 'shared', share),
    };
  }
  yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
  yield* fs.writeFileString(path.join(home, 'share', 'teams.json'), JSON.stringify({teams, version: 1}));
  yield* fs.writeFileString(path.join(root, 'token'), `${TOKEN}\n`);
  yield* fs.writeFileString(
    path.join(root, 'config.json'),
    JSON.stringify({
      bearerTokenFile: 'token',
      shares: EffectArray.map(SHARES, id => ({id, remote: `git@example.test:team/${id}.git`})),
      version: 1,
    }),
  );
  const manifestPath = path.join(home, 'seed-manifest.yaml');
  yield* loadRecallIndexData(
    {account: 'local', agentContextHome: home, manifestPath, user: USER},
    {includeInactive: false, validateNow: true},
  );
  return {configPath: path.join(root, 'config.json'), home, manifestPath};
});

/** Starts `threadnote serve --http` on a free loopback port and returns its MCP URL. */
const startServer = Effect.fnUntraced(function* (fixture: {configPath: string; home: string; manifestPath: string}) {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn(
        [
          process.execPath,
          'apps/threadnote/src/standalone.ts',
          'serve',
          '--http',
          '--role',
          'all',
          '--config',
          fixture.configPath,
          '--port',
          '0',
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            NO_COLOR: '1',
            THREADNOTE_ACCOUNT: 'local',
            THREADNOTE_HOME: fixture.home,
            THREADNOTE_MANIFEST: fixture.manifestPath,
            THREADNOTE_USER: USER,
          },
          stderr: 'pipe',
          stdout: 'pipe',
        },
      ),
    ),
    process =>
      Effect.promise(() => {
        process.kill();
        return process.exited;
      }),
  );
  return yield* Effect.promise(async () => {
    const reader = child.stderr.getReader();
    const decoder = new TextDecoder();
    let output = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`threadnote serve exited before listening:\n${output}`);
      output += decoder.decode(chunk.value);
      const match = LISTENING.exec(output);
      if (match?.[1]) {
        reader.releaseLock();
        return match[1];
      }
    }
  }).pipe(Effect.timeout(Duration.seconds(60)));
});

const resultUris = (result: McpSchema.CallToolResult): readonly string[] => {
  const structured = result.structuredContent;
  if (typeof structured !== 'object' || structured === null || !('results' in structured)) return [];
  const results = structured.results;
  return EffectArray.isArray(results)
    ? EffectArray.flatMap(results, (hit: unknown) =>
        typeof hit === 'object' && hit !== null && 'uri' in hit && typeof hit.uri === 'string' ? [hit.uri] : [],
      )
    : [];
};

describe('team memory server over MCP Streamable HTTP', () => {
  effectIt.live(
    'lists exactly the memory tools and recalls across two shares behind the bearer token',
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeTwoShareHome();
        const url = yield* startServer(fixture);

        const unauthorized = yield* HttpClient.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeader('accept', 'application/json, text/event-stream'),
            HttpClientRequest.bodyJsonUnsafe({id: 1, jsonrpc: '2.0', method: 'tools/list', params: {}}),
          ),
        ).pipe(provideTestLayer(FetchHttpClient.layer));
        expect(unauthorized.status).toBe(401);

        yield* Effect.gen(function* () {
          // oxlint-disable-next-line effecttsgo/experimental-api-usage
          const client = yield* McpClient.McpClient;
          const tools = yield* client.listTools();
          expect(EffectArray.map(tools, tool => tool.name).sort()).toEqual([...TEAM_MEMORY_TOOL_NAMES].sort());
          const recall = Option.getOrThrow(EffectArray.findFirst(tools, tool => tool.name === 'recall_context'));
          // Background synchronization may still settle; retry until both shares rank or the bound passes.
          const result = yield* client
            .callTool({
              arguments: {project: 'demo', query: 'cache eviction contract', responseFormat: 'dual'},
              tool: recall,
            })
            .pipe(
              Effect.filterOrFail(
                called => resultUris(called).length === SHARES.length,
                called => RecallNotReady.make({content: JSON.stringify(called.content)}),
              ),
              Effect.retry({schedule: Schedule.spaced(Duration.seconds(1)), times: 30}),
            );
          expect(result.isError).not.toBe(true);
          for (const share of SHARES)
            expect(resultUris(result)).toContain(`memories/shared/${share}/durable/projects/demo/${share}-cache.md`);
        }).pipe(
          provideTestLayer(
            // oxlint-disable-next-line effecttsgo/experimental-api-usage
            McpClient.layerHttp({
              headers: {authorization: `Bearer ${TOKEN}`},
              name: 'team-memory-integration',
              protocol: McpProtocol.v2026_07_28,
              url,
              version: '1.0.0',
            }).pipe(Layer.provide(FetchHttpClient.layer)),
          ),
        );
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );
});
