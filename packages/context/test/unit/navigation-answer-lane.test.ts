import {describe, expect, it} from '@effect/vitest';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Fiber, Record as EffectRecord, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import type {RepositoryIdentity} from '@threadnote/graph/types';
import {createMemoryCodeCitation} from '@threadnote/memory/code/citation';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {CodeGraphStore} from '@threadnote/graph/store';
import type {CodeGraphStatus} from '@threadnote/graph/types';
import {makeReadDeadline, ReadDeadlineExceeded, readDeadlineRemaining} from '@threadnote/platform/read_deadline';
import {assembleNavigationAnswer} from '../../src/navigation/assemble.js';
import {
  decodeNavigationContinuation,
  encodeNavigationContinuation,
  navigationRelativePath,
} from '../../src/navigation/continuation.js';
import {compileContextBriefNavigationWith, type NavigationLaneDependencies} from '../../src/navigation/lane.js';
import type {NavigationInput, NavigationScope} from '../../src/navigation/model.js';
import {
  admitNavigationRead,
  readNavigationEvidence,
  type NavigationReadEvidenceV1,
  type NavigationReadRequestV1,
} from '../../src/navigation/read.js';
import {parseContextBriefNavigationRequestV1} from '../../src/navigation/request.js';
import type {NavigationSemanticRequestV1} from '../../src/navigation/semantic.js';
import {citationPlatformLayer} from '../helpers/citation-platform.js';
import {parseContextBriefRequestV1, type ContextBriefMemoryCandidateV1} from '../../src/types.js';

const ENTRY = 'cgs_00000000000000000000000000000001';
const WRITE = 'cgs_00000000000000000000000000000002';
/** Canonical memory citations need a SHA-256 repository id. */
const REPOSITORY = EffectString.repeat(64)('c');
const scope: NavigationScope = {
  repository: REPOSITORY,
  worktree: 'worktree-id',
  project: 'repository',
  view: {kind: 'disk', id: 'saved', owner: 'graph', epoch: 0},
};
const identity: RepositoryIdentity = {
  caseMode: 'sensitive',
  checkoutId: 'checkout-id',
  displayName: 'fixture',
  gitCommonDirectory: '/fixture/.git',
  headCommit: EffectString.repeat(40)('a'),
  objectFormat: 'sha1',
  repoRoot: '/fixture',
  repositoryId: REPOSITORY,
  worktreeId: 'worktree-id',
};
const observation = {
  repository: {repositoryId: REPOSITORY, displayName: 'fixture'},
  snapshot: {id: 'snapshot-id', commit: EffectString.repeat(40)('a'), worktreeId: 'worktree-id', dirty: false},
  freshness: 'current' as const,
};
const span = (line: number) => ({line, column: 1, endLine: line, endColumn: 20});

function input(target = 'path'): NavigationInput {
  const source = {...scope, id: 'store-source', path: 'src/store.ts', contentHash: 'store-hash'};
  return {
    scope,
    target: {kind: 'task'},
    sources: [{...source, freshness: 'verified-current', snapshot: 'snapshot-id'}],
    candidates: [
      {
        id: ENTRY,
        sourceId: 'store-source',
        startLine: 3,
        endLine: 3,
        roles: ['entrypoint'],
        reason: 'Entrypoint.',
        relevance: 1,
        basis: ['structural'],
        support: 'evidenced',
      },
      {
        id: WRITE,
        sourceId: 'store-source',
        startLine: 9,
        endLine: 9,
        roles: ['implementation', 'effects'],
        reason: 'Possible write.',
        relevance: 0.9,
        basis: ['structural', 'inspected-source'],
        support: 'evidenced',
        possibleEffect: {kind: 'durable-write', target, condition: 'then branch of (persist)'},
      },
    ],
    links: [
      {from: ENTRY, to: WRITE, relation: 'calls', basis: 'structural', compatibility: 'verified', reason: 'Call.'},
    ],
    coverage: {status: 'complete', description: 'Fixture.'},
  };
}

function evidence(target = 'path'): NavigationReadEvidenceV1 {
  return {
    status: 'ok',
    identity,
    observation,
    repositoryIdentityKind: 'local',
    input: input(target),
    proofLocators: [],
    proofContext: {symbols: [], edges: []},
    anchors: [
      {candidateId: ENTRY, path: 'src/store.ts', contentHash: 'store-hash', name: 'save', span: span(3)},
      {candidateId: WRITE, path: 'src/store.ts', contentHash: 'store-hash', name: 'write', span: span(9)},
    ],
  };
}
const request = (extra: Record<string, unknown> = {}) => ({
  mode: 'navigate',
  task: 'Where does save write the store file?',
  scope: {kind: 'repository', callerCwd: '/fixture'},
  budgetTokens: 1250,
  responseFormat: 'dual',
  ...extra,
});
const deps = (overrides: Partial<NavigationLaneDependencies> = {}): NavigationLaneDependencies => ({
  navigationEvidence: () => Effect.succeed(evidence()),
  ...overrides,
});

describe('navigate request', () => {
  it('accepts a continuation only with mode navigate and keeps the other modes strict', () => {
    expect(
      parseContextBriefNavigationRequestV1(request({continuation: {token: 'abc', focus: 'effects'}})),
    ).toMatchObject({mode: 'navigate', continuation: {token: 'abc', focus: 'effects'}, responseFormat: 'dual'});
    expect(() =>
      parseContextBriefRequestV1({...request({continuation: {token: 'abc', focus: 'effects'}}), mode: 'brief'}),
    ).toThrow(/continuation/u);
    for (const extra of [
      {detail: 'source'},
      {continuation: {token: 'abc', focus: 'effects'}, surface: 'x'},
      {surface: 'codex'},
      {continuation: {token: 'abc', focus: 'routes'}},
      {continuation: {token: 'abc', focus: 'effects', extra: 1}},
      {continuation: {token: EffectString.repeat(1025)('a'), focus: 'effects'}},
    ])
      expect(() => parseContextBriefNavigationRequestV1(request(extra))).toThrow(/Invalid Context Brief request/u);
  });
});

describe('navigation continuation token', () => {
  it('round-trips the write boundary and refuses every malformed or escaping token', () => {
    const answer = assembleNavigationAnswer(input());
    const token = encodeNavigationContinuation(answer)!;
    expect(token.length).toBeLessThanOrEqual(1024);
    expect(decodeNavigationContinuation(token)).toEqual({
      summary: expect.objectContaining({status: 'supported'}),
      locators: [{nodeId: WRITE, path: 'src/store.ts'}],
    });
    const wire = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    const [, scopeDigest, status, digest] = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    for (const bad of [
      'not base64!',
      wire([1, scopeDigest, status, digest, [[WRITE, 'src/store.ts']], 'extra']),
      wire([2, scopeDigest, status, digest, []]),
      wire([1, scopeDigest, status, digest, []]),
      wire([1, scopeDigest, status, digest, [[WRITE, '../outside.ts']]]),
      wire([1, scopeDigest, status, digest, [[WRITE, '/etc/passwd']]]),
      wire([1, scopeDigest, status, digest, [[WRITE, 'src\\store.ts']]]),
      wire([1, scopeDigest, status, digest, [['not-a-node', 'src/store.ts']]]),
      wire([
        1,
        scopeDigest,
        status,
        digest,
        [
          [WRITE, 'src/store.ts'],
          [WRITE, 'src/store.ts'],
        ],
      ]),
      EffectString.repeat(1025)('A'),
    ])
      expect(decodeNavigationContinuation(bad)).toBeUndefined();
    expect(navigationRelativePath('src/./store.ts')).toBe(false);
    expect(navigationRelativePath('src/store.ts')).toBe(true);
  });
});

describe('navigation read admission', () => {
  it('refuses a worker reply whose identity, paths or anchors do not agree', () => {
    expect(admitNavigationRead(evidence())).toEqual(evidence());
    const base = evidence();
    for (const bad of [
      {...base, observation: {...base.observation, repository: {repositoryId: 'other', displayName: 'x'}}},
      {...base, input: {...base.input, scope: {...base.input.scope, worktree: 'other'}}},
      {...base, anchors: [{...base.anchors[0], contentHash: 'other-hash'}]},
      {...base, anchors: [{...base.anchors[0], candidateId: 'cgs_ffffffffffffffffffffffffffffffff'}]},
      {
        ...base,
        input: {...base.input, sources: [{...base.input.sources[0], path: '../escape.ts'}]},
      },
    ] satisfies NavigationReadEvidenceV1[])
      expect(() => admitNavigationRead(bad)).toThrow();
  });
});

describe('navigate lane', () => {
  effectIt.effect('returns a structural answer, enriches it once and offers a bounded continuation', () =>
    Effect.gen(function* () {
      const calls: NavigationSemanticRequestV1[] = [];
      let remaining = 0;
      const projected = yield* compileContextBriefNavigationWith(
        deps({
          navigationSemantic: semantic =>
            Effect.gen(function* () {
              calls.push(semantic);
              remaining = yield* readDeadlineRemaining(semantic.deadline);
              return {...semantic.input, gaps: ['semantic-provider-unqualified']};
            }),
        }),
        request(),
      );
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({callerCwd: '/fixture', identity, observation, scope});
      expect(EffectArray.map(calls[0]?.anchors ?? [], anchor => anchor.candidateId)).toEqual([ENTRY, WRITE]);
      expect(remaining).toBeLessThanOrEqual(1500);
      const {structuredContent} = projected;
      expect(structuredContent).toMatchObject({
        type: 'context-brief-navigation',
        version: 1,
        gaps: ['navigation-memory-not-read'],
      });
      expect(structuredContent.navigation?.gaps).toContain('semantic-provider-unqualified');
      expect(structuredContent.continuation).toBe(encodeNavigationContinuation(assembleNavigationAnswer(input())));
      expect(projected.measurement.totalBytes).toBeLessThanOrEqual(projected.maximumBytes);
    }),
  );

  effectIt.effect('skips semantic work below the 500 ms floor and keeps the structural answer', () =>
    Effect.gen(function* () {
      let called = false;
      const projected = yield* compileContextBriefNavigationWith(
        deps({
          navigationEvidence: () => TestClock.adjust('4600 millis').pipe(Effect.as(evidence())),
          navigationSemantic: semantic =>
            Effect.sync(() => {
              called = true;
              return semantic.input;
            }),
        }),
        request(),
      );
      expect(called).toBe(false);
      expect(projected.structuredContent.navigation?.gaps).toContain('semantic-enrichment-budget-exhausted');
      expect(projected.structuredContent.navigation?.roles.length).toBeGreaterThan(0);
    }),
  );

  effectIt.effect('reports why semantic cannot run before the floor check and starts no semantic work', () =>
    Effect.gen(function* () {
      for (const [semanticReadiness, gap] of [
        ['unconfigured', 'semantic-unavailable'],
        ['not-running', 'semantic-provider-not-running'],
      ] as const) {
        let called = false;
        const projected = yield* compileContextBriefNavigationWith(
          deps({
            // A slow read below the floor of the 5 s base deadline still reports the readiness reason, not the semantic budget.
            navigationEvidence: () =>
              TestClock.adjust('4600 millis').pipe(Effect.as({...evidence(), semanticReadiness})),
            navigationSemantic: semantic => Effect.sync(() => ((called = true), semantic.input)),
          }),
          request(),
        );
        expect(called).toBe(false);
        expect(projected.structuredContent.navigation?.gaps).toContain(gap);
        expect(projected.structuredContent.navigation?.gaps).not.toContain('semantic-enrichment-budget-exhausted');
      }
      const short = yield* compileContextBriefNavigationWith(
        deps({
          navigationEvidence: () =>
            TestClock.adjust('4600 millis').pipe(Effect.as({...evidence(), semanticReadiness: 'ready' as const})),
          navigationSemantic: semantic => Effect.succeed(semantic.input),
        }),
        request(),
      );
      expect(short.structuredContent.navigation?.gaps).toContain('semantic-enrichment-budget-exhausted');
    }),
  );

  effectIt.effect('stops a slow semantic step at the sub-deadline by interruption', () =>
    Effect.gen(function* () {
      const fiber = yield* compileContextBriefNavigationWith(
        deps({navigationSemantic: () => Effect.never}),
        request(),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust('1600 millis');
      const projected = yield* Fiber.join(fiber);
      expect(projected.structuredContent.navigation?.gaps).toContain('semantic-enrichment-budget-exhausted');
    }),
  );

  effectIt.effect('drops a semantic result that changes the requested scope', () =>
    Effect.gen(function* () {
      const projected = yield* compileContextBriefNavigationWith(
        deps({
          navigationSemantic: semantic =>
            Effect.succeed({...semantic.input, scope: {...semantic.input.scope, worktree: 'other'}}),
        }),
        request(),
      );
      expect(projected.structuredContent.navigation?.gaps).toContain('semantic-scope-changed');
    }),
  );

  effectIt.effect('answers a write-boundary follow-up from the token alone and invalidates a bad token', () =>
    Effect.gen(function* () {
      const token = encodeNavigationContinuation(assembleNavigationAnswer(input()))!;
      const seen: unknown[] = [];
      const followUp = (target: string) =>
        deps({
          navigationEvidence: read =>
            Effect.sync(() => {
              seen.push(read.followUp);
              return evidence(target);
            }),
        });
      const continuation = {token, focus: 'effects'};
      const unchanged = yield* compileContextBriefNavigationWith(followUp('path'), request({continuation}));
      expect(unchanged.structuredContent).toMatchObject({
        outcome: 'follow-up',
        followUp: {status: 'unchanged', effects: []},
      });
      expect(seen).toEqual([[{nodeId: WRITE, path: 'src/store.ts'}]]);
      const changed = yield* compileContextBriefNavigationWith(followUp('backup-path'), request({continuation}));
      expect(changed.structuredContent.followUp).toMatchObject({status: 'changed'});
      expect(changed.structuredContent.followUp?.effects[0]?.[5]).toEqual([
        'durable-write',
        'backup-path',
        'then branch of (persist)',
      ]);
      let read = false;
      const invalid = yield* compileContextBriefNavigationWith(
        deps({navigationEvidence: () => Effect.sync(() => ((read = true), evidence()))}),
        request({continuation: {token: 'AAAA', focus: 'effects'}}),
      );
      expect(read).toBe(false);
      expect(invalid.structuredContent.followUp).toMatchObject({
        status: 'invalidated',
        reason: 'navigation-continuation-invalid',
      });
    }),
  );

  effectIt.effect('reports an unavailable read and an unsupported workset without an answer', () =>
    Effect.gen(function* () {
      const missing = yield* compileContextBriefNavigationWith(
        deps({
          navigationEvidence: () =>
            Effect.succeed({status: 'unavailable', gaps: ['navigation-graph-ready-snapshot-missing']} as const),
        }),
        request(),
      );
      expect(missing.structuredContent).toMatchObject({
        outcome: 'unavailable',
        gaps: ['navigation-graph-ready-snapshot-missing'],
      });
      expect(missing.structuredContent.navigation).toBeUndefined();
      const workset = yield* compileContextBriefNavigationWith(
        deps(),
        request({scope: {kind: 'workset', name: 'team'}}),
      );
      expect(workset.structuredContent.gaps).toEqual(['navigation-workset-unsupported']);
    }),
  );

  effectIt.effect('names one next step on every unavailable answer, in structured output and text', () =>
    Effect.gen(function* () {
      const unavailable = (gap: string) =>
        compileContextBriefNavigationWith(
          deps({navigationEvidence: () => Effect.succeed({status: 'unavailable', gaps: [gap]} as const)}),
          request(),
        );
      const missing = yield* unavailable('navigation-graph-ready-snapshot-missing');
      expect(missing.structuredContent.nextStep?.action).toBe('graph-status');
      expect(missing.text).toContain(`next: ${missing.structuredContent.nextStep?.instruction}`);
      const tooSmall = yield* unavailable('navigation-budget-too-small');
      expect(tooSmall.structuredContent.nextStep?.action).toBe('raise-budget');
      const fiber = yield* compileContextBriefNavigationWith(
        deps({navigationEvidence: () => Effect.never}),
        request(),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust('15 seconds');
      const exhausted = yield* Fiber.join(fiber);
      expect(exhausted.structuredContent).toMatchObject({
        outcome: 'unavailable',
        gaps: ['navigation-read-deadline-exhausted'],
        nextStep: {action: 'locate'},
      });
      expect(exhausted.text).toContain('next: ');
      // An answer carries no next step.
      const answered = yield* compileContextBriefNavigationWith(deps(), request());
      expect(answered.structuredContent.nextStep).toBeUndefined();
      expect(answered.text).not.toContain('next: ');
    }),
  );

  effectIt.effect('explains each cut step of a partial answer once per known gap family', () =>
    Effect.gen(function* () {
      const partial = (gaps: readonly string[], memoryGaps?: readonly string[]): NavigationReadEvidenceV1 => {
        const base = evidence();
        return {
          ...base,
          input: {...base.input, gaps},
          ...(memoryGaps === undefined ? {} : {memory: {status: 'unavailable', gaps: memoryGaps}}),
        };
      };
      const known = partial(
        [
          'navigation-graph-stale',
          'navigation-facts-unavailable',
          'task-edge-cap-reached',
          'task-critical-expansion-omitted',
          'semantic-enrichment-budget-exhausted',
          'fixture-unknown-gap',
        ],
        ['navigation-memory-budget-exhausted'],
      );
      const explained = yield* compileContextBriefNavigationWith(
        deps({navigationEvidence: () => Effect.succeed(known)}),
        request({responseFormat: 'agent'}),
      );
      const {cuts, nextStep} = explained.structuredContent;
      expect(explained.structuredContent.outcome).toBe('partial');
      expect(nextStep).toBeUndefined();
      expect(EffectArray.map(cuts ?? [], cut => [cut.family, cut.gaps, cut.nextStep?.action])).toEqual([
        ['graph-stale', ['navigation-graph-stale'], 'graph-index'],
        ['graph-expansion', ['task-critical-expansion-omitted', 'task-edge-cap-reached'], 'inspect-node'],
        ['source-facts', ['navigation-facts-unavailable'], undefined],
        ['semantic-budget', ['semantic-enrichment-budget-exhausted'], undefined],
        ['memory-budget', ['navigation-memory-budget-exhausted'], 'recall-context'],
      ]);
      for (const cut of cuts ?? []) expect(cut.reason.length).toBeGreaterThan(0);
      const cutLines = EffectArray.filter(EffectString.split('\n')(explained.text), EffectString.startsWith('cut: '));
      expect(cutLines).toHaveLength(5);
      expect(EffectArray.some(cutLines, EffectString.includes('fixture-unknown-gap'))).toBe(false);
      // The gaps line already lists the codes; a cut line names its family only.
      const codes = EffectArray.flatMap(cuts ?? [], cut => cut.gaps);
      expect(
        EffectArray.some(cutLines, line => EffectArray.some(codes, code => EffectString.includes(code)(line))),
      ).toBe(false);
      // An unknown gap alone keeps the answer partial but adds no explanation.
      const unknown = yield* compileContextBriefNavigationWith(
        deps({navigationEvidence: () => Effect.succeed(partial(['fixture-unknown-gap']))}),
        request(),
      );
      expect(unknown.structuredContent.outcome).toBe('partial');
      expect(unknown.structuredContent.cuts).toBeUndefined();
      expect(unknown.text).not.toContain('cut: ');
      // An unavailable answer keeps its one next step and gets no cut list, even with a known gap.
      const unavailable = yield* compileContextBriefNavigationWith(
        deps({
          navigationEvidence: () =>
            Effect.succeed({
              status: 'unavailable',
              gaps: ['navigation-graph-stale', 'navigation-read-deadline-exhausted'],
            } as const),
        }),
        request(),
      );
      expect(unavailable.structuredContent).toMatchObject({outcome: 'unavailable', nextStep: {action: 'locate'}});
      expect(unavailable.structuredContent.cuts).toBeUndefined();
      // The explanation stays inside every budget, envelope included.
      for (const budgetTokens of [800, 1000, 1250])
        for (const responseFormat of ['agent', 'dual'] as const) {
          const projected = yield* compileContextBriefNavigationWith(
            deps({navigationEvidence: () => Effect.succeed(known)}),
            request({budgetTokens, responseFormat}),
          );
          expect(projected.measurement.totalBytes).toBeLessThanOrEqual(projected.maximumBytes);
          expect(projected.structuredContent.navigation).toBeDefined();
        }
    }),
  );

  effectIt.effect('projects an answer that cannot end partial exactly as with an unknown gap of the same length', () =>
    Effect.gen(function* () {
      // Equal-length codes keep every byte count equal, so any cut reserve would show as a difference.
      const known = {answer: 'navigation-graph-stale', memory: 'navigation-memory-budget-exhausted'};
      const unknown = {answer: 'navigation-graph-unkn1', memory: 'navigation-memory-fixture-unknown1'};
      const read = (codes: typeof known, answerGaps: readonly string[]): NavigationReadEvidenceV1 => {
        const base = evidence();
        return {
          ...base,
          input: {...base.input, gaps: answerGaps},
          memory: {status: 'unavailable', gaps: [codes.memory]},
        };
      };
      const rename = (text: string) =>
        EffectString.replaceAll(
          unknown.memory,
          known.memory,
        )(EffectString.replaceAll(unknown.answer, known.answer)(text));
      // Filler gaps take most of the budget, so at some budgets the answer no longer fits whole and a reserve would
      // cost rows there.
      const filler = EffectArray.makeBy(20, index => `zz-filler-gap-${EffectString.padStart(3, '0')(String(index))}`);
      let budgetBound = 0;
      for (let budgetTokens = 800; budgetTokens <= 1250; budgetTokens += 25)
        for (const responseFormat of ['agent', 'dual'] as const) {
          const run = (evidence: NavigationReadEvidenceV1) =>
            compileContextBriefNavigationWith(
              deps({navigationEvidence: () => Effect.succeed(evidence)}),
              request({budgetTokens, responseFormat}),
            );
          const withKnown = yield* run(read(known, ['source-view-conflict', ...filler, known.answer]));
          const withUnknown = yield* run(read(unknown, ['source-view-conflict', ...filler, unknown.answer]));
          const navigation = withUnknown.structuredContent.navigation;
          if (
            navigation === undefined ||
            EffectArray.some(EffectRecord.values(navigation.omissions), count => count > 0)
          )
            budgetBound += 1;
          else expect(withKnown.structuredContent.outcome).toBe('conflict');
          expect(withKnown.structuredContent.cuts).toBeUndefined();
          expect(withKnown.text).toBe(rename(withUnknown.text));
          expect(JSON.stringify(withKnown.structuredContent)).toBe(
            rename(JSON.stringify(withUnknown.structuredContent)),
          );
          // An ok answer that the projection makes partial is explained, still inside the budget.
          const omitted = yield* run(read(known, []));
          expect(omitted.structuredContent.outcome).toBe('partial');
          expect(EffectArray.map(omitted.structuredContent.cuts ?? [], cut => cut.family)).toEqual(['memory-budget']);
          expect(omitted.measurement.totalBytes).toBeLessThanOrEqual(omitted.maximumBytes);
        }
      expect(budgetBound).toBeGreaterThan(0);
    }),
  );

  effectIt.effect('drops the cut reasons before the answer when the budget is tight', () =>
    Effect.gen(function* () {
      const base = evidence();
      const partial: NavigationReadEvidenceV1 = {
        ...base,
        input: {...base.input, gaps: ['navigation-graph-stale', 'task-edge-cap-reached', 'semantic-unavailable']},
      };
      let unexplained = 0;
      let explained = 0;
      let continued = 0;
      for (let budgetTokens = 800; budgetTokens <= 1500; budgetTokens += 25) {
        const projected = yield* compileContextBriefNavigationWith(
          deps({navigationEvidence: () => Effect.succeed(partial)}),
          request({budgetTokens}),
        );
        expect(projected.measurement.totalBytes).toBeLessThanOrEqual(projected.maximumBytes);
        const {navigation, cuts, continuation} = projected.structuredContent;
        // The continuation goes first, then the reasons, then the answer.
        if (continuation !== undefined) expect(cuts).toBeDefined();
        if (cuts !== undefined) expect(navigation).toBeDefined();
        if (navigation !== undefined && cuts === undefined) unexplained += 1;
        if (cuts !== undefined) explained += 1;
        if (continuation !== undefined) continued += 1;
      }
      expect(unexplained).toBeGreaterThan(0);
      expect(explained).toBeGreaterThan(0);
      expect(continued).toBeGreaterThan(0);
    }),
  );

  effectIt.effect('gives the read the brief base deadline for status and the brief maximum as its hard cap', () =>
    Effect.gen(function* () {
      const seen: number[] = [];
      const projected = yield* compileContextBriefNavigationWith(
        deps({
          navigationEvidence: (_request, deadline, baseDeadline) =>
            Effect.gen(function* () {
              seen.push(yield* readDeadlineRemaining(baseDeadline), yield* readDeadlineRemaining(deadline));
              // A large graph's discovery may run past the 5 s base deadline.
              yield* TestClock.adjust('8 seconds');
              return evidence();
            }),
        }),
        request(),
      );
      expect(seen).toEqual([5000, 15_000]);
      expect(projected.structuredContent.outcome).not.toBe('unavailable');
      expect(projected.structuredContent.gaps).not.toContain('navigation-read-deadline-exhausted');
    }),
  );

  effectIt.effect('keeps the structural answer when the semantic step drops structural evidence', () =>
    Effect.gen(function* () {
      const projected = yield* compileContextBriefNavigationWith(
        deps({navigationSemantic: semantic => Effect.succeed({...semantic.input, candidates: []})}),
        request(),
      );
      expect(projected.structuredContent.navigation?.gaps).toContain('semantic-structural-evidence-dropped');
      expect(projected.structuredContent.navigation?.nodes.length).toBeGreaterThan(0);
    }),
  );

  effectIt.effect('keeps the whole response, envelope and continuation included, inside every budget', () =>
    Effect.gen(function* () {
      for (const budgetTokens of [800, 1000, 1250, 1500])
        for (const responseFormat of ['agent', 'dual'] as const) {
          const projected = yield* compileContextBriefNavigationWith(deps(), request({budgetTokens, responseFormat}));
          expect(projected.measurement.totalBytes).toBeLessThanOrEqual(projected.maximumBytes);
          expect(projected.structuredContent.navigation).toBeDefined();
        }
    }),
  );

  effectIt.effect('gives the semantic step its share after the read, inside the read size-scaled deadline', () =>
    Effect.gen(function* () {
      const run = (readMilliseconds: number, readySymbolCount: number) =>
        Effect.gen(function* () {
          const remaining: number[] = [];
          const projected = yield* compileContextBriefNavigationWith(
            deps({
              navigationEvidence: () =>
                TestClock.adjust(readMilliseconds).pipe(
                  Effect.as({...evidence(), readySymbolCount, semanticReadiness: 'ready' as const}),
                ),
              navigationSemantic: semantic =>
                readDeadlineRemaining(semantic.deadline).pipe(
                  Effect.map(milliseconds => (remaining.push(milliseconds), semantic.input)),
                ),
            }),
            request(),
          );
          return {remaining, gaps: projected.structuredContent.navigation?.gaps ?? []};
        });
      // About 930k symbols (vscode) earn about 9.15 s: after a 6 s structural read the semantic step still gets 1.5 s.
      const large = yield* run(6000, 930_720);
      expect(large.remaining).toEqual([1500]);
      expect(large.gaps).not.toContain('semantic-enrichment-budget-exhausted');
      // Less than the 500 ms minimum before the scaled deadline: no semantic work starts.
      const late = yield* run(8800, 930_720);
      expect(late.remaining).toEqual([]);
      expect(late.gaps).toContain('semantic-enrichment-budget-exhausted');
      // A small graph keeps the 5 s base deadline: the semantic step ends there, not 1.5 s after the read.
      expect((yield* run(4000, 90_000)).remaining).toEqual([1000]);
    }),
  );

  effectIt.effect('sends effect locators only for a follow-up', () =>
    Effect.gen(function* () {
      const requests: NavigationReadRequestV1[] = [];
      const recording = deps({
        navigationEvidence: read => Effect.sync(() => (requests.push(read), evidence())),
      });
      const first = yield* compileContextBriefNavigationWith(recording, request());
      yield* compileContextBriefNavigationWith(
        recording,
        request({continuation: {token: first.structuredContent.continuation!, focus: 'effects'}}),
      );
      expect(requests[0]?.followUp).toBeUndefined();
      expect(requests[1]?.followUp).toBeDefined();
    }),
  );

  effectIt.effect('carries applicable code-linked memory and reports a failed memory step as a lane gap', () =>
    Effect.gen(function* () {
      const hash = EffectString.repeat(64)('b');
      const pin = (nodeId: string) =>
        createMemoryCodeCitation({
          version: 1,
          extractorSet: 'fixture',
          repositoryId: REPOSITORY,
          repositoryIdentityKind: 'local',
          path: 'src/store.ts',
          target: {
            kind: 'symbol',
            nodeId,
            language: 'typescript',
            name: 'write',
            qualifiedName: 'write',
            symbolKind: 'function',
            span: span(9),
            fragmentCanonicalization: 'utf8-source-span-v1',
            fragmentHash: {algorithm: 'sha256', value: hash},
          },
          fileContentHash: {algorithm: 'sha256', value: hash},
          sourceCommit: observation.snapshot.commit,
          sourceDirty: false,
          sourceSnapshotId: `cgsn_${EffectString.repeat(40)('d')}`,
        });
      const memory = (name: string, nodeId: string): ContextBriefMemoryCandidateV1 => {
        const citation = pin(nodeId);
        return {
          uri: `threadnote://memory/tn_${name}`,
          kind: 'durable',
          rank: 0,
          excerpt: name,
          citationErrorCount: 0,
          codeCitations: [citation],
          codeLinkMatches: [
            {
              anchorNodeId: nodeId,
              anchorPath: 'src/store.ts',
              anchorOrdinal: 0,
              citationId: citation.id,
              matchKind: 'symbol-node',
            },
          ],
        };
      };
      const candidates = [memory('applicable', WRITE), memory('unrelated', 'cgs_0000000000000000000000000000000f')];
      const withMemory = (read: NavigationReadEvidenceV1['memory']) =>
        deps({navigationEvidence: () => Effect.succeed({...evidence(), memory: read})});
      const projected = yield* compileContextBriefNavigationWith(
        withMemory({
          status: 'ok',
          observedAt: '2026-11-27T00:00:00.000Z',
          memoryProjects: {mode: 'projectless-only'},
          memory: {
            candidates,
            consideredCandidates: candidates.length,
            gaps: [],
            trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
            citationValidations: EffectArray.map(candidates, candidate => ({
              uri: candidate.uri,
              receipts: EffectArray.map(candidate.codeCitations, citation => ({
                citationId: citation.id,
                candidateCount: 1,
                coverage: 'current-complete' as const,
                kind: citation.target.kind,
                observedAt: '2026-11-27T00:00:00.000Z',
                observedPath: 'src/store.ts',
                observedNodeId: WRITE,
                reason: 'exact' as const,
                status: 'exact' as const,
                strategy: 'node-id' as const,
                validatorVersion: 1 as const,
              })),
            })),
          },
        }),
        request({budgetTokens: 1500}),
      );
      expect(projected.structuredContent.gaps).toEqual([]);
      const navigation = projected.structuredContent.navigation!;
      expect(EffectArray.map(navigation.memory, entry => [entry.uri, entry.freshness])).toEqual([
        ['threadnote://memory/tn_applicable', 'fresh'],
      ]);
      expect(navigation.gaps).toContain('navigation-memory-coverage-incomplete');
      for (const budgetTokens of [800, 1500]) {
        const bounded = yield* compileContextBriefNavigationWith(
          withMemory({status: 'unavailable', gaps: ['navigation-memory-budget-exhausted']}),
          request({budgetTokens}),
        );
        expect(bounded.structuredContent.gaps).toEqual(['navigation-memory-budget-exhausted']);
        expect(bounded.structuredContent.navigation?.memory).toEqual([]);
        expect(bounded.measurement.totalBytes).toBeLessThanOrEqual(bounded.maximumBytes);
      }
    }),
  );

  effectIt.effect('invalidates a workset follow-up and accepts the default compact detail', () =>
    Effect.gen(function* () {
      const workset = yield* compileContextBriefNavigationWith(
        deps(),
        request({scope: {kind: 'workset', name: 'team'}, continuation: {token: 'AAAA', focus: 'effects'}}),
      );
      expect(workset.structuredContent.followUp).toMatchObject({
        status: 'invalidated',
        reason: 'navigation-workset-unsupported',
      });
      const compact = yield* compileContextBriefNavigationWith(deps(), request({detail: 'compact'}));
      expect(compact.structuredContent.navigation).toBeDefined();
    }),
  );
});

describe('navigate read deadline', () => {
  /** Status answers at once; the lease waits 7 s and then fails, so only a read still running at 7 s answers. */
  const read = (statusMilliseconds: number, symbolCount: number) =>
    Effect.gen(function* () {
      const status: CodeGraphStatus = {
        databasePath: '/fixture/graph.sqlite',
        freshness: 'current',
        identity,
        languagePacks: [],
        readySnapshot: {
          commit: identity.headCommit,
          dirty: false,
          edgeCount: 0,
          extractorSet: 'fixture',
          fileCount: 1,
          id: 'snapshot-id',
          repositoryId: REPOSITORY,
          state: 'ready',
          symbolCount,
          worktreeId: 'worktree-id',
        },
        stale: false,
      };
      const query = CodeGraphQueryService.of({
        attachSharedReadySnapshot: () => Effect.die('No attach'),
        inspect: () => Effect.die('No inspect'),
        purge: () => Effect.die('No purge'),
        status: () => Effect.sleep(statusMilliseconds).pipe(Effect.as(status)),
        statusForIdentity: () => Effect.die('No status'),
        statusForPublishedIdentity: () => Effect.die('No status'),
      });
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The read calls only the two lease methods.
      const store = {
        acquireSnapshotLease: () => Effect.sleep('7 seconds').pipe(Effect.andThen(Effect.fail('busy'))),
        releaseSnapshotLease: () => Effect.void,
      } as unknown as CodeGraphStore['Service'];
      const baseDeadline = yield* makeReadDeadline(5000);
      const deadline = yield* makeReadDeadline(15_000);
      const program = readNavigationEvidence(
        {account: 'local', agentContextHome: '/home', agentId: 'fixture', manifestPath: '/m.yaml', user: 'fixture'},
        {scope: {kind: 'repository', callerCwd: '/fixture'}, task: 'task', codeRefs: [], maximumEstimatedTokens: 1250},
        deadline,
        baseDeadline,
      ).pipe(Effect.provideService(CodeGraphQueryService, query), Effect.provideService(CodeGraphStore, store));
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- One-shot test read; no case reaches these services.
      const fiber = yield* program.pipe(Effect.provide(citationPlatformLayer), Effect.result, Effect.forkChild);
      yield* TestClock.adjust('16 seconds');
      return yield* Fiber.join(fiber);
    });
  const exceeded = (result: Effect.Success<ReturnType<typeof read>>) =>
    result._tag === 'Failure' && Schema.is(ReadDeadlineExceeded)(result.failure);

  effectIt.effect('gives a large ready graph the brief size-scaled deadline after the base deadline', () =>
    Effect.gen(function* () {
      // About 930k symbols (vscode) earn about 9.2 s: the read is still running when the lease answers at 7 s.
      const large = yield* read(0, 930_720);
      expect(large._tag === 'Success' && large.success).toEqual({
        status: 'unavailable',
        gaps: ['navigation-graph-snapshot-lease-unavailable'],
      });
      // A small graph keeps the base deadline.
      expect(exceeded(yield* read(0, 90_000))).toBe(true);
      // Status must finish before the base deadline, whatever the graph size.
      expect(exceeded(yield* read(5100, 930_720))).toBe(true);
    }),
  );
});
