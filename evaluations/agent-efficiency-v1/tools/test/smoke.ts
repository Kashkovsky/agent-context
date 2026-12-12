#!/usr/bin/env bun
// End-to-end smoke of sample, prepare, run, verify, fixed-cost and report on a tiny fixture repository, with the
// fake Claude Code CLI. It makes no model call and no network call. build-pool is not covered (it needs GitHub); the
// smoke writes the pool itself.
//   bun tools/test/smoke.ts [--no-threadnote] [--keep]
import {chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {readJson, writeJson, type Study} from '../lib/common.ts';
import {categorize} from '../lib/tasks.ts';

const toolsDir = resolve(import.meta.dir, '..');
const realStudyDir = resolve(toolsDir, '..');
const withThreadnote = !process.argv.includes('--no-threadnote');
const keep = process.argv.includes('--keep');
const root = mkdtempSync(join(tmpdir(), 'agent-efficiency-smoke-'));
const upstream = join(root, 'upstream');
const studyDir = join(root, 'study');
const workspace = join(root, 'work');
const fakeDir = join(import.meta.dir, 'fake-claude');
const fakeLog = join(root, 'fake-claude.jsonl');
chmodSync(join(fakeDir, 'claude'), 0o755);

function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    console.error(`smoke failed: ${message}\nfiles kept in ${root}`);
    process.exit(1);
  }
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'f',
      GIT_AUTHOR_EMAIL: 'f@invalid',
      GIT_COMMITTER_NAME: 'f',
      GIT_COMMITTER_EMAIL: 'f@invalid',
    },
  });
  check(result.exitCode === 0, `git ${args.join(' ')}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    Bun.spawnSync(['mkdir', '-p', join(dir, path, '..')]);
    writeFileSync(join(dir, path), text);
  }
}

function tool(name: string, args: string[], env: Record<string, string> = {}): {code: number; out: string} {
  const result = Bun.spawnSync(['bun', join(toolsDir, `${name}.ts`), '--study-dir', studyDir, ...args], {
    env: {...process.env, PATH: `${fakeDir}:${process.env.PATH}`, FAKE_CLAUDE_LOG: fakeLog, ...env},
  });
  const out = result.stdout.toString() + result.stderr.toString();
  console.log(`$ ${name} ${args.join(' ')}\n${out.trim().replace(/^/gm, '  ')}`);
  return {code: result.exitCode ?? -1, out};
}

// 1. The fixture repository: a parent commit with a bug and a merge commit that fixes it and adds a test.
git(root, 'init', '--quiet', '--initial-branch=main', upstream);
write(upstream, {
  'package.json': '{"name": "fixture", "private": true}\n',
  'README.md': '# Fixture\n',
  'src/math.ts': 'export function add(a: number, b: number): number {\n  return a - b;\n}\n',
  'src/twice.ts': "import {add} from './math.ts';\n\nexport const twice = (x: number): number => add(x, x);\n",
  'src/test/twice.test.ts':
    "import {expect, test} from 'bun:test';\nimport {twice} from '../twice.ts';\n\ntest('twice of zero', () => expect(twice(0)).toBe(0));\n",
});
git(upstream, 'add', '-A');
git(upstream, 'commit', '--quiet', '-m', 'parent');
const parent = git(upstream, 'rev-parse', 'HEAD');
git(upstream, 'checkout', '--quiet', '-b', 'fix');
write(upstream, {
  'src/math.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
  'src/twice.ts':
    "import {add} from './math.ts';\n\n/** Doubles a number. */\nexport const twice = (x: number): number => add(x, x);\n",
  'src/test/math.test.ts':
    "import {expect, test} from 'bun:test';\nimport {add} from '../math.ts';\n\ntest('add', () => expect(add(2, 3)).toBe(5));\n",
});
git(upstream, 'add', '-A');
git(upstream, 'commit', '--quiet', '-m', 'fix add');
git(upstream, 'checkout', '--quiet', 'main');
git(upstream, 'merge', '--quiet', '--no-ff', '-m', 'Merge fix', 'fix');
const merge = git(upstream, 'rev-parse', 'HEAD');
const fixPatch = join(root, 'fix.patch');
writeFileSync(fixPatch, `${git(upstream, 'diff', parent, merge, '--', 'src/math.ts', 'src/twice.ts')}\n`);

// 2. A study directory for the fixture, with the real study settings except the repository and the sample size.
const real = readJson<Study>(join(realStudyDir, 'study.json'));
const study = {
  ...real,
  repositories: [
    {
      id: 'fixture',
      github: 'example/fixture',
      cloneUrl: upstream,
      defaultBranch: 'main',
      testFiles: ['**/test/**'],
      runnableTests: ['src/test/**/*.test.ts'],
      excludedFiles: ['**/*.md', '**/package.json'],
      sourceRoots: [],
      verifier: {setup: [], build: [], test: 'bun test {units}', unitArgument: './{unit}', environment: {}},
      agentEnvironment: {},
    },
  ],
  sampling: {crossFileTasks: 0, localTasks: 1, tasksPerRepository: 1},
  repetitions: 2,
  agent: {
    ...real.agent,
    passEnvironment: [...real.agent.passEnvironment, 'FAKE_CLAUDE_MODE', 'FAKE_CLAUDE_PATCH', 'FAKE_CLAUDE_LOG'],
  },
  pricingTable: {
    models: {
      'claude-model-under-test': {input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75},
      'claude-background-model': {input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25},
    },
  },
};
writeJson(join(studyDir, 'study.json'), study);
const nonTest = ['src/math.ts', 'src/twice.ts'];
writeJson(join(studyDir, 'tasks', 'pool.json'), {
  schema: 1,
  tasks: [
    {
      id: 'fixture#1',
      repository: 'fixture',
      pr: {number: 1, url: 'https://example.invalid/pull/1', mergedAt: '2026-01-01T00:00:00Z', mergeCommit: merge},
      issue: {
        number: 2,
        url: 'https://example.invalid/issues/2',
        title: 'add returns the wrong sum',
        body: 'add(2, 3) returns -1. See [log](https://x.invalid).',
      },
      parentCommit: parent,
      files: {tests: ['src/test/math.test.ts'], source: ['src/math.ts', 'src/twice.ts'], excluded: []},
      nonTestChangedLines: 6,
      ...categorize([], nonTest),
    },
  ],
});

// 3. Sample, prepare (qualification and Threadnote home), and finalize the selection.
check(tool('sample', ['--seed', 'smoke']).code === 0, 'sample');
const needs = tool('sample', ['--seed', 'smoke', '--finalize']);
check(needs.code === 3 && needs.out.includes('fixture#1'), 'finalize lists the task to prepare');
const prepareArgs = ['--task', 'fixture#1', '--workspace', workspace, ...(withThreadnote ? [] : ['--skip-threadnote'])];
check(tool('prepare', prepareArgs).code === 0, 'prepare');
const qualification = readJson<{status: string; failToPass: string[]; passToPass: string[]}>(
  join(studyDir, 'tasks', 'qualification', 'fixture-1.json'),
);
check(qualification.status === 'qualified', 'the task qualifies');
check(qualification.failToPass.join() === 'src/test/math.test.ts', 'fail-to-pass unit');
check(qualification.passToPass.join() === 'src/test/twice.test.ts', 'pass-to-pass unit');
check(tool('sample', ['--seed', 'smoke', '--finalize']).code === 0, 'finalize');
const schedule = readJson<{runs: {taskId: string; arm: string; repetition: number}[]}>(
  join(studyDir, 'tasks', 'schedule.json'),
);
check(schedule.runs.length === 4, 'four scheduled runs');

// 4. Runs with the fake agent: repetition 1 fixes the bug in both arms; in repetition 2 the bare arm changes
// nothing and the Threadnote arm has two infrastructure failures.
const arms = withThreadnote ? ['bare', 'threadnote'] : ['bare'];
for (const entry of schedule.runs.filter(r => arms.includes(r.arm))) {
  const mode = entry.repetition === 1 ? 'fix' : entry.arm === 'bare' ? 'noop' : 'crash';
  const args = [
    '--task',
    entry.taskId,
    '--arm',
    entry.arm,
    '--repetition',
    String(entry.repetition),
    '--workspace',
    workspace,
    '--model',
    'claude-model-under-test',
  ];
  check(
    tool('run', args, {FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_PATCH: fixPatch}).code === 0,
    `run ${entry.arm} ${entry.repetition}`,
  );
}
const calls = readFileSync(fakeLog, 'utf8')
  .trim()
  .split('\n')
  .map(line => JSON.parse(line) as Record<string, any>);
const prompts = calls.filter(c => c.kind === 'prompt');
const bareCall = prompts.find(c => c.mode === 'fix' && Object.keys(c.mcpConfig.mcpServers).length === 0);
check(
  bareCall !== undefined && !bareCall.userInstructions,
  'bare arm: empty MCP config and no Threadnote instructions',
);
check(bareCall!.args.includes('--strict-mcp-config') && bareCall.args.includes('WebFetch'), 'bare arm flags');
if (withThreadnote) {
  const tnCall = prompts.find(c => c.mode === 'fix' && c.mcpConfig.mcpServers.threadnote !== undefined);
  check(tnCall !== undefined && tnCall.userInstructions, 'Threadnote arm: Threadnote MCP server and instructions');
  check(tnCall!.cwd === bareCall!.cwd, 'both arms run in the same slot path');
}

// 5. Verify every attempt.
const runsDir = join(studyDir, 'runs');
const attempts = readdirSync(runsDir, {recursive: true, withFileTypes: true})
  .filter(e => e.isFile() && e.name === 'run.json')
  .map(e => e.parentPath)
  .sort();
for (const dir of attempts) check(tool('verify', ['--run', dir, '--workspace', workspace]).code === 0, `verify ${dir}`);
const verified = (path: string) => readJson<{verified: boolean; reason: string}>(join(runsDir, path, 'verify.json'));
check(verified('fixture-1/bare/rep-1/attempt-1').verified, 'bare rep 1 is verified');
check(verified('fixture-1/bare/rep-2/attempt-1').reason === 'empty diff', 'bare rep 2 has an empty diff');
if (withThreadnote) {
  check(verified('fixture-1/threadnote/rep-1/attempt-1').verified, 'Threadnote rep 1 is verified');
  const first = readJson<{termination: string}>(join(runsDir, 'fixture-1/threadnote/rep-1/attempt-1/run.json'));
  check(first.termination === 'completed', 'Threadnote rep 1 starts with a connected Threadnote server');
  const second = readJson<{infrastructureFailure: boolean; termination: string}>(
    join(runsDir, 'fixture-1/threadnote/rep-2/attempt-2/run.json'),
  );
  check(second.infrastructureFailure && second.termination === 'infrastructure', 'a crash runs again one time');
}

// 6. Fixed cost and report.
const fixed = tool(
  'fixed-cost',
  [
    '--task',
    'fixture#1',
    '--repeat',
    '1',
    '--workspace',
    workspace,
    '--model',
    'claude-model-under-test',
    ...(withThreadnote ? [] : ['--arm', 'bare']),
  ],
  {FAKE_CLAUDE_MODE: 'noop'},
);
check(fixed.code === 0, 'fixed-cost');
const fixedCost = readJson<{arms: Record<string, {medianPromptTokens: number}>}>(
  join(studyDir, 'results', 'fixed-cost', 'fixture-1.json'),
);
check(fixedCost.arms.bare.medianPromptTokens === 1268 + 13000 + 50000, 'fixed cost prompt tokens');
check(tool('report', ['--resamples', '200']).code === 0, 'report');
const report = readJson<{runs: {counted: boolean}[]; analyses: {subset: string}[]}>(
  join(studyDir, 'results', 'report.json'),
);
check(report.runs.filter(r => r.counted).length === arms.length * 2, 'counted runs');
check(report.runs.length === arms.length * 2 + (withThreadnote ? 1 : 0), 'every attempt is listed');

console.log(`\nsmoke passed (${withThreadnote ? 'with' : 'without'} Threadnote)`);
if (keep) console.log(`files kept in ${root}`);
else rmSync(root, {recursive: true, force: true});
