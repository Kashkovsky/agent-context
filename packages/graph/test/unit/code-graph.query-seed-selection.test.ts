import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {selectQuerySeeds} from '../../src/query/seed_selection.js';
import type {CodeGraphQueryNode} from '../../src/types.js';

const node = (id: string, path: string, score: number, documentation?: string): CodeGraphQueryNode => ({
  contentHash: EffectString.repeat(64)('a'),
  exported: true,
  id,
  kind: EffectString.endsWith('.md')(path) ? 'heading' : 'function',
  language: EffectString.endsWith('.md')(path) ? 'markdown' : 'typescript',
  name: id,
  path,
  qualifiedName: id,
  score,
  span: {line: 1, column: 1, endLine: 1, endColumn: 2},
  ...(documentation === undefined ? {} : {documentation}),
});
const query = 'lock recovery and vector indexing';
const code = EffectArray.makeBy(4, index => node(`code${index}`, `src/lock${index}.ts`, 0.1 - index / 100));
const seedIds = (candidates: readonly CodeGraphQueryNode[], documentation: readonly CodeGraphQueryNode[]) =>
  EffectArray.map(
    selectQuerySeeds(candidates, query, 3, [[...candidates.slice(0, 3), ...documentation]], 3),
    seed => seed.id,
  );

describe('query seed selection', () => {
  it('gives the last seed to a documentation match that the page cut', () => {
    const prose = node('architecture', 'docs/architecture.md', 0.02, 'Lock recovery keeps the vector-index state.');
    expect(seedIds(code, [prose])).toEqual(['code0', 'code1', 'architecture']);
  });

  it('keeps the score order when a documentation symbol is a seed', () => {
    const readme = node('readme', 'docs/readme.md', 0.5);
    const prose = node('architecture', 'docs/architecture.md', 0.02, 'Lock recovery keeps the vector-index state.');
    expect(seedIds([readme, ...code], [prose])).toEqual(['readme', 'code0', 'code1']);
  });

  it('counts no stop word toward the three-term minimum', () => {
    const weak = node('weak', 'docs/weak.md', 0.02, 'Lock and vector files.');
    expect(seedIds(code, [weak])).toEqual(['code0', 'code1', 'code2']);
  });
});
