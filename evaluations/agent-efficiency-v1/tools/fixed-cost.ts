#!/usr/bin/env bun
// The fixed cost for each turn (protocol section 6.3): a one-turn run that asks for the reply OK, in the same
// isolated environment as a real run of the arm. The prompt tokens of that turn are the system prompt, the tool
// definitions and the instructions of the arm.
import {existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {
  agentArguments,
  agentEnvironment,
  agentIdentity,
  credentialKind,
  readCredentials,
  captureSlotRecords,
  redactDirectory,
  fillSlot,
  invokeAgent,
  slotPaths,
} from './lib/agent.ts';
import {
  cli,
  workspaceDir,
  fail,
  killProcessesMentioning,
  loadPool,
  loadStudy,
  poolTask,
  repository,
  taskSlug,
  toolIdentity,
  writeJson,
  type Arm,
} from './lib/common.ts';
import {totalTokens} from './lib/stream.ts';
import {taskPaths} from './lib/workspace.ts';

const USAGE = `Usage: bun tools/fixed-cost.ts --task ID [--arm bare|threadnote] [--repeat N] [options]
  --task ID          A prepared task; its checkout is the working directory
  --arm ARM          One arm (default: both)
  --repeat N         Measurements for each arm (default 3)
  --workspace DIR    Work directory of prepare (default: see workspaceDir in lib/common.ts)
  --out DIR          Output directory (default: results/fixed-cost in the study directory)
  --claude PATH      Claude Code executable (default: claude on PATH)
  --model ID         Override the model of study.json (for smoke tests only)
  --credentials-file PATH  A file with ANTHROPIC_API_KEY=... or CLAUDE_CODE_OAUTH_TOKEN=... for the agent`;

const {values, studyDir} = cli(
  {
    task: {type: 'string'},
    arm: {type: 'string'},
    repeat: {type: 'string', default: '3'},
    workspace: {type: 'string'},
    out: {type: 'string'},
    claude: {type: 'string', default: 'claude'},
    model: {type: 'string'},
    'credentials-file': {type: 'string'},
  },
  USAGE,
);
const study = loadStudy(studyDir);
const task = poolTask(loadPool(studyDir), values.task ?? fail('--task is required'));
const repo = repository(study, task.repository);
const model = values.model ?? study.model.id ?? fail('study.json pins no model; pass --model for a smoke test');
const arms = (values.arm ? [values.arm] : study.arms) as Arm[];
const repeat = Number(values.repeat);
const workspace = workspaceDir(values.workspace, studyDir);
const slug = taskSlug(task.id);
const paths = taskPaths(workspace, slug);
if (!existsSync(paths.prepareRecord)) fail(`task ${task.id} is not prepared; run prepare first`);
const outRoot = resolve(values.out ?? join(studyDir, 'results', 'fixed-cost'));
const slot = slotPaths(workspace);
const credentials = readCredentials(values['credentials-file']);
const agent = await agentIdentity(values.claude);
const identity = await toolIdentity(studyDir);

const summary: Record<string, unknown> = {};
for (const arm of arms) {
  const measurements = [];
  for (let index = 1; index <= repeat; index += 1) {
    await fillSlot(slot, arm, {base: paths.base, threadnoteHome: paths.threadnoteHome});
    const outDir = join(outRoot, slug, arm, `measurement-${index}`);
    const invocation = await invokeAgent({
      claude: values.claude,
      args: agentArguments(study, slot, study.agent.fixedCostPrompt, 1, model),
      cwd: slot.repo,
      env: {...agentEnvironment(study, repo, slot, workspace), ...credentials},
      outDir,
      tokenBudget: Number.POSITIVE_INFINITY,
      wallBudgetMs: 5 * 60_000,
    });
    await killProcessesMentioning(slot.root);
    captureSlotRecords(slot, outDir);
    redactDirectory(outDir, slot, credentials);
    const first = invocation.summary.toolUses.length;
    const usage = invocation.summary.usage;
    // Prompt tokens of the turn: fresh input plus cache writes and reads. Output is reported apart.
    const promptTokens = usage.input + usage.cacheWrite + usage.cacheRead;
    measurements.push({
      index,
      termination: invocation.termination,
      promptTokens,
      totalTokens: totalTokens(usage),
      usage,
      usageByModel: invocation.summary.usageByModel,
      usageSource: invocation.summary.usageSource,
      toolCallsInReply: first,
      mcpServers: invocation.summary.mcpServers,
      wallMs: invocation.wallMs,
    });
    console.log(`${arm} ${index}: ${promptTokens} prompt tokens (${invocation.termination})`);
  }
  const sorted = measurements.map(m => m.promptTokens).sort((a, b) => a - b);
  summary[arm] = {medianPromptTokens: sorted[Math.floor((sorted.length - 1) / 2)], measurements};
}
writeJson(join(outRoot, `${slug}.json`), {
  schema: 1,
  taskId: task.id,
  model,
  agent,
  credential: credentialKind(credentials),
  prompt: study.agent.fixedCostPrompt,
  arms: summary,
  measuredAt: new Date().toISOString(),
  toolCommit: identity.commit,
});
