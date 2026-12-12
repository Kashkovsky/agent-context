#!/usr/bin/env bun
// Verifies one run (protocol section 6.4): apply the final diff to a clean checkout of the base commit, add the
// reference tests again, then run the fail-to-pass and pass-to-pass tests without network access. No model judges.
import {existsSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {homedir, userInfo} from 'node:os';
import {join, resolve} from 'node:path';
import {
  cli,
  workspaceDir,
  cloneTree,
  fail,
  loadStudy,
  machine,
  readJson,
  repository,
  run,
  taskSlug,
  toolIdentity,
  writeJson,
} from './lib/common.ts';
import {
  applyReferenceTests,
  build,
  resolveIsolation,
  stepRunner,
  taskPaths,
  testOnly,
  type QualificationRecord,
} from './lib/workspace.ts';

const USAGE = `Usage: bun tools/verify.ts --run DIR [options]
  --run DIR          A run attempt directory (runs/<task>/<arm>/rep-<n>/attempt-<k>)
  --workspace DIR    Work directory of prepare (default: see workspaceDir in lib/common.ts)
  --isolation MODE   auto, sandbox-exec, unshare or none (default auto)
  --force            Verify again when verify.json exists`;

const {values, studyDir} = cli(
  {run: {type: 'string'}, workspace: {type: 'string'}, isolation: {type: 'string'}, force: {type: 'boolean'}},
  USAGE,
);
const runDir = resolve(values.run ?? fail('--run is required'));
const outPath = join(runDir, 'verify.json');
if (existsSync(outPath) && !values.force) {
  console.log(`${runDir}: already verified`);
  process.exit(0);
}
const study = loadStudy(studyDir);
const record = readJson<{taskId: string; repository: string}>(join(runDir, 'run.json'));
const repo = repository(study, record.repository);
const slug = taskSlug(record.taskId);
const workspace = workspaceDir(values.workspace, studyDir);
const paths = taskPaths(workspace, slug);
const qualification = readJson<QualificationRecord>(join(studyDir, 'tasks', 'qualification', `${slug}.json`));
if (qualification.status !== 'qualified') fail(`${record.taskId} is not a qualified task`);
const isolation = resolveIsolation(values.isolation);
const identity = await toolIdentity(studyDir);
const limitMs = study.budgets.verifierMinutes * 60_000;
const diffPath = join(runDir, 'final.diff');
const logPath = join(runDir, 'verify-output.txt');
writeFileSync(logPath, '');

interface Outcome {
  readonly verified: boolean;
  readonly reason: string;
  readonly steps: unknown[];
}

async function verify(): Promise<Outcome> {
  if (!existsSync(diffPath) || statSync(diffPath).size === 0) return {verified: false, reason: 'empty diff', steps: []};
  const checkout = join(workspace, 'verify', slug);
  rmSync(checkout, {recursive: true, force: true});
  await cloneTree(paths.base, checkout);
  try {
    const applied = await run(['git', 'apply', '--binary', '--whitespace=nowarn', diffPath], {cwd: checkout});
    writeFileSync(logPath, `### git apply\n${applied.stdout}${applied.stderr}`);
    if (applied.exitCode !== 0) return {verified: false, reason: 'the diff does not apply', steps: []};
    applyReferenceTests(paths.referenceTests, qualification.referenceTestFiles, checkout);
    const runner = stepRunner(checkout, repo, isolation, logPath);
    const deadline = Date.now() + limitMs;
    if (!(await build(runner, repo, 'verify', deadline))) {
      return {verified: false, reason: 'build failed', steps: runner.steps};
    }
    if (!(await testOnly(runner, repo, qualification.failToPass, 'fail-to-pass', deadline))) {
      return {verified: false, reason: 'fail-to-pass tests fail', steps: runner.steps};
    }
    if (!(await testOnly(runner, repo, qualification.passToPass, 'pass-to-pass', deadline))) {
      return {verified: false, reason: 'pass-to-pass tests fail', steps: runner.steps};
    }
    return {verified: true, reason: 'all tests pass', steps: runner.steps};
  } finally {
    rmSync(checkout, {recursive: true, force: true});
  }
}

const outcome = await verify();
// The output names checkout paths; records hold no machine-local paths.
const userName = userInfo().username;
writeFileSync(
  logPath,
  readFileSync(logPath, 'utf8')
    .split(workspace)
    .join('<workspace>')
    .split(homedir())
    .join('<home>')
    .split(userName)
    .join('<user>'),
);
writeJson(outPath, {
  schema: 1,
  taskId: record.taskId,
  ...outcome,
  failToPass: qualification.failToPass,
  passToPass: qualification.passToPass,
  isolation,
  machine: machine(),
  verifiedAt: new Date().toISOString(),
  toolCommit: identity.commit,
});
console.log(`${runDir}: ${outcome.verified ? 'verified' : `not verified (${outcome.reason})`}`);
