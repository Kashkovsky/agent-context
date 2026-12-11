import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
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
      const sent: SentNotification[] = [];
      const pushesAtNotification: number[] = [];
      const pushes = () =>
        EffectArray.filter(vi.mocked(utils.runCommand).mock.calls, ([, args]) => args.includes('push')).length;
      const client = recordingClient(sent, 'network-error').pipe(
        HttpClient.tapRequest(() => Effect.sync(() => pushesAtNotification.push(pushes()))),
      );
      yield* runSharePublish(home.runtime, SOURCE_URI, {}).pipe(Effect.provideService(HttpClient.HttpClient, client));
      expect(sent).toEqual([expect.objectContaining({body: '{"share":"default"}'})]);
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
      const sent: SentNotification[] = [];
      yield* runSharePublish(home.runtime, SOURCE_URI, {}).pipe(
        Effect.provideService(HttpClient.HttpClient, recordingClient(sent, 202)),
      );
      expect(sent).toEqual([]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
