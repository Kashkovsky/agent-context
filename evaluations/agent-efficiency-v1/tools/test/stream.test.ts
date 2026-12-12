import {describe, expect, test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {firstReferenceTurn, parseStream, StreamParser, totalTokens} from '../lib/stream.ts';

const sample = readFileSync(join(import.meta.dir, 'fixtures', 'stream-sample.jsonl'), 'utf8');

describe('stream parser', () => {
  test('counts each API message once, and prefers the per-model usage of the result', () => {
    const summary = parseStream(sample);
    expect(summary.turns).toBe(5);
    expect(summary.assistantMessages).toBe(6);
    expect(summary.toolCalls).toBe(5);
    expect(summary.toolCallsByName['mcp__threadnote__context_brief']).toBe(1);
    expect(summary.assistantUsage).toEqual({input: 918, cacheWrite: 13000, cacheRead: 50000, output: 245});
    expect(summary.usageSource).toBe('result');
    // The result also counts the background model, which has no assistant message in the stream.
    expect(summary.usage).toEqual({input: 1268, cacheWrite: 13000, cacheRead: 50000, output: 260});
    expect(totalTokens(summary.usage)).toBe(64528);
    expect(summary.mcpServers).toEqual([{name: 'threadnote', status: 'connected'}]);
    expect(summary.result?.subtype).toBe('success');
  });

  test('falls back to the assistant messages when a run ends without a result', () => {
    const cut = sample.split('\n').slice(0, 9).join('\n');
    const summary = parseStream(`${cut}\n{not json`);
    expect(summary.result).toBeNull();
    expect(summary.usageSource).toBe('assistant-messages');
    expect(summary.usage).toEqual({input: 912, cacheWrite: 12700, cacheRead: 24400, output: 155});
    expect(summary.invalidLines).toBe(1);
  });

  test('reports the running token count for the budget check', () => {
    const parser = new StreamParser();
    const counts = sample.split('\n').map(line => parser.push(line));
    expect(counts[2]).toBe(3 + 12000 + 60);
    expect(counts.at(-1)).toBe(918 + 13000 + 50000 + 245);
  });

  test('finds the turn of the first tool call that names a reference file', () => {
    const {toolUses} = parseStream(sample);
    expect(firstReferenceTurn(toolUses, ['src/math.ts'])).toBe(3);
    expect(firstReferenceTurn(toolUses, ['src/other.ts'])).toBeNull();
  });
});
