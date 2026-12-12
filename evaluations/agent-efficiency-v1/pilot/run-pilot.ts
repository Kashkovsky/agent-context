#!/usr/bin/env bun
// Runs the pilot: the fixed-cost turn in each arm, then the schedule in order, with a total spend cap on provider
// tokens. A run gets at most the tokens left under the cap. Then it verifies every attempt and writes the report.
//   bun pilot/run-pilot.ts --task ID --credentials-file PATH
import {existsSync, readdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';

const {values} = parseArgs({options: {task: {type: 'string'}, 'credentials-file': {type: 'string'}}});
const pilotDir = resolve(import.meta.dir);
const tools = resolve(pilotDir, '..', 'tools');
const credentials = values['credentials-file'] ?? '';
if (credentials === '' || values.task === undefined) throw new Error('--task and --credentials-file are required');
const study = (await Bun.file(join(pilotDir, 'study.json')).json()) as {pilot: {spendCapTokens: number}};
const cap = study.pilot.spendCapTokens;

type Usage = {input: number; cacheWrite: number; cacheRead: number; output: number};
const sum = (u: Usage) => u.input + u.cacheWrite + u.cacheRead + u.output;

function filesNamed(dir: string, name: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, {recursive: true, withFileTypes: true})
    .filter(e => e.isFile() && e.name === name)
    .map(e => join(e.parentPath, e.name));
}

async function spent(): Promise<number> {
  let total = 0;
  for (const path of filesNamed(join(pilotDir, 'runs'), 'run.json')) {
    total += sum(((await Bun.file(path).json()) as {stream: {usage: Usage}}).stream.usage);
  }
  for (const path of filesNamed(join(pilotDir, 'results', 'fixed-cost'), 'fixed-cost-usage.json')) {
    total += ((await Bun.file(path).json()) as {tokens: number}).tokens;
  }
  return total;
}

function tool(name: string, args: string[]): number {
  console.log(`\n$ ${name} ${args.join(' ')}`);
  return Bun.spawnSync(['bun', join(tools, `${name}.ts`), '--study-dir', pilotDir, ...args], {
    stdout: 'inherit',
    stderr: 'inherit',
  }).exitCode;
}

const credentialArgs = ['--credentials-file', credentials];
if (!existsSync(join(pilotDir, 'results', 'fixed-cost', `${values.task.replace(/[^A-Za-z0-9._-]+/g, '-')}.json`))) {
  if (tool('fixed-cost', ['--task', values.task, '--repeat', '1', ...credentialArgs]) !== 0) process.exit(1);
}
const fixed = filesNamed(join(pilotDir, 'results', 'fixed-cost'), 'stream.jsonl');
let fixedTokens = 0;
for (const path of fixed) {
  const {parseStream, totalTokens} = await import('../tools/lib/stream.ts');
  fixedTokens += totalTokens(parseStream(await Bun.file(path).text()).usage);
}
await Bun.write(
  join(pilotDir, 'results', 'fixed-cost', 'fixed-cost-usage.json'),
  `${JSON.stringify({tokens: fixedTokens})}\n`,
);

const schedule = (await Bun.file(join(pilotDir, 'tasks', 'schedule.json')).json()) as {
  runs: {taskId: string; arm: string; repetition: number}[];
};
const stopped: string[] = [];
for (const entry of schedule.runs) {
  const used = await spent();
  if (used >= cap) {
    stopped.push(`${entry.taskId} ${entry.arm} ${entry.repetition}`);
    continue;
  }
  tool('run', [
    '--task',
    entry.taskId,
    '--arm',
    entry.arm,
    '--repetition',
    String(entry.repetition),
    '--token-budget',
    String(cap - used),
    ...credentialArgs,
  ]);
}
console.log(`\nprovider tokens spent: ${await spent()} of cap ${cap}`);
if (stopped.length > 0) console.log(`not run because of the spend cap:\n  ${stopped.join('\n  ')}`);
for (const path of filesNamed(join(pilotDir, 'runs'), 'run.json')) tool('verify', ['--run', resolve(path, '..')]);
tool('report', ['--resamples', '10000']);
const attempts = filesNamed(join(pilotDir, 'runs'), 'run.json').map(path => resolve(path, '..'));
tool('analyze', [
  ...attempts.flatMap(dir => ['--run', dir]),
  '--task',
  values.task,
  '--out',
  join(pilotDir, 'results', 'analysis.md'),
]);
