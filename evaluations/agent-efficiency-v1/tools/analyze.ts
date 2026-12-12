#!/usr/bin/env bun
// Diagnostic analysis of run records for pilot iterations (not a study metric). For each run it lists every tool
// call with its latency, result size, errors, whether the agent used the result, fallbacks to search after a
// Threadnote call, whole-file reads, repeated calls, and the context cost that each result carries into later turns.
//   bun tools/analyze.ts --run DIR [--run DIR ...] --task ID [--out FILE]
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join, relative, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {DEFAULT_STUDY_DIR, loadPool} from './lib/common.ts';

const {values} = parseArgs({
  options: {
    run: {type: 'string', multiple: true},
    task: {type: 'string'},
    out: {type: 'string'},
    'study-dir': {type: 'string'},
  },
});
const studyDir = resolve(values['study-dir'] ?? DEFAULT_STUDY_DIR);
const runs = (values.run ?? []).map(dir => resolve(dir));
if (runs.length === 0 || values.task === undefined) throw new Error('--run and --task are required');
const task = loadPool(studyDir).tasks.find(t => t.id === values.task);
if (task === undefined) throw new Error(`unknown task ${values.task}`);
const referenceFiles = [...task.files.source, ...task.files.excluded];

type Json = Record<string, any>;

interface Call {
  id: string;
  turn: number;
  name: string;
  input: string;
  startMs: number;
  endMs: number | null;
  latencyMs: number | null;
  resultChars: number;
  resultTokensEstimate: number;
  isError: boolean;
  refused: boolean;
  used: boolean | null;
  repeated: boolean;
  wholeFileRead: boolean;
  fallbackAfterThreadnote: boolean;
  carriedTokensEstimate: number;
  subagent: boolean;
}

const PATH_PATTERN = /[\w@.-]+(?:\/[\w@.-]+)+\.(?:ts|tsx|js|mjs|json|css|md)\b/g;
const SEARCH_BASH = /\b(grep|rg|find|ag|git grep|ls -R)\b/;

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content.map(c => (typeof c?.text === 'string' ? c.text : JSON.stringify(c))).join('\n');
  return JSON.stringify(content ?? '');
}

function analyzeRun(dir: string) {
  const lines = readFileSync(join(dir, 'stream.jsonl'), 'utf8').split('\n');
  const times = existsSync(join(dir, 'stream-times.json'))
    ? (JSON.parse(readFileSync(join(dir, 'stream-times.json'), 'utf8')) as number[])
    : [];
  const record = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as Json;
  const calls = new Map<string, Call>();
  const order: Call[] = [];
  const texts: {turn: number; text: string}[] = [];
  const turns: {turn: number; ms: number; context: number; output: number; id: string}[] = [];
  const seenMessages = new Set<string>();
  let turn = 0;
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    let event: Json;
    try {
      event = JSON.parse(line) as Json;
    } catch {
      return;
    }
    const ms = times[index] ?? 0;
    if (event.type === 'assistant') {
      const message = event.message as Json;
      const main = event.parent_tool_use_id == null;
      if (!seenMessages.has(message.id)) {
        seenMessages.add(message.id);
        if (main) {
          turn += 1;
          const u = message.usage ?? {};
          turns.push({
            turn,
            ms,
            id: message.id,
            context: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
            output: u.output_tokens ?? 0,
          });
        }
      } else if (main) {
        const last = turns.at(-1);
        if (last && last.id === message.id) last.output = Math.max(last.output, message.usage?.output_tokens ?? 0);
      }
      for (const block of message.content ?? []) {
        if (block.type === 'text') texts.push({turn, text: block.text});
        if (block.type === 'tool_use') {
          const input = JSON.stringify(block.input ?? {});
          const call: Call = {
            id: block.id,
            turn,
            name: block.name,
            input,
            startMs: ms,
            endMs: null,
            latencyMs: null,
            resultChars: 0,
            resultTokensEstimate: 0,
            isError: false,
            refused: false,
            used: null,
            repeated: order.some(c => c.name === block.name && c.input === input),
            wholeFileRead:
              block.name === 'Read' && block.input?.offset === undefined && block.input?.limit === undefined,
            fallbackAfterThreadnote: false,
            carriedTokensEstimate: 0,
            subagent: !main,
          };
          calls.set(block.id, call);
          order.push(call);
        }
      }
    } else if (event.type === 'user') {
      for (const block of event.message?.content ?? []) {
        if (block.type !== 'tool_result') continue;
        const call = calls.get(block.tool_use_id);
        if (call === undefined) continue;
        const text = resultText(block.content);
        call.endMs = ms;
        call.latencyMs = ms - call.startMs;
        call.resultChars = text.length;
        call.resultTokensEstimate = Math.ceil(text.length / 4);
        call.isError = block.is_error === true;
        call.refused = /refus|not allowed|permission|denied|unavailable|not ready|timed out|timeout/i.test(
          text.slice(0, 600),
        );
        (call as Call & {resultText?: string}).resultText = text;
      }
    }
  });
  const mainTurns = turn;
  order.forEach((call, index) => {
    const text = (call as Call & {resultText?: string}).resultText ?? '';
    call.carriedTokensEstimate = call.subagent ? 0 : call.resultTokensEstimate * Math.max(0, mainTurns - call.turn);
    const paths = [...new Set(text.match(PATH_PATTERN) ?? [])];
    if (call.name.startsWith('mcp__threadnote__')) {
      const later =
        order
          .slice(index + 1)
          .map(c => c.input)
          .join('\n') +
        texts
          .filter(t => t.turn >= call.turn)
          .map(t => t.text)
          .join('\n');
      call.used = paths.length === 0 ? null : paths.some(p => later.includes(p) || later.includes(p.split('/').pop()!));
      call.fallbackAfterThreadnote = false;
      const next = order.slice(index + 1, index + 4);
      for (const n of next) {
        if (n.name === 'Grep' || n.name === 'Glob' || (n.name === 'Bash' && SEARCH_BASH.test(n.input))) {
          n.fallbackAfterThreadnote = true;
        }
      }
    }
    delete (call as Call & {resultText?: string}).resultText;
  });
  const firstReference = order.find(c => referenceFiles.some(f => c.input.includes(f)));
  const byName: Record<
    string,
    {calls: number; resultTokens: number; carriedTokens: number; latencyMs: number; errors: number}
  > = {};
  for (const c of order) {
    const entry = (byName[c.name] ??= {calls: 0, resultTokens: 0, carriedTokens: 0, latencyMs: 0, errors: 0});
    entry.calls += 1;
    entry.resultTokens += c.resultTokensEstimate;
    entry.carriedTokens += c.carriedTokensEstimate;
    entry.latencyMs += c.latencyMs ?? 0;
    entry.errors += c.isError || c.refused ? 1 : 0;
  }
  const verify = existsSync(join(dir, 'verify.json'))
    ? (JSON.parse(readFileSync(join(dir, 'verify.json'), 'utf8')) as Json)
    : null;
  return {
    dir: relative(studyDir, dir),
    arm: record.arm as string,
    termination: record.termination as string,
    verified: verify?.verified ?? null,
    verifyReason: verify?.reason ?? null,
    wallMs: record.wallMs as number,
    tokens: record.stream.usage as Json,
    totalTokens: Object.values(record.stream.usage as Record<string, number>).reduce((a, b) => a + b, 0),
    turns: mainTurns,
    toolCalls: order.length,
    firstReference: firstReference
      ? {turn: firstReference.turn, ms: firstReference.startMs, tool: firstReference.name}
      : null,
    contextByTurn: turns.map(t => ({turn: t.turn, ms: t.ms, context: t.context, output: t.output})),
    byName,
    calls: order,
    summary: {
      errors: order.filter(c => c.isError || c.refused).length,
      repeated: order.filter(c => c.repeated).length,
      wholeFileReads: order.filter(c => c.wholeFileRead).length,
      fallbacksAfterThreadnote: order.filter(c => c.fallbackAfterThreadnote).length,
      threadnoteCalls: order.filter(c => c.name.startsWith('mcp__threadnote__')).length,
      threadnoteUnused: order.filter(c => c.used === false).length,
    },
  };
}

const analyses = runs.map(analyzeRun);
const fmtK = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const lines: string[] = [`# Run analysis: ${values.task}`, ''];
lines.push(
  '| Arm | Verified | Termination | Tokens | Wall s | Turns | Tool calls | First reference file | Errors | Repeats | Whole-file reads | Search after Threadnote |',
);
lines.push('| --- | --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |');
for (const a of analyses) {
  lines.push(
    `| ${a.arm} | ${a.verified} (${a.verifyReason}) | ${a.termination} | ${fmtK(a.totalTokens)} | ${(a.wallMs / 1000).toFixed(0)} | ${a.turns} | ${a.toolCalls} | ` +
      `${a.firstReference ? `turn ${a.firstReference.turn}, ${(a.firstReference.ms / 1000).toFixed(0)} s, ${a.firstReference.tool}` : 'never'} | ` +
      `${a.summary.errors} | ${a.summary.repeated} | ${a.summary.wholeFileReads} | ${a.summary.fallbacksAfterThreadnote} |`,
  );
}
for (const a of analyses) {
  lines.push(
    '',
    `## ${a.arm}: tool totals`,
    '',
    '| Tool | Calls | Result tokens (est.) | Carried tokens (est.) | Latency s | Errors |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  );
  for (const [name, e] of Object.entries(a.byName).sort((x, y) => y[1].carriedTokens - x[1].carriedTokens)) {
    lines.push(
      `| ${name} | ${e.calls} | ${fmtK(e.resultTokens)} | ${fmtK(e.carriedTokens)} | ${(e.latencyMs / 1000).toFixed(1)} | ${e.errors} |`,
    );
  }
  lines.push(
    '',
    `## ${a.arm}: calls`,
    '',
    '| Turn | Tool | Input | Latency s | Result tokens | Carried | Flags |',
    '| ---: | --- | --- | ---: | ---: | ---: | --- |',
  );
  for (const c of a.calls) {
    const flags = [
      c.isError ? 'error' : '',
      c.refused ? 'refused?' : '',
      c.repeated ? 'repeat' : '',
      c.wholeFileRead ? 'whole-file' : '',
      c.fallbackAfterThreadnote ? 'search-after-tn' : '',
      c.used === false ? 'unused' : c.used === true ? 'used' : '',
      c.subagent ? 'subagent' : '',
    ].filter(Boolean);
    const input = c.input.length > 120 ? `${c.input.slice(0, 117)}...` : c.input;
    lines.push(
      `| ${c.turn} | ${c.name} | \`${input.replace(/\|/g, '\\|').replace(/`/g, "'")}\` | ${c.latencyMs === null ? 'n/a' : (c.latencyMs / 1000).toFixed(1)} | ` +
        `${fmtK(c.resultTokensEstimate)} | ${fmtK(c.carriedTokensEstimate)} | ${flags.join(', ')} |`,
    );
  }
}
const out = values.out ?? join(studyDir, 'analysis.md');
writeFileSync(out, `${lines.join('\n')}\n`);
writeFileSync(out.replace(/\.md$/, '.json'), `${JSON.stringify(analyses, null, 2)}\n`);
console.log(`wrote ${out}`);
