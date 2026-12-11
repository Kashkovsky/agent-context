import {describe, expect, it} from '@effect/vitest';
import {Effect} from 'effect';
import * as EffectString from 'effect/String';
import {compileContextBriefWith} from '../../src/compiler.js';
import {projectContextBriefAgentView} from '../../src/projector.js';
import type {ContextBriefGraphContractV1, ContextBriefGraphEvidenceV1} from '../../src/types.js';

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
  it.effect('impact with only an outgoing contract names no dependent and cites no outgoing edge', () =>
    Effect.gen(function* () {
      const {agent} = yield* brief_('impact', [outgoing]);
      expect(agent.answer).toContain('No incoming dependent retained');
      expect(agent.answer).not.toContain(`${TARGET_PATH}:76`);
    }),
  );

  it.effect('impact with outgoing and incoming contracts cites the incoming dependent', () =>
    Effect.gen(function* () {
      const {agent} = yield* brief_('impact', [outgoing, incoming]);
      expect(agent.answer).toContain(`${CALLER_PATH}:120`);
      expect(agent.answer).not.toContain(`${TARGET_PATH}:76`);
    }),
  );

  it.effect('trace keeps an outgoing contract', () =>
    Effect.gen(function* () {
      const {agent} = yield* brief_('trace', [outgoing]);
      expect(agent.answer).toContain(`${TARGET_PATH}:76`);
    }),
  );
});

function brief_(mode: 'impact' | 'trace', contracts: readonly ContextBriefGraphContractV1[]) {
  return Effect.map(
    compileContextBriefWith(
      {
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
    result => ({
      agent: projectContextBriefAgentView(result.structuredContent, true),
      brief: result.structuredContent,
    }),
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
