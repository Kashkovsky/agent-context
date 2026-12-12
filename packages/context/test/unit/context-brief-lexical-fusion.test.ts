import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {compileContextBriefWith} from '../../src/compiler.js';
import {projectContextBriefAgentView} from '../../src/projection_view.js';
import {
  contextBriefLexicalAnchorPaths,
  fuseContextBriefLexicalGraphCards,
  withContextBriefWeakMatch,
} from '../../src/lexical_fusion.js';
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
      // The third read asks for the callers of the card that encloses a text match; it finds none.
      expect(plans).toHaveLength(3);
      expect(plans[1]).toMatchObject({codeRefs: ['src/workbench.contribution.ts'], mode: 'locate'});
      expect(plans[2]).toMatchObject({mode: 'impact'});
      expect(EffectArray.map(result.structuredContent.graph.cards, value => value.symbol.path)).toEqual([
        'src/tabs.ts',
        'src/workbench.contribution.ts',
        'src/theme.ts',
      ]);
    }),
  );

  it.effect('follows a card that encloses a text match with its direct callers from one impact read', () =>
    Effect.gen(function* () {
      const plans: ContextBriefPlanV1['graph'][] = [];
      const owner = {
        ...card('owner', 'src/sandbox.ts', 'function'),
        symbol: {...card('owner', 'src/sandbox.ts', 'function').symbol, line: 2},
      };
      const contract = (id: string, source: string, relation: 'calls' | 'imports') => ({
        authority: 'authoritative' as const,
        evidence: {line: 9, path: 'src/launcher.ts', repositoryKey: 'owner/repo'},
        id,
        provenance: 'resolved' as const,
        rank: 0,
        relation,
        sourceRef: card(source, 'x').ref,
        targetRef: owner.ref,
      });
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: plan =>
            Effect.sync(() => {
              plans.push(plan);
              return plan.mode === 'impact'
                ? {
                    ...evidence([card('importer', 'src/index.ts', 'module'), owner, card('caller', 'src/launcher.ts')]),
                    contracts: [contract('imports', 'importer', 'imports'), contract('calls', 'caller', 'calls')],
                  }
                : evidence([owner, card('other', 'src/other.ts'), card('caller', 'src/launcher.ts')]);
            }),
          lexicalEvidence: () => Effect.succeed({gaps: [], hits: [hit('src/sandbox.ts', 0, ['extension-data'])]}),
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
          task: 'Allow writes under extension-data',
        },
      );
      expect(plans[1]).toMatchObject({codeRefs: [owner.ref], mode: 'impact'});
      const cards = result.structuredContent.graph.cards;
      // The caller moves up behind its callee; the import edge adds no card.
      expect(EffectArray.map(cards, value => value.symbol.path)).toEqual([
        'src/sandbox.ts',
        'src/launcher.ts',
        'src/other.ts',
      ]);
      expect(cards[1]?.reason).toBe('Direct caller of owner.');
      expect(result.structuredContent.graph.contracts?.[0]).toMatchObject({relation: 'calls'});
    }),
  );

  it('keeps a weak search short only after a complete scan without a text match', () => {
    const weak = {
      ...evidence([card('a', 'a.ts'), card('b', 'b.ts'), card('c', 'c.ts')]),
      gaps: ['graph-weak-match'],
    };
    const short = withContextBriefWeakMatch(weak, {gaps: [], hits: []});
    expect(paths(short)).toEqual(['a.ts', 'b.ts']);
    expect(short.gaps).toEqual(['graph-weak-match']);
    const led = withContextBriefWeakMatch(weak, {gaps: [], hits: [hit('x.ts', 0)]});
    expect(paths(led)).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(led.gaps).toEqual([]);
    // A scan that ended early, or no scan at all, proves no absence of text matches.
    for (const lexical of [{gaps: ['lexical-scan-deadline'], hits: []}, undefined]) {
      const unknown = withContextBriefWeakMatch(weak, lexical);
      expect(paths(unknown)).toEqual(['a.ts', 'b.ts', 'c.ts']);
      expect(unknown.gaps).toEqual([]);
    }
  });

  it.effect('answers no strong match with weak path leads', () =>
    Effect.gen(function* () {
      const result = yield* compileContextBriefWith(
        {
          graphEvidence: () =>
            Effect.succeed({
              ...evidence([card('a', 'src/a.ts'), card('b', 'src/b.ts'), card('c', 'src/c.ts')]),
              gaps: ['graph-weak-match'],
            }),
          lexicalEvidence: () => Effect.succeed({gaps: [], hits: []}),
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
          task: 'Sandbox blocks private state writes',
        },
      );
      expect(projectContextBriefAgentView(result.structuredContent, true).answer).toMatch(
        /^No strong match; weak path leads: src\/a\.ts:1; src\/b\.ts:1\./,
      );
      expect(result.structuredContent.graph.cards).toHaveLength(2);
    }),
  );
});
