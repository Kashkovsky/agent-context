import {Array as EffectArray} from 'effect';
import {describe, expect, it} from 'vitest';
import fc from 'fast-check';
import {
  decodeNativeAuthoringDocument,
  nativeAuthoringDigest,
  nativeSpecIntentDigest,
  type NativeAuthoringDocument,
} from '../src/authoring.js';
import {
  decodeNativeCyclePlan,
  initializeNativeCycle,
  recordNativeCycleDelivery,
  validateNativeCyclePhase,
  type NativeCycleState,
} from '../src/cycle.js';
import {decodeNativeCloseoutProposal, prepareNativeCloseout} from '../src/closeout.js';
import {renderNativeDocument} from '../src/documents.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const digest = Effect.pipe('c', EffectString.repeat(64));
const common = {
  format: 'threadnote-native-authoring',
  schemaVersion: 1,
  id: 'feature',
  project: 'project',
  title: 'Example feature',
  objective: 'Implement verified behavior.',
  requirements: [{id: 'req', behavior: 'Retain complete results.'}],
  context: {codeRefs: [], evidenceRefs: [], note: 'Fixture evidence.'},
  source: null,
  sourceFreeReason: 'Synthetic fixture.',
};
const architecture = {
  summary: 'Existing implementation.',
  components: ['Reader'],
  contracts: ['Preserve identity.'],
  diagram: 'flowchart TD\n Reader --> Store',
};
const spec = () =>
  decodeNativeAuthoringDocument({
    ...common,
    kind: 'spec',
    actors: ['User'],
    inScope: ['Reading'],
    outOfScope: [],
    constraints: [],
    observations: [],
    scenarios: EffectArray.map(['read', 'retry'], id => ({
      id,
      requirementIds: ['req'],
      given: 'Saved input.',
      when: id + ' is requested.',
      then: 'Complete output.',
    })),
    assumptions: [],
    questions: [],
    artifacts: [],
    review: {required: false, reason: 'Fixture.'},
  });
function fixture(
  withSpec = false,
  change?: (plan: Extract<NativeAuthoringDocument, {kind: 'plan'}>) => Extract<NativeAuthoringDocument, {kind: 'plan'}>,
  deliver?: (state: NativeCycleState, phaseId: string) => NativeCycleState,
) {
  let proposalPlan = decodeNativeAuthoringDocument({
    ...common,
    kind: 'plan',
    current: architecture,
    target: architecture,
    phases: EffectArray.map(['one', 'two'], (id, index) => ({
      id,
      title: id,
      outcome: 'Working ' + id,
      dependsOn: index ? ['one'] : [],
      affectedPaths: ['src/a.ts'],
      newPaths: [],
      contracts: ['No identity changes.'],
      acceptance: EffectArray.map(['first', 'second'], (label, n) => ({
        id: id + '-' + n,
        criterion: id + ' ' + label,
        verification: 'Inspect output.',
        requirementIds: ['req'],
      })),
      safeBoundary: 'Useful independent phase.',
    })),
    decisions: EffectArray.map(['first', 'second'], id => ({
      id,
      question: 'How to implement ' + id + '?',
      selection: 'retain',
      selected: 'Retained design ' + id,
      alternatives: [{id: 'rejected', design: 'Rejected design ' + id, tradeoffs: 'Adds complexity.'}],
      rationale: 'Original full rationale ' + id + ' ' + Effect.pipe('original rationale. ', EffectString.repeat(80)),
      affectedPhases: ['one'],
      authority: 'orchestrator',
    })),
    openQuestions: [],
    review: {required: false, reason: 'Fixture.'},
  });
  if (proposalPlan.kind !== 'plan') throw new Error('Expected fixture plan.');
  const behavior = withSpec ? spec() : undefined;
  if (behavior?.kind === 'spec')
    proposalPlan = {
      ...proposalPlan,
      spec: {
        root: {uri: 'threadnote://user/test/spec', memoryId: 'tn_spec', revision: digest},
        binding: {bindingId: digest, runId: 'spec-run', generation: 'gen', profile: 'desktop'},
        documentHash: nativeAuthoringDigest(behavior),
        intentHash: nativeSpecIntentDigest(behavior),
        requirements: behavior.requirements,
        scenarios: behavior.scenarios,
      },
    };
  proposalPlan = change?.(proposalPlan) ?? proposalPlan;
  const plan = decodeNativeAuthoringDocument(proposalPlan);
  if (plan.kind !== 'plan') throw new Error('Expected plan.');
  const cyclePlan = decodeNativeCyclePlan({
    format: 'threadnote-native-cycle-plan',
    version: 1,
    featureId: plan.id,
    project: plan.project,
    objective: plan.objective,
    delivery: deliver ? 'pr' : 'local',
    source: {
      root: {uri: 'threadnote://user/test/plan', memoryId: 'tn_plan', revision: digest},
      binding: {bindingId: digest, runId: 'run', generation: 'gen', profile: 'desktop'},
      documentHash: nativeAuthoringDigest(plan),
    },
    completion: {},
    phases: EffectArray.map(plan.phases, (phase, index) => ({
      id: phase.id,
      definitionHash: Effect.pipe(String(index + 1), EffectString.repeat(64)),
      title: phase.title,
      dependsOn: phase.dependsOn,
      allowedPaths: ['src/'],
      acceptanceCriteria: EffectArray.map(phase.acceptance, item => item.criterion),
      safeToMergeReason: phase.safeBoundary,
      branch: 'feature/' + phase.id,
      baseBranch: 'main',
      status: 'pending',
      acceptanceRefs: EffectArray.map(phase.acceptance, item => ({
        id: item.id,
        criterion: item.criterion,
        requirements: item.requirementIds,
        specScenarios: [],
      })),
    })),
  });
  const initial = initializeNativeCycle(cyclePlan);
  let state = initial;
  for (const phase of cyclePlan.phases) {
    state = validateNativeCyclePhase(
      state,
      phase.id,
      {
        head: Effect.pipe('a', EffectString.repeat(40)),
        tree: Effect.pipe('b', EffectString.repeat(40)),
        files: ['src/a.ts'],
      },
      {
        snapshotTree: Effect.pipe('b', EffectString.repeat(40)),
        status: 'passed',
        productState: 'working',
        checks: [{command: 'check', result: 'passed', evidence: 'Passed fixture.'}],
        acceptance: EffectArray.map(phase.acceptanceCriteria, criterion => ({
          criterion,
          result: 'passed',
          evidence: 'Verified fixture.',
        })),
      },
    );
    if (deliver) state = deliver(state, phase.id);
  }
  const proposal = decodeNativeCloseoutProposal({
    architecture: {
      ...architecture,
      summary: 'Actual implemented design.',
      invariants: ['Identity remains stable.'],
      unknowns: ['No load evidence beyond fixture.'],
      deviations: ['Adapted second choice.'],
      codeRefs: ['src/a.ts'],
    },
    architectureVerification: 'Inspected actual code and tests.',
    combinedChecks: [{command: 'check combined', result: 'passed', evidence: 'Passed all phases together.'}],
    phaseEvidence: EffectArray.map(cyclePlan.phases, phase => ({
      id: phase.id,
      acceptance: EffectArray.map(phase.acceptanceCriteria, criterion => ({
        criterion,
        evidence: 'Observed ' + criterion,
      })),
    })),
    scenarios:
      behavior?.kind === 'spec'
        ? EffectArray.map(behavior.scenarios, scenario => ({id: scenario.id, evidence: 'Observed ' + scenario.id}))
        : [],
    ...(behavior ? {behaviorVerification: 'Verified approved behavior.'} : {}),
    decisions: EffectArray.map(plan.decisions, item => ({
      id: item.id,
      implemented: item.id === 'second' ? 'Adapted actual design' : item.selected,
      rationale: 'Actual implementation explanation ' + item.id,
    })),
  });
  return {plan, state, initial, proposal, spec: behavior};
}

describe('pure native closeout admission', () => {
  it('names both heads of a phase whose PR merged above its delivered head', () => {
    const head = Effect.pipe('a', EffectString.repeat(40));
    const mergedHead = Effect.pipe('d', EffectString.repeat(40));
    const receipt = (cycle: NativeCycleState, id: string, state: 'open' | 'merged', watchHead = head) => ({
      phaseId: id,
      phaseHash: cycle.phases[id].phaseHash,
      delivery: 'pr',
      headSha: head,
      validatedTree: Effect.pipe('b', EffectString.repeat(40)),
      commitEvidence: 'Verified fixture commit.',
      pr: {url: 'https://example.test/pr/1', headSha: head, branch: 'feature/' + id, baseBranch: 'main', state},
      watch: {
        prUrl: 'https://example.test/pr/1',
        headSha: watchHead,
        state: state === 'open' ? 'active' : 'terminal',
        stateDir: '/private/test-watch',
        consumerKind: 'worker',
        consumerId: 'watcher',
        evidence: 'Fixture watch readback.',
      },
    });
    // Phase one was published while open and merged above its head; phase two merged at its own head.
    const f = fixture(false, undefined, (cycle, id) =>
      id === 'one'
        ? recordNativeCycleDelivery(
            recordNativeCycleDelivery(cycle, id, receipt(cycle, id, 'open')),
            id,
            receipt(cycle, id, 'merged', mergedHead),
          )
        : recordNativeCycleDelivery(cycle, id, receipt(cycle, id, 'merged')),
    );
    const result = prepareNativeCloseout(f.state, f.plan, f.proposal);
    expect(result.phaseEvidence[0]).toMatchObject({mergedAbovePhaseHead: {phaseHead: head, mergedHead}});
    expect(result.phaseEvidence[1]).not.toHaveProperty('mergedAbovePhaseHead');
    expect(renderNativeDocument(result.documents.handoff)).toContain(mergedHead);
  });

  it('ignores behavior verification without a spec', () => {
    const f = fixture();
    const result = prepareNativeCloseout(f.state, f.plan, {...f.proposal, behaviorVerification: 'No spec is pinned.'});
    expect(result).toEqual(prepareNativeCloseout(f.state, f.plan, f.proposal));
  });
  it('ignores supplied decisions only when the pinned plan has none', () => {
    const extra = [{id: 'extra', implemented: 'Design.', rationale: 'Reason.'}];
    const bare = fixture(false, plan => ({...plan, decisions: []}));
    expect(prepareNativeCloseout(bare.state, bare.plan, {...bare.proposal, decisions: extra}).decisions).toEqual([]);
    const f = fixture();
    expect(() =>
      prepareNativeCloseout(f.state, f.plan, {...f.proposal, decisions: [...f.proposal.decisions, ...extra]}),
    ).toThrow();
  });
  it('bounds composed display titles and retains complete maximum-length feature titles and rationale', () => {
    for (const title of [
      Effect.pipe('x', EffectString.repeat(256)),
      Effect.pipe('x', EffectString.repeat(234)) + Effect.pipe('🧭', EffectString.repeat(5)),
    ]) {
      const f = fixture(true, plan => ({...plan, title}));
      const result = prepareNativeCloseout(f.state, f.plan, f.proposal, f.spec);
      for (const document of [
        result.documents.architecture,
        ...result.documents.decisions,
        result.documents.handoff,
        result.documents.behavior!,
      ]) {
        expect(document.title.length).toBeLessThanOrEqual(256);
        expect(document.title).not.toMatch(/[\uD800-\uDFFF]/u);
      }
      expect(renderNativeDocument(result.documents.handoff)).toContain(title);
      expect(renderNativeDocument(result.documents.decisions[0])).toContain(f.plan.decisions[0].rationale);
    }
  });
  it('lists every audited waiver in the closeout handoff and nothing when there is none', () => {
    const f = fixture();
    const waiver = {
      id: 'waiver-' + Effect.pipe('a', EffectString.repeat(48)),
      gate: 'review.required' as const,
      phaseId: f.state.plan.phases[0].id,
      snapshotId: 'tree-1',
      tree: Effect.pipe('b', EffectString.repeat(40)),
      intentHash: Effect.pipe('c', EffectString.repeat(64)),
      reason: 'The reviewer was unavailable for this fixture.',
      userAuthority: 'User: deliver without a review.',
    };
    const earlier = {
      ...waiver,
      id: 'waiver-' + Effect.pipe('d', EffectString.repeat(48)),
      tree: Effect.pipe('e', EffectString.repeat(40)),
    };
    const phase = f.state.phases[waiver.phaseId];
    const waived = {
      ...f.state,
      phases: {
        ...f.state.phases,
        [waiver.phaseId]: {...phase, validation: {...phase.validation!, waiverId: waiver.id}},
      },
    };
    const handoff = renderNativeDocument(
      prepareNativeCloseout(waived, f.plan, f.proposal, undefined, [earlier, waiver]).documents.handoff,
    );
    expect(handoff).toContain('Audited waivers');
    expect(handoff).toContain(waiver.reason);
    expect(handoff).toContain(waiver.userAuthority);
    expect(handoff).toContain('"coversDeliveredTree": true');
    expect(handoff).toContain('"coversDeliveredTree": false');
    expect(renderNativeDocument(prepareNativeCloseout(f.state, f.plan, f.proposal).documents.handoff)).not.toContain(
      'Audited waivers',
    );
  });
  it('records every runtime-derived phase change, marking drift and counting what exceeds the bound', () => {
    const f = fixture();
    const [first, ...others] = EffectArray.map(f.state.plan.phases, phase => phase.id);
    const many = Array.from({length: 400}, (_, index) => `src/generated/file-${index}.ts`);
    const result = prepareNativeCloseout(
      f.state,
      f.plan,
      f.proposal,
      undefined,
      [],
      [{phaseId: first, paths: ['src/reader.ts', 'tools/discovered-fix.ts', ...many]}],
    );
    const dataFlow = EffectArray.findFirst(
      result.documents.architecture.sections,
      section => section.id === 'data-flow',
    );
    if (dataFlow._tag === 'None') throw new Error('Expected the data-flow section.');
    const rows = JSON.parse(EffectString.split(dataFlow.value.body, 'Actual changes\n')[1]) as unknown;
    expect(rows).toEqual(result.actualChanges);
    expect(result.actualChanges?.[0]).toMatchObject({phaseId: first, drift: ['tools/discovered-fix.ts']});
    expect(result.actualChanges?.[0]?.paths[0]).toBe(many[0]);
    const listed = (result.actualChanges?.[0]?.paths.length ?? 0) + (result.actualChanges?.[0]?.drift.length ?? 0);
    expect(result.actualChanges?.[0]?.more).toBe(402 - listed);
    expect(result.actualChanges?.[0]?.more).toBeGreaterThan(0);
    expect(EffectArray.map(result.actualChanges?.slice(1) ?? [], row => row.phaseId)).toEqual(others);
    expect(() =>
      prepareNativeCloseout(f.state, f.plan, f.proposal, undefined, [], [{phaseId: 'unknown', paths: []}]),
    ).toThrow();
    expect(prepareNativeCloseout(f.state, f.plan, f.proposal).actualChanges).toBeUndefined();
  });
  it('fits actual changes in the room the architecture leaves and renders a stored admission again exactly', () => {
    const f = fixture();
    const [first] = EffectArray.map(f.state.plan.phases, phase => phase.id);
    // Seven long components leave only a few kilobytes of the 60000-byte architecture document for the rows.
    const proposal = {
      ...f.proposal,
      architecture: {
        ...f.proposal.architecture,
        components: EffectArray.makeBy(7, index => `Component ${index} ` + Effect.pipe('x', EffectString.repeat(8000))),
      },
    };
    const paths = EffectArray.makeBy(5000, index => `src/generated/file-${index}.ts`);
    const result = prepareNativeCloseout(f.state, f.plan, proposal, undefined, [], [{phaseId: first, paths}]);
    expect(
      new TextEncoder().encode(renderNativeDocument(result.documents.architecture)).byteLength,
    ).toBeLessThanOrEqual(60_000);
    const row = result.actualChanges?.[0];
    expect(row?.paths.length).toBeGreaterThan(0);
    expect((row?.paths.length ?? 0) + (row?.more ?? 0)).toBe(paths.length);
    // The journal keeps the bounded rows, and the same rows render the same document again.
    const replay = prepareNativeCloseout(f.state, f.plan, proposal, undefined, [], result.actualChanges);
    expect(replay.actualChanges).toEqual(result.actualChanges);
    expect(replay.documents.architecture).toEqual(result.documents.architecture);
  });
  it('requires completed cycle and exact pinned plan identity/hash', () => {
    const f = fixture();
    expect(() => prepareNativeCloseout(f.initial, f.plan, f.proposal)).toThrow();
    expect(() => prepareNativeCloseout(f.state, {...f.plan, objective: 'Changed.'}, f.proposal)).toThrow();
    expect(() => prepareNativeCloseout(f.state, {...f.plan, project: 'other'}, f.proposal)).toThrow();
  });
  it('renders actual architecture and preserves original decisions separately from implementation deviations', () => {
    const f = fixture();
    const before = JSON.stringify(f);
    const result = prepareNativeCloseout(f.state, f.plan, f.proposal);
    expect(JSON.stringify(f)).toBe(before);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.decisions[0].planned)).toBe(true);
    const architecture = renderNativeDocument(result.documents.architecture);
    expect(result.documents.architecture.kind).toBe('architecture-current');
    expect(architecture).toContain('Actual implemented design.');
    expect(architecture).toContain('Identity remains stable.');
    expect(architecture).toContain('Adapted second choice.');
    const decision = renderNativeDocument(result.documents.decisions[1]);
    expect(decision).toContain(f.plan.decisions[1].rationale);
    expect(decision).toContain('Actual implemented choice: Adapted actual design');
    expect(decision).toContain('Rejected design second');
    expect(decision).not.toContain('Actual implemented choice: Rejected design second');
    const mutable = {
      ...f.proposal,
      architecture: {...f.proposal.architecture, components: [...f.proposal.architecture.components]},
    };
    const isolated = prepareNativeCloseout(f.state, f.plan, mutable);
    mutable.architecture.components.push('Later mutation');
    expect(isolated.architecture.components).toEqual(['Reader']);
  });
  it('admits substantive architecture prose without a diagram and preserves an optional valid diagram', () => {
    const f = fixture();
    const {diagram: _diagram, ...proseArchitecture} = f.proposal.architecture;
    const proseProposal = {...f.proposal, architecture: proseArchitecture};
    const prose = prepareNativeCloseout(f.state, f.plan, proseProposal);
    const renderedProse = renderNativeDocument(prose.documents.architecture);
    expect(prose.architecture).toEqual(proseArchitecture);
    expect(renderedProse).toContain('Actual implemented design.');
    expect(renderedProse).toContain('- Reader');
    expect(renderedProse).toContain('- Preserve identity.');
    expect(renderedProse).not.toContain('### Diagram');

    const withDiagram = prepareNativeCloseout(f.state, f.plan, f.proposal);
    const renderedDiagram = renderNativeDocument(withDiagram.documents.architecture);
    expect(renderedDiagram).toContain('flowchart TD\n Reader --> Store');
  });
  it('refuses only the exact template placeholders, so other bracketed text still decodes', () => {
    const f = fixture();
    expect(() =>
      decodeNativeCloseoutProposal({...f.proposal, architectureVerification: '<how the architecture was verified>'}),
    ).toThrow();
    expect(decodeNativeCloseoutProposal({...f.proposal, architectureVerification: '<checked by hand>'})).toMatchObject({
      architectureVerification: '<checked by hand>',
    });
  });

  it('rejects architecture proposals without substantive summary or components', () => {
    const f = fixture();
    for (const architecture of [
      {...f.proposal.architecture, summary: ''},
      {...f.proposal.architecture, components: []},
    ])
      expect(() => prepareNativeCloseout(f.state, f.plan, {...f.proposal, architecture})).toThrow();
  });
  it('preserves authored prose summaries across closeout rendering', () => {
    const f = fixture();
    const {diagram: _diagram, ...proseArchitecture} = f.proposal.architecture;
    fc.assert(
      fc.property(
        fc
          .stringMatching(/[A-Za-z][A-Za-z0-9 ]{0,60}/u)
          .map(value => Effect.pipe(value, EffectString.trim))
          .filter(Boolean),
        summary => {
          const proposal = {...f.proposal, architecture: {...proseArchitecture, summary}};
          const result = prepareNativeCloseout(f.state, f.plan, proposal);
          expect(renderNativeDocument(result.documents.architecture)).toContain(summary);
        },
      ),
    );
  });
  it('requires nonblank evidence and exact phase/criterion/decision membership', () => {
    const f = fixture();
    for (const proposal of [
      {...f.proposal, architectureVerification: ' '},
      {...f.proposal, combinedChecks: []},
      {...f.proposal, phaseEvidence: f.proposal.phaseEvidence.slice(1)},
      {...f.proposal, decisions: []},
      {...f.proposal, decisions: EffectArray.map(f.proposal.decisions, item => ({...item, rationale: ''}))},
      {
        ...f.proposal,
        phaseEvidence: EffectArray.map(f.proposal.phaseEvidence, item => ({
          ...item,
          acceptance: item.acceptance.slice(1),
        })),
      },
      {...f.proposal, phaseEvidence: [...f.proposal.phaseEvidence, {...f.proposal.phaseEvidence[0], id: 'extra'}]},
    ])
      expect(() => prepareNativeCloseout(f.state, f.plan, proposal)).toThrow();
  });
  it('requires matching spec identity, pin and complete scenario evidence with behavior verification', () => {
    const f = fixture(true);
    const result = prepareNativeCloseout(f.state, f.plan, f.proposal, f.spec);
    expect(result.documents.behavior?.kind).toBe('spec');
    expect(EffectArray.map(result.scenarios, item => item.scenario.id)).toEqual(['read', 'retry']);
    const content = renderNativeDocument(result.documents.behavior!);
    expect(content).toContain('Retain complete results.');
    expect(content).toContain('Observed retry');
    expect(() =>
      prepareNativeCloseout(f.state, f.plan, {...f.proposal, behaviorVerification: undefined}, f.spec),
    ).toThrow();
    expect(() => prepareNativeCloseout(f.state, f.plan, {...f.proposal, scenarios: []}, f.spec)).toThrow();
    expect(() =>
      prepareNativeCloseout(
        f.state,
        f.plan,
        f.proposal,
        f.spec ? {...f.spec, objective: 'Changed approved intent.'} : undefined,
      ),
    ).toThrow();
    expect(() => prepareNativeCloseout(f.state, f.plan, f.proposal)).toThrow();
  });
  it('rejects unsupported proposal fields, unsafe source paths and invalid Mermaid', () => {
    const f = fixture();
    for (const proposal of [
      {...f.proposal, extra: true},
      {...f.proposal, architecture: {...f.proposal.architecture, diagram: '```mermaid\nflowchart TD\n```'}},
      ...EffectArray.map(['../secret', '/absolute', 'C:\\secret', 'src//a.ts', 'src/a.ts:2'], path => ({
        ...f.proposal,
        architecture: {...f.proposal.architecture, codeRefs: [path]},
      })),
    ])
      expect(() => prepareNativeCloseout(f.state, f.plan, proposal)).toThrow();
  });
  it('rejects a document over 60000 bytes instead of truncating original rationale or alternatives', () => {
    const f = fixture(false, plan => ({
      ...plan,
      decisions: [
        {
          ...plan.decisions[0],
          selected: Effect.pipe('s', EffectString.repeat(8192)),
          rationale: Effect.pipe('r', EffectString.repeat(8192)),
          alternatives: [
            {
              id: 'a',
              design: Effect.pipe('d', EffectString.repeat(8192)),
              tradeoffs: Effect.pipe('t', EffectString.repeat(8192)),
            },
            {
              id: 'b',
              design: Effect.pipe('d', EffectString.repeat(8192)),
              tradeoffs: Effect.pipe('t', EffectString.repeat(8192)),
            },
          ],
        },
        ...plan.decisions.slice(1),
      ],
    }));
    const proposal = {
      ...f.proposal,
      decisions: EffectArray.map(f.proposal.decisions, item =>
        item.id === 'first'
          ? {
              ...item,
              implemented: Effect.pipe('i', EffectString.repeat(8192)),
              rationale: Effect.pipe('e', EffectString.repeat(8192)),
            }
          : item,
      ),
    };
    expect(() => prepareNativeCloseout(f.state, f.plan, proposal)).toThrow();
  });
  it('normalizes membership permutations deterministically and rejects duplicated evidence', () => {
    const f = fixture(true);
    const expected = prepareNativeCloseout(f.state, f.plan, f.proposal, f.spec);
    fc.assert(
      fc.property(
        fc.tuple(...Array.from({length: 4}, () => fc.shuffledSubarray([0, 1], {minLength: 2, maxLength: 2}))),
        orders => {
          const [phases, criteria, decisions, scenarios] = orders;
          const proposal = {
            ...f.proposal,
            phaseEvidence: EffectArray.map(phases, i => ({
              ...f.proposal.phaseEvidence[i],
              acceptance: EffectArray.map(criteria, j => f.proposal.phaseEvidence[i].acceptance[j]),
            })),
            decisions: EffectArray.map(decisions, i => f.proposal.decisions[i]),
            scenarios: EffectArray.map(scenarios, i => f.proposal.scenarios[i]),
          };
          expect(prepareNativeCloseout(f.state, f.plan, proposal, f.spec)).toEqual(expected);
          expect(() =>
            prepareNativeCloseout(
              f.state,
              f.plan,
              {...proposal, scenarios: [proposal.scenarios[0], proposal.scenarios[0]]},
              f.spec,
            ),
          ).toThrow();
          expect(() =>
            prepareNativeCloseout(
              f.state,
              f.plan,
              {...proposal, decisions: [proposal.decisions[0], proposal.decisions[0]]},
              f.spec,
            ),
          ).toThrow();
        },
      ),
      {numRuns: 24},
    );
  });
});
