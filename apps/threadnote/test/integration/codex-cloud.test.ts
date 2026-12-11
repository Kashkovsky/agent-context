import {Array as EffectArray} from 'effect';
import {execFile} from '@threadnote/testing/node-child-process';
import {chmod, mkdir, mkdtemp, readFile, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {promisify} from '@threadnote/testing/node-util';
import {TestError} from '@threadnote/testing/test-error';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {describe, expect, it} from 'vitest';
import {skipWithoutNativeTypeScript} from '@threadnote/graph/test/helpers/native-typescript-session';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const exec = promisify(execFile);
const gitIdentity = {
  GIT_AUTHOR_EMAIL: 'cloud@threadnote.local',
  GIT_AUTHOR_NAME: 'Cloud Test',
  GIT_COMMITTER_EMAIL: 'cloud@threadnote.local',
  GIT_COMMITTER_NAME: 'Cloud Test',
};

async function fixture(options: {runtimeCodexHome?: boolean} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'threadnote-codex-cloud-'));
  const codexHome = options.runtimeCodexHome ? join(root, 'runtime', 'codex-home') : undefined;
  const remote = join(root, 'memory.git');
  const otherRemote = join(root, 'other.git');
  for (const path of [remote, otherRemote]) {
    await exec('git', ['init', '--bare', '--initial-branch=main', path]);
    const seed = `${path}-seed`;
    await exec('git', ['clone', path, seed]);
    await writeFile(join(seed, 'README.md'), '# Private memory fixture\n');
    await exec('git', ['-C', seed, 'add', '.']);
    await exec('git', ['-C', seed, 'commit', '-m', 'Seed memory'], {env: {...process.env, ...gitIdentity}});
    await exec('git', ['-C', seed, 'push', 'origin', 'main']);
  }
  const userHome = join(root, 'user-home');
  await mkdir(userHome);
  const home = join(root, 'home');
  const cli = (args: readonly string[], targetHome = home) =>
    exec(process.execPath, ['apps/threadnote/src/standalone.ts', ...args, '--home', targetHome], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...gitIdentity,
        HOME: userHome,
        NO_COLOR: '1',
        THREADNOTE_USER: undefined,
        THREADNOTE_AGENT_ID: undefined,
        THREADNOTE_ACCOUNT: undefined,
        CODEX_HOME: codexHome,
      },
      maxBuffer: 2 * 1024 * 1024,
    });
  const run = (args: readonly string[], targetHome = home) =>
    cli(
      [
        'cloud',
        'codex',
        ...args,
        ...(process.platform !== 'linux' && args[0] === 'bootstrap' ? ['--no-dev-skills'] : []),
      ],
      targetHome,
    );
  const bootstrap = (targetHome = home, team = 'personal', url = remote) =>
    run(['bootstrap', '--remote', url, '--team', team], targetHome);
  return {root, home, userHome, codexHome, remote, otherRemote, run, bootstrap, cli};
}

interface CodexCloudJsonResponse {
  readonly graph?: {
    readonly freshness?: string;
    readonly snapshot?: {readonly commit: string; readonly id: string};
    readonly status?: string;
  };
  readonly identity?: {readonly agentId: string; readonly user: string};
  readonly isError?: boolean;
  readonly shares?: readonly string[];
  readonly status?: string;
  readonly structuredContent?: {readonly memoryUri?: string};
}

function parsed(stdout: string): CodexCloudJsonResponse {
  const value: unknown = JSON.parse(stdout);
  if (!isCodexCloudJsonResponse(value)) throw new Error('Codex Cloud CLI returned an invalid JSON response.');
  return value;
}

function isCodexCloudJsonResponse(value: unknown): value is CodexCloudJsonResponse {
  if (typeof value !== 'object' || value === null || EffectArray.isArray(value)) return false;
  return (
    optionalProperty(value, 'isError', item => typeof item === 'boolean') &&
    optionalProperty(value, 'status', item => typeof item === 'string') &&
    optionalProperty(
      value,
      'shares',
      item => EffectArray.isArray(item) && EffectArray.every(item, entry => typeof entry === 'string'),
    ) &&
    optionalProperty(
      value,
      'structuredContent',
      item =>
        typeof item === 'object' &&
        item !== null &&
        !EffectArray.isArray(item) &&
        optionalProperty(item, 'memoryUri', entry => typeof entry === 'string'),
    ) &&
    optionalProperty(
      value,
      'identity',
      item =>
        typeof item === 'object' &&
        item !== null &&
        !EffectArray.isArray(item) &&
        'user' in item &&
        typeof item.user === 'string' &&
        'agentId' in item &&
        typeof item.agentId === 'string',
    ) &&
    optionalProperty(
      value,
      'graph',
      item =>
        typeof item === 'object' &&
        item !== null &&
        !EffectArray.isArray(item) &&
        (('freshness' in item && typeof item.freshness === 'string') ||
          ('status' in item && typeof item.status === 'string')) &&
        optionalProperty(
          item,
          'snapshot',
          snapshot =>
            typeof snapshot === 'object' &&
            snapshot !== null &&
            !EffectArray.isArray(snapshot) &&
            'id' in snapshot &&
            typeof snapshot.id === 'string' &&
            'commit' in snapshot &&
            typeof snapshot.commit === 'string',
        ),
    )
  );
}

function optionalProperty(value: object, key: string, validate: (property: unknown) => boolean): boolean {
  return !(key in value) || Reflect.get(value, key) === undefined || validate(Reflect.get(value, key));
}

describe('Codex Cloud CLI integration', () => {
  it.each(['threadnote-context', 'threadnote-code-graph'])(
    'rejects an unowned %s skill before previewing or creating a Git share',
    async skillName => {
      const f = await fixture();
      try {
        const skill = join(f.userHome, '.agents', 'skills', skillName, 'SKILL.md');
        await mkdir(join(f.userHome, '.agents', 'skills', skillName), {recursive: true});
        await writeFile(skill, 'Unrelated user skill.\n');
        for (const options of [['--dry-run'], []]) {
          await expect(
            f.run(['bootstrap', '--remote', f.remote, '--team', 'personal', ...options]),
          ).rejects.toMatchObject({
            stderr: expect.stringContaining('not managed by Threadnote'),
          });
          await expect(readFile(join(f.home, 'share', 'teams.json'))).rejects.toMatchObject({code: 'ENOENT'});
          await expect(readFile(join(f.home, 'codex-cloud', 'profile.json'))).rejects.toMatchObject({code: 'ENOENT'});
          expect(await readFile(skill, 'utf8')).toBe('Unrelated user skill.\n');
        }
      } finally {
        await rm(f.root, {recursive: true, force: true});
      }
    },
    30_000,
  );

  it('prepares a reusable structural graph, detects source changes, and refreshes it at startup', async context => {
    skipWithoutNativeTypeScript(context);
    const f = await fixture();
    const repo = join(f.root, 'source');
    try {
      await exec('git', ['init', '--initial-branch=main', repo]);
      await exec('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/threadnote/source.git']);
      const source = join(repo, 'greeting.ts');
      await writeFile(source, 'export function greeting() { return "hello"; }\n');
      const commit = async () => {
        await exec('git', ['-C', repo, 'add', '.']);
        await exec('git', ['-C', repo, 'commit', '-m', 'Source fixture'], {env: {...process.env, ...gitIdentity}});
      };
      await commit();
      await f.run(['bootstrap', '--remote', f.remote, '--team', 'personal', '--cwd', repo, '--dry-run']);
      await expect(readFile(join(f.home, 'codex-cloud', 'profile.json'))).rejects.toMatchObject({code: 'ENOENT'});
      await f.run(['bootstrap', '--remote', f.remote, '--team', 'personal', '--cwd', repo]);
      const first = parsed((await f.run(['verify', '--cwd', repo, '--json'])).stdout);
      expect(first).toMatchObject({status: 'ok', graph: {freshness: 'current'}});
      expect(first.graph?.snapshot?.id).toBeTruthy();
      const unchanged = parsed((await f.run(['start', '--cwd', repo, '--json'])).stdout);
      expect(unchanged.graph?.snapshot?.id).toBe(first.graph?.snapshot?.id);
      expect((await f.cli(['graph', 'query', '--cwd', repo, '--query', 'greeting', '--json'])).stdout).toContain(
        'greeting',
      );
      const durableBody = 'Greeting contract: return a friendly message.';
      const durable = parsed(
        (
          await f.run([
            'remember',
            '--project',
            'source',
            '--topic',
            'greeting',
            '--cwd',
            repo,
            '--code-ref',
            'greeting.ts',
            '--text',
            durableBody,
            '--json',
          ])
        ).stdout,
      );
      const durableUri = durable.structuredContent!.memoryUri!;
      const handoffBody = 'Task: greeting contract. Next step: preserve the friendly message.';
      const handoff = parsed(
        (
          await f.run([
            'remember',
            '--kind',
            'handoff',
            '--project',
            'source',
            '--topic',
            'greeting-task',
            '--text',
            handoffBody,
            '--json',
          ])
        ).stdout,
      );
      const handoffUri = handoff.structuredContent!.memoryUri!;
      const handoffRead = JSON.parse((await f.run(['read', '--uri', handoffUri, '--json'])).stdout);
      expect(handoffRead).toMatchObject({
        structuredContent: {complete: true, mode: 'content', resourceCount: 1},
      });
      const handoffRecord = parseMemoryDocument(handoffUri, handoffRead.structuredContent.content);
      expect(handoffRecord?.body).toBe(handoffBody);
      expect(handoffRecord?.metadata.memoryId).toMatch(/^tn_[a-f0-9]+$/u);
      const teams = JSON.parse(await readFile(join(f.home, 'share', 'teams.json'), 'utf8'));
      const shared = await readFile(
        join(teams.teams.personal.worktree, 'durable', 'projects', 'source', 'greeting.md'),
        'utf8',
      );
      const durableRecord = parseMemoryDocument(durableUri, shared);
      expect(durableRecord?.body).toBe(durableBody);
      expect(durableRecord?.metadata.memoryId).toMatch(/^tn_[a-f0-9]+$/u);
      for (const parts of [
        ['durable'],
        ['shared', 'unconfigured', 'durable'],
        ['shared', 'personal-other', 'durable'],
      ]) {
        const outside = join(
          f.home,
          'data',
          'local',
          'user',
          'codex-cloud',
          'memories',
          ...parts,
          'projects',
          'source',
        );
        await mkdir(outside, {recursive: true});
        await writeFile(
          join(outside, 'outside.md'),
          Effect.pipe(shared, EffectString.replace('return a friendly message.', 'OUTSIDE_SCOPE_MARKER.')),
        );
      }
      for (const args of [[], ['--code-ref', 'greeting.ts']]) {
        const brief = await f.run(['brief', '--cwd', repo, '--task', 'greeting contract', '--json', ...args]);
        const projected = JSON.parse(brief.stdout);
        expect(projected.coverage.graph).toEqual({
          complete: true,
          consideredRepositories: 1,
          readyRepositories: 1,
          requestedRepositories: 1,
          states: {current: 1},
        });
        expect(projected.graph.cards).toEqual(
          expect.arrayContaining([
            expect.objectContaining({symbol: expect.objectContaining({name: 'greeting', path: 'greeting.ts'})}),
          ]),
        );
        expect(projected.durableDecisions).toEqual([
          expect.objectContaining({
            uri: args.length > 0 ? `threadnote://memory/${durableRecord?.metadata.memoryId}` : durableUri,
            excerpt: durableBody,
            freshness: 'fresh',
            freshnessBasis: 'code-citations',
            preciseStatus: 'exact',
            citationSummary: expect.objectContaining({
              coverage: 'current-complete',
              exact: 1,
              relocated: 0,
              stale: 0,
              unknown: 0,
            }),
          }),
        ]);
        // Lexical recall may expire independently of the current code-citation lane.
        // The canonical read above proves the local handoff remains intact in either case.
        if (projected.coverage.gaps.includes('memory-recall-budget-exhausted')) {
          expect(projected.coverage.gaps).toEqual(['memory-recall-budget-exhausted']);
          expect(projected.evidenceState).toBe('partial');
          expect(projected.activeHandoffs).toEqual([]);
        } else {
          // This unanchored handoff has no source commit, so selection reports unknown freshness.
          expect(projected.coverage.gaps).toEqual(['memory-freshness-unknown']);
          expect(projected.evidenceState).toBe('degraded');
          expect(projected.activeHandoffs).toEqual([
            expect.objectContaining({
              kind: 'handoff',
              excerpt: expect.stringContaining('preserve the friendly message.'),
              freshness: 'unknown',
              freshnessBasis: 'source-commit',
            }),
          ]);
          expect(
            args.length > 0 ? [handoffUri, `threadnote://memory/${handoffRecord?.metadata.memoryId}`] : [handoffUri],
          ).toContain(projected.activeHandoffs[0]?.uri);
        }
        expect(brief.stdout).not.toContain('OUTSIDE_SCOPE_MARKER');
        expect(brief.stdout).not.toContain('/shared/unconfigured/');
        if (args.length > 0)
          expect(projected.coverage.memory.codeAnchors).toEqual({
            complete: true,
            matchedMemories: 1,
            requested: 1,
            resolved: 1,
          });
      }
      await expect(
        f.run(['brief', '--cwd', repo, '--task', 'greeting', '--team', 'unconfigured']),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('outside the configured'),
      });
      await writeFile(source, 'export function farewell() { return "goodbye"; }\n');
      await commit();
      await expect(f.run(['verify', '--cwd', repo, '--json'])).rejects.toMatchObject({
        stdout: expect.stringContaining('"status":"fail"'),
      });
      const refreshed = parsed((await f.run(['start', '--cwd', repo, '--json'])).stdout);
      expect(refreshed).toMatchObject({status: 'ok', graph: {freshness: 'current'}});
      expect(refreshed.graph?.snapshot?.id).not.toBe(first.graph?.snapshot?.id);
      expect((await exec('git', ['-C', repo, 'status', '--porcelain'])).stdout).toBe('');
      const tree = (await exec('git', ['--git-dir', f.remote, 'ls-tree', '-r', '--name-only', 'main'])).stdout;
      expect(tree).not.toMatch(/greeting\.ts|graph|sqlite/iu);
      // A relative --cwd resolves against the caller directory; this folder does not exist there.
      await expect(f.run(['start', '--cwd', 'relative-source', '--json'])).rejects.toMatchObject({
        stderr: expect.stringContaining('Not a Git repository'),
      });
    } finally {
      await rm(f.root, {recursive: true, force: true});
    }
  }, 90_000);

  it('preserves subdirectory graph selection in a configured monorepo', async () => {
    const f = await fixture();
    const repo = join(f.root, 'monorepo');
    const manifest = join(f.home, 'seed-manifest.yaml');
    try {
      for (const name of ['a', 'b']) {
        const directory = join(repo, 'apps', name);
        await mkdir(directory, {recursive: true});
        await writeFile(join(directory, 'package.json'), JSON.stringify({name: `@fixture/${name}`}));
        await writeFile(join(directory, 'index.ts'), `export const ${name} = true;\n`);
      }
      await writeFile(join(repo, 'package.json'), JSON.stringify({private: true, workspaces: ['apps/*']}));
      await exec('git', ['init', '--initial-branch=main', repo]);
      await exec('git', ['-C', repo, 'add', '.']);
      await exec('git', ['-C', repo, 'commit', '-m', 'Monorepo fixture'], {env: {...process.env, ...gitIdentity}});
      await mkdir(f.home, {recursive: true});
      await writeFile(
        manifest,
        EffectArray.join(
          [
            'version: 1',
            'projects:',
            ...EffectArray.flatMap(['a', 'b'], name => [
              `  - name: ${name}`,
              `    path: ${repo}`,
              '    seed: []',
              `    uri: threadnote://resources/repos/${name}`,
              '    graph:',
              '      closure: dependencies',
              `      roots: [apps/${name}]`,
            ]),
            '',
          ],
          '\n',
        ),
      );
      for (const name of ['a', 'b']) {
        const flags = ['--cwd', join(repo, 'apps', name), '--manifest', manifest];
        await f.run(['bootstrap', '--remote', f.remote, '--team', 'personal', ...flags]);
        const verified = JSON.parse((await f.run(['verify', '--json', ...flags])).stdout);
        expect(verified).toMatchObject({status: 'ok', graph: {freshness: 'current', projectCoverage: {project: name}}});
        const started = JSON.parse((await f.run(['start', '--json', ...flags])).stdout);
        expect(started.graph.snapshot.id).toBe(verified.graph.snapshot.id);
      }
      await expect(f.run(['verify', '--json', '--cwd', repo, '--manifest', manifest])).rejects.toMatchObject({
        stderr: expect.stringContaining('Graph scope is ambiguous'),
      });
    } finally {
      await rm(f.root, {recursive: true, force: true});
    }
  }, 60_000);

  it('waits for a concurrent process to finish its shared repository write before startup refresh', async () => {
    const f = await fixture();
    let owner: ReturnType<typeof Bun.spawn> | undefined;
    let startup: Promise<unknown> | undefined;
    const release = join(f.root, 'lock-owner.release');
    try {
      await f.bootstrap();
      const teams = JSON.parse(await readFile(join(f.home, 'share', 'teams.json'), 'utf8'));
      const ready = join(f.root, 'lock-owner.ready');
      const helper = join(import.meta.dirname, '../helpers/codex-cloud-lock-owner.ts');
      owner = Bun.spawn({
        cmd: [process.execPath, helper, f.home, ready, release, join(teams.teams.personal.worktree, 'README.md')],
        stdout: 'pipe',
        stderr: 'pipe',
      });
      await expect
        .poll(
          async () => {
            if (owner!.exitCode !== null) {
              throw TestError.make({message: `Lock owner exited before becoming ready: ${owner!.exitCode}`});
            }
            return Bun.file(ready).exists();
          },
          {timeout: 10_000},
        )
        .toBe(true);
      const pending = f.run(['start', '--json']).then(
        result => ({result}),
        error => ({error}),
      );
      startup = pending;
      expect(await Promise.race([pending, Bun.sleep(2_000).then(() => undefined)])).toBeUndefined();
      await writeFile(release, 'release');
      expect(await owner.exited).toBe(0);
      expect(await pending).toMatchObject({result: {stdout: expect.stringContaining('"status":"ok"')}});
    } finally {
      await writeFile(release, 'release');
      if (owner) {
        const exited = await Promise.race([owner.exited, Bun.sleep(5_000).then(() => undefined)]);
        if (exited === undefined) owner.kill(9);
        await owner.exited;
      }
      await startup;
      await rm(f.root, {recursive: true, force: true});
    }
  }, 45_000);

  it('keeps dry run inert, reuses bootstrap, persists identity, and verifies missing artifacts', async () => {
    const f = await fixture();
    try {
      await f.run(['bootstrap', '--remote', f.remote, '--team', 'personal', '--dry-run']);
      await expect(readFile(join(f.home, 'codex-cloud', 'profile.json'))).rejects.toMatchObject({code: 'ENOENT'});
      await expect(readFile(join(f.home, 'share', 'teams.json'))).rejects.toMatchObject({code: 'ENOENT'});
      await f.bootstrap();
      const profile = await readFile(join(f.home, 'codex-cloud', 'profile.json'), 'utf8');
      const teams = await readFile(join(f.home, 'share', 'teams.json'), 'utf8');
      expect((await f.bootstrap()).stdout).toContain('reusing it');
      expect(await readFile(join(f.home, 'codex-cloud', 'profile.json'), 'utf8')).toBe(profile);
      expect(await readFile(join(f.home, 'share', 'teams.json'), 'utf8')).toBe(teams);
      expect(parsed((await f.run(['verify', '--json'])).stdout)).toMatchObject({
        status: 'ok',
        identity: {user: 'codex-cloud', agentId: 'codex-cloud'},
        shares: ['personal'],
      });
      const registry = JSON.parse(await readFile(join(f.home, 'integrations', 'agents.json'), 'utf8'));
      expect(registry.hosts.codex.mcp).toMatchObject({
        artifactProfile: 'codex-cloud-personal',
        transport: 'cli',
        repair: false,
      });
      await expect(readFile(join(f.userHome, '.codex', 'config.toml'))).rejects.toMatchObject({code: 'ENOENT'});
      const skill = join(f.userHome, '.agents', 'skills', 'threadnote-context', 'SKILL.md');
      await rm(skill);
      await expect(f.run(['verify', '--json'])).rejects.toMatchObject({
        stdout: expect.stringContaining('"status":"fail"'),
        stderr: expect.stringContaining('verification failed'),
      });
      await f.bootstrap();
      expect(await readFile(skill, 'utf8')).toContain('Personal Codex Cloud');
      await expect(f.run(['bootstrap', '--remote', f.otherRemote, '--team', 'personal'])).rejects.toMatchObject({
        stderr: expect.stringContaining('different remote'),
      });
      await expect(
        f.run(['bootstrap', '--remote', f.remote, '--team', 'personal', '--user', 'other-user']),
      ).rejects.toMatchObject({stderr: expect.stringContaining('already uses user')});
      const accessConflict = JSON.parse(teams);
      accessConflict.teams.personal.access = 'read-only';
      await writeFile(join(f.home, 'share', 'teams.json'), JSON.stringify(accessConflict));
      await expect(f.bootstrap()).rejects.toMatchObject({stderr: expect.stringContaining('not read-write')});
      await writeFile(join(f.home, 'share', 'teams.json'), teams);
      const invalidRemote = JSON.parse(teams);
      invalidRemote.teams.personal.remote = 'https://example.invalid/memory.git?token=fixture-value';
      await writeFile(join(f.home, 'share', 'teams.json'), JSON.stringify(invalidRemote));
      await expect(f.run(['start', '--json'])).rejects.toMatchObject({
        stderr: expect.stringContaining('credential-free URL'),
      });
      await expect(f.run(['recall', '--cwd', process.cwd(), '--query', 'fixture'])).rejects.toMatchObject({
        stderr: expect.stringContaining('credential-free URL'),
      });
      await writeFile(join(f.home, 'share', 'teams.json'), teams);
      await mkdir(join(f.home, 'cursor-cloud'));
      await writeFile(
        join(f.home, 'cursor-cloud', 'profile.json'),
        JSON.stringify({
          account: 'local',
          agentId: 'other-agent',
          provider: 'cursor-cloud',
          user: 'other-user',
          version: 1,
        }),
      );
      await expect(f.run(['verify', '--json'])).rejects.toMatchObject({
        stderr: expect.stringContaining('conflicting identities'),
      });
      await rm(join(f.home, 'cursor-cloud'), {recursive: true});
      await f.bootstrap(f.home, 'docs', f.otherRemote);
      expect(parsed((await f.run(['verify', '--json'])).stdout).shares).toEqual(['docs', 'personal']);
    } finally {
      await rm(f.root, {recursive: true, force: true});
    }
  }, 90_000);

  it('rehydrates lost Codex Cloud startup artifacts without changing identity, user files, or shared memory', async () => {
    const f = await fixture({runtimeCodexHome: true});
    const codexHome = f.codexHome!;
    const instruction = join(codexHome, 'AGENTS.md');
    const startSkill = join(codexHome, 'threadnote-start-skill.md');
    const configToml = join(codexHome, 'config.toml');
    const customSkill = join(f.userHome, '.agents', 'skills', 'personal', 'SKILL.md');
    try {
      await mkdir(codexHome, {recursive: true});
      await writeFile(configToml, 'model = "user-selected-model"\n');
      await mkdir(join(f.userHome, '.agents', 'skills', 'personal'), {recursive: true});
      await writeFile(customSkill, 'User-owned skill.\n');
      await f.bootstrap();
      const profile = await readFile(join(f.home, 'codex-cloud', 'profile.json'), 'utf8');
      const teams = await readFile(join(f.home, 'share', 'teams.json'), 'utf8');
      const registry = await readFile(join(f.home, 'integrations', 'agents.json'), 'utf8');
      const sharedHead = Effect.pipe(
        (await exec('git', ['--git-dir', f.remote, 'rev-parse', 'refs/heads/main'])).stdout,
        EffectString.trim,
      );
      const persistentSkills = await Promise.all(
        EffectArray.map(['threadnote-context', 'threadnote-code-graph'], name =>
          readFile(join(f.userHome, '.agents', 'skills', name, 'SKILL.md'), 'utf8'),
        ),
      );

      await rm(instruction);
      await rm(startSkill);
      await expect(f.run(['verify', '--json'])).rejects.toMatchObject({
        stdout: expect.stringContaining('"status":"fail"'),
        stderr: expect.stringContaining('verification failed'),
      });
      expect(
        Effect.pipe(
          (await exec('git', ['--git-dir', f.remote, 'rev-parse', 'refs/heads/main'])).stdout,
          EffectString.trim,
        ),
      ).toBe(sharedHead);
      await expect(readFile(instruction)).rejects.toMatchObject({code: 'ENOENT'});
      await expect(readFile(startSkill)).rejects.toMatchObject({code: 'ENOENT'});
      expect(await readFile(configToml, 'utf8')).toBe('model = "user-selected-model"\n');
      expect(await readFile(customSkill, 'utf8')).toBe('User-owned skill.\n');
      expect(await readFile(join(f.home, 'codex-cloud', 'profile.json'), 'utf8')).toBe(profile);
      expect(await readFile(join(f.home, 'share', 'teams.json'), 'utf8')).toBe(teams);
      expect(await readFile(join(f.home, 'integrations', 'agents.json'), 'utf8')).toBe(registry);
      expect(
        await Promise.all(
          EffectArray.map(['threadnote-context', 'threadnote-code-graph'], name =>
            readFile(join(f.userHome, '.agents', 'skills', name, 'SKILL.md'), 'utf8'),
          ),
        ),
      ).toEqual(persistentSkills);

      const started = parsed((await f.run(['start', '--json'])).stdout);
      expect(started).toMatchObject({
        status: 'ok',
        identity: {user: 'codex-cloud', agentId: 'codex-cloud'},
        shares: ['personal'],
      });
      expect(await readFile(instruction, 'utf8')).toContain('Personal Codex Cloud');
      expect(await readFile(startSkill, 'utf8')).toContain('--cwd "$PWD"');
      expect(await readFile(configToml, 'utf8')).toBe('model = "user-selected-model"\n');
      expect(await readFile(customSkill, 'utf8')).toBe('User-owned skill.\n');
      expect(await readFile(join(f.home, 'codex-cloud', 'profile.json'), 'utf8')).toBe(profile);
      expect(await readFile(join(f.home, 'share', 'teams.json'), 'utf8')).toBe(teams);
      const restoredRegistry = await readFile(join(f.home, 'integrations', 'agents.json'), 'utf8');
      expect(JSON.parse(restoredRegistry).hosts.codex).toMatchObject({
        mcp: {artifactProfile: 'codex-cloud-personal', hostRoot: codexHome, transport: 'cli'},
        status: 'current',
      });
      const restoredFiles = await Promise.all([readFile(instruction, 'utf8'), readFile(startSkill, 'utf8')]);
      expect(parsed((await f.run(['start', '--json'])).stdout).status).toBe('ok');
      expect(await Promise.all([readFile(instruction, 'utf8'), readFile(startSkill, 'utf8')])).toEqual(restoredFiles);
      expect(await readFile(join(f.home, 'integrations', 'agents.json'), 'utf8')).toBe(restoredRegistry);
      expect(
        Effect.pipe(
          (await exec('git', ['--git-dir', f.remote, 'rev-parse', 'refs/heads/main'])).stdout,
          EffectString.trim,
        ),
      ).toBe(sharedHead);

      await rm(startSkill);
      await writeFile(startSkill, 'Unowned Codex Cloud file.\n');
      await expect(f.run(['start', '--json'])).rejects.toMatchObject({
        stderr: expect.stringContaining('not managed by Threadnote'),
      });
      expect(await readFile(startSkill, 'utf8')).toBe('Unowned Codex Cloud file.\n');
      expect(
        Effect.pipe(
          (await exec('git', ['--git-dir', f.remote, 'rev-parse', 'refs/heads/main'])).stdout,
          EffectString.trim,
        ),
      ).toBe(sharedHead);
    } finally {
      await rm(f.root, {recursive: true, force: true});
    }
  }, 90_000);

  it('pushes durable memory across isolated homes, refreshes startup, and keeps handoffs local', async () => {
    const f = await fixture();
    try {
      const second = join(f.root, 'second-home');
      await f.bootstrap();
      await f.bootstrap(second);
      const stored = parsed(
        (
          await f.run([
            'remember',
            '--project',
            'fixture',
            '--topic',
            'contract',
            '--text',
            'Cloud persistence contract marker.',
            '--json',
          ])
        ).stdout,
      );
      const uri = stored.structuredContent!.memoryUri!;
      expect(uri).toContain('/user/codex-cloud/memories/shared/personal/');
      expect(parsed((await f.run(['start', '--json'], second)).stdout).status).toBe('ok');
      expect(
        (
          await f.run(
            ['recall', '--cwd', process.cwd(), '--query', 'Cloud persistence contract marker', '--project', 'fixture'],
            second,
          )
        ).stdout,
      ).toContain(Effect.pipe(uri, EffectString.replace('threadnote://user/codex-cloud/', '')));
      expect((await f.run(['read', '--uri', uri], second)).stdout).toContain('Cloud persistence contract marker');
      const handoff = parsed(
        (
          await f.run([
            'remember',
            '--kind',
            'handoff',
            '--project',
            'fixture',
            '--topic',
            'local-task',
            '--text',
            'Local task handoff marker.',
            '--json',
          ])
        ).stdout,
      );
      expect((await f.run(['read', '--uri', handoff.structuredContent!.memoryUri!])).stdout).toContain(
        'Local task handoff marker',
      );
      await expect(f.run(['read', '--uri', handoff.structuredContent!.memoryUri!], second)).rejects.toBeDefined();
      const tree = await exec('git', ['--git-dir', f.remote, 'ls-tree', '-r', '--name-only', 'main']);
      expect(tree.stdout).toContain('contract.md');
      expect(tree.stdout).not.toContain('local-task');
      const seed = `${f.remote}-seed`;
      await exec('git', ['-C', seed, 'pull', '--rebase'], {env: {...process.env, ...gitIdentity}});
      const inbound = join(seed, 'durable', 'projects', 'fixture');
      await mkdir(inbound, {recursive: true});
      await writeFile(
        join(inbound, 'malformed.md'),
        EffectArray.join(['not a memory', '  code_citation: {not-json}', '', 'malformed fixture'], '\r'),
      );
      await exec('git', ['-C', seed, 'add', '.']);
      await exec('git', ['-C', seed, 'commit', '-m', 'Malformed inbound fixture'], {
        env: {...process.env, ...gitIdentity},
      });
      await exec('git', ['-C', seed, 'push']);
      await expect(f.run(['start', '--json'], second)).rejects.toMatchObject({
        stdout: expect.stringContaining('pending memory conflict'),
        stderr: expect.stringContaining('verification failed'),
      });
      await expect(f.bootstrap(second)).rejects.toMatchObject({
        stderr: expect.stringContaining('share conflicts --team personal'),
      });
    } finally {
      await rm(f.root, {recursive: true, force: true});
    }
  }, 90_000);

  it('enforces selected shares and replacements and surfaces rejected pushes', async () => {
    const f = await fixture();
    try {
      await f.bootstrap();
      await f.bootstrap(f.home, 'docs', f.otherRemote);
      const stored = parsed(
        (
          await f.run([
            'remember',
            '--team',
            'personal',
            '--project',
            'fixture',
            '--topic',
            'contract',
            '--text',
            'Original reviewed contract.',
            '--json',
          ])
        ).stdout,
      );
      const uri = stored.structuredContent!.memoryUri!;
      await expect(f.run(['remember', '--text', 'Ambiguous durable write.'])).rejects.toMatchObject({
        stderr: expect.stringContaining('requires team'),
      });
      await expect(
        f.run(['remember', '--team', 'docs', '--replace-uri', uri, '--text', 'Wrong share replacement.']),
      ).rejects.toMatchObject({stderr: expect.stringContaining('configured Codex Cloud share')});
      await expect(
        f.run(['remember', '--team', 'docs', '--reference', uri, '--text', 'Wrong share reference.']),
      ).rejects.toMatchObject({stderr: expect.stringContaining('selected share')});
      await expect(
        f.run(['read', '--uri', Effect.pipe(uri, EffectString.replace('/personal/', '/unconfigured/'))]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('configured Codex Cloud share'),
      });
      await f.run([
        'remember',
        '--replace-uri',
        uri,
        '--project',
        'fixture',
        '--topic',
        'contract',
        '--text',
        'Updated reviewed contract.',
      ]);
      expect((await f.run(['read', '--uri', uri])).stdout).toContain('Updated reviewed contract');
      const selectedWorktree = JSON.parse(await readFile(join(f.home, 'share', 'teams.json'), 'utf8')).teams.personal
        .worktree;
      const selectedFile = join(selectedWorktree, 'durable', 'projects', 'fixture', 'contract.md');
      const committedContent = await readFile(selectedFile, 'utf8');
      await writeFile(selectedFile, `${committedContent}\nUncommitted local edit marker.\n`);
      await expect(
        f.run([
          'remember',
          '--replace-uri',
          uri,
          '--project',
          'fixture',
          '--topic',
          'contract',
          '--text',
          'Conflicting replacement.',
        ]),
      ).rejects.toBeDefined();
      expect(await readFile(selectedFile, 'utf8')).toContain('Uncommitted local edit marker');
      expect(
        (await exec('git', ['--git-dir', f.remote, 'show', 'main:durable/projects/fixture/contract.md'])).stdout,
      ).toContain('Updated reviewed contract');
      await writeFile(selectedFile, committedContent);
      await expect(
        f.run([
          'remember',
          '--team',
          'docs',
          '--relation',
          JSON.stringify({type: 'references', uri}),
          '--text',
          'Wrong share relation.',
        ]),
      ).rejects.toMatchObject({stderr: expect.stringContaining('authorized memory scope')});
      await expect(f.run(['read', '--uri', 'threadnote://memory/tn_outside_scope'])).rejects.toBeDefined();
      await expect(f.run(['read', '--uri', uri, '--team', 'docs'])).rejects.toMatchObject({
        stderr: expect.stringContaining('configured Codex Cloud share'),
      });
      const tree = await exec('git', ['--git-dir', f.otherRemote, 'ls-tree', '-r', '--name-only', 'main']);
      expect(tree.stdout).not.toContain('contract.md');
      const hook = join(f.remote, 'hooks', 'pre-receive');
      await writeFile(hook, '#!/bin/sh\necho "Fixture push denied" >&2\nexit 1\n');
      await chmod(hook, 0o755);
      await expect(
        f.run(['remember', '--team', 'personal', '--topic', 'rejected', '--text', 'Rejected write marker.', '--json']),
      ).rejects.toMatchObject({
        stdout: expect.stringContaining('"isError":true'),
        stderr: expect.stringContaining('remember failed'),
      });
      await rm(f.remote, {recursive: true, force: true});
      await expect(f.run(['start', '--json'])).rejects.toBeDefined();
    } finally {
      await rm(f.root, {recursive: true, force: true});
    }
  }, 90_000);
});
