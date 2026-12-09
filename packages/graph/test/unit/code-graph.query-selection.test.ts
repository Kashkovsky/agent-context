import {Array as EffectArray} from 'effect';
import {describe, expect, it} from '@effect/vitest';
import {fcProp} from '@threadnote/testing/fast-check-property';
import fc from 'fast-check';
import type {CodeGraphQueryNode, CodeGraphQueryResult} from '@threadnote/graph/types';
import {sanitizeSelection} from '../../src/query/selection.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const node = (index: number, characters: number): CodeGraphQueryNode => ({
  contentHash: Effect.pipe('a', EffectString.repeat(64)),
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
  documentation: '漢'.repeat(characters),
  exported: true,
  id: `node-${index}`,
  kind: 'function',
  language: 'typescript',
  name: `node${index}`,
  path: `src/node${index}.ts`,
  qualifiedName: `node${index}`,
  score: 1,
  span: {column: 1, endColumn: 2, endLine: 1, line: 1},
});
const coverage = (
  status: 'exhaustive' | 'found' | 'timed-out',
): NonNullable<CodeGraphQueryResult['searchCoverage']> => ({
  status,
  limitsReached: status === 'timed-out' ? ['time-budget'] : [],
  visitedNodes: 200,
  inspectedEdges: 0,
  directEdgeChecked: false,
});

describe('graph selection coverage', () => {
  it('marks byte-clipped complete and found results bounded while preserving timeout evidence', () => {
    for (const status of ['exhaustive', 'found', 'timed-out'] as const) {
      const input = {
        nodes: Array.from({length: 200}, (_, index) => node(index, 4096)),
        edges: [],
        warnings: [],
        searchCoverage: coverage(status),
      };
      const result = sanitizeSelection(input);
      expect(result.nodes.length).toBeLessThan(input.nodes.length);
      expect(result.searchCoverage?.status).toBe(status === 'timed-out' ? 'timed-out' : 'bounded');
      expect(result.searchCoverage?.limitsReached).toContain('output-bytes');
      expect(input.searchCoverage.limitsReached).not.toContain('output-bytes');
    }
  });

  it('fits relationships with their endpoints so a larger limit never returns fewer relationships', () => {
    const select = (count: number) => {
      const nodes = Array.from({length: count}, (_, index) => node(index, 2048));
      const edges = Array.from({length: count - 1}, (_, index) => ({
        confidence: 1,
        evidencePath: 'src/node0.ts',
        evidenceSpan: {column: 1, endColumn: 2, endLine: 1, line: 1},
        id: `edge-${index + 1}`,
        provenance: 'resolved' as const,
        relation: 'calls' as const,
        sourceId: 'node-0',
        sourceName: 'node0',
        targetId: `node-${index + 1}`,
        targetName: `node${index + 1}`,
      }));
      // A relationship whose endpoint is outside the node result is listed first but fitted last.
      const dangling = {...edges[0], id: 'edge-dangling', targetId: 'node-missing', targetName: 'missing'};
      return sanitizeSelection({nodes, edges: [dangling, ...edges], warnings: []});
    };
    const small = select(30);
    const large = select(200);
    expect(small.edges).toHaveLength(30);
    expect(small.edges[0]?.id).toBe('edge-dangling');
    expect(EffectArray.map(large.edges, edge => edge.id)).not.toContain('edge-dangling');
    expect(large.warnings).toContain('Graph result reached its output byte budget; results are partial.');
    expect(large.edges.length).toBeGreaterThanOrEqual(small.edges.length - 1);
    const nodeIds = new Set(EffectArray.map(large.nodes, item => item.id));
    for (const edge of large.edges) {
      expect(nodeIds.has(edge.sourceId!)).toBe(true);
      expect(nodeIds.has(edge.targetId!)).toBe(true);
    }
  });

  fcProp(
    it,
    'never reports complete coverage after clipping or mutates the original evidence',
    {
      count: fc.integer({min: 1, max: 200}),
      characters: fc.integer({min: 0, max: 4096}),
    },
    ({count, characters}) => {
      const input = {
        nodes: Array.from({length: count}, (_, index) => node(index, characters)),
        edges: [],
        warnings: [],
        searchCoverage: coverage('exhaustive'),
      };
      const before = JSON.stringify(input);
      const result = sanitizeSelection(input);
      const bytes = EffectArray.reduce(
        result.nodes,
        0,
        (total, item) => total + new TextEncoder().encode(JSON.stringify(item)).byteLength,
      );
      expect(bytes).toBeLessThanOrEqual(256 * 1024);
      expect(JSON.stringify(input)).toBe(before);
      expect(
        EffectArray.every(result.nodes, item => EffectArray.some(input.nodes, original => original.id === item.id)),
      ).toBe(true);
      if (result.nodes.length < input.nodes.length) {
        expect(result.searchCoverage?.status).toBe('bounded');
        expect(result.searchCoverage?.limitsReached).toContain('output-bytes');
      } else expect(result.searchCoverage).toEqual(input.searchCoverage);
    },
    {fastCheck: {numRuns: 25}},
  );
});
