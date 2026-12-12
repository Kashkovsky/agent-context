// Git mirrors, task snapshots, held-out tests and the offline verifier (protocol sections 4.5 and 6.4).
import {appendFileSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, posix} from 'node:path';
import {fail, fill, matchesAny, must, run, type CommandResult, type PoolTask, type RepositoryConfig} from './common.ts';

export type Isolation = 'sandbox-exec' | 'unshare' | 'none';

/** Fixed identity and date, so a snapshot of the same tree has the same commit ID on every machine. */
const SNAPSHOT_ENV = {
  GIT_AUTHOR_NAME: 'agent-efficiency-v1',
  GIT_AUTHOR_EMAIL: 'study@invalid',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'agent-efficiency-v1',
  GIT_COMMITTER_EMAIL: 'study@invalid',
  GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};

export interface TaskPaths {
  readonly root: string;
  readonly base: string;
  readonly threadnoteHome: string;
  readonly prepareRecord: string;
  /** The merge-commit content of the reference test files, so the verifier needs no git or network. */
  readonly referenceTests: string;
}

export function taskPaths(workspace: string, slug: string): TaskPaths {
  const root = join(workspace, 'tasks', slug);
  return {
    root,
    base: join(root, 'base'),
    threadnoteHome: join(root, 'threadnote-home'),
    prepareRecord: join(root, 'prepare.json'),
    referenceTests: join(root, 'reference-tests'),
  };
}

export function mirrorPath(workspace: string, repo: RepositoryConfig): string {
  return join(workspace, 'mirrors', `${repo.id}.git`);
}

/** A bare blob-less clone, shared by all tasks of a repository. Commits are fetched on demand. */
export async function ensureMirror(
  workspace: string,
  repo: RepositoryConfig,
  commits: readonly string[],
): Promise<string> {
  const mirror = mirrorPath(workspace, repo);
  if (!existsSync(mirror)) {
    mkdirSync(dirname(mirror), {recursive: true});
    await must(['git', 'clone', '--quiet', '--bare', '--filter=blob:none', repo.cloneUrl, mirror]);
  }
  for (const commit of commits) {
    const present = await run(['git', '-C', mirror, 'cat-file', '-e', `${commit}^{commit}`]);
    if (present.exitCode !== 0) await must(['git', '-C', mirror, 'fetch', '--quiet', 'origin', commit]);
  }
  return mirror;
}

/** Writes the tree of a commit into an empty directory, without git history. */
export async function exportTree(mirror: string, commit: string, target: string): Promise<void> {
  // The blob-less mirror fetches missing blobs lazily, and a whole-tree batch is too large for GitHub (HTTP 400).
  // Trees come from a sibling store with full blobs, filled by one shallow fetch per commit.
  const store = mirror.replace(/\.git$/, '-trees.git');
  if (!existsSync(store)) await must(['git', 'init', '--quiet', '--bare', store]);
  const present = await run(['git', '-C', store, 'cat-file', '-e', `${commit}^{commit}`]);
  if (present.exitCode !== 0) {
    const url = await must(['git', '-C', mirror, 'config', 'remote.origin.url']);
    await must(['git', '-C', store, 'fetch', '--quiet', '--depth=1', url, commit], {timeoutMs: 60 * 60_000});
  }
  mkdirSync(target, {recursive: true});
  const result = await run([
    'bash',
    '-c',
    'set -o pipefail; git -C "$0" archive --format=tar "$1" | tar -x -C "$2"',
    store,
    commit,
    target,
  ]);
  if (result.exitCode !== 0) fail(`cannot export ${commit}: ${result.stderr.trim()}`);
}

/** Makes a directory a one-commit repository. The agent sees no history, so it cannot read the merge commit. */
export async function snapshotRepository(dir: string): Promise<string> {
  const env = {...process.env, ...SNAPSHOT_ENV};
  const git = (...args: string[]) =>
    must(['git', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {cwd: dir, env});
  await git('init', '--quiet', '--initial-branch=main');
  await git('add', '--all');
  await git('commit', '--quiet', '--allow-empty', '--message', 'base');
  return git('rev-parse', 'HEAD');
}

export interface ChangedFile {
  readonly status: string;
  readonly path: string;
}

export async function changedFiles(mirror: string, parent: string, merge: string): Promise<ChangedFile[]> {
  const out = await must(['git', '-C', mirror, 'diff', '--name-status', '--no-renames', parent, merge]);
  return out
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [status, path] = line.split('\t');
      return {status, path};
    });
}

export async function treeFiles(mirror: string, commit: string): Promise<string[]> {
  return (await must(['git', '-C', mirror, 'ls-tree', '-r', '--name-only', commit])).split('\n').filter(Boolean);
}

/** Puts the reference test files back: the merge-commit content, or no file where the merge deleted it. */
export async function restoreFiles(
  mirror: string,
  commit: string,
  files: readonly string[],
  dir: string,
): Promise<void> {
  for (const file of files) {
    const target = join(dir, file);
    const blob = Bun.spawn(['git', '-C', mirror, 'show', `${commit}:${file}`], {stdout: 'pipe', stderr: 'ignore'});
    const bytes = new Uint8Array(await new Response(blob.stdout).arrayBuffer());
    if ((await blob.exited) === 0) {
      mkdirSync(dirname(target), {recursive: true});
      writeFileSync(target, bytes);
    } else {
      rmSync(target, {force: true});
    }
  }
}

/** Copies the saved reference tests into a checkout; a file absent from the saved set is deleted. */
export function applyReferenceTests(referenceDir: string, files: readonly string[], dir: string): void {
  for (const file of files) {
    const source = join(referenceDir, file);
    const target = join(dir, file);
    if (existsSync(source)) {
      mkdirSync(dirname(target), {recursive: true});
      copyFileSync(source, target);
    } else {
      rmSync(target, {force: true});
    }
  }
}

/** Test units: the runnable test files among a set of test files. */
export function testUnits(repo: RepositoryConfig, testFiles: readonly string[]): string[] {
  return [...new Set(testFiles.filter(f => matchesAny(repo.runnableTests, f)))].sort();
}

/**
 * Pass-to-pass candidates: existing runnable test files in `test/` folders in the directory of a changed source file
 * or up to two levels above it.
 */
export function passToPassCandidates(
  repo: RepositoryConfig,
  sourceFiles: readonly string[],
  parentTree: readonly string[],
  exclude: readonly string[],
  limit = 10,
): string[] {
  const runnable = parentTree.filter(f => matchesAny(repo.runnableTests, f));
  const candidates = new Set<string>();
  for (const file of sourceFiles) {
    let dir = posix.dirname(file);
    for (let level = 0; level < 3 && dir !== '.'; level += 1, dir = posix.dirname(dir)) {
      for (const test of runnable) if (test.startsWith(`${dir}/test/`)) candidates.add(test);
    }
  }
  return [...candidates]
    .filter(u => !exclude.includes(u))
    .sort()
    .slice(0, limit);
}

export function resolveIsolation(requested: string | undefined): Isolation {
  if (requested === 'sandbox-exec' || requested === 'unshare' || requested === 'none') return requested;
  if (requested !== undefined && requested !== 'auto') fail(`unknown isolation ${requested}`);
  if (process.platform === 'darwin') return 'sandbox-exec';
  if (process.platform === 'linux') return 'unshare';
  return fail('no network isolation for this platform; pass --isolation none and report it');
}

const SANDBOX_PROFILE =
  '(version 1)(allow default)(deny network-outbound)' +
  '(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))';

/** Wraps a shell command so it has no network access except loopback. */
export function offline(command: string, isolation: Isolation): string[] {
  if (isolation === 'sandbox-exec') return ['sandbox-exec', '-p', SANDBOX_PROFILE, 'sh', '-c', command];
  if (isolation === 'unshare') {
    return ['unshare', '--net', '--map-root-user', 'sh', '-c', `ip link set lo up 2>/dev/null; ${command}`];
  }
  return ['sh', '-c', command];
}

export interface StepRecord {
  readonly name: string;
  readonly command: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly timedOut: boolean;
}

export interface StepRunner {
  readonly steps: StepRecord[];
  /** Runs a named shell command, logs its output, and returns whether it passed. */
  step(name: string, command: string, options: {offline: boolean; deadline: number}): Promise<CommandResult>;
}

export function stepRunner(
  dir: string,
  repo: RepositoryConfig,
  isolation: Isolation,
  logPath: string,
  extraEnv: Record<string, string> = {},
): StepRunner {
  const steps: StepRecord[] = [];
  return {
    steps,
    async step(name, command, options) {
      const env = {...process.env, ...repo.verifier.environment, ...extraEnv};
      const argv = options.offline ? offline(command, isolation) : ['sh', '-c', command];
      const timeoutMs = Math.max(1, options.deadline - Date.now());
      appendFileSync(logPath, `\n### ${name}: ${command}\n`);
      const result = await run(argv, {cwd: dir, env, timeoutMs});
      appendFileSync(logPath, result.stdout + result.stderr);
      appendFileSync(logPath, `\n### exit ${result.exitCode}${result.timedOut ? ' (time limit)' : ''}\n`);
      steps.push({name, command, exitCode: result.exitCode, durationMs: result.durationMs, timedOut: result.timedOut});
      return result;
    },
  };
}

/** The verifier test command for a set of units. */
export function testCommand(repo: RepositoryConfig, units: readonly string[]): string {
  const args = units.map(unit => fill(repo.verifier.unitArgument, {unit})).join(' ');
  return fill(repo.verifier.test, {units: args});
}

/** Runs the build commands offline; true when all pass. */
export async function build(
  runner: StepRunner,
  repo: RepositoryConfig,
  label: string,
  deadline: number,
): Promise<boolean> {
  for (const command of repo.verifier.build) {
    const built = await runner.step(`${label} build`, command, {offline: true, deadline});
    if (built.exitCode !== 0) return false;
  }
  return true;
}

/** Runs the test command for the units offline; true when it passes. */
export async function testOnly(
  runner: StepRunner,
  repo: RepositoryConfig,
  units: readonly string[],
  label: string,
  deadline: number,
): Promise<boolean> {
  if (units.length === 0) return true;
  const tested = await runner.step(`${label} test`, testCommand(repo, units), {offline: true, deadline});
  return tested.exitCode === 0;
}

/** Builds offline, then runs the units; true when the build and every test pass. */
export async function buildAndTest(
  runner: StepRunner,
  repo: RepositoryConfig,
  units: readonly string[],
  label: string,
  deadline: number,
): Promise<boolean> {
  return (await build(runner, repo, label, deadline)) && testOnly(runner, repo, units, label, deadline);
}

export interface QualificationRecord {
  readonly schema: 1;
  readonly taskId: string;
  readonly status: 'qualified' | 'rejected';
  readonly rule?: string;
  readonly reason?: string;
  readonly baseCommit: string;
  readonly snapshotCommit: string;
  readonly referenceTestFiles: string[];
  readonly failToPass: string[];
  readonly passToPass: string[];
  readonly verifierMs: number | null;
  readonly isolation: Isolation;
  readonly steps: StepRecord[];
  readonly machine: Record<string, string | number>;
  readonly toolCommit: string | null;
}

export function referenceTestFiles(task: PoolTask): string[] {
  return [...task.files.tests].sort();
}
