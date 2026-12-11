import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, String as EffectString} from 'effect';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  issueTeamMemoryAdminToken,
  makeTeamMemoryAdminHandler,
  TEAM_MEMORY_ADMIN_TOKEN_PATH,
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

  effectIt.effect('a permanent error stays stuck until the operator retry through the admin route', () =>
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
      const admin = makeTeamMemoryAdminHandler(writer, digest);
      const call = (authorization: string | undefined) =>
        admin.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request('http://127.0.0.1/admin/shares/docs/retry', {
                headers: authorization === undefined ? {} : {authorization},
                method: 'POST',
              }),
            ),
          ),
        );
      expect((yield* call(undefined)).status).toBe(401);
      expect((yield* call('Bearer wrong-token')).status).toBe(401);
      expect((yield* call(`Bearer ${token}`)).status).toBe(200);
      yield* settle;
      expect(git.pushes()).toBe(2);
      expect(yield* docs(writer)).toMatchObject({share: 'docs', state: 'healthy', unpushedCommits: 0});
      const operationId = String((receipt.structuredContent ?? {}).operationId);
      expect(yield* writer.writeStatus(operationId)).toMatchObject({structuredContent: {state: 'pushed'}});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
