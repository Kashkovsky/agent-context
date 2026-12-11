import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {compileContextBriefWith} from '../../src/compiler.js';
import {contextBriefLexicalAnchorPaths, fuseContextBriefLexicalGraphCards} from '../../src/lexical_fusion.js';
import type {
  ContextBriefGraphCardV1,
  ContextBriefGraphEvidenceV1,
  ContextBriefLexicalHitV1,
  ContextBriefPlanV1,
} from '../../src/types.js';

const card = (id: string, path: string, kind = 'method'): ContextBriefGraphCardV1 => ({
  id,
  rank: 0,
  reason: 'Indexed symbol match (0.150).',
  ref: `cgs_${EffectString.padEnd(32, '0')(id)}`,
  repositoryKey: 'owner/repo',
  symbol: {kind, language: 'typescript', line: 1, name: id, path, qualifiedName: id},
});
const hit = (
  path: string,
  rank: number,
  terms: readonly string[] = ['editor.limit', 'EditorGroup'],
): ContextBriefLexicalHitV1 => ({
  id: `lexical:${path}:3`,
  line: 3,
  path,
  rank,
  terms,
});
const evidence = (cards: readonly ContextBriefGraphCardV1[]): ContextBriefGraphEvidenceV1 => ({
  cards: EffectArray.map(cards, (value, rank) => ({...value, rank})),
  citationValidationFence: {kind: 'repository', repositoryId: 'repository', snapshotId: 'snapshot'},
  contracts: [],
  coverage: {complete: true, consideredRepositories: 1, readyRepositories: 1, requestedRepositories: 1, states: {}},
  gaps: [],
  resolvedSnapshots: [],
  trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
  warnings: [],
});
const paths = (graph: ContextBriefGraphEvidenceV1) => EffectArray.map(graph.cards, value => value.symbol.path);

describe('Context Brief lexical fusion', () => {
  it('ranks a file both lanes find first, then interleaves the lanes with a text match of several terms first on a tie', () => {
    const graph = evidence([card('a1', 'a.ts'), card('a2', 'a.ts'), card('b', 'b.ts'), card('c', 'c.ts')]);
    const anchored = evidence([card('x', 'x.ts', 'module'), card('xm', 'x.ts')]);
    const fused = fuseContextBriefLexicalGraphCards(graph, anchored, [hit('x.ts', 0), hit('c.ts', 1)]);
    // c.ts is in both lanes; x.ts is the best text match; a.ts is the best graph match; each file once first.
    expect(paths(fused)).toEqual(['c.ts', 'x.ts', 'a.ts', 'b.ts', 'a.ts']);
    expect(EffectArray.map(fused.cards, value => value.rank)).toEqual([0, 1, 2, 3, 4]);
    // The added card is the file's module, labeled as a text match, never a symbol search score.
    expect(fused.cards[1]).toMatchObject({
      id: 'x',
      reason: 'Indexed file of a task text match (editor.limit, EditorGroup).',
    });
    expect(fused.contracts).toBe(graph.contracts);
    expect(fused.citationValidationFence).toBe(graph.citationValidationFence);
  });

  it('lets the graph match keep a tie against a text match of one term', () => {
    const graph = evidence([card('a', 'a.ts'), card('b', 'b.ts')]);
    const anchored = evidence([card('x', 'x.xml', 'module'), card('y', 'y.ts', 'module')]);
    const hits = [hit('x.xml', 0, ['SdkChange']), hit('y.ts', 1, ['computeRepository'])];
    expect(paths(fuseContextBriefLexicalGraphCards(graph, anchored, hits))).toEqual(['a.ts', 'x.xml', 'b.ts', 'y.ts']);
  });

  it('keeps the task read when no text match resolves and asks only for unseen paths', () => {
    const graph = evidence([card('a', 'a.ts'), card('b', 'b.ts')]);
    const hits = [hit('b.ts', 0), hit('config.xml', 1), hit('d.ts', 2), hit('e.ts', 3)];
    expect(contextBriefLexicalAnchorPaths(graph, hits)).toEqual(['config.xml', 'd.ts']);
    expect(paths(fuseContextBriefLexicalGraphCards(graph, undefined, hits))).toEqual(['b.ts', 'a.ts']);
    expect(fuseContextBriefLexicalGraphCards(graph, undefined, [])).toBe(graph);
  });

  it.effect('resolves the best text matches with one locate read on the same snapshot and shows more files', () =>
    Effect.gen(function* () {
      const plans: ContextBriefPlanV1['graph'][] = [];
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: plan =>
            Effect.sync(() => {
              plans.push(plan);
              return plan.codeRefs.length === 0
                ? evidence([card('a', 'src/theme.ts'), card('b', 'src/tabs.ts')])
                : evidence([card('w', 'src/workbench.contribution.ts', 'module')]);
            }),
          lexicalEvidence: () =>
            Effect.succeed({gaps: [], hits: [hit('src/workbench.contribution.ts', 0), hit('src/tabs.ts', 1)]}),
          memoryEvidence: () =>
            Effect.succeed({
              candidates: [],
              consideredCandidates: 0,
              gaps: [],
              trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
            } as const),
        },
        {
          budgetTokens: 1_250,
          mode: 'brief',
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/repository', kind: 'repository'},
          task: 'Add a setting that limits the number of editor tabs per group',
        },
      );
      expect(plans).toHaveLength(2);
      expect(plans[1]).toMatchObject({codeRefs: ['src/workbench.contribution.ts'], mode: 'locate'});
      expect(EffectArray.map(result.structuredContent.graph.cards, value => value.symbol.path)).toEqual([
        'src/tabs.ts',
        'src/workbench.contribution.ts',
        'src/theme.ts',
      ]);
    }),
  );
});
