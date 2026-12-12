#!/usr/bin/env bun
// Runs one task in one arm with Claude Code headless (protocol sections 3 and 5) and records the stream, the final
// diff and the timing. An infrastructure failure runs again one time.
import {existsSync, mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {
  agentArguments,
  agentEnvironment,
  credentialKind,
  readCredentials,
  captureSlotRecords,
  redactDirectory,
  agentIdentity,
  fillSlot,
  slotPaths,
  taskPrompt,
  invokeAgent,
  type Invocation,
} from './lib/agent.ts';
import {parseStream} from './lib/stream.ts';
import {
  cli,
  workspaceDir,
  fail,
  killProcessesMentioning,
  loadPool,
  loadStudy,
  must,
  poolTask,
  readJson,
  repository,
  run as runCommand,
  sha256Hex,
  taskSlug,
  toolIdentity,
  writeJson,
  type Arm,
} from './lib/common.ts';
import {sanitizeIssueText} from './lib/tasks.ts';
import {taskPaths} from './lib/workspace.ts';

const USAGE = `Usage: bun tools/run.ts --task ID --arm bare|threadnote --repetition N [options]
  --workspace DIR    Work directory of prepare (default: see workspaceDir in lib/common.ts)
  --runs DIR         Run records directory (default: runs/ in the study directory)
  --claude PATH      Claude Code executable (default: claude on PATH)
  --model ID         Override the model of study.json (for smoke tests only)
  --token-budget N  A lower token budget than study.json (for a spend cap)
  --credentials-file PATH  A file with ANTHROPIC_API_KEY=... or CLAUDE_CODE_OAUTH_TOKEN=... for the agent`;

const {values, studyDir} = cli(
  {
    task: {type: 'string'},
    arm: {type: 'string'},
    repetition: {type: 'string'},
    workspace: {type: 'string'},
    runs: {type: 'string'},
    claude: {type: 'string', default: 'claude'},
    model: {type: 'string'},
    'credentials-file': {type: 'string'},
    'token-budget': {type: 'string'},
  },
  USAGE,
);
const study = loadStudy(studyDir);
const task = poolTask(loadPool(studyDir), values.task ?? fail('--task is required'));
const arm = (values.arm ?? fail('--arm is required')) as Arm;
if (!study.arms.includes(arm)) fail(`--arm must be one of ${study.arms.join(', ')}`);
const repetition = Number(values.repetition ?? fail('--repetition is required'));
if (!Number.isInteger(repetition) || repetition < 1 || repetition > study.repetitions) fail('bad --repetition');
const model = values.model ?? study.model.id ?? fail('study.json pins no model; pass --model for a smoke test');
const repo = repository(study, task.repository);
const workspace = workspaceDir(values.workspace, studyDir);
const slug = taskSlug(task.id);
const paths = taskPaths(workspace, slug);
if (!existsSync(paths.prepareRecord)) fail(`task ${task.id} is not prepared; run prepare first`);
const prepared = readJson<{snapshotCommit: string}>(paths.prepareRecord);
const runDir = join(resolve(values.runs ?? join(studyDir, 'runs')), slug, arm, `rep-${repetition}`);

// A counted record already exists unless every earlier attempt was an infrastructure failure.
const earlier = existsSync(runDir)
  ? readdirSync(runDir)
      .filter(name => name.startsWith('attempt-'))
      .sort()
      .map(name => readJson<{infrastructureFailure: boolean}>(join(runDir, name, 'run.json')))
  : [];
if (earlier.some(r => !r.infrastructureFailure)) {
  console.log(`${task.id} ${arm} rep ${repetition}: already recorded`);
  process.exit(0);
}
if (earlier.length >= 2) {
  console.log(`${task.id} ${arm} rep ${repetition}: two infrastructure failures recorded; the run counts as failed`);
  process.exit(0);
}

const prompt = taskPrompt(study, sanitizeIssueText(task.issue.title), sanitizeIssueText(task.issue.body));
const agent = await agentIdentity(values.claude);
const identity = await toolIdentity(studyDir);
const slot = slotPaths(workspace);
const credentials = readCredentials(values['credentials-file']);
const tokenBudget = Math.min(study.budgets.tokens, Number(values['token-budget'] ?? study.budgets.tokens));

for (let attempt = earlier.length + 1; attempt <= 2; attempt += 1) {
  const outDir = join(runDir, `attempt-${attempt}`);
  mkdirSync(outDir, {recursive: true});
  writeFileSync(join(outDir, 'input.md'), prompt);
  await fillSlot(slot, arm, {base: paths.base, threadnoteHome: paths.threadnoteHome});
  const env = {...agentEnvironment(study, repo, slot, workspace), ...credentials};
  const args = agentArguments(study, slot, prompt, study.budgets.steps, model);
  console.error(`${task.id} ${arm} rep ${repetition} attempt ${attempt}: running`);
  let invocation: Invocation;
  try {
    invocation = await invokeAgent({
      claude: values.claude,
      args,
      cwd: slot.repo,
      env,
      outDir,
      tokenBudget,
      wallBudgetMs: study.budgets.wallTimeMinutes * 60_000,
    });
  } catch (error) {
    // A harness crash is an infrastructure failure (protocol section 5).
    const now = new Date().toISOString();
    invocation = {
      startedAt: now,
      endedAt: now,
      wallMs: 0,
      exitCode: null,
      signal: null,
      termination: 'infrastructure',
      infrastructureFailure: true,
      summary: parseStream(''),
    };
    writeFileSync(join(outDir, 'harness-error.txt'), String(error instanceof Error ? error.stack : error));
  }
  // The arm is what the agent saw at start: the threadnote arm needs a connected Threadnote server and the bare arm
  // none. Otherwise the run did not test its arm and counts as an infrastructure failure (protocol section 5).
  const servers = invocation.summary.mcpServers;
  const armMismatch =
    arm === 'threadnote' ? !servers.some(s => s.name === 'threadnote' && s.status === 'connected') : servers.length > 0;
  if (armMismatch && invocation.termination !== 'infrastructure') {
    writeFileSync(
      join(outDir, 'harness-error.txt'),
      `MCP servers at start do not match the arm: ${JSON.stringify(servers)}\n`,
    );
    invocation = {...invocation, termination: 'infrastructure', infrastructureFailure: true};
  }
  const strayProcesses = await killProcessesMentioning(slot.root);
  captureSlotRecords(slot, outDir);

  // The final diff: everything the agent changed that git does not ignore, against the snapshot commit.
  await must(['git', 'add', '--all'], {cwd: slot.repo});
  const diff = await runCommand(['git', 'diff', '--cached', '--binary', prepared.snapshotCommit], {cwd: slot.repo});
  writeFileSync(join(outDir, 'final.diff'), diff.stdout);

  const {toolUses, ...summary} = invocation.summary;
  writeJson(join(outDir, 'tool-uses.json'), toolUses);
  writeJson(join(outDir, 'run.json'), {
    schema: 1,
    taskId: task.id,
    repository: repo.id,
    category: task.category,
    arm,
    repetition,
    attempt,
    model,
    agent,
    credential: credentialKind(credentials),
    snapshotCommit: prepared.snapshotCommit,
    budgets: {...study.budgets, tokens: tokenBudget},
    startedAt: invocation.startedAt,
    endedAt: invocation.endedAt,
    wallMs: invocation.wallMs,
    exitCode: invocation.exitCode,
    signal: invocation.signal,
    termination: invocation.termination,
    infrastructureFailure: invocation.infrastructureFailure,
    strayProcessesEnded: strayProcesses,
    diffBytes: Buffer.byteLength(diff.stdout),
    diffSha256: sha256Hex(diff.stdout),
    stream: summary,
    toolCommit: identity.commit,
    toolTreeDirty: identity.dirty,
  });
  redactDirectory(outDir, slot, credentials);
  console.log(
    `${task.id} ${arm} rep ${repetition} attempt ${attempt}: ${invocation.termination}, ` +
      `${invocation.summary.turns} turns, ${Math.round(invocation.wallMs / 1000)} s`,
  );
  if (!invocation.infrastructureFailure) break;
}
