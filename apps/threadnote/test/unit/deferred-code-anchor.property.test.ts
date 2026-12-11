import {Array as EffectArray, Option as EffectOption} from 'effect';
import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import {it as effectIt} from '@effect/vitest';
import {Effect} from 'effect';
import fc from 'fast-check';
import {describe, expect} from 'vitest';
import {parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import {createMemoryCodeCitation, MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {
  classifyDeferredCodeAnchorEligibility,
  deferredCodeAnchorIntentMatchesFinalizationRoute,
  deferredCodeAnchorFinalizationVerified,
  type DeferredCodeAnchorFinalizationRoute,
  type DeferredCodeAnchorIntentV1,
  type DeferredMemoryObservation,
} from '@threadnote/threadnote/memory/deferred/code_anchor';
import {
  selectDeferredCodeAnchorMissingCheckoutIntents,
  selectDeferredCodeAnchorWorkspaceRefreshTargets,
} from '@threadnote/threadnote/memory/deferred/code_anchor_refresh';
import {
  deferredCodeAnchorIntentId,
  isDeferredCodeAnchorFullProjectScope,
} from '@threadnote/threadnote/memory/deferred/code_anchor_scope';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const URI = 'threadnote://user/test/memories/durable/projects/threadnote/deferred.md';

describe('deferred code-anchor state model', () => {
  effectIt.effect('preserves published legacy caller and Workset intent address digests', () =>
    Effect.gen(function* () {
      expect(yield* deferredCodeAnchorIntentId(deferredIntent())).toBe('tnca_3331513bfebf6551394b2060f07553b0');
      expect(yield* deferredCodeAnchorIntentId(deferredIntent({preparation: 'workset'}))).toBe(
        'tnca_3edaa750b604fefcb161c508bce51b47',
      );
    }),
  );

  fcEffectProp(
    effectIt,
    'busy intents retain repository and qualified routes without scheduling graph refresh',
    {
      qualified: fc.boolean(),
      matchingRepository: fc.boolean(),
      matchingWorktree: fc.boolean(),
      duplicates: fc.integer({min: 1, max: 5}),
    },
    input =>
      Effect.sync(() => {
        const base = deferredIntent({
          codeRefs: input.qualified ? [`cgr_${Effect2.pipe('a', EffectString.repeat(40))}`] : ['src/index.ts'],
        });
        const intent: DeferredCodeAnchorIntentV1 = {
          ...base,
          recovery: {
            code: 'graph-writer-busy',
            indexingStarted: false,
            observedGraph: {freshness: 'current', readySnapshot: 'available', stale: false},
            recovery: 'retry-capture',
            retryCondition: 'after-writer-available',
            retryable: true,
            type: 'memory-code-citation-capture-recovery',
            version: 1,
          },
        };
        expect(
          deferredCodeAnchorIntentMatchesFinalizationRoute(intent, {
            kind: 'repository',
            callerCwd: intent.callerCwd,
            repositoryId: input.matchingRepository ? intent.repositoryId : Effect2.pipe('3', EffectString.repeat(64)),
            worktreeId: input.matchingWorktree ? intent.worktreeId : Effect2.pipe('4', EffectString.repeat(64)),
          }),
        ).toBe(input.matchingRepository && input.matchingWorktree);
        expect(deferredCodeAnchorIntentMatchesFinalizationRoute(intent, {kind: 'workset', name: 'any-workset'})).toBe(
          input.qualified,
        );
        const observations = new Map([
          [
            intent.callerCwd,
            {
              state: 'present' as const,
              repoRoot: '/repo',
              repositoryId: intent.repositoryId,
              worktreeId: intent.worktreeId,
            },
          ],
        ]);
        expect(
          selectDeferredCodeAnchorWorkspaceRefreshTargets(
            Array.from({length: input.duplicates}, () => intent),
            observations,
          ),
        ).toEqual([]);
      }),
    {fastCheck: {numRuns: 24}},
  );

  fcEffectProp(
    effectIt,
    'finalization is eligible only for the unchanged active personal uncited memory revision',
    {
      citationCount: fc.integer({min: 0, max: 4}),
      contentMatches: fc.boolean(),
      memoryIdMatches: fc.boolean(),
      present: fc.boolean(),
      status: fc.constantFrom('active' as const, 'archived' as const, 'expired' as const, 'superseded' as const),
      visibility: fc.constantFrom('personal' as const, 'shared' as const, 'external' as const),
    },
    input =>
      Effect.sync(() => {
        const intent = deferredIntent();
        const observation = input.present
          ? deferredObservation({
              citationCount: input.citationCount,
              hash: input.contentMatches ? intent.expectedMemoryHash : 'changed-hash',
              memoryId: input.memoryIdMatches ? intent.memoryId : 'tn_other',
              status: input.status,
              visibility: input.visibility,
            })
          : undefined;
        const result = classifyDeferredCodeAnchorEligibility(intent, observation);
        const expectedEligible =
          input.present &&
          input.contentMatches &&
          input.memoryIdMatches &&
          input.status === 'active' &&
          input.visibility === 'personal' &&
          input.citationCount === 0;
        expect(result.state === 'eligible').toBe(expectedEligible);
      }),
  );

  effectIt.effect('classifies every conflict before citation capture can run', () =>
    Effect.sync(() => {
      const intent = deferredIntent();
      expect(classifyDeferredCodeAnchorEligibility(intent, undefined)).toEqual({
        reason: 'canonical-memory-missing',
        state: 'conflict',
      });
      expect(
        classifyDeferredCodeAnchorEligibility(
          intent,
          deferredObservation({citationCount: 0, hash: intent.expectedMemoryHash, memoryId: intent.memoryId}),
        ),
      ).toEqual({state: 'eligible'});
    }),
  );

  effectIt.effect('requires the complete finalized canonical document to match the intended write', () =>
    Effect.sync(() => {
      const expected = 'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\n\nDecision body.\n';
      expect(deferredCodeAnchorFinalizationVerified(expected, expected)).toBe(true);
      expect(
        deferredCodeAnchorFinalizationVerified(
          expected,
          'MEMORY\nkind: durable\nstatus: active\nproject: other\n\nDecision body.\n',
        ),
      ).toBe(false);
      expect(
        deferredCodeAnchorFinalizationVerified(
          expected,
          'MEMORY\nkind: durable\nstatus: active\nproject: threadnote\n\nChanged body.\n',
        ),
      ).toBe(false);
    }),
  );

  fcEffectProp(
    effectIt,
    'repository routes admit the exact repository/worktree identity regardless of preparation hint',
    {
      callerPreparation: fc.boolean(),
      repositoryMatches: fc.boolean(),
      worktreeMatches: fc.boolean(),
    },
    input =>
      Effect.sync(() => {
        const intent = deferredIntent({preparation: input.callerPreparation ? 'caller' : 'workset'});
        const route: DeferredCodeAnchorFinalizationRoute = {
          callerCwd: '/other-checkout-spelling-is-not-authority',
          kind: 'repository',
          repositoryId: input.repositoryMatches ? intent.repositoryId : Effect2.pipe('3', EffectString.repeat(64)),
          worktreeId: input.worktreeMatches ? intent.worktreeId : Effect2.pipe('4', EffectString.repeat(64)),
        };
        expect(deferredCodeAnchorIntentMatchesFinalizationRoute(intent, route)).toBe(
          input.repositoryMatches && input.worktreeMatches,
        );
      }),
  );

  fcEffectProp(
    effectIt,
    'workset routes admit the exact prepared workset or a qualified cross-repository reference',
    {
      hasQualifiedRef: fc.boolean(),
      nameMatches: fc.boolean(),
      worksetPreparation: fc.boolean(),
    },
    input =>
      Effect.sync(() => {
        const intent = deferredIntent({
          codeRefs: input.hasQualifiedRef ? [`cgr_${Effect2.pipe('a', EffectString.repeat(40))}`] : ['src/index.ts'],
          preparation: input.worksetPreparation ? 'workset' : 'caller',
        });
        const route: DeferredCodeAnchorFinalizationRoute = {
          kind: 'workset',
          name: input.nameMatches ? 'platform' : 'other',
        };
        expect(deferredCodeAnchorIntentMatchesFinalizationRoute(intent, route)).toBe(
          input.hasQualifiedRef || (input.worksetPreparation && input.nameMatches),
        );
      }),
  );

  fcEffectProp(
    effectIt,
    'refresh targets stay on still-present matching worktrees and never rebind a sibling checkout',
    {
      duplicateWorktree: fc.boolean(),
      intents: fc.uniqueArray(
        fc.record({
          cwdIndex: fc.integer({min: 0, max: 2}),
          identity: fc.constantFrom('match', 'missing', 'mismatch'),
          workset: fc.boolean(),
        }),
        {maxLength: 3, selector: item => item.cwdIndex},
      ),
      siblingPresent: fc.boolean(),
    },
    input =>
      Effect.sync(() => {
        const cwds = ['/repo-a', '/repo-b', '/repo-missing'] as const;
        const intents = EffectArray.map(input.intents, (item, index) =>
          deferredIntent({
            callerCwd: cwds[item.cwdIndex],
            memoryUri: `${URI}-${index}`,
            preparation: item.workset ? 'workset' : 'caller',
            repositoryId: Effect2.pipe('1', EffectString.repeat(64)),
            worktreeId: Effect2.pipe(`${item.cwdIndex + 2}`, EffectString.repeat(64)),
          }),
        );
        const match = EffectOption.getOrUndefined(
          EffectArray.findFirst(intents, (_, index) => {
            const item = input.intents[index];
            return item !== undefined && !item.workset && item.identity === 'match';
          }),
        );
        if (input.duplicateWorktree && match !== undefined) {
          intents.push(
            deferredIntent({
              callerCwd: match.callerCwd,
              memoryUri: `${URI}-duplicate`,
              repositoryId: match.repositoryId,
              worktreeId: match.worktreeId,
            }),
          );
        }
        const identityByCwd = new Map<
          string,
          | {readonly state: 'missing'}
          | {readonly state: 'unobserved'}
          | {
              readonly state: 'present';
              readonly repoRoot: string;
              readonly repositoryId: string;
              readonly worktreeId: string;
            }
        >();
        for (const [index, item] of input.intents.entries()) {
          const intent = intents[index];
          if (intent === undefined) continue;
          if (item.identity === 'missing') {
            identityByCwd.set(intent.callerCwd, {state: 'missing'});
            continue;
          }
          identityByCwd.set(
            intent.callerCwd,
            item.identity === 'mismatch'
              ? {
                  state: 'present',
                  repoRoot: '/repo',
                  repositoryId: intent.repositoryId,
                  worktreeId: Effect2.pipe('9', EffectString.repeat(64)),
                }
              : {state: 'present', repoRoot: '/repo', repositoryId: intent.repositoryId, worktreeId: intent.worktreeId},
          );
        }
        if (input.siblingPresent) {
          identityByCwd.set('/repo-sibling', {
            state: 'present',
            repoRoot: '/repo',
            repositoryId: Effect2.pipe('1', EffectString.repeat(64)),
            worktreeId: Effect2.pipe('5', EffectString.repeat(64)),
          });
        }
        const targets = selectDeferredCodeAnchorWorkspaceRefreshTargets(intents, identityByCwd);
        const discarded = selectDeferredCodeAnchorMissingCheckoutIntents(intents, identityByCwd);
        const expectedCwds = new Set(
          EffectArray.map(
            EffectArray.filter(intents, (intent, index) => {
              const item = input.intents[index];
              return item !== undefined && !item.workset && item.identity === 'match';
            }),
            intent => intent.callerCwd,
          ),
        );
        expect(new Set(EffectArray.map(targets, target => target.cwd))).toEqual(expectedCwds);
        expect(
          new Set(
            EffectArray.map(targets, target => {
              const scope = target.projectScope;
              return `${target.repositoryId}:${target.worktreeId}:${scope === undefined ? (target.project ?? 'full') : isDeferredCodeAnchorFullProjectScope(scope) ? 'full' : scope.scopeKey}`;
            }),
          ).size,
        ).toBe(targets.length);
        expect(EffectArray.some(targets, target => target.cwd === '/repo-sibling')).toBe(false);
        expect(
          EffectArray.some(targets, target => target.cwd === '/repo-missing' && !expectedCwds.has('/repo-missing')),
        ).toBe(false);
        expect(EffectArray.map(discarded, intent => intent.memoryUri).sort()).toEqual(
          EffectArray.map(
            EffectArray.filter(intents, intent => identityByCwd.get(intent.callerCwd)?.state === 'missing'),
            intent => intent.memoryUri,
          ).sort(),
        );
        expect(
          EffectArray.some(discarded, intent => {
            const observation = identityByCwd.get(intent.callerCwd);
            return observation?.state === 'present';
          }),
        ).toBe(false);
        for (const discardedIntent of discarded) {
          expect(EffectArray.some(targets, target => target.cwd === discardedIntent.callerCwd)).toBe(false);
          expect(
            EffectArray.some(
              targets,
              target => target.worktreeId === discardedIntent.worktreeId && target.cwd !== discardedIntent.callerCwd,
            ),
          ).toBe(false);
        }
        for (const target of targets) {
          const intent = EffectOption.getOrUndefined(
            EffectArray.findFirst(intents, candidate => candidate.callerCwd === target.cwd),
          );
          expect(intent).toBeDefined();
          expect(intent?.recovery.recovery).toBe('prepare-current-graph');
          if (intent?.recovery.recovery === 'prepare-current-graph') {
            expect(intent.recovery.preparation.target).toBe('callerCwd');
          }
          expect(target.repositoryId).toBe(intent?.repositoryId);
          expect(target.worktreeId).toBe(intent?.worktreeId);
        }
      }),
  );

  fcEffectProp(
    effectIt,
    'startup refresh selection preserves each graph scope and is idempotent and order-independent',
    {scopes: fc.array(fc.integer({min: 0, max: 3}), {maxLength: 8})},
    ({scopes}) =>
      Effect.sync(() => {
        const intents = EffectArray.map(scopes, (scope, index) =>
          deferredIntent({
            memoryUri: `${URI}-${index}`,
            project: `project-${scope}`,
            projectScope: {
              closureDigest: Effect2.pipe('b', EffectString.repeat(64)),
              definitionDigest: Effect2.pipe('a', EffectString.repeat(64)),
              project: `project-${scope}`,
              scopeKey: `scope-${scope}`,
            },
          }),
        );
        const observations = new Map([
          [
            '/repo',
            {
              state: 'present' as const,
              repoRoot: '/repo',
              repositoryId: Effect2.pipe('1', EffectString.repeat(64)),
              worktreeId: Effect2.pipe('2', EffectString.repeat(64)),
            },
          ],
        ]);
        const identify = (values: readonly DeferredCodeAnchorIntentV1[]) =>
          EffectArray.map(selectDeferredCodeAnchorWorkspaceRefreshTargets(values, observations), target => {
            const scope = target.projectScope;
            return scope === undefined
              ? (target.project ?? 'full')
              : isDeferredCodeAnchorFullProjectScope(scope)
                ? 'full'
                : scope.scopeKey;
          }).sort();
        const expectedScopes = [...new Set(EffectArray.map(scopes, scope => `scope-${scope}`))].sort();
        expect(identify(intents)).toEqual(expectedScopes);
        expect(identify([...intents, ...intents])).toEqual(expectedScopes);
        expect(identify([...intents].reverse())).toEqual(expectedScopes);
      }),
  );

  effectIt.effect('keeps two project intents in the same worktree as separate startup refreshes', () =>
    Effect.sync(() => {
      const observation = new Map([
        [
          '/repo',
          {
            state: 'present' as const,
            repoRoot: '/repo',
            repositoryId: Effect2.pipe('1', EffectString.repeat(64)),
            worktreeId: Effect2.pipe('2', EffectString.repeat(64)),
          },
        ],
      ]);
      const targets = selectDeferredCodeAnchorWorkspaceRefreshTargets(
        [
          deferredIntent({
            memoryUri: `${URI}-alpha`,
            project: 'alpha',
            projectScope: {
              closureDigest: Effect2.pipe('b', EffectString.repeat(64)),
              definitionDigest: Effect2.pipe('a', EffectString.repeat(64)),
              project: 'alpha',
              scopeKey: 'scope-alpha',
            },
          }),
          deferredIntent({
            memoryUri: `${URI}-beta`,
            project: 'beta',
            projectScope: {
              closureDigest: Effect2.pipe('d', EffectString.repeat(64)),
              definitionDigest: Effect2.pipe('c', EffectString.repeat(64)),
              project: 'beta',
              scopeKey: 'scope-beta',
            },
          }),
        ],
        observation,
      );
      expect(EffectArray.map(targets, target => target.project).sort()).toEqual(['alpha', 'beta']);
      expect(EffectArray.map(targets, target => target.worktreeId)).toEqual([
        Effect2.pipe('2', EffectString.repeat(64)),
        Effect2.pipe('2', EffectString.repeat(64)),
      ]);
    }),
  );
});

function deferredIntent(
  options: {
    readonly callerCwd?: string;
    readonly codeRefs?: readonly string[];
    readonly memoryUri?: string;
    readonly preparation?: 'caller' | 'workset';
    readonly project?: string;
    readonly projectScope?: DeferredCodeAnchorIntentV1['projectScope'];
    readonly repositoryId?: string;
    readonly worktreeId?: string;
  } = {},
): DeferredCodeAnchorIntentV1 {
  const preparation =
    options.preparation === 'workset'
      ? {
          action: 'prepare-workset' as const,
          arguments: ['platform'] as const,
          command: 'threadnote workset prepare' as const,
          target: 'workset' as const,
        }
      : {
          action: 'index-current-graph' as const,
          arguments: [] as const,
          command: 'threadnote graph index --no-vectors' as const,
          target: 'callerCwd' as const,
        };
  return {
    authorization: 'explicit-code-refs',
    callerCwd: options.callerCwd ?? '/repo',
    codeRefs: options.codeRefs ?? ['src/index.ts'],
    createdAt: '2026-08-29T00:00:00.000Z',
    expectedMemoryHash: 'expected-hash',
    intentId: 'tnca_test',
    memoryId: 'tn_memory',
    memoryUri: options.memoryUri ?? URI,
    ...(options.project === undefined ? {} : {project: options.project}),
    ...(options.projectScope === undefined ? {} : {projectScope: options.projectScope}),
    recovery: {
      code: 'exact-current-evidence-unavailable',
      indexingStarted: false,
      observedGraph: {freshness: 'stale', readySnapshot: 'available', stale: true},
      preparation,
      recovery: 'prepare-current-graph',
      retryCondition: 'after-current-graph-ready',
      retryable: true,
      type: 'memory-code-citation-capture-recovery',
      version: 1,
    },
    repositoryId: options.repositoryId ?? Effect2.pipe('1', EffectString.repeat(64)),
    type: 'threadnote-deferred-code-anchor-intent',
    version: 1,
    visibility: 'private-local',
    worktreeId: options.worktreeId ?? Effect2.pipe('2', EffectString.repeat(64)),
  };
}

function deferredObservation(
  input: {
    readonly citationCount?: number;
    readonly hash?: string;
    readonly memoryId?: string;
    readonly status?: MemoryRecord['metadata']['status'];
    readonly visibility?: MemoryRecord['metadata']['visibility'];
  } = {},
): DeferredMemoryObservation {
  const citations = Array.from({length: input.citationCount ?? 0}, (_, index) =>
    createMemoryCodeCitation({
      extractorSet: 'test',
      fileContentHash: {algorithm: 'sha256', value: Effect2.pipe('a', EffectString.repeat(64))},
      path: `src/citation-${index}.ts`,
      repositoryId: Effect2.pipe('1', EffectString.repeat(64)),
      repositoryIdentityKind: 'local',
      sourceCommit: Effect2.pipe('2', EffectString.repeat(40)),
      sourceDirty: false,
      sourceSnapshotId: `cgsn_${Effect2.pipe('3', EffectString.repeat(40))}`,
      target: {kind: 'file'},
      version: 1,
    }),
  );
  const content = formatMemoryDocument(
    'MEMORY',
    {
      codeCitations: citations,
      kind: 'durable',
      memoryId: input.memoryId ?? 'tn_memory',
      schemaVersion: MEMORY_SCHEMA_VERSION,
      sourceAgentClient: 'test',
      status: input.status ?? 'active',
      timestamp: '2026-08-29T00:00:00.000Z',
      visibility: input.visibility ?? 'personal',
    },
    'Decision body.',
  );
  const record = parseMemoryDocument(URI, content);
  if (record === undefined) throw new Error('The deferred-anchor fixture must parse as a memory document.');
  return {content, hash: input.hash ?? 'expected-hash', record};
}
