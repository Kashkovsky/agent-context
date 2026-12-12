import {spawnSync} from '@threadnote/testing/node-child-process';
import {mkdtemp, rename, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

const HELPER = join(process.cwd(), 'deploy', 'team-memory', 'git-credential-token-file');
const REQUEST = 'protocol=https\nhost=github.com\npath=team/docs.git\n\n';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'team-memory-credential-helper-'));
});

afterEach(async () => {
  await rm(directory, {force: true, recursive: true});
});

/** Runs `git credential fill` with only the helper, as the writer's fetch and push do. */
const fill = (tokenFile: string) =>
  spawnSync('git', ['-c', 'credential.helper=', '-c', `credential.helper=${HELPER}`, 'credential', 'fill'], {
    encoding: 'utf8',
    env: {...process.env, GIT_TERMINAL_PROMPT: '0', THREADNOTE_GIT_TOKEN_FILE: tokenFile},
    input: REQUEST,
  });

/** Replaces the token file in one step, as the kubelet swaps a mounted secret. */
const replace = async (file: string, token: string) => {
  const next = `${file}.next`;
  await writeFile(next, `${token}\n`);
  await rename(next, file);
};

describe('team memory Git credential helper', () => {
  it('prints the current token file content on each Git call, so a replaced file needs no restart', async () => {
    const file = join(directory, 'token');
    await replace(file, 'first-installation-token');
    const first = fill(file);
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('username=x-access-token\n');
    expect(first.stdout).toContain('password=first-installation-token\n');

    await replace(file, 'second-installation-token');
    const second = fill(file);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain('password=second-installation-token\n');
    expect(second.stdout).not.toContain('first-installation-token');
  });

  it('prints nothing for another host, plain http, store, or erase, and fails get without a readable token', async () => {
    const file = join(directory, 'token');
    await replace(file, 'installation-token');
    const run = (operation: string, request: string) =>
      spawnSync(HELPER, [operation], {
        encoding: 'utf8',
        env: {...process.env, THREADNOTE_GIT_TOKEN_FILE: file},
        input: request,
      });
    for (const [operation, request] of [
      ['get', 'protocol=https\nhost=gitlab.example.com\npath=team/docs.git\n\n'],
      ['get', 'protocol=https\nhost=github.com.example.com\n\n'],
      ['get', 'protocol=http\nhost=github.com\npath=team/docs.git\n\n'],
      ['get', 'protocol=https\nhost=proxy.example.com:3128\n\n'],
      ['store', REQUEST],
      ['erase', REQUEST],
    ] as const) {
      const result = run(operation, request);
      expect(result.status, `${operation} ${request}`).toBe(0);
      expect(result.stdout, `${operation} ${request}`).toBe('');
    }
    // Git asks the helper only for https://github.com, as the image config scopes it.
    const scoped = spawnSync(
      'git',
      ['-c', 'credential.helper=', '-c', `credential.https://github.com.helper=${HELPER}`, 'credential', 'fill'],
      {
        encoding: 'utf8',
        env: {...process.env, GIT_TERMINAL_PROMPT: '0', THREADNOTE_GIT_TOKEN_FILE: file},
        input: 'protocol=https\nhost=gitlab.example.com\n\n',
      },
    );
    expect(scoped.stdout).not.toContain('installation-token');

    for (const content of [undefined, '\n']) {
      await rm(file, {force: true});
      if (content !== undefined) await writeFile(file, content);
      const result = run('get', REQUEST);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe('');
    }
  });
});
