import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {compileContextBriefWith} from '../../src/compiler.js';
import {worksetImpactContracts} from '../../src/graph/evidence.js';
import {projectContextBriefAgentView} from '../../src/projector.js';
import type {ContextBriefGraphEvidenceV1} from '../../src/types.js';

describe('context brief impact direction', () => {
  it.effect('impact without a retained dependent says so instead of naming a relationship', () =>
    Effect.gen(function* () {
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
          budgetTokens: 800,
          mode: 'impact',
          responseFormat: 'agent',
          scope: {callerCwd: '/workspace/repository', kind: 'repository'},
          task: 'What breaks if I change GitRefNameValidator.cleanUpBranchName?',
        },
      );
      expect(projectContextBriefAgentView(result.structuredContent, true).answer).toContain(
        'No incoming dependent retained',
      );
    }),
  );

  it('workset impact keeps only contracts into the rank-first card; trace keeps all', () => {
    const contract = (id: string, sourceRef: string, targetRef: string) => ({
      authority: 'authoritative' as const,
      evidence: {line: 76, path: 'src/Validator.java', repositoryKey: 'owner/repo'},
      id,
      provenance: 'resolved' as const,
      rank: 0,
      relation: 'calls' as const,
      sourceRef,
      targetRef,
    });
    const target = `cgs_${EffectString.repeat(32)('a')}`;
    const other = `cgs_${EffectString.repeat(32)('e')}`;
    const evidence = {
      ...graphEvidence(),
      contracts: [contract('outgoing', target, other), contract('incoming', other, target)],
    };
    expect(EffectArray.map(worksetImpactContracts({mode: 'impact'}, evidence).contracts, c => c.id)).toEqual([
      'incoming',
    ]);
    expect(worksetImpactContracts({mode: 'trace'}, evidence).contracts).toHaveLength(2);
  });
});

function graphEvidence(): ContextBriefGraphEvidenceV1 {
  return {
    cards: [
      {
        id: 'cbgc_0',
        rank: 0,
        reason: 'Indexed symbol match (0.990).',
        ref: `cgs_${EffectString.repeat(32)('a')}`,
        repositoryKey: 'owner/repo',
        symbol: {
          kind: 'method',
          language: 'java',
          line: 75,
          name: 'cleanUpBranchName',
          path: 'plugins/git4idea/backend/src/validators/GitRefNameValidator.java',
          qualifiedName: 'GitRefNameValidator.cleanUpBranchName',
        },
      },
    ],
    contracts: [],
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
