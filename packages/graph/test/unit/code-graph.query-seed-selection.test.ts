import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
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
const seedIds = (candidates: readonly CodeGraphQueryNode[], wider: readonly CodeGraphQueryNode[]) =>
  Effect.map(selectQuerySeeds(candidates, query, 3, Effect.succeed([wider])), seeds =>
    EffectArray.map(seeds, seed => seed.id),
  );

describe('query seed selection', () => {
  effectIt.effect('gives the last seed to a documentation match from the wider page', () =>
    Effect.gen(function* () {
      const prose = node('architecture', 'docs/architecture.md', 0.02, 'Lock recovery keeps the vector-index state.');
      expect(yield* seedIds(code, [...code, prose])).toEqual(['code0', 'code1', 'architecture']);
    }),
  );

  effectIt.effect('keeps the score order and reads no wider page when a documentation symbol is a seed', () =>
    Effect.gen(function* () {
      const readme = node('readme', 'docs/readme.md', 0.5);
      const seeds = yield* selectQuerySeeds([readme, ...code], query, 3, Effect.die('the wider page was read'));
      expect(EffectArray.map(seeds, seed => seed.id)).toEqual(['readme', 'code0', 'code1']);
    }),
  );

  effectIt.effect('counts no stop word toward the three-term minimum', () =>
    Effect.gen(function* () {
      const weak = node('weak', 'docs/weak.md', 0.02, 'Lock and vector files.');
      expect(yield* seedIds(code, [...code, weak])).toEqual(['code0', 'code1', 'code2']);
    }),
  );
});
