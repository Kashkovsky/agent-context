import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Duration, Effect, FileSystem, Layer, Option, Path, Schedule, Schema} from 'effect';
import {McpClient, McpProtocol, McpSchema} from 'effect/ai';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {CORE_EMBEDDING_MODEL_ID} from '@threadnote/inference/models/builtin';
import {readModelSelection} from '@threadnote/inference/models/selection';
import {TEAM_MEMORY_TOOL_NAMES} from '@threadnote/threadnote/mcp/toolset';
import {provideTestLayer} from '../helpers/effect-layer.js';

const TOKEN = 'integration-gateway-token';
const USER = 'team-memory-user';
const SHARES = ['docs', 'mobile'] as const;
class RecallNotReady extends Schema.TaggedError<RecallNotReady, {readonly brand: unique symbol}>()('RecallNotReady', {
  content: Schema.String,
}) {}

const RECALL_ATTEMPTS = 10;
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
      objectStore: {directory: 'object-store'},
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

const SHUTDOWN_GRACE_MILLISECONDS = 5_000;

/** Reads a pipe to its end for the whole run, so a full pipe never blocks the server. */
const drain = (stream: ReadableStream<Uint8Array>, output: {text: string}) =>
  (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output.text += decoder.decode(chunk, {stream: true});
  })().catch(() => {});

/** Starts `threadnote serve --http` on a free loopback port and returns its MCP URL and its captured stderr. */
const startServer = Effect.fnUntraced(function* (fixture: {configPath: string; home: string; manifestPath: string}) {
  const stderr = {text: ''};
  const stdout = {text: ''};
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = Bun.spawn(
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
          '--admin-port',
          '0',
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            NO_COLOR: '1',
            THREADNOTE_ACCOUNT: 'local',
            THREADNOTE_TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE: '1',
            THREADNOTE_HOME: fixture.home,
            THREADNOTE_MANIFEST: fixture.manifestPath,
            THREADNOTE_USER: USER,
          },
          stderr: 'pipe',
          stdout: 'pipe',
        },
      );
      void drain(child.stderr, stderr);
      void drain(child.stdout, stdout);
      return child;
    }),
    // SIGTERM first; SIGKILL when the server has not exited within the grace period; then a bounded wait.
    child =>
      Effect.promise(async () => {
        const exitedWithin = (milliseconds: number) =>
          Promise.race([
            child.exited.then(() => true),
            new Promise<boolean>(resolve => setTimeout(() => resolve(false), milliseconds)),
          ]);
        child.kill('SIGTERM');
        if (await exitedWithin(SHUTDOWN_GRACE_MILLISECONDS)) return;
        child.kill('SIGKILL');
        await exitedWithin(SHUTDOWN_GRACE_MILLISECONDS);
      }),
  );
  // Polls with Effect, so the timeout interrupts the loop; a server that exits before it listens fails at once.
  const url = yield* Effect.gen(function* () {
    for (;;) {
      const match = LISTENING.exec(stderr.text);
      if (match?.[1]) return match[1];
      if (child.exitCode !== null)
        return yield* Effect.die(
          new Error(
            `threadnote serve exited with code ${child.exitCode} before it listened:\n${stderr.text}\n${stdout.text}`,
          ),
        );
      yield* Effect.sleep(Duration.millis(50));
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(60),
      orElse: () =>
        Effect.die(new Error(`threadnote serve did not listen within 60 seconds:\n${stderr.text}\n${stdout.text}`)),
    }),
  );
  return {stderr, url};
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
    'lists exactly the memory tools with the agent contract markers and recalls across two shares behind the bearer token',
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeTwoShareHome();
        const server = yield* startServer(fixture);
        const url = server.url;
        // The server installs and selects the bundled core embedding model before it listens.
        expect((yield* readModelSelection(fixture.home)).roles.embedding).toBe(CORE_EMBEDDING_MODEL_ID);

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
          // The minimum agent contract: an agent without a skill reads it from the tool list.
          for (const name of ['recall_context', 'remember_context']) {
            const description = Option.getOrThrow(EffectArray.findFirst(tools, tool => tool.name === name)).description;
            for (const marker of ['recall-at-start', 'handoff-at-end', 'pass-project', 'share-for-new-project'])
              expect(description, name).toContain(`[${marker}]`);
          }
          // Background synchronization may still settle; retry until both shares rank. A small bound keeps a broken
          // recall from using the whole test timeout, and the failure names the last answer.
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
              Effect.retry({schedule: Schedule.spaced(Duration.seconds(1)), times: RECALL_ATTEMPTS - 1}),
              Effect.catchTag('RecallNotReady', error =>
                Effect.die(
                  new Error(
                    `recall_context did not rank both shares after ${RECALL_ATTEMPTS} attempts. Last result: ${error.content}\nServer stderr:\n${server.stderr.text}`,
                  ),
                ),
              ),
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
