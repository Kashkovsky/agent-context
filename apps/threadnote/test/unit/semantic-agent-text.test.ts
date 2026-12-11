import {Array as EffectArray, Option, String as EffectString} from 'effect';
import {describe, expect, it} from 'vitest';
import type {Observation} from '@threadnote/semantic/contracts';
import {sha256HexSync} from '@threadnote/platform/sha256';
import type {SemanticAgentQueryResult, SemanticReadinessResult} from '../../src/semantic/agent_query_protocol.js';
import {
  formatSemanticAgentQuery,
  formatSemanticAgentView,
  formatSemanticReadiness,
} from '../../src/semantic/agent_text.js';

const observation: Observation = {
  version: 1,
  repository: 'repo',
  worktree: 'file:///repo',
  project: 'file:///repo',
  configuration: sha256HexSync('config'),
  toolchain: sha256HexSync('tools'),
  provider: {id: 'typescript-native', version: '7.1.0', generation: 1},
  view: {kind: 'disk', id: 'disk', owner: 'host', epoch: 0},
  uri: 'file:///repo/src/a.ts',
  content: sha256HexSync('source'),
  documentVersion: null,
  projectEpoch: 1,
};
const range = (line: number, character: number) => ({start: {line, character}, end: {line, character: character + 3}});
const limits = {
  startupMilliseconds: 120000,
  queryMilliseconds: 10000,
  maxQueryMilliseconds: 45000,
} as const;
const handle = {id: sha256HexSync('id'), capability: sha256HexSync('capability')};

describe('semantic agent text', () => {
  it('cites locations one-based and relative, and keeps the continuation cursor exact', () => {
    const next = {version: 1, snapshot: 'snap', query: sha256HexSync('q'), observation: 'obs', offset: 2} as const;
    const result: SemanticAgentQueryResult = {
      version: 1,
      status: 'ok',
      evidence: {basis: 'semantic', observation, scope: 'project', completeness: 'complete', limitations: []},
      items: [
        {uri: 'file:///repo/src/b.ts', range: range(9, 4)},
        {targetUri: 'file:///repo/src/c.ts', targetRange: range(0, 0), targetSelectionRange: range(2, 6)},
      ],
      offset: 0,
      remaining: 3,
      next,
    };
    const text = formatSemanticAgentQuery(result);
    expect(() => JSON.parse(text)).toThrow();
    expect(text).toContain('src/b.ts:10:5');
    expect(text).toContain('src/c.ts:3:7');
    // A cited location reused as request.position must be shifted, so the text names both bases.
    expect(text).toMatch(/one-based[\s\S]*zero-based/u);
    // Items that cite no location do not need the note.
    expect(
      formatSemanticAgentQuery({...result, items: [{contents: 'const a: number'}], remaining: 0, next: null}),
    ).not.toMatch(/zero-based/u);
    expect(text).toContain('of 5');
    // The cursor is printed as exact JSON so the agent can pass it back as request.cursor.
    expect(text).toContain(JSON.stringify(next));
  });

  it('separates a markdown hover signature from its documentation and explains context gaps', () => {
    const text = formatSemanticAgentQuery({
      version: 1,
      status: 'ok',
      evidence: {basis: 'semantic', observation, scope: 'project', completeness: 'partial', limitations: []},
      items: [
        {
          kind: 'context',
          semantic: [{contents: {kind: 'markdown', value: '```typescript\nfunction f(): string\n```\nDoc text.'}}],
          knowledge: {
            scope: 'document',
            binding: null,
            brief: null,
            gaps: ['semantic-graph-source-unbound', 'semantic-symbol-definition-ambiguous', 'future-gap'],
          },
        },
      ],
      offset: 0,
      remaining: 0,
      next: null,
    });
    const lines = EffectString.split('\n')(text);
    const fact = Option.getOrUndefined(EffectArray.findFirst(lines, EffectString.startsWith('Fact: ')));
    expect(fact).toBeDefined();
    expect(fact).not.toContain('```');
    expect(fact).not.toContain('stringDoc');
    expect(fact).toMatch(/^Fact: function f\(\): string\W+Doc text\.$/u);
    const gaps = EffectArray.filter(lines, EffectString.startsWith('Knowledge gap: '));
    expect(gaps).toHaveLength(3);
    // Known gaps carry a meaning; an unknown gap keeps its bare code.
    expect(gaps[0]).toMatch(/^Knowledge gap: semantic-graph-source-unbound \(.+\)$/u);
    expect(gaps[1]).toMatch(/^Knowledge gap: semantic-symbol-definition-ambiguous \(.+\)$/u);
    expect(gaps[2]).toBe('Knowledge gap: future-gap');
  });

  it('keeps the readiness job, the failure code and the next step', () => {
    const running: SemanticReadinessResult = {
      version: 1,
      status: 'ok',
      job: handle,
      progress: {
        ...limits,
        state: 'running',
        stage: 'preparing-project',
        sequence: 2,
        elapsedMilliseconds: 40,
        cleanup: 'not-started',
      },
    };
    const runningText = formatSemanticReadiness(running);
    expect(runningText).toContain(JSON.stringify(handle));
    expect(runningText).toContain('"status"');
    const failed = formatSemanticReadiness({
      ...running,
      progress: {
        ...running.progress,
        state: 'failed',
        failureOrigin: 'prerequisite',
        preparationFailureCode: 'prerequisite',
        preparationDiagnostic: {reason: 'symlink-to-worktree-or-ancestor', relativePath: 'tools/link'},
        untrackedContent: {count: 2, paths: ['tools/shared']},
      },
    });
    expect(failed).toContain('failed');
    expect(failed).toContain('prerequisite');
    expect(failed).toContain('"tools/link" (symlink-to-worktree-or-ancestor)');
    expect(failed).toContain('Untracked content: 2');
    expect(failed).not.toContain('"status"');
    expect(failed).not.toContain('semantic doctor');
    const unverified = formatSemanticReadiness({
      ...running,
      progress: {
        ...running.progress,
        state: 'failed',
        stage: 'verifying-inputs',
        failureOrigin: 'prerequisite',
        failureNextStep: 'semantic-doctor',
      },
    });
    expect(unverified).toMatch(/^Next: .*threadnote semantic doctor/m);
    // Both codes at initializing: the platform-specific initialization code is the more exact cause.
    const initializing = formatSemanticReadiness({
      ...running,
      progress: {
        ...running.progress,
        state: 'failed',
        stage: 'initializing',
        failureOrigin: 'prerequisite',
        initializationFailureCode: 'timeout',
        preparationFailureCode: 'prerequisite',
      },
    });
    expect(initializing).toMatch(/^Failure: prerequisite \(timeout:/m);
  });

  it('gives the owned buffer handle once, on open', () => {
    const opened = formatSemanticAgentView({
      version: 1,
      status: 'ok',
      action: 'open',
      handle,
      observation: {...observation, documentVersion: 1},
      expiresAt: 0,
    });
    expect(opened).toContain(JSON.stringify(handle));
    const updated = formatSemanticAgentView({
      version: 1,
      status: 'ok',
      action: 'update',
      observation: {...observation, documentVersion: 2},
      expiresAt: 0,
    });
    expect(updated).not.toContain(handle.capability);
  });
});
