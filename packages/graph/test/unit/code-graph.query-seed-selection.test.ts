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
const ids = (seeds: readonly CodeGraphQueryNode[]) => EffectArray.map(seeds, seed => seed.id);
const query = 'lock recovery and vector indexing';
const code = Array.from({length: 4}, (_, index) => node(`code${index}`, `src/lock${index}.ts`, 0.1 - index / 100));
const prose = node('architecture', 'docs/architecture.md', 0.02, 'Lock recovery preserves the vector-index state.');

describe('query seed selection', () => {
  it('gives the last seed to a documentation match below the cut', () => {
    expect(ids(selectQuerySeeds(code, [[...code, prose]], query, 3))).toEqual(['code0', 'code1', 'architecture']);
  });

  it('keeps the score order when a documentation symbol is already a seed', () => {
    const seeded = node('readme', 'docs/readme.md', 0.5);
    expect(ids(selectQuerySeeds([seeded, ...code], [[seeded, ...code, prose]], query, 3))).toEqual([
      'readme',
      'code0',
      'code1',
    ]);
  });

  it('reserves no seed for a documentation symbol with fewer than three query terms', () => {
    const weak = node('weak', 'docs/weak.md', 0.02, 'Lock files only.');
    expect(ids(selectQuerySeeds(code, [[...code, weak]], query, 3))).toEqual(['code0', 'code1', 'code2']);
  });
});
