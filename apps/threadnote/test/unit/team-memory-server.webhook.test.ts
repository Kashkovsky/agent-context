import {it as effectIt} from '@effect/vitest';
import {Effect} from 'effect';
import {describe, expect, it} from 'vitest';
import {hmacSha256HexWithTextKey} from '@threadnote/platform/hmac';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  sharesOfGitHubPush,
  TEAM_MEMORY_GITHUB_WEBHOOK_PATH,
  TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH,
} from '@threadnote/threadnote/team_memory_server/webhook';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeTeamMemoryFixture} from '../helpers/team-memory-server.js';

const SECRET = 'fixture-webhook-secret';
const PUSH = JSON.stringify({
  ref: 'refs/heads/main',
  repository: {
    clone_url: 'https://github.com/example-org/team-docs.git',
    ssh_url: 'git@github.com:example-org/team-docs.git',
  },
});

/** A fixture whose `docs` share names its GitHub remote, and the shares that the routes signal. */
const makeRefreshFixture = ({webhookSecret}: {readonly webhookSecret: string | undefined} = {webhookSecret: SECRET}) =>
  Effect.gen(function* () {
    const signalled: string[] = [];
    const fixture = yield* makeTeamMemoryFixture({
      requestRefresh: share =>
        Effect.sync(() => {
          signalled.push(share);
          return true;
        }),
      shares: [{id: 'docs', remote: 'git@github.com:Example-Org/team-docs.git'}, 'mobile'],
      ...(webhookSecret === undefined ? {} : {webhookSecret}),
    });
    const deliver = (body: string, signature: string | undefined, event = 'push') =>
      fixture.request({
        body,
        headers: {'x-github-event': event, ...(signature === undefined ? {} : {'x-hub-signature-256': signature})},
        path: TEAM_MEMORY_GITHUB_WEBHOOK_PATH,
        token: null,
      });
    return {deliver, fixture, signalled};
  });

const sign = (body: string, secret = SECRET) => `sha256=${hmacSha256HexWithTextKey(secret, body)}`;

describe('team memory share refresh routes', () => {
  effectIt.effect('a GitHub push webhook with a bad or missing signature does nothing', () =>
    Effect.gen(function* () {
      const {deliver, signalled} = yield* makeRefreshFixture();
      expect((yield* deliver(PUSH, sign(PUSH, 'another-secret'))).status).toBe(401);
      expect((yield* deliver(PUSH, undefined)).status).toBe(401);
      // A signature of another body does not verify either.
      expect((yield* deliver(PUSH, sign(`${PUSH} `))).status).toBe(401);
      expect(signalled).toEqual([]);

      const accepted = yield* deliver(PUSH, sign(PUSH));
      expect(accepted.status).toBe(202);
      expect(signalled).toEqual(['docs']);
      // A verified ping signals nothing.
      expect((yield* deliver('{}', sign('{}'), 'ping')).status).toBe(200);
      expect(signalled).toEqual(['docs']);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('without a webhook secret the webhook route does not exist', () =>
    Effect.gen(function* () {
      const {deliver, signalled} = yield* makeRefreshFixture({webhookSecret: undefined});
      expect((yield* deliver(PUSH, sign(PUSH))).status).toBe(404);
      expect(signalled).toEqual([]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a publish notification carries only the share ID and needs no token', () =>
    Effect.gen(function* () {
      const {fixture, signalled} = yield* makeRefreshFixture();
      const notify = (body: unknown) =>
        fixture.request({body, path: TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH, token: null});
      expect((yield* notify({share: 'docs'})).status).toBe(202);
      expect((yield* notify({share: '../docs'})).status).toBe(400);
      expect((yield* notify({team: 'docs'})).status).toBe(400);
      expect(signalled).toEqual(['docs']);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

describe('sharesOfGitHubPush', () => {
  it('matches the HTTPS, SSH and scp forms of one repository in either direction, without case', () => {
    const push = JSON.stringify({
      repository: {
        clone_url: 'https://github.com/Example-Org/team-docs.git',
        git_url: 'git://github.com/Example-Org/team-docs.git',
        html_url: 'https://github.com/Example-Org/team-docs',
        ssh_url: 'git@github.com:Example-Org/team-docs.git',
      },
    });
    const shares = [
      {id: 'https', remote: 'https://github.com/example-org/team-docs'},
      {id: 'scp', remote: 'git@github.com:example-org/team-docs.git'},
      {id: 'ssh', remote: 'ssh://git@github.com/example-org/team-docs.git'},
      {id: 'ssh-port', remote: 'ssh://git@github.com:22/Example-Org/team-docs'},
      {id: 'other', remote: 'git@github.com:example-org/other-docs.git'},
      {id: 'local', remote: '/srv/git/team-docs.git'},
      {id: 'none'},
    ];
    expect(sharesOfGitHubPush(push, shares)).toEqual(['https', 'scp', 'ssh', 'ssh-port']);
    for (const field of ['clone_url', 'git_url', 'html_url', 'ssh_url'] as const) {
      const one = JSON.stringify({repository: {[field]: JSON.parse(push).repository[field]}});
      expect(sharesOfGitHubPush(one, [{id: 'ssh', remote: 'ssh://git@github.com/example-org/team-docs.git'}])).toEqual([
        'ssh',
      ]);
    }
    expect(sharesOfGitHubPush('not json', shares)).toEqual([]);
  });
});
