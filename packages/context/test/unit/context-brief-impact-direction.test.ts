import {describe, expect, it} from '@effect/vitest';
import {Effect} from 'effect';
import * as EffectString from 'effect/String';
import {compileContextBriefWith} from '../../src/compiler.js';
import {deriveContextBriefEvidenceState} from '../../src/memory_projection.js';
import {projectContextBrief, projectContextBriefAgentView} from '../../src/projector.js';
import type {
  ContextBriefGraphContractV1,
  ContextBriefGraphEvidenceV1,
  ContextBriefLogicalResultV1,
} from '../../src/types.js';

// Impact asks what breaks when the target changes. An outgoing call from the target is not a dependent.
const TARGET_PATH = 'plugins/git4idea/backend/src/validators/GitRefNameValidator.java';
const CALLER_PATH = 'plugins/git4idea/src/branch/GitNewBranchDialog.java';
const ref = (letter: string) => `cgs_${EffectString.repeat(32)(letter)}`;

const outgoing: ContextBriefGraphContractV1 = {
  authority: 'authoritative',
  evidence: {line: 76, path: TARGET_PATH, repositoryKey: 'owner/repo'},
  id: 'cbct_outgoing',
  provenance: 'resolved',
  rank: 0,
  relation: 'calls',
  sourceRef: ref('a'),
  targetRef: ref('b'),
};
const incoming: ContextBriefGraphContractV1 = {
  authority: 'authoritative',
  evidence: {line: 120, path: CALLER_PATH, repositoryKey: 'owner/repo'},
  id: 'cbct_incoming',
  provenance: 'resolved',
  rank: 1,
  relation: 'calls',
  sourceRef: ref('c'),
  targetRef: ref('a'),
};

describe('context brief impact direction', () => {
  it.effect('impact without an incoming contract of the target names no dependent', () =>
    Effect.gen(function* () {
      // An incoming edge into another card is not a dependent of the impacted card either.
      const intoOtherCard = {...incoming, id: 'cbct_other', targetRef: ref('b')};
      const {agent} = yield* compileBrief('impact', [outgoing, intoOtherCard]);
      expect(agent.answer).toContain('No incoming dependent retained');
      expect(agent.answer).not.toContain(`${TARGET_PATH}:76`);
      expect(agent.answer).not.toContain(`${CALLER_PATH}:120`);
    }),
  );

  it.effect('impact with outgoing and incoming contracts cites the incoming dependent', () =>
    Effect.gen(function* () {
      const {agent} = yield* compileBrief('impact', [outgoing, incoming]);
      expect(agent.answer).toContain(`${CALLER_PATH}:120`);
      expect(agent.answer).not.toContain(`${TARGET_PATH}:76`);
    }),
  );

  it.effect('trace keeps an outgoing contract', () =>
    Effect.gen(function* () {
      const {agent} = yield* compileBrief('trace', [outgoing]);
      expect(agent.answer).toContain(`${TARGET_PATH}:76`);
    }),
  );

  it.effect('impact evidence is sufficient only with an incoming contract of the target', () =>
    Effect.gen(function* () {
      const state = (mode: 'impact' | 'trace', contracts: readonly ContextBriefGraphContractV1[]) =>
        Effect.map(compileBrief(mode, contracts), ({logical}) =>
          // Without a source lane the state depends only on the graph cards and contracts.
          deriveContextBriefEvidenceState({
            activeHandoffs: [],
            cards: logical.graph.cards,
            contracts: logical.graph.contracts,
            durableDecisions: [],
            gaps: [],
            logical,
            sources: undefined,
          }),
        );
      expect(yield* state('impact', [outgoing])).toBe('partial');
      expect(yield* state('impact', [outgoing, incoming])).toBe('sufficient');
      expect(yield* state('trace', [outgoing])).toBe('sufficient');
    }),
  );
});

function compileBrief(mode: 'impact' | 'trace', contracts: readonly ContextBriefGraphContractV1[]) {
  let captured: ContextBriefLogicalResultV1 | undefined;
  return Effect.flatMap(
    compileContextBriefWith(
      {
        projection: (logical, budget, format) => {
          captured = logical;
          return Effect.sync(() => projectContextBrief(logical, budget, format));
        },
        graphEvidence: () => Effect.succeed(graphEvidence(contracts)),
        memoryEvidence: () =>
          Effect.succeed({
            candidates: [],
            consideredCandidates: 0,
            gaps: [],
            trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
          } as const),
      },
      {
        budgetTokens: 800,
        mode,
        responseFormat: 'agent',
        scope: {callerCwd: '/workspace/repository', kind: 'repository'},
        task: 'What breaks if I change GitRefNameValidator.cleanUpBranchName?',
      },
    ),
    result =>
      captured === undefined
        ? Effect.die('the projection did not run')
        : Effect.succeed({agent: projectContextBriefAgentView(result.structuredContent, true), logical: captured}),
  );
}

function graphEvidence(contracts: readonly ContextBriefGraphContractV1[]): ContextBriefGraphEvidenceV1 {
  const card = (rank: number, letter: string, name: string, path: string, line: number) => ({
    id: `cbgc_${rank}`,
    rank,
    reason: 'Indexed symbol match (0.500).',
    ref: ref(letter),
    repositoryKey: 'owner/repo',
    symbol: {kind: 'method', language: 'java', line, name, path, qualifiedName: name},
  });
  return {
    cards: [
      card(0, 'a', 'cleanUpBranchName', TARGET_PATH, 70),
      card(1, 'b', 'replaceAll', TARGET_PATH, 90),
      card(2, 'c', 'validateName', CALLER_PATH, 118),
    ],
    contracts: [...contracts],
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
