import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientError from 'effect/http/HttpClientError';
import type * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpClientResponse from 'effect/http/HttpClientResponse';
import {afterEach, beforeEach, describe, expect, vi} from 'vitest';
import type {CommandResult} from '@threadnote/platform/command';
import {succeedUndefined} from '@threadnote/platform/optional';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {runSharePublish} from '@threadnote/threadnote/effect/share';
import {
  isAllowedSharePublishNotificationEndpoint,
  notifySharePublished,
  SHARE_PUBLISH_NOTIFY_URL_ENV,
  sendSharePublishNotification,
} from '@threadnote/threadnote/share/publish_notification';
import * as utils from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';

vi.mock('@threadnote/threadnote/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@threadnote/threadnote/utils')>();
  return {
    ...actual,
    maybeRun: vi.fn(),
    requiredExecutable: vi.fn().mockReturnValue(Effect.succeed('git')),
    runCommand: vi.fn(),
  };
});

const ENDPOINT = 'https://team-memory.example.test/notifications/share-published';
const ok = (stdout = ''): CommandResult => ({exitCode: 0, stderr: '', stdout});

interface SentNotification {
  readonly method: string;
  readonly url: string;
  readonly body: string;
  readonly contentType: string | undefined;
}

/** An HTTP client that records each request and answers with `status`, or fails like a network error. */
const recordingClient = (sent: SentNotification[], answer: number | 'network-error') =>
  HttpClient.make((request: HttpClientRequest.HttpClientRequest, url) =>
    Effect.gen(function* () {
      const encoded = request.body._tag === 'Uint8Array' ? request.body : undefined;
      sent.push({
        body: encoded === undefined ? '' : new TextDecoder().decode(encoded.body),
        contentType: encoded?.contentType,
        method: request.method,
        url: url.toString(),
      });
      if (answer === 'network-error')
        return yield* new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({cause: new Error('connection refused'), request}),
        });
      return HttpClientResponse.fromWeb(request, new Response(null, {status: answer}));
    }),
  );

/** A plain function as the `fetch` of the fetch client. */
const asFetch = (fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): typeof globalThis.fetch =>
  Object.assign(fetch, {preconnect: globalThis.fetch.preconnect});

/**
 * A `fetch` that records each request with its redirect mode and answers with `status`, or rejects like a network
 * error. The publish sends with the fetch client, so tests replace `FetchHttpClient.Fetch`.
 */
const recordingFetch = (
  sent: (SentNotification & {readonly redirect: string | undefined})[],
  answer: number | 'network-error',
) =>
  asFetch((input: RequestInfo | URL, init?: RequestInit) => {
    const body = init?.body;
    sent.push({
      body: body instanceof Uint8Array ? new TextDecoder().decode(body) : typeof body === 'string' ? body : '',
      contentType: new Headers(init?.headers).get('content-type') ?? undefined,
      method: init?.method ?? 'GET',
      redirect: init?.redirect,
      url: input instanceof Request ? input.url : String(input),
    });
    if (answer === 'network-error') return Promise.reject(new Error('connection refused'));
    return Promise.resolve(
      new Response(null, {status: answer, ...(answer === 302 ? {headers: {location: 'https://elsewhere.test/'}} : {})}),
    );
  });

/** A data home with a personal memory and one writable share whose Git calls are scripted. */
const makeHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-publish-notification-'});
  const worktree = path.join(home, 'shared', 'default');
  yield* fs.makeDirectory(worktree, {recursive: true});
  const memories = path.join(home, 'data', 'local', 'user', 'test-user', 'memories');
  const source = path.join(memories, 'durable', 'projects', 'foo', 'bar.md');
  yield* fs.makeDirectory(path.dirname(source), {recursive: true});
  yield* fs.writeFileString(
    source,
    'MEMORY\nkind: durable\nstatus: active\nproject: foo\ntopic: bar\nmemory_id: tn_publish_notification\n\nBody\n',
  );
  yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
  yield* fs.writeFileString(
    path.join(home, 'share', 'teams.json'),
    JSON.stringify({
      defaultTeam: 'default',
      teams: {
        default: {
          addedAt: '2026-12-01T00:00:00.000Z',
          gitdir: path.join(home, 'share', 'teams', 'default.gitdir'),
          name: 'default',
          remote: 'git@example.com:team/memories.git',
          worktree,
        },
      },
      version: 1,
    }),
  );
  vi.mocked(utils.runCommand).mockImplementation((executable, args) => {
    if (executable === 'git' && args.includes('rev-parse') && args.includes('--git-path'))
      return Effect.succeed(
        ok(
          EffectArray.join(
            EffectArray.makeBy(6, index => `${source}.git-operation-${index}`),
            '\n',
          ),
        ),
      );
    if (executable === 'git' && args.includes('diff') && args.includes('--cached'))
      return Effect.succeed(ok('durable/projects/foo/bar.md\0'));
    if (executable === 'git' && args.includes('commit')) return Effect.succeed(ok('[main abc123] share'));
    return Effect.succeed(ok());
  });
  vi.mocked(utils.maybeRun).mockImplementation((dryRun, executable, args, options) =>
    dryRun ? succeedUndefined : vi.mocked(utils.runCommand)(executable, args, options),
  );
  return {
    runtime: {account: 'local', agentContextHome: home, agentId: 'threadnote', user: 'test-user'},
    source,
    target: path.join(memories, 'shared', 'default', 'durable', 'projects', 'foo', 'bar.md'),
  };
});

const SOURCE_URI = 'threadnote://user/test-user/memories/durable/projects/foo/bar.md';

describe('share publish notification', () => {
  beforeEach(() => {
    vi.mocked(utils.runCommand).mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  effectIt.effect('the notification is a POST whose body carries only the share ID', () =>
    Effect.gen(function* () {
      const sent: SentNotification[] = [];
      yield* sendSharePublishNotification(ENDPOINT, 'default').pipe(
        Effect.provideService(HttpClient.HttpClient, recordingClient(sent, 202)),
      );
      expect(sent).toEqual([
        {body: '{"share":"default"}', contentType: 'application/json', method: 'POST', url: ENDPOINT},
      ]);
    }),
  );

  effectIt.effect('a publish with a configured endpoint notifies after the push, and a failure keeps the publish', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* makeHome;
      vi.stubEnv(SHARE_PUBLISH_NOTIFY_URL_ENV, ENDPOINT);
      const sent: (SentNotification & {readonly redirect: string | undefined})[] = [];
      const pushesAtNotification: number[] = [];
      const pushes = () =>
        EffectArray.filter(vi.mocked(utils.runCommand).mock.calls, ([, args]) => args.includes('push')).length;
      const failing = recordingFetch(sent, 'network-error');
      const fetch = asFetch((input: RequestInfo | URL, init?: RequestInit) => {
        pushesAtNotification.push(pushes());
        return failing(input, init);
      });
      yield* runSharePublish(home.runtime, SOURCE_URI, {}).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      // Redirects are not followed, so the body never goes to another host.
      expect(sent).toEqual([expect.objectContaining({body: '{"share":"default"}', redirect: 'manual', url: ENDPOINT})]);
      // The notification came after the push.
      expect(pushesAtNotification).toEqual([1]);
      // The publish result stands: the shared copy exists and the personal source is gone.
      expect(yield* fs.exists(home.target)).toBe(true);
      expect(yield* fs.exists(home.source)).toBe(false);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('without an endpoint a publish sends nothing, as before', () =>
    Effect.gen(function* () {
      const home = yield* makeHome;
      vi.stubEnv(SHARE_PUBLISH_NOTIFY_URL_ENV, '');
      const sent: (SentNotification & {readonly redirect: string | undefined})[] = [];
      yield* runSharePublish(home.runtime, SOURCE_URI, {}).pipe(
        Effect.provideService(FetchHttpClient.Fetch, recordingFetch(sent, 202)),
      );
      expect(sent).toEqual([]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('an endpoint that is not https or loopback http is skipped, and a redirect is a failure', () =>
    Effect.gen(function* () {
      expect(isAllowedSharePublishNotificationEndpoint(ENDPOINT)).toBe(true);
      expect(isAllowedSharePublishNotificationEndpoint('http://127.0.0.1:8080/notifications/share-published')).toBe(
        true,
      );
      expect(isAllowedSharePublishNotificationEndpoint('http://localhost:8080/n')).toBe(true);
      expect(isAllowedSharePublishNotificationEndpoint('http://[::1]:8080/n')).toBe(true);
      expect(isAllowedSharePublishNotificationEndpoint('http://team-memory.example.test/n')).toBe(false);
      expect(isAllowedSharePublishNotificationEndpoint('file:///tmp/n')).toBe(false);
      expect(isAllowedSharePublishNotificationEndpoint('not a url')).toBe(false);

      const home = yield* makeHome;
      vi.stubEnv(SHARE_PUBLISH_NOTIFY_URL_ENV, 'http://team-memory.example.test/notifications/share-published');
      const sent: (SentNotification & {readonly redirect: string | undefined})[] = [];
      yield* runSharePublish(home.runtime, SOURCE_URI, {}).pipe(
        Effect.provideService(FetchHttpClient.Fetch, recordingFetch(sent, 202)),
      );
      expect(sent).toEqual([]);

      // A redirect answer is a failed notification, without a second request to another host.
      vi.stubEnv(SHARE_PUBLISH_NOTIFY_URL_ENV, ENDPOINT);
      yield* notifySharePublished('default').pipe(
        Effect.provideService(FetchHttpClient.Fetch, recordingFetch(sent, 302)),
      );
      expect(sent).toEqual([expect.objectContaining({redirect: 'manual', url: ENDPOINT})]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
