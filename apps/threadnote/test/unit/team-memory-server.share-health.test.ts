import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Clock, Effect, FileSystem, Path, String as EffectString} from 'effect';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  issueTeamMemoryAdminToken,
  makeTeamMemoryAdminHandler,
  TEAM_MEMORY_ADMIN_NONCE_HEADER,
  TEAM_MEMORY_ADMIN_PORT_HEADER,
  TEAM_MEMORY_ADMIN_SIGNATURE_HEADER,
  TEAM_MEMORY_ADMIN_TIMESTAMP_HEADER,
  TEAM_MEMORY_ADMIN_TOKEN_PATH,
  teamMemoryAdminSignature,
} from '@threadnote/threadnote/team_memory_server/admin';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {
  DEFAULT_SHARE_HEALTH_LIMITS,
  evaluateShareHealth,
  type ShareHealthLimits,
} from '@threadnote/threadnote/team_memory_server/share_health';
import {makeTeamMemoryWriter, type TeamMemoryWriter} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {gitResult, makeScriptedShareGit} from '../helpers/team-memory-server.js';

const USER = 'health-user';
const MINUTE = 60 * 1000;
const settle = TestClock.withLive(Effect.sleep('150 millis'));

type PushMode = 'ok' | 'permanent' | 'transient';

const startWriter = Effect.fnUntraced(function* (pushMode: {current: PushMode}, healthLimits?: ShareHealthLimits) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-health-'});
  const worktree = path.join(home, 'shared', 'docs');
  yield* fs.makeDirectory(path.join(worktree, 'durable', 'projects', 'demo'), {recursive: true});
  const git = makeScriptedShareGit(() =>
    Effect.succeed(
      pushMode.current === 'ok'
        ? gitResult()
        : pushMode.current === 'permanent'
          ? gitResult('', 128, 'remote: Repository not found.')
          : gitResult('', 128, 'fatal: unable to access: The requested URL returned error: 502'),
    ),
  );
  const writer = yield* makeTeamMemoryWriter({
    batchWindowMilliseconds: 0,
    git: git.runner,
    ...(healthLimits === undefined ? {} : {healthLimits}),
    metrics: makeTeamMemoryMetrics(),
    runtime: {account: 'local', agentContextHome: home, agentId: 'threadnote', user: USER},
    shares: [{id: 'docs', worktree}],
  });
  let topic = 0;
  const write = Effect.suspend(() => {
    topic += 1;
    const relativePath = `durable/projects/demo/topic-${topic}.md`;
    return writer.writeDurable('docs', undefined, mode =>
      mode
        .lock(
          Effect.andThen(
            fs.writeFileString(path.join(worktree, relativePath), `MEMORY\ntopic: topic-${topic}\n`),
            mode.commit(worktree, relativePath, `cloud: store ${relativePath}`),
          ),
        )
        .pipe(
          Effect.map(lines => ({
            content: [{type: 'text' as const, text: EffectArray.join(lines, '\n')}],
            structuredContent: {memoryUri: `threadnote://user/${USER}/memories/shared/docs/${relativePath}`},
          })),
          Effect.orDie,
        ),
    );
  });
  return {git, home, write, writer};
});

const docs = (writer: TeamMemoryWriter) => Effect.map(writer.shareStatuses, statuses => statuses[0]);

describe('share health', () => {
  effectIt.effect('the limits: more than 500 unpushed commits or an unpushed commit older than 30 minutes', () =>
    Effect.sync(() => {
      const input = {
        oldestPendingAt: 0,
        pendingCommits: 500,
        permanentFailure: undefined,
        recovering: false,
        retrying: true,
      };
      expect(evaluateShareHealth(input, 30 * MINUTE)).toEqual({reason: 'retrying', state: 'degraded'});
      expect(evaluateShareHealth({...input, pendingCommits: 501}, 0)).toEqual({
        reason: 'unpushed-count',
        state: 'stuck',
      });
      expect(evaluateShareHealth(input, 30 * MINUTE + 1)).toEqual({reason: 'unpushed-age', state: 'stuck'});
      expect(evaluateShareHealth({...input, pendingCommits: 0, retrying: false}, 0)).toEqual({state: 'healthy'});
      const idle = {...input, pendingCommits: 0, retrying: false};
      expect(evaluateShareHealth({...idle, uncheckedFiles: true, unresolvedFiles: true}, 0)).toEqual({
        reason: 'unchecked-files',
        state: 'degraded',
      });
      expect(evaluateShareHealth({...idle, unresolvedFiles: true}, 0)).toEqual({
        reason: 'unresolved-files',
        state: 'degraded',
      });
      expect(evaluateShareHealth({...idle, unresolvedRemoteFiles: true}, 0)).toEqual({
        reason: 'unresolved-remote-files',
        state: 'degraded',
      });
      // A store sync marker is normal for a short time; one older than the age limit makes the share stuck.
      expect(evaluateShareHealth({...idle, storeSync: {since: 0}}, 30 * MINUTE)).toEqual({state: 'healthy'});
      expect(evaluateShareHealth({...idle, storeSync: {since: 0}}, 30 * MINUTE + 1)).toEqual({
        reason: 'store-sync-age',
        state: 'stuck',
      });
      expect(DEFAULT_SHARE_HEALTH_LIMITS).toEqual({stuckAgeMilliseconds: 30 * MINUTE, stuckPendingCommits: 500});
    }),
  );

  effectIt.effect(
    'a retrying share is degraded, becomes stuck by age, and is healthy again after the backlog pushes',
    () =>
      Effect.gen(function* () {
        const pushMode = {current: 'transient' as PushMode};
        const {write, writer} = yield* startWriter(pushMode);
        expect(yield* write).not.toMatchObject({isError: true});
        yield* settle;
        expect(yield* docs(writer)).toMatchObject({reason: 'retrying', state: 'degraded', unpushedCommits: 1});
        expect(yield* write).toMatchObject({structuredContent: {shareHealth: 'degraded'}});
        yield* TestClock.adjust(31 * MINUTE);
        yield* settle;
        expect(yield* docs(writer)).toMatchObject({reason: 'unpushed-age', state: 'stuck'});
        expect(yield* write).toMatchObject({isError: true, structuredContent: {failureCode: 'share-stuck'}});
        pushMode.current = 'ok';
        yield* TestClock.adjust(5 * MINUTE);
        yield* settle;
        expect(yield* docs(writer)).toMatchObject({share: 'docs', state: 'healthy', unpushedCommits: 0});
        expect(yield* write).toMatchObject({structuredContent: {shareHealth: 'healthy'}});
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the write that passes the count limit is accepted and the next one is refused', () =>
    Effect.gen(function* () {
      const {write, writer} = yield* startWriter(
        {current: 'transient'},
        {...DEFAULT_SHARE_HEALTH_LIMITS, stuckPendingCommits: 3},
      );
      for (let index = 0; index < 3; index += 1) yield* write;
      yield* settle;
      expect(yield* docs(writer)).toMatchObject({state: 'degraded', unpushedCommits: 3});
      expect(yield* write).not.toMatchObject({isError: true});
      expect(yield* docs(writer)).toMatchObject({reason: 'unpushed-count', state: 'stuck', unpushedCommits: 4});
      expect(yield* write).toMatchObject({isError: true, structuredContent: {failureCode: 'share-stuck'}});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a permanent error stays stuck until the operator retry through the signed admin route', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const pushMode = {current: 'permanent' as PushMode};
      const {git, home, write, writer} = yield* startWriter(pushMode);
      const receipt = yield* write;
      yield* settle;
      expect(yield* docs(writer)).toMatchObject({reason: 'permanent-error', state: 'stuck'});
      pushMode.current = 'ok';
      yield* TestClock.adjust(60 * MINUTE);
      yield* settle;
      expect(git.pushes()).toBe(1);
      expect(yield* docs(writer)).toMatchObject({state: 'stuck'});

      const digest = yield* issueTeamMemoryAdminToken(home);
      const token = EffectString.trim(yield* fs.readFileString(path.join(home, ...TEAM_MEMORY_ADMIN_TOKEN_PATH)));
      expect(digest).toBe(sha256HexSync(token));
      const admin = makeTeamMemoryAdminHandler(writer, digest, 8081);
      const route = '/admin/shares/docs/retry';
      const signed = (nonce: string, overrides: {readonly port?: number; readonly timestamp?: number} = {}) =>
        Effect.map(Clock.currentTimeMillis, now => {
          const timestamp = overrides.timestamp ?? now;
          return {
            [TEAM_MEMORY_ADMIN_NONCE_HEADER]: nonce,
            [TEAM_MEMORY_ADMIN_SIGNATURE_HEADER]: teamMemoryAdminSignature(digest, {
              method: 'POST',
              nonce,
              path: route,
              port: overrides.port ?? 8081,
              timestamp,
            }),
            [TEAM_MEMORY_ADMIN_TIMESTAMP_HEADER]: String(timestamp),
          };
        });
      const respond = (headers: Readonly<Record<string, string>>) =>
        admin.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request(`http://127.0.0.1${route}`, {headers, method: 'POST'})),
          ),
        );
      const call = (headers: Readonly<Record<string, string>>) =>
        Effect.map(respond(headers), response => response.status);
      /** The bounded reason of a refused request. */
      const reasonOf = (headers: Readonly<Record<string, string>>) =>
        Effect.map(respond(headers), response =>
          response.status === 401 && response.body._tag === 'Uint8Array'
            ? /"reason":"(?<reason>[a-z-]+)"/u.exec(new TextDecoder().decode(response.body.body))?.groups?.reason
            : undefined,
        );
      const nonce = (digit: string) => EffectString.repeat(32)(digit);
      expect(yield* call({})).toBe(401);
      expect(yield* call({authorization: `Bearer ${token}`})).toBe(401);
      // A relay on another port, a stale timestamp and a wrong key do not verify; each names a bounded reason.
      expect(yield* call(yield* signed(nonce('1'), {port: 9999}))).toBe(401);
      expect(
        yield* reasonOf({...(yield* signed(nonce('1'), {port: 9999})), [TEAM_MEMORY_ADMIN_PORT_HEADER]: '9999'}),
      ).toBe('wrong-port');
      // A port header without a valid signature for that port is not `wrong-port`.
      expect(
        yield* reasonOf({...(yield* signed(nonce('1'), {port: 9998})), [TEAM_MEMORY_ADMIN_PORT_HEADER]: '9999'}),
      ).toBe('bad-signature');
      expect(yield* call(yield* signed(nonce('2'), {timestamp: (yield* Clock.currentTimeMillis) - 61_000}))).toBe(401);
      expect(yield* reasonOf(yield* signed(nonce('2'), {timestamp: (yield* Clock.currentTimeMillis) - 61_000}))).toBe(
        'stale-timestamp',
      );
      expect(
        yield* reasonOf({
          ...(yield* signed(nonce('3'))),
          [TEAM_MEMORY_ADMIN_SIGNATURE_HEADER]: sha256HexSync('forged'),
        }),
      ).toBe('bad-signature');
      const good = yield* signed(nonce('4'));
      expect(yield* call(good)).toBe(200);
      // The same nonce is accepted once.
      expect(yield* reasonOf(good)).toBe('replayed-nonce');
      yield* settle;
      expect(git.pushes()).toBe(2);
      expect(yield* docs(writer)).toMatchObject({share: 'docs', state: 'healthy', unpushedCommits: 0});
      const operationId = String((receipt.structuredContent ?? {}).operationId);
      expect(yield* writer.writeStatus(operationId)).toMatchObject({structuredContent: {state: 'pushed'}});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
