import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {cpus, homedir, release, totalmem} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {parseArgs, type ParseArgsConfig} from 'node:util';

export type Arm = 'bare' | 'threadnote';
export type Category = 'cross-file' | 'local';

export interface VerifierConfig {
  readonly setup: readonly string[];
  readonly build: readonly string[];
  readonly test: string;
  readonly unitArgument: string;
  readonly environment: Readonly<Record<string, string>>;
}

export interface RepositoryConfig {
  readonly id: string;
  readonly github: string;
  readonly cloneUrl: string;
  readonly defaultBranch: string;
  readonly testFiles: readonly string[];
  readonly runnableTests: readonly string[];
  readonly excludedFiles: readonly string[];
  readonly sourceRoots: readonly string[];
  readonly verifier: VerifierConfig;
  readonly agentEnvironment: Readonly<Record<string, string>>;
}

export interface PriceRow {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface Study {
  readonly studyId: string;
  readonly arms: readonly Arm[];
  readonly repositories: readonly RepositoryConfig[];
  readonly pool: {
    readonly minNonTestChangedLines: number;
    readonly maxNonTestChangedLines: number;
    readonly minIssueTextCharacters: number;
  };
  readonly sampling: {
    readonly crossFileTasks: number;
    readonly localTasks: number;
    readonly tasksPerRepository: number;
  };
  readonly repetitions: number;
  readonly budgets: {
    readonly steps: number;
    readonly tokens: number;
    readonly wallTimeMinutes: number;
    readonly verifierMinutes: number;
  };
  readonly agent: {
    readonly disallowedTools: readonly string[];
    readonly environment: Readonly<Record<string, string>>;
    readonly passEnvironment: readonly string[];
    readonly promptTemplate: string;
    readonly fixedCostPrompt: string;
  };
  readonly model: {
    readonly id: string | null;
    readonly parameters: {
      readonly arguments: readonly string[];
      readonly environment: Readonly<Record<string, string>>;
    };
  };
  readonly threadnote: {readonly embeddingModel: string; readonly readyTimeoutMinutes: number};
  readonly pricingTable: {readonly models: Readonly<Record<string, PriceRow>>} | null;
}

/** One candidate task in `tasks/pool.json`. */
export interface PoolTask {
  readonly id: string;
  readonly repository: string;
  readonly pr: {readonly number: number; readonly url: string; readonly mergedAt: string; readonly mergeCommit: string};
  readonly issue: {readonly number: number; readonly url: string; readonly title: string; readonly body: string};
  readonly parentCommit: string;
  readonly files: {readonly tests: string[]; readonly source: string[]; readonly excluded: string[]};
  readonly nonTestChangedLines: number;
  readonly category: Category;
  readonly topLevelDirectories: string[];
}

export interface Pool {
  readonly schema: 1;
  readonly tasks: readonly PoolTask[];
  readonly [key: string]: unknown;
}

/** The default study directory is the parent of `tools/`. */
export const DEFAULT_STUDY_DIR = resolve(import.meta.dir, '..', '..');

type OptionSpec = {readonly type: 'string' | 'boolean'; readonly default?: string | boolean};
type OptionValues<T extends Record<string, OptionSpec>> = {
  [K in keyof T]: T[K] extends {type: 'boolean'}
    ? boolean | undefined
    : T[K] extends {default: string}
      ? string
      : string | undefined;
};

/** Parses `--name value` flags, adds `--study-dir` and `--help`, and returns the study directory. */
export function cli<T extends Record<string, OptionSpec>>(options: T, usage: string) {
  const parsed = parseArgs({
    options: {...options, 'study-dir': {type: 'string'}, help: {type: 'boolean'}} as ParseArgsConfig['options'],
    allowPositionals: false,
    strict: true,
  });
  const values = parsed.values as OptionValues<T> & {'study-dir'?: string; help?: boolean};
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }
  return {values: values as OptionValues<T>, studyDir: resolve(values['study-dir'] ?? DEFAULT_STUDY_DIR)};
}

/**
 * The work directory as a real path. Threadnote refuses to install into a home whose path crosses a symbolic link
 * (for example /var on macOS), so every derived path must be real.
 */
/** Files that tools walk up to find. A workspace below one of them leaks host configuration into the task. */
const HOST_MARKERS = [
  '.git',
  'package.json',
  'node_modules',
  'AGENTS.md',
  'CLAUDE.md',
  'pnpm-workspace.yaml',
  'tsconfig.json',
];

/**
 * The work directory: `--workspace`, else `$AGENT_EFFICIENCY_WORKSPACE/<study>`, else
 * `~/.cache/threadnote-agent-efficiency/<study>`. It must not be inside a repository or package: corepack, Node module
 * resolution, and the agent's CLAUDE.md lookup all walk up from the task checkout.
 */
export function workspaceDir(requested: string | undefined, studyDir: string): string {
  const root = process.env.AGENT_EFFICIENCY_WORKSPACE ?? join(homedir(), '.cache', 'threadnote-agent-efficiency');
  const path = resolve(requested ?? join(root, basename(resolve(studyDir))));
  mkdirSync(path, {recursive: true});
  const real = realpathSync(path);
  for (let dir = dirname(real); ; dir = dirname(dir)) {
    const marker = HOST_MARKERS.find(name => existsSync(join(dir, name)));
    if (marker !== undefined)
      fail(`workspace ${real} is below ${join(dir, marker)}; choose a directory outside any repository`);
    if (dirname(dir) === dir) break;
  }
  return real;
}

export function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function loadStudy(studyDir: string): Study {
  return readJson<Study>(join(studyDir, 'study.json'));
}

export function repository(study: Study, id: string): RepositoryConfig {
  return study.repositories.find(r => r.id === id) ?? fail(`unknown repository ${id}`);
}

export function loadPool(studyDir: string): Pool {
  const path = join(studyDir, 'tasks', 'pool.json');
  if (!existsSync(path)) fail(`missing ${path}; run build-pool first`);
  return readJson<Pool>(path);
}

export function poolTask(pool: Pool, id: string): PoolTask {
  return pool.tasks.find(t => t.id === id) ?? fail(`task ${id} is not in tasks/pool.json`);
}

/** A file-system-safe form of a task ID such as `vscode#123`. */
export function taskSlug(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/g, '-');
}

export function sha256Hex(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Glob match with `!pattern` exclusions; a path matches when it matches a positive pattern and no exclusion. */
export function matchesAny(patterns: readonly string[], path: string): boolean {
  const positive = patterns.filter(p => !p.startsWith('!'));
  const negative = patterns.filter(p => p.startsWith('!')).map(p => p.slice(1));
  return positive.some(p => new Bun.Glob(p).match(path)) && !negative.some(p => new Bun.Glob(p).match(path));
}

export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly cpuMs: number | null;
}

export interface CommandOptions {
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
  readonly stdin?: string;
}

/** Runs one argv command and captures its output, wall time and CPU time. */
export async function run(argv: readonly string[], options: CommandOptions = {}): Promise<CommandResult> {
  const started = performance.now();
  const child = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdin: options.stdin === undefined ? 'ignore' : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timedOut = false;
  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, options.timeoutMs);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const exitCode = await child.exited;
  if (timer) clearTimeout(timer);
  const usage = child.resourceUsage();
  const cpuMs = usage ? Number(usage.cpuTime.user + usage.cpuTime.system) / 1000 : null;
  return {exitCode, stdout, stderr, durationMs: Math.round(performance.now() - started), timedOut, cpuMs};
}

/** Runs a shell command line (from study.json) through `sh -c`. */
export function shell(command: string, options: CommandOptions = {}): Promise<CommandResult> {
  return run(['sh', '-c', command], options);
}

/** Runs a command and returns trimmed stdout, or exits with its stderr. */
export async function must(argv: readonly string[], options: CommandOptions = {}): Promise<string> {
  const result = await run(argv, options);
  if (result.exitCode !== 0) fail(`${argv.join(' ')} failed (${result.exitCode}): ${result.stderr.trim()}`);
  return result.stdout.trim();
}

/** The commit and cleanliness of the study tools, recorded in every output so results tie to the code. */
export async function toolIdentity(studyDir: string): Promise<{commit: string | null; dirty: boolean | null}> {
  const head = await run(['git', 'rev-parse', 'HEAD'], {cwd: studyDir});
  if (head.exitCode !== 0) return {commit: null, dirty: null};
  const status = await run(['git', 'status', '--porcelain', '--', 'tools', 'study.json'], {cwd: studyDir});
  return {commit: head.stdout.trim(), dirty: status.stdout.trim().length > 0};
}

/** Copies a directory tree; uses copy-on-write clones where the file system supports them. */
export async function cloneTree(source: string, target: string): Promise<void> {
  mkdirSync(dirname(target), {recursive: true});
  const flags = process.platform === 'darwin' ? ['-cRp'] : ['-a', '--reflink=auto'];
  const result = await run(['cp', ...flags, source, target]);
  if (result.exitCode !== 0) {
    const fallback = await run(['cp', process.platform === 'darwin' ? '-Rp' : '-a', source, target]);
    if (fallback.exitCode !== 0) fail(`cannot copy ${source} to ${target}: ${fallback.stderr.trim()}`);
  }
}

/** Expands `{name}` placeholders. */
export function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
}

/** Terminates processes whose command line contains a marker path (for example an isolated home). */
export async function killProcessesMentioning(marker: string): Promise<number> {
  const listing = await run(['ps', '-axo', 'pid=,command=']);
  const pids = listing.stdout
    .split('\n')
    .map(line => line.trim().match(/^(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null && m[2].includes(marker) && Number(m[1]) !== process.pid)
    .map(m => Number(m[1]));
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The process already ended.
    }
  }
  return pids.length;
}

export function machine(): Record<string, string | number> {
  return {
    platform: process.platform,
    arch: process.arch,
    release: release(),
    cpus: cpus().length,
    cpuModel: cpus()[0]?.model ?? 'unknown',
    memoryBytes: totalmem(),
  };
}
