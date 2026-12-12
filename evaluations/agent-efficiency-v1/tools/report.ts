#!/usr/bin/env bun
// Computes the metrics of protocol section 6 and the analysis of section 8 from the run and verify records.
import {existsSync, readdirSync, writeFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {cli, fail, loadPool, loadStudy, readJson, writeJson, type Arm, type Study} from './lib/common.ts';
import {firstReferenceTurn, totalTokens, type ToolUse, type Usage} from './lib/stream.ts';
import {armTotals, clusteredBootstrap, effects, perCompletion, quantile, type RunRow} from './lib/stats.ts';

const USAGE = `Usage: bun tools/report.ts [options]
  --runs DIR          Run records (default: runs/ in the study directory)
  --out DIR           Output directory (default: results/ in the study directory)
  --resamples N       Bootstrap resamples (default 10000)
  --seed TEXT         Bootstrap seed (default: the seed of tasks/selection.json)
  --allow-unverified  Count a run without verify.json as not verified (smoke tests only)`;

const {values, studyDir} = cli(
  {
    runs: {type: 'string'},
    out: {type: 'string'},
    resamples: {type: 'string', default: '10000'},
    seed: {type: 'string'},
    'allow-unverified': {type: 'boolean'},
  },
  USAGE,
);
const study = loadStudy(studyDir);
const pool = loadPool(studyDir);
const runsDir = resolve(values.runs ?? join(studyDir, 'runs'));
const outDir = resolve(values.out ?? join(studyDir, 'results'));
const selectionPath = join(studyDir, 'tasks', 'selection.json');
const selection = existsSync(selectionPath) ? readJson<{seed: string; tasks: {taskId: string}[]}>(selectionPath) : null;
const seed = values.seed ?? selection?.seed ?? fail('no tasks/selection.json; pass --seed');
const resamples = Number(values.resamples);

interface RunRecord {
  taskId: string;
  repository: string;
  category: string;
  arm: Arm;
  repetition: number;
  attempt: number;
  wallMs: number;
  termination: string;
  infrastructureFailure: boolean;
  stream: {
    turns: number;
    toolCalls: number;
    toolCallsByName: Record<string, number>;
    usage: Usage;
    usageByModel: Record<string, Usage>;
    result: {totalCostUsd: number | null} | null;
  };
}

interface Row extends RunRow {
  readonly record: RunRecord;
  readonly path: string;
  readonly counted: boolean;
  readonly verifyReason: string;
  readonly firstReferenceTurn: number | null;
}

function costOf(byModel: Record<string, Usage>, table: Study['pricingTable']): number | null {
  if (table === null) return null;
  let cost = 0;
  for (const [model, u] of Object.entries(byModel)) {
    const price = table.models[model];
    if (price === undefined) return null;
    cost +=
      (u.input * price.input +
        u.output * price.output +
        u.cacheRead * price.cacheRead +
        u.cacheWrite * price.cacheWrite) /
      1e6;
  }
  return cost;
}

function attemptDirectories(root: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(root, {withFileTypes: true, recursive: true})) {
    if (entry.isFile() && entry.name === 'run.json') found.push(entry.parentPath);
  }
  return found.sort();
}

const selected = selection === null ? null : new Set(selection.tasks.map(t => t.taskId));
const all: Row[] = [];
const latest = new Map<string, Row>();
for (const dir of attemptDirectories(runsDir)) {
  const record = readJson<RunRecord>(join(dir, 'run.json'));
  if (selected !== null && !selected.has(record.taskId)) fail(`${dir}: task ${record.taskId} is not selected`);
  const verifyPath = join(dir, 'verify.json');
  let verified = false;
  let verifyReason = 'not verified';
  if (existsSync(verifyPath)) {
    const v = readJson<{verified: boolean; reason: string}>(verifyPath);
    verified = v.verified;
    verifyReason = v.reason;
  } else if (!record.infrastructureFailure && !values['allow-unverified']) {
    fail(`${dir}: no verify.json; run verify first`);
  }
  const task = pool.tasks.find(t => t.id === record.taskId) ?? fail(`unknown task ${record.taskId}`);
  const toolUsesPath = join(dir, 'tool-uses.json');
  const toolUses = existsSync(toolUsesPath) ? readJson<ToolUse[]>(toolUsesPath) : [];
  const row: Row = {
    taskId: record.taskId,
    arm: record.arm,
    tokens: totalTokens(record.stream.usage),
    wallMs: record.wallMs,
    costUsd: costOf(record.stream.usageByModel, study.pricingTable),
    verified: verified && !record.infrastructureFailure,
    record,
    path: relative(studyDir, dir),
    counted: false,
    verifyReason,
    firstReferenceTurn: firstReferenceTurn(toolUses, [...task.files.source, ...task.files.excluded]),
  };
  all.push(row);
  const key = `${record.taskId}\n${record.arm}\n${record.repetition}`;
  const previous = latest.get(key);
  if (previous === undefined || previous.record.attempt < record.attempt) latest.set(key, row);
}
const counted = [...latest.values()].map(row => ({...row, counted: true}));
if (counted.length === 0) fail(`no run records under ${runsDir}`);
for (const row of all) if (counted.some(c => c.path === row.path)) Object.assign(row, {counted: true});

function describe(rows: readonly Row[], arm: Arm) {
  const mine = rows.filter(r => r.arm === arm);
  const totals = armTotals(mine, arm);
  const reached = mine
    .map(r => r.firstReferenceTurn)
    .filter((t): t is number => t !== null)
    .sort((a, b) => a - b);
  const threadnoteCalls: Record<string, number> = {};
  for (const row of mine) {
    for (const [name, count] of Object.entries(row.record.stream.toolCallsByName)) {
      if (name.startsWith('mcp__threadnote__')) threadnoteCalls[name] = (threadnoteCalls[name] ?? 0) + count;
    }
  }
  const mean = (f: (r: Row) => number) => (mine.length === 0 ? null : mine.reduce((s, r) => s + f(r), 0) / mine.length);
  return {
    runs: totals.runs,
    completions: totals.completions,
    completionRate: totals.runs === 0 ? null : totals.completions / totals.runs,
    tokens: totals.tokens,
    tokensPerCompletion: perCompletion(totals.tokens, totals.completions),
    wallMsPerCompletion: perCompletion(totals.wallMs, totals.completions),
    costUsdPerCompletion: totals.costUsd === null ? null : perCompletion(totals.costUsd, totals.completions),
    cliReportedCostUsd: mine.reduce((s, r) => s + (r.record.stream.result?.totalCostUsd ?? 0), 0),
    meanTurns: mean(r => r.record.stream.turns),
    meanToolCalls: mean(r => r.record.stream.toolCalls),
    medianFirstReferenceTurn: reached.length === 0 ? null : quantile(reached, 0.5),
    runsReachingReferenceFile: reached.length,
    threadnoteToolCalls: threadnoteCalls,
  };
}

function analyze(name: string, rows: readonly Row[]) {
  const interval = (metric: string, f: (w?: ReadonlyMap<string, number>) => number) =>
    clusteredBootstrap(rows, f, {resamples, seed: `${seed}:${name}:${metric}`});
  return {
    subset: name,
    tasks: new Set(rows.map(r => r.taskId)).size,
    arms: {bare: describe(rows, 'bare'), threadnote: describe(rows, 'threadnote')},
    effects: {
      tokensPerCompletionRatio: interval('tokens', w => effects(rows, w).tokensRatio),
      wallTimePerCompletionRatio: interval('wall', w => effects(rows, w).wallRatio),
      costPerCompletionRatio:
        study.pricingTable === null ? null : interval('cost', w => effects(rows, w).costRatio ?? Number.NaN),
      completionRateDifference: interval('rate', w => effects(rows, w).rateDifference),
    },
  };
}

const subsets: [string, Row[]][] = [
  ['cross-file', counted.filter(r => r.record.category === 'cross-file')],
  ['local', counted.filter(r => r.record.category === 'local')],
  ['all', counted],
  ...study.repositories.map(
    repo => [`repository:${repo.id}`, counted.filter(r => r.record.repository === repo.id)] as [string, Row[]],
  ),
];
const analyses = subsets.filter(([, rows]) => rows.length > 0).map(([name, rows]) => analyze(name, rows));
const perTask = [...new Set(counted.map(r => r.taskId))].sort().map(taskId => {
  const rows = counted.filter(r => r.taskId === taskId);
  return {taskId, bare: describe(rows, 'bare'), threadnote: describe(rows, 'threadnote'), effects: effects(rows)};
});
const cross = analyses.find(a => a.subset === 'cross-file');
const everything = analyses.find(a => a.subset === 'all')!;
const hypotheses = {
  H1: cross ? cross.effects.tokensPerCompletionRatio.upper < 1 : null,
  H2: cross ? cross.effects.wallTimePerCompletionRatio.upper < 1 : null,
  H3: everything.effects.completionRateDifference.lower > -0.1,
};
const runs = all.map(r => ({
  path: r.path,
  taskId: r.taskId,
  arm: r.arm,
  repetition: r.record.repetition,
  attempt: r.record.attempt,
  counted: r.counted,
  termination: r.record.termination,
  infrastructureFailure: r.record.infrastructureFailure,
  verified: r.verified,
  verifyReason: r.verifyReason,
  tokens: r.tokens,
  wallMs: r.wallMs,
  costUsd: r.costUsd,
  turns: r.record.stream.turns,
  toolCalls: r.record.stream.toolCalls,
  firstReferenceTurn: r.firstReferenceTurn,
}));
writeJson(join(outDir, 'report.json'), {schema: 1, seed, resamples, hypotheses, analyses, perTask, runs});

const fmt = (x: number | null | undefined, digits = 3) =>
  x === null || x === undefined ? 'n/a' : Number.isFinite(x) ? x.toFixed(digits) : String(x);
const ci = (i: {estimate: number; lower: number; upper: number} | null) =>
  i === null ? 'n/a' : `${fmt(i.estimate)} [${fmt(i.lower)}, ${fmt(i.upper)}]`;
const lines = [
  '# Agent Efficiency v1: report',
  '',
  `Seed \`${seed}\`, ${resamples} bootstrap resamples clustered by task. Ratios are Threadnote / bare.`,
  '',
  `- H1 (cross-file tokens per completion, upper bound < 1): ${hypotheses.H1 ?? 'n/a'}`,
  `- H2 (cross-file wall time per completion, upper bound < 1): ${hypotheses.H2 ?? 'n/a'}`,
  `- H3 (completion rate difference, lower bound > -0.10): ${hypotheses.H3}`,
  '',
  '| Subset | Tasks | Tokens ratio | Wall ratio | Cost ratio | Rate difference | Rate bare | Rate Threadnote |',
  '| --- | ---: | --- | --- | --- | --- | ---: | ---: |',
  ...analyses.map(
    a =>
      `| ${a.subset} | ${a.tasks} | ${ci(a.effects.tokensPerCompletionRatio)} | ${ci(a.effects.wallTimePerCompletionRatio)} | ` +
      `${ci(a.effects.costPerCompletionRatio)} | ${ci(a.effects.completionRateDifference)} | ` +
      `${fmt(a.arms.bare.completionRate)} | ${fmt(a.arms.threadnote.completionRate)} |`,
  ),
  '',
  '## Runs',
  '',
  '| Run | Counted | Termination | Verified | Tokens | Wall s | Turns | Tool calls |',
  '| --- | --- | --- | --- | ---: | ---: | ---: | ---: |',
  ...runs.map(
    r =>
      `| ${r.path} | ${r.counted} | ${r.termination} | ${r.verified} (${r.verifyReason}) | ${r.tokens} | ` +
      `${(r.wallMs / 1000).toFixed(1)} | ${r.turns} | ${r.toolCalls} |`,
  ),
  '',
];
writeFileSync(join(outDir, 'report.md'), lines.join('\n'));
console.log(`wrote ${join(outDir, 'report.json')} and report.md`);
