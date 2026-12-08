import {describe, expect, it} from '@effect/vitest';
import {Effect} from 'effect';
import * as EffectString from 'effect/String';
import {compileContextBriefWith} from '../../src/compiler.js';
import {projectContextBriefAgentView} from '../../src/projector.js';
import {renderContextBriefAgentViewText} from '../../src/agent_view_text.js';
import type {ContextBriefGraphEvidenceV1} from '../../src/types.js';

// Real repository paths are often longer than the earlier 32 to 96 byte caps; a cut path cannot be opened.
const CARD_PATH = `src/vs/workbench/services/${EffectString.repeat(10)('filesConfiguration/')}filesConfigurationService.ts`;
const SECOND_PATH = 'src/vs/workbench/browser/parts/editor/editorsObserver.ts';
const CONTRACT_PATH = 'src/vs/sessions/browser/parts/editor/sessionEditorGroupTabsControlImplementation.ts';

describe('context brief whole paths', () => {
  it('uses a card path close to the projected path cap', () => {
    expect(new TextEncoder().encode(CARD_PATH).byteLength).toBeGreaterThan(200);
    expect(new TextEncoder().encode(CARD_PATH).byteLength).toBeLessThanOrEqual(256);
  });


  it.effect('keeps whole paths in the answer, graph cards and contract evidence', () =>
    Effect.gen(function* () {
      for (const [mode, budgetTokens] of [
        ['locate', 1_250],
        ['brief', 1_250],
        // The minimum budget still fits whole paths close to the 256-byte cap.
        ['locate', 800],
        ['brief', 800],
      ] as const) {
        const result = yield* compileContextBriefWith(
          {
            graphEvidence: () => Effect.succeed(graphEvidence()),
            memoryEvidence: () =>
              Effect.succeed({
                candidates: [],
                consideredCandidates: 0,
                gaps: [],
                trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
              } as const),
          },
          {
            budgetTokens,
            mode,
            responseFormat: 'agent',
            scope: {callerCwd: '/workspace/repository', kind: 'repository'},
            task: 'Add a setting that limits the number of editor tabs per group',
          },
        );
        const agent = projectContextBriefAgentView(result.structuredContent, true);
        const text = renderContextBriefAgentViewText(agent);

        expect(agent.answer).toContain(`${CARD_PATH}:12`);
        expect(agent.answer).not.toContain('…');
        expect(agent.graph?.cards?.[0]?.path).toBe(CARD_PATH);
        for (const contract of result.structuredContent.graph.contracts) {
          expect(contract.evidence.path).toBe(CONTRACT_PATH);
          expect(contract.evidence).not.toHaveProperty('pathTruncated');
        }
        expect(text).not.toMatch(/[\w/]…:\d/u);
      }
    }),
  );
});

function graphEvidence(): ContextBriefGraphEvidenceV1 {
  const ref = (letter: string) => `cgs_${EffectString.repeat(32)(letter)}`;
  const card = (rank: number, path: string, line: number) => ({
    id: `cbgc_${rank}`,
    rank,
    reason: 'Indexed symbol match (0.500).',
    ref: ref(rank === 0 ? 'a' : 'b'),
    repositoryKey: 'owner/repo',
    symbol: {kind: 'method', language: 'typescript', line, name: `symbol${rank}`, path, qualifiedName: `symbol${rank}`},
  });
  return {
    cards: [card(0, CARD_PATH, 12), card(1, SECOND_PATH, 347)],
    contracts: [
      {
        authority: 'authoritative',
        evidence: {line: 39, path: CONTRACT_PATH, repositoryKey: 'owner/repo'},
        id: 'cbct_contract',
        provenance: 'resolved',
        rank: 0,
        relation: 'imports',
        sourceRef: ref('a'),
        targetRef: ref('b'),
      },
    ],
    coverage: {complete: true, consideredRepositories: 1, readyRepositories: 1, requestedRepositories: 1, states: {}},
    gaps: [],
    resolvedSnapshots: [
      {
        commit: EffectString.repeat(40)('b'),
        dirty: false,
        freshness: 'fresh',
        repositoryId: EffectString.repeat(64)('c'),
        repositoryKey: 'owner/repo',
        snapshotId: `cgsn_${EffectString.repeat(40)('d')}`,
      },
    ],
    trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
    warnings: [],
  };
}
