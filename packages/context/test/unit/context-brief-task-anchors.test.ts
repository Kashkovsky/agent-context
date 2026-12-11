import {cryptoLayer} from '@threadnote/platform/crypto';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {describe, expect, it} from 'vitest';
import {Effect, Fiber, Layer, Schema} from 'effect';
import * as BunServices from '@effect/platform-bun/BunServices';
import {citationSystemInfoLayer} from '../helpers/citation-platform.js';
import {TestClock} from 'effect/testing';
import fc from 'fast-check';
import {CodeGraphRepositoryError, CodeGraphStoreTransientIoError} from '@threadnote/graph/types';
import {contextBriefTaskGraphAnchors} from '../../src/memory-evidence.js';
import {fromRepositoryQuery} from '../../src/graph/evidence.js';
import {planContextBrief} from '../../src/planner.js';
import type {ContextBriefSourceEvidenceRequest} from '../../src/graph/source_evidence.js';
import {CodeGraphQueryService, type CodeGraphInspectOptions} from '@threadnote/graph/query';
import {attachCodeGraphStatusObservation} from '@threadnote/graph/query/contract';
import type {CodeGraphEdge, CodeGraphQueryNode, CodeGraphQueryResult, CodeGraphStatus} from '@threadnote/graph/types';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {compileContextBriefWith} from '../../src/compiler.js';
import {
  CONTEXT_BRIEF_WORKTREE_OBSERVATION_FILE_LIMIT,
  retrieveContextBriefGraphEvidence,
} from '../../src/graph/evidence.js';
import {makeReadDeadline, ReadDeadlineExceeded} from '@threadnote/platform/read_deadline';
import type {
  ContextBriefCitationValidationFenceV2,
  ContextBriefMemoryCandidateV1,
  ContextBriefLogicalResultV1,
} from '../../src/types.js';
import {projectContextBrief} from '../../src/projector.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const platformServicesLayer = Layer.merge(BunServices.layer, cryptoLayer);

const REPOSITORY_ID = Effect2.pipe('a', EffectString.repeat(64));
const COMMIT = Effect2.pipe('b', EffectString.repeat(40));
const SNAPSHOT_ID = `cgsn_${Effect2.pipe('c', EffectString.repeat(40))}`;
const WORKFLOW = 'packages/context/src/native-workflow.ts';
const INCIDENTAL = 'scripts/finalize-matched-continuation-study.ts';
const TASK = 'Verify installed native workflow foundation contracts and source replacement baseline.';
const TRUST = {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'} as const;

function provideFixtureServices<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const layer = Layer.merge(platformServicesLayer, citationSystemInfoLayer);
  return Effect.scoped(Layer.build(layer).pipe(Effect.flatMap(context => effect.pipe(Effect.provide(context)))));
}

function candidate(): ContextBriefMemoryCandidateV1 {
  return {
    kind: 'durable',
    topic: 'native-workflow-foundation',
    rank: 0,
    uri: 'threadnote://user/test/memories/durable/projects/threadnote/native-workflow.md',
    excerpt: 'Historical workflow foundation contracts.',
    citationErrorCount: 0,
    sourceCommit: Effect2.pipe('1', EffectString.repeat(40)),
    codeCitations: [
      {
        version: 1,
        id: 'workflow-citation',
        path: WORKFLOW,
        repositoryId: REPOSITORY_ID,
        repositoryIdentityKind: 'remote',
        sourceCommit: Effect2.pipe('1', EffectString.repeat(40)),
        sourceDirty: false,
        sourceSnapshotId: 'cgsn_old',
        extractorSet: 'test',
        fileContentHash: {algorithm: 'sha256', value: Effect2.pipe('d', EffectString.repeat(64))},
        target: {kind: 'file'},
      },
    ],
  };
}

interface FixtureOptions {
  mode?: 'brief' | 'explain';
  codeRefs?: readonly string[];
  budgetTokens?: number;
  detail?: 'source' | 'compact';
  missing?: boolean;
  deleted?: boolean;
  foreign?: boolean;
  foreignSnapshot?: boolean;
  advanceGeneration?: boolean;
  validateCitations?: boolean;
  fail?: (call: CodeGraphInspectOptions, attempts: number) => boolean;
}
function compile(candidates: readonly ContextBriefMemoryCandidateV1[], options: FixtureOptions = {}) {
  const calls: CodeGraphInspectOptions[] = [];
  const sourceRequests: ContextBriefSourceEvidenceRequest[] = [];
  const validationFences: Array<ContextBriefCitationValidationFenceV2 | undefined> = [];
  let statusReads = 0;
  let currentStatus = STATUS;
  let logicalResult: ContextBriefLogicalResultV1 | undefined;
  const query = CodeGraphQueryService.of({
    attachSharedReadySnapshot: () => Effect.die('No attach/index expected'),
    inspect: call =>
      Effect.suspend(() => {
        calls.push(call);
        if (options.fail?.(call, calls.length))
          return Effect.fail(CodeGraphStoreTransientIoError.of('fixture contention'));
        const path = call.operation === 'query' ? INCIDENTAL : (call.query ?? WORKFLOW);
        const initial = queryResult({
          edges: [],
          nodes:
            options.missing && call.operation !== 'query'
              ? []
              : [sourceNode(`cgs_${Effect2.pipe('d', EffectString.repeat(32))}`, path, path, 'module')],
          operation: call.operation ?? 'query',
        });
        const result = {
          ...initial,
          snapshot: {
            ...initial.snapshot,
            commit: currentStatus.readySnapshot!.commit,
            id: currentStatus.readySnapshot!.id,
          },
        };
        if (options.foreignSnapshot && call.operation !== 'query')
          return Effect.succeed({...result, snapshot: {...result.snapshot, id: 'cgsn_foreign'}});
        return Effect.succeed(
          options.foreign && call.operation !== 'query'
            ? {...result, repository: {...result.repository, repositoryId: Effect2.pipe('f', EffectString.repeat(64))}}
            : result,
        );
      }),
    purge: () => Effect.die('No purge'),
    status: () =>
      Effect.sync(() => {
        statusReads += 1;
        currentStatus =
          options.advanceGeneration && statusReads === 2
            ? {
                ...STATUS,
                identity: {...STATUS.identity, headCommit: Effect2.pipe('2', EffectString.repeat(40))},
                readySnapshot: {
                  ...STATUS.readySnapshot!,
                  commit: Effect2.pipe('2', EffectString.repeat(40)),
                  id: `cgsn_${Effect2.pipe('2', EffectString.repeat(40))}`,
                },
              }
            : STATUS;
        return currentStatus;
      }),
    statusForIdentity: () => Effect.die('No status'),
    statusForPublishedIdentity: () => Effect.die('No status'),
  });
  return compileContextBriefWith(
    {
      ...(options.validateCitations
        ? {
            citationValidation: (
              _scope: unknown,
              memories: readonly ContextBriefMemoryCandidateV1[],
              fence: ContextBriefCitationValidationFenceV2 | undefined,
            ) =>
              Effect.sync(() => {
                validationFences.push(fence);
                const changed = fence?.kind === 'repository' && fence.snapshotId !== SNAPSHOT_ID;
                return EffectArray.map(memories, memory => ({
                  uri: memory.uri,
                  receipts: EffectArray.map(memory.codeCitations, citation => ({
                    candidateCount: 1,
                    citationId: citation.id,
                    coverage: 'current-complete' as const,
                    kind: 'file' as const,
                    observedAt: '2026-10-25T00:00:00.000Z',
                    observedPath: citation.path,
                    reason: changed ? ('source-changed' as const) : ('exact' as const),
                    status: changed ? ('changed' as const) : ('exact' as const),
                    strategy: 'file-path' as const,
                    validatorVersion: 1 as const,
                    repositoryId: REPOSITORY_ID,
                    snapshotId: fence?.kind === 'repository' ? fence.snapshotId : undefined,
                  })),
                }));
              }),
          }
        : {}),
      projection: (logical, budget, format) =>
        Effect.sync(() => {
          logicalResult = logical;
          return projectContextBrief(logical, budget, format);
        }),
      graphEvidence: (plan, budget) =>
        retrieveContextBriefGraphEvidence(
          CONFIG,
          plan,
          request =>
            Effect.sync(() => {
              sourceRequests.push(request);
              return {
                excerpts:
                  options.deleted && request.result.nodes[0]?.path !== INCIDENTAL
                    ? []
                    : EffectArray.map(request.result.nodes, node => ({
                        content:
                          request.result.snapshot.id === SNAPSHOT_ID
                            ? 'export const workflow = true;'
                            : 'export const workflow = 2;',
                        coveredGraphRefs: [node.id],
                        endLine: 1,
                        evidenceKind: 'graph-snapshot' as const,
                        freshness: 'fresh' as const,
                        id: `source-${node.path}`,
                        path: node.path,
                        repositoryKey: 'Effect-TS/effect',
                        snapshotIdentity: 'current-clean' as const,
                        startLine: 1,
                        truncated: false,
                      })),
                gaps: options.deleted ? ['graph-source-snapshot-not-current'] : [],
              };
            }),
          budget,
        ),
      memoryEvidence: () =>
        Effect.succeed({candidates, consideredCandidates: candidates.length, gaps: [], trust: TRUST}),
    },
    {
      task: TASK,
      scope: {kind: 'repository', callerCwd: '/workspace/effect'},
      budgetTokens: options.budgetTokens ?? 1500,
      mode: options.mode,
      codeRefs: options.codeRefs,
      detail: options.detail ?? 'source',
    },
  ).pipe(
    Effect.provideService(CodeGraphQueryService, query),
    provideFixtureServices,
    Effect.map(result => ({result, calls, sourceRequests, validationFences, logical: logicalResult!})),
  );
}

describe('task-aligned ordinary Context Brief anchors', () => {
  effectIt.effect('grounds the reported ordinary task in cited current workflow source', () =>
    Effect.gen(function* () {
      const relevant = {...candidate(), rank: 10};
      const incidental = {
        ...candidate(),
        rank: 0,
        topic: 'matched-continuation-study',
        excerpt: 'expectedSourceTask: verify installed native workflow foundation contracts',
        uri: 'threadnote://user/test/memories/durable/projects/threadnote/incidental.md',
      };
      const {result, calls, logical, sourceRequests} = yield* compile([incidental, relevant]);
      expect(result.structuredContent.graph.cards[0]?.symbol.path).toBe(WORKFLOW);
      expect(EffectArray.map(calls, call => call.operation)).toEqual(['query', 'impact', 'neighbors']);
      expect(sourceRequests).toHaveLength(2);
      expect(
        EffectArray.every(
          sourceRequests,
          request =>
            request.maximumContentBytes ===
            planContextBrief({
              task: TASK,
              detail: 'source',
              budgetTokens: 1500,
              scope: {kind: 'repository', callerCwd: '/workspace/effect'},
            }).graph.sourceMaximumBytes,
        ),
      ).toBe(true);
      expect(result.structuredContent.graph.sources?.[0]?.path).toBe(WORKFLOW);
      // Resolving current source does not validate the historical memory claim.
      expect(
        EffectOption.getOrUndefined(
          EffectArray.findFirst(logical.durableDecisions, memory => memory.uri === relevant.uri),
        )?.freshness,
      ).toBe('unknown');
      expect(EffectArray.every(calls, call => call.refresh === false && call.requestMaintenance === false)).toBe(true);
    }),
  );
  effectIt.effect('revalidates initial exact receipts before adopting a new current source generation', () =>
    Effect.gen(function* () {
      const base = candidate();
      const memory = {
        ...base,
        sourceCommit: COMMIT,
        codeCitations: EffectArray.map(base.codeCitations, citation => ({
          ...citation,
          sourceCommit: COMMIT,
          sourceSnapshotId: SNAPSHOT_ID,
        })),
      };
      const {result, logical, validationFences, sourceRequests, calls} = yield* compile([memory], {
        advanceGeneration: true,
        validateCitations: true,
      });
      const secondSnapshot = `cgsn_${Effect2.pipe('2', EffectString.repeat(40))}`;
      expect(validationFences).toEqual([
        {kind: 'repository', repositoryId: REPOSITORY_ID, snapshotId: SNAPSHOT_ID},
        {kind: 'repository', repositoryId: REPOSITORY_ID, snapshotId: secondSnapshot},
      ]);
      expect(EffectArray.map(sourceRequests, request => request.result.snapshot.id)).toEqual([
        SNAPSHOT_ID,
        secondSnapshot,
      ]);
      expect(logical.graph.citationValidationFence).toEqual(validationFences[1]);
      expect(logical.graph.resolvedSnapshots[0]).toMatchObject({
        snapshotId: secondSnapshot,
        commit: Effect2.pipe('2', EffectString.repeat(40)),
        freshness: 'fresh',
      });
      expect(result.structuredContent.graph.sources?.[0]).toMatchObject({
        path: WORKFLOW,
        content: 'export const workflow = 2;',
        freshness: 'fresh',
      });
      expect(
        EffectOption.getOrUndefined(
          EffectArray.findFirst(logical.durableDecisions, decision => decision.uri === memory.uri),
        ),
      ).toMatchObject({
        freshness: 'stale',
        preciseStatus: 'changed',
      });
      expect(
        EffectArray.some(
          logical.stalenessAndConflicts,
          issue => issue.kind === 'stale-memory' && issue.uris.includes(memory.uri),
        ),
      ).toBe(true);
      expect(EffectArray.map(calls, call => call.operation)).toEqual(['query', 'impact', 'neighbors']);

      const stable = yield* compile([memory], {validateCitations: true});
      expect(stable.validationFences).toHaveLength(1);
      expect(
        EffectOption.getOrUndefined(
          EffectArray.findFirst(stable.logical.durableDecisions, decision => decision.uri === memory.uri),
        ),
      ).toMatchObject({
        freshness: 'fresh',
        preciseStatus: 'exact',
      });
    }),
  );

  effectIt.effect('honors explicit paths in brief/explain, including unresolved refs without widening', () =>
    Effect.gen(function* () {
      for (const mode of ['brief', 'explain'] as const) {
        const exact = yield* compile([candidate()], {mode, codeRefs: [WORKFLOW]});
        expect(EffectArray.map(exact.calls, call => call.operation)).toEqual(['impact', 'neighbors']);
        expect(EffectArray.every(exact.calls, call => call.query !== TASK)).toBe(true);
        const missing = yield* compile([candidate()], {mode, codeRefs: ['missing.ts'], missing: true});
        expect(missing.calls).toHaveLength(1);
        expect(missing.result.structuredContent.graph.cards).toEqual([]);
      }
    }),
  );

  effectIt.effect('retains truthful lexical fallback for missing/deleted/foreign locators', () =>
    Effect.gen(function* () {
      for (const options of [{missing: true}, {deleted: true}, {foreign: true}, {foreignSnapshot: true}]) {
        const {result, calls} = yield* compile([candidate()], options);
        expect(result.structuredContent.graph.cards[0]?.symbol.path).toBe(INCIDENTAL);
        expect(result.structuredContent.graph.sources?.[0]?.path).toBe(INCIDENTAL);
        expect(calls.length).toBeLessThanOrEqual(3);
      }
    }),
  );

  effectIt.effect('does not follow unrelated, generic-only, foreign, missing or malformed candidates', () =>
    Effect.gen(function* () {
      const base = candidate();
      for (const item of [
        {...base, topic: 'matched-continuation-study'},
        {...base, topic: 'verify installed contracts source replacement baseline'},
        {
          ...base,
          codeCitations: EffectArray.map(base.codeCitations, citation => ({
            ...citation,
            repositoryId: Effect2.pipe('f', EffectString.repeat(64)),
          })),
        },
        {...base, codeCitations: []},
        ...EffectArray.map(
          ['../outside.ts', '/absolute.ts', 'src/./file.ts', 'src\\file.ts', ' c.ts', 'src//file.ts'],
          path => ({
            ...base,
            codeCitations: EffectArray.map(base.codeCitations, citation => ({...citation, path})),
          }),
        ),
      ]) {
        const {result, calls} = yield* compile([item]);
        expect(EffectArray.map(calls, call => call.operation)).toEqual(['query']);
        expect(result.structuredContent.graph.cards[0]?.symbol.path).toBe(INCIDENTAL);
      }
    }),
  );

  effectIt.effect('retains bounded evidence for brief/explain at 800 and 1500 tokens', () =>
    Effect.gen(function* () {
      for (const mode of ['brief', 'explain'] as const)
        for (const budgetTokens of [800, 1500]) {
          const {result} = yield* compile([candidate()], {mode, budgetTokens});
          expect(result.measurement.estimatedTokens).toBeLessThanOrEqual(budgetTokens);
          if (budgetTokens === 1500) expect(result.structuredContent.graph.cards[0]?.symbol.path).toBe(WORKFLOW);
          expect(JSON.stringify(result.structuredContent)).not.toContain(INCIDENTAL);
        }
    }),
  );

  effectIt.effect('shares only two retries across initial and follow-up reads', () =>
    Effect.gen(function* () {
      // First lexical attempt fails once; each exact phase fails its first attempt.
      const attempts = new Map<string, number>();
      const program = compile([candidate()], {
        fail: call => {
          const key = call.operation ?? 'query';
          const count = (attempts.get(key) ?? 0) + 1;
          attempts.set(key, count);
          return count === 1;
        },
      });
      const fiber = yield* program.pipe(Effect.forkChild);
      yield* TestClock.adjust(24);
      expect(attempts.get('query')).toBe(1);
      yield* TestClock.adjust(1);
      expect(attempts.get('query')).toBe(2);
      expect(attempts.get('impact')).toBe(1);
      yield* TestClock.adjust(25);
      const {calls, result} = yield* Fiber.join(fiber);
      expect(EffectArray.map(calls, call => call.operation)).toEqual([
        'query',
        'query',
        'impact',
        'impact',
        'neighbors',
      ]);
      // The exhausted relationship read preserves the exact resolved module.
      expect(result.structuredContent.graph.cards[0]?.symbol.path).toBe(WORKFLOW);
      expect(attempts.get('neighbors')).toBe(1);
    }),
  );

  effectIt.effect('reports a Git timeout during graph status as a retryable gap, not a missing repository', () =>
    Effect.gen(function* () {
      const statusFailure = (reason?: 'git-timeout') =>
        CodeGraphQueryService.of({
          attachSharedReadySnapshot: () => Effect.die('No attach'),
          inspect: () => Effect.die('No inspect after a failed status'),
          purge: () => Effect.die('No purge'),
          status: () =>
            Effect.fail(CodeGraphRepositoryError.make({message: 'fixture git failure', ...(reason ? {reason} : {})})),
          statusForIdentity: () => Effect.die('No status'),
          statusForPublishedIdentity: () => Effect.die('No status'),
        });
      const plan = planContextBrief({task: TASK, scope: {kind: 'repository', callerCwd: '/workspace/effect'}});
      const evidence = yield* retrieveContextBriefGraphEvidence(CONFIG, plan.graph).pipe(
        Effect.provideService(CodeGraphQueryService, statusFailure('git-timeout')),
        provideFixtureServices,
      );
      expect(evidence.gaps).toEqual(['graph-git-timeout']);
      expect(evidence.coverage).toMatchObject({complete: false, readyRepositories: 0, requestedRepositories: 1});
      // Any other repository error keeps its failure for the caller.
      const other = yield* retrieveContextBriefGraphEvidence(CONFIG, plan.graph).pipe(
        Effect.provideService(CodeGraphQueryService, statusFailure()),
        provideFixtureServices,
        Effect.flip,
      );
      expect(other).toMatchObject({_tag: 'CodeGraphRepositoryError'});
    }),
  );

  effectIt.effect('abstains when the shared primary budget is exhausted', () =>
    Effect.gen(function* () {
      const query = CodeGraphQueryService.of({
        attachSharedReadySnapshot: () => Effect.die('No attach'),
        inspect: () => Effect.die('Budget must prevent inspect'),
        purge: () => Effect.die('No purge'),
        status: () => Effect.succeed(STATUS),
        statusForIdentity: () => Effect.die('No status'),
        statusForPublishedIdentity: () => Effect.die('No status'),
      });
      const plan = planContextBrief({
        task: TASK,
        scope: {kind: 'repository', callerCwd: '/workspace/effect'},
        codeRefs: [WORKFLOW],
        mode: 'brief',
      });
      const evidence = yield* retrieveContextBriefGraphEvidence(CONFIG, plan.graph, undefined, {
        remaining: 0,
        primaryRemaining: 0,
      }).pipe(Effect.provideService(CodeGraphQueryService, query), provideFixtureServices);
      expect(evidence.cards).toEqual([]);
      expect(evidence.coverage.complete).toBe(false);
      expect(evidence.gaps).toContain('graph-read-budget-exhausted');
    }),
  );

  effectIt.effect('labels a skipped worktree check and gives only a large graph query time past the base', () =>
    Effect.gen(function* () {
      const read = (symbolCount: number) =>
        Effect.gen(function* () {
          const fileLimits: Array<number | undefined> = [];
          const query = CodeGraphQueryService.of({
            attachSharedReadySnapshot: () => Effect.die('No attach'),
            inspect: () =>
              Effect.sleep(7000).pipe(
                Effect.as({
                  ...queryResult({
                    edges: [],
                    nodes: [
                      sourceNode(`cgs_${Effect2.pipe('e', EffectString.repeat(32))}`, 'run', WORKFLOW, 'function'),
                    ],
                    operation: 'query',
                  }),
                  // Ready graph inspection without a worktree observation is deferred, never current.
                  freshness: 'deferred',
                }),
              ),
            purge: () => Effect.die('No purge'),
            status: (_home, _cwd, options) =>
              Effect.sync(() => {
                fileLimits.push(options?.worktreeObservationFileLimit);
                // The graph layer skipped the worktree observation of this large checkout.
                return {
                  ...STATUS,
                  freshness: 'deferred' as const,
                  readySnapshot: {...STATUS.readySnapshot!, fileCount: 200_000, symbolCount},
                };
              }),
            statusForIdentity: () => Effect.die('No status'),
            statusForPublishedIdentity: () => Effect.die('No status'),
          });
          const plan = planContextBrief({task: TASK, scope: {kind: 'repository', callerCwd: '/workspace/effect'}});
          const budget = {
            remaining: 2,
            primaryRemaining: 17,
            baseDeadline: yield* makeReadDeadline(5000),
            deadline: yield* makeReadDeadline(12_900),
          };
          const fiber = yield* retrieveContextBriefGraphEvidence(CONFIG, plan.graph, undefined, budget).pipe(
            Effect.provideService(CodeGraphQueryService, query),
            provideFixtureServices,
            Effect.result,
            Effect.forkScoped,
          );
          yield* TestClock.adjust(7000);
          return {fileLimits, result: yield* Fiber.join(fiber)};
        });
      const large = yield* read(2_000_000);
      expect(large.fileLimits).toEqual([CONTEXT_BRIEF_WORKTREE_OBSERVATION_FILE_LIMIT]);
      const evidence = large.result._tag === 'Success' ? large.result.success : undefined;
      expect(evidence?.cards.length).toBeGreaterThan(0);
      expect(evidence?.gaps).toContain('graph-worktree-unverified');
      expect(evidence?.resolvedSnapshots[0]?.freshness).not.toBe('fresh');
      const small = yield* read(90_000);
      expect(small.result._tag === 'Failure' && Schema.is(ReadDeadlineExceeded)(small.result.failure)).toBe(true);
    }),
  );

  effectIt.effect('keeps the base deadline for a large graph when a scoped-ready preview was sent', () =>
    Effect.gen(function* () {
      const ready = attachCodeGraphStatusObservation(
        {
          ...STATUS,
          freshness: 'stale',
          stale: true,
          readySnapshot: {...STATUS.readySnapshot!, symbolCount: 2_000_000},
        },
        {
          identity: STATUS.identity,
          projectScopeObserved: true,
          unverifiedScope: {
            scope: {
              closureDigest: 'closure',
              definitionDigest: 'definition',
              membershipDigest: 'members',
              scopeKey: 'scope',
            },
          },
        },
      );
      const node = sourceNode(`cgs_${Effect2.pipe('f', EffectString.repeat(32))}`, 'run', WORKFLOW, 'function');
      const query = CodeGraphQueryService.of({
        attachSharedReadySnapshot: () => Effect.die('No attach'),
        // The preview answers at once from the unverified scope; the full read needs 7 s.
        inspect: call =>
          call.statusObservation?.unverifiedScope !== undefined
            ? Effect.succeed({...queryResult({edges: [], nodes: [node], operation: 'query'}), freshness: 'stale'})
            : Effect.sleep(7000).pipe(Effect.as(queryResult({edges: [], nodes: [node], operation: 'query'}))),
        purge: () => Effect.die('No purge'),
        status: (_home, _cwd, options) =>
          (options?.onScopedReadyStatus?.(ready) ?? Effect.void).pipe(
            Effect.as({...STATUS, readySnapshot: {...STATUS.readySnapshot!, symbolCount: 2_000_000}}),
          ),
        statusForIdentity: () => Effect.die('No status'),
        statusForPublishedIdentity: () => Effect.die('No status'),
      });
      const previews: unknown[] = [];
      const budget = {
        remaining: 2,
        primaryRemaining: 17,
        baseDeadline: yield* makeReadDeadline(5000),
        deadline: yield* makeReadDeadline(12_900),
        onScopedReadyEvidence: (evidence: unknown) => Effect.sync(() => previews.push(evidence)),
      };
      const plan = planContextBrief({task: TASK, scope: {kind: 'repository', callerCwd: '/workspace/effect'}});
      const fiber = yield* retrieveContextBriefGraphEvidence(CONFIG, plan.graph, undefined, budget).pipe(
        Effect.provideService(CodeGraphQueryService, query),
        provideFixtureServices,
        Effect.result,
        Effect.forkScoped,
      );
      yield* TestClock.adjust(7000);
      const result = yield* Fiber.join(fiber);
      expect(previews).toHaveLength(1);
      // The parent answers with the preview at the base deadline instead of waiting for the scaled one.
      expect(result._tag === 'Failure' && Schema.is(ReadDeadlineExceeded)(result.failure)).toBe(true);
    }),
  );

  it('breaks positive candidate ties deterministically and selects only one memory', () => {
    const graph = fromRepositoryQuery(queryResult({edges: [], nodes: [], operation: 'query'}));
    const a = {
      ...candidate(),
      uri: 'threadnote://a',
      codeCitations: EffectArray.map(candidate().codeCitations, citation => ({...citation, path: 'src/a.ts'})),
    };
    const b = {
      ...candidate(),
      uri: 'threadnote://b',
      codeCitations: EffectArray.map(candidate().codeCitations, citation => ({...citation, path: 'src/b.ts'})),
    };
    for (const candidates of [
      [a, b],
      [b, a],
    ]) {
      expect(
        contextBriefTaskGraphAnchors(TASK, {candidates, consideredCandidates: 2, gaps: [], trust: TRUST}, graph, 8),
      ).toEqual(['src/a.ts']);
    }
  });

  effectIt.effect('limits initial plus eight paths and one-hops to 17 primary reads', () =>
    Effect.gen(function* () {
      const base = candidate();
      const many = {
        ...base,
        codeCitations: Array.from({length: 12}, (_, index) => ({
          ...base.codeCitations[0],
          id: `c-${index}`,
          path: `src/workflow-${index}.ts`,
        })),
      };
      const {calls} = yield* compile([many], {detail: 'compact'});
      expect(calls).toHaveLength(17);
      expect(EffectArray.filter(calls, call => call.operation === 'impact')).toHaveLength(8);
      expect(EffectArray.filter(calls, call => call.operation === 'neighbors')).toHaveLength(8);
    }),
  );

  effectIt.effect('attempts one exact preview without retries or consuming the strict counters', () =>
    Effect.gen(function* () {
      const calls: CodeGraphInspectOptions[] = [];
      const ready = attachCodeGraphStatusObservation(
        {...STATUS, freshness: 'stale', stale: true},
        {
          identity: STATUS.identity,
          projectScopeObserved: true,
          unverifiedScope: {
            scope: {
              closureDigest: 'closure',
              definitionDigest: 'definition',
              membershipDigest: 'members',
              scopeKey: 'scope',
            },
          },
        },
      );
      const query = Layer.mock(CodeGraphQueryService, {
        status: (_home, _cwd, options) =>
          (options?.onScopedReadyStatus?.(ready) ?? Effect.void).pipe(Effect.as(STATUS)),
        inspect: call =>
          Effect.suspend(() => {
            calls.push(call);
            if (call.statusObservation?.unverifiedScope !== undefined)
              return Effect.fail(CodeGraphStoreTransientIoError.of('preview contention'));
            const path = call.query ?? WORKFLOW;
            return Effect.succeed(
              queryResult({
                edges: [],
                nodes: [sourceNode(`cgs_${Effect2.pipe('d', EffectString.repeat(32))}`, path, path, 'module')],
                operation: call.operation ?? 'query',
              }),
            );
          }),
      });
      const plan = planContextBrief({
        task: TASK,
        scope: {kind: 'repository', callerCwd: '/workspace/effect'},
        codeRefs: [WORKFLOW, INCIDENTAL],
        mode: 'locate',
      });
      const budget = {
        remaining: 2,
        primaryRemaining: 17,
        onScopedReadyEvidence: () => Effect.die('No preview evidence on contention'),
      };
      const services = yield* Layer.build(query);
      yield* retrieveContextBriefGraphEvidence(CONFIG, plan.graph, undefined, budget).pipe(
        Effect.provide(services),
        provideFixtureServices,
      );
      expect(EffectArray.map(calls, call => call.query)).toEqual([WORKFLOW, WORKFLOW, INCIDENTAL]);
      expect(calls[0]).toMatchObject({
        depth: 0,
        operation: 'impact',
        seedQueries: [WORKFLOW],
        seedQueryCount: 1,
        statusObservation: {unverifiedScope: {scope: {scopeKey: 'scope'}}},
      });
      expect(budget).toMatchObject({remaining: 2, primaryRemaining: 15});
    }),
  );

  it('candidate order, duplicate paths and unrelated evidence do not change locators', () =>
    fc.assert(
      fc.property(fc.array(fc.integer({min: 0, max: 20}), {maxLength: 12}), values => {
        const base = candidate();
        const graph = fromRepositoryQuery(queryResult({edges: [], nodes: [], operation: 'query'}));
        const selected = {
          ...base,
          codeCitations: [...base.codeCitations, ...EffectArray.map(values, () => base.codeCitations[0])],
        };
        const noise = EffectArray.map(values, (value, index) => ({
          ...base,
          uri: `${base.uri}/${index}`,
          rank: value,
          topic: index % 2 === 0 ? base.topic : 'unrelated remote telemetry',
          codeCitations: EffectArray.map(base.codeCitations, citation => ({
            ...citation,
            repositoryId: index % 2 === 0 ? Effect2.pipe('e', EffectString.repeat(64)) : REPOSITORY_ID,
          })),
        }));
        const memory = (candidates: readonly ContextBriefMemoryCandidateV1[]) => ({
          candidates,
          consideredCandidates: candidates.length,
          gaps: [],
          trust: TRUST,
        });
        expect(contextBriefTaskGraphAnchors(TASK, memory([selected, ...noise]), graph, 8)).toEqual([WORKFLOW]);
        expect(contextBriefTaskGraphAnchors(TASK, memory([...noise.slice().reverse(), selected]), graph, 8)).toEqual([
          WORKFLOW,
        ]);
      }),
      {numRuns: 30},
    ));
});

function queryResult(input: {
  readonly edges: readonly CodeGraphEdge[];
  readonly nodes: readonly CodeGraphQueryNode[];
  readonly operation: CodeGraphQueryResult['operation'];
}): CodeGraphQueryResult {
  return {
    edges: input.edges,
    freshness: 'current',
    nodes: input.nodes,
    operation: input.operation,
    repository: {displayName: 'Effect-TS/effect', repositoryId: REPOSITORY_ID},
    snapshot: {commit: COMMIT, dirty: false, id: SNAPSHOT_ID, worktreeId: 'effect-worktree'},
    trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
    version: 1,
    warnings: [],
  };
}

function sourceNode(id: string, name: string, path: string, kind: string, language = 'typescript'): CodeGraphQueryNode {
  return {
    contentHash: Effect2.pipe('0', EffectString.repeat(64)),
    exported: true,
    id,
    kind,
    language,
    name,
    path,
    qualifiedName: name,
    score: 1,
    span: {column: 1, endColumn: 2, endLine: 1, line: 1},
  };
}

const STATUS: CodeGraphStatus = {
  databasePath: '/threadnote/graph.sqlite',
  freshness: 'current',
  identity: {
    caseMode: 'sensitive',
    checkoutId: 'effect-checkout',
    displayName: 'Effect-TS/effect',
    gitCommonDirectory: '/workspace/effect/.git',
    headCommit: COMMIT,
    objectFormat: 'sha1',
    repoRoot: '/workspace/effect',
    repositoryId: REPOSITORY_ID,
    worktreeId: 'effect-worktree',
  },
  languagePacks: [],
  readySnapshot: {
    commit: COMMIT,
    dirty: false,
    edgeCount: 4,
    extractorSet: 'test-extractor',
    fileCount: 4,
    id: SNAPSHOT_ID,
    repositoryId: REPOSITORY_ID,
    state: 'ready',
    symbolCount: 4,
    worktreeId: 'effect-worktree',
  },
  stale: false,
};

const CONFIG: RuntimeConfig = {
  account: 'local',
  agentContextHome: '/threadnote',
  agentId: 'test-agent',
  manifestPath: '/threadnote/manifest.yaml',
  user: 'tester',
};
