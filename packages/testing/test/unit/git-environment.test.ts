import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterEach, expect, it} from '@effect/vitest';
import * as Effect from 'effect';
import * as EffectString from 'effect/String';
import {withoutGitRepositoryEnvironment} from '../../src/git-environment.js';

// The contract is the environment a git child process inherits, so a child Bun process starts with GIT_DIR set, as
// under a git hook or a bisect script, and runs the shared fixture helpers.
const helper = fileURLToPath(new URL('../../src/git-share-worktree.ts', import.meta.url));
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, {force: true, recursive: true});
});

const outerConfig = (outer: string, key: string): string => {
  try {
    return Effect.pipe(
      execFileSync('git', ['config', '--file', join(outer, '.git', 'config'), key], {encoding: 'utf8'}),
      EffectString.trim,
    );
  } catch {
    return '';
  }
};

it('keeps fixture git commands out of the repository that an inherited GIT_DIR names', () => {
  const outer = mkdtempSync(join(tmpdir(), 'threadnote-outer-repository-'));
  roots.push(outer);
  execFileSync('git', ['init', '-q', outer], {env: withoutGitRepositoryEnvironment()});
  const script = `
    import {mkdir} from 'node:fs/promises';
    import {join} from 'node:path';
    import {createGitShareWorktreeFixture, git} from ${JSON.stringify(helper)};
    const fixture = await createGitShareWorktreeFixture();
    // Without a path, \`git init --bare\` re-initializes the GIT_DIR repository as bare.
    const bare = join(fixture.root, 'pathless.git');
    await mkdir(bare);
    await git(['init', '--bare', '--quiet'], bare);
    if ((await git(['rev-parse', '--is-bare-repository'], bare)).trim() !== 'true') throw new Error('not bare');
    if ((await git(['log', '--format=%s'], fixture.worktree)).trim() !== 'initial') throw new Error('no commit');
    process.stdout.write(fixture.root);
  `;
  const root = execFileSync(process.execPath, ['--eval', script], {
    encoding: 'utf8',
    env: {...withoutGitRepositoryEnvironment(), GIT_DIR: join(outer, '.git')},
  });
  roots.push(root);

  expect(outerConfig(outer, 'core.bare')).toBe('false');
  expect(outerConfig(outer, 'user.email')).toBe('');
  expect(outerConfig(outer, 'remote.origin.url')).toBe('');
});
