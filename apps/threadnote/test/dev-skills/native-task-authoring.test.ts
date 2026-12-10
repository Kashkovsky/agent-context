import {
  Array as A,
  Array as EffectArray,
  Record as EffectRecord,
  Clock,
  Deferred,
  Fiber,
  Cause,
  String as EffectString,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
  Scope,
  Context,
  Stdio,
  Terminal,
} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {expect} from 'vitest';
import fc from 'fast-check';
import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import {Command} from 'effect/cli';
import {SystemInfo} from '@threadnote/platform/system';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {CommandExecutor, commandEnvironment, runCommandEffect} from '@threadnote/platform/command';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {CodeGraphStore} from '@threadnote/graph/store';
import {CODE_GRAPH_SCHEMA_VERSION} from '@threadnote/graph/types';
import {makeCodeGraphStoreRuntime} from '@threadnote/graph/store/runtime';
import {SecureRandom} from 'effect/crypto';
import {
  NativeAuthoringSpecDocumentSchema,
  NativeAuthoringPlanDocumentSchema,
  nativeAuthoringDigest,
} from '@threadnote/workflow-automations/authoring';
import {applyDevSkills, statusDevSkills} from '../../src/dev_skills/index.js';
import {DevSkillsSource, loadDevSkillsBundleAt} from '../../src/dev_skills/manifest.js';
import {EffectMcpServerAdapter} from '../../src/effect/ai/mcp.js';
import {registerWorkflowTaskTool} from '../../src/mcp/server/workflow.js';
import {makeNativeTaskAuthoringCommand} from '../../src/effect/task_authoring_cli.js';
import {
  runNativeTaskAuthoring,
  encodeNativeAuthoringTaskRef,
  decodeNativeAuthoringTaskRef,
} from '../../src/workflow_automation/task_authoring.js';
import {readNativeWorkflowState, withNativeWorkflowLock} from '../../src/workflow_automation/store.js';
import {runWorkflowMemory} from '../../src/workflow_memory/index.js';
import {withWorkflowLock} from '../../src/workflow_memory/journal.js';
import {readNativeTaskView} from '../../src/workflow_automation/task.js';
import {runNativeTaskAction, runNativeTaskStart} from '../../src/workflow_automation/task_actions.js';
import {nativeFixture, provideNative} from './native-automation-fixture.js';
import {ResourceStore} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/store/resource-segment';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {sha256HexSync} from '../../src/workflow_memory/native_digest.js';
import {AuthoringRootSchema, decodeAuthoringArtifact} from '../../src/workflow_automation/authoring_artifacts.js';
import {inspectNativeSourcePaths} from '../../src/workflow_automation/authoring.js';
import {CurrentNativeJobAutoLaunch, runNativeJob} from '../../src/workflow_automation/native_jobs.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {TestClock} from 'effect/testing';
import {object} from './native-cycle-lifecycle-fixture.js';
import {workflowTitleSlug} from '@threadnote/workflow-automations/naming';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {lstat, readdir, symlink, unlink, rmdir} from '@threadnote/testing/node-fs-promises';

const specBusiness = {
  title: 'Reliable fixture readback',
  objective: 'Return the complete saved fixture value.',
  requirements: [{id: 'read', behavior: 'The complete saved value is returned.'}],
  context: {codeRefs: ['source.ts'], evidenceRefs: [], note: 'Inspected private fixture source.'},
  actors: ['Fixture reader'],
  inScope: ['Read the saved fixture.'],
  outOfScope: ['Remote publication.'],
  constraints: ['Preserve the complete value.'],
  observations: ['The fixture is a local source module.'],
  scenarios: [
    {
      id: 'readback',
      requirementIds: ['read'],
      given: 'A value is saved.',
      when: 'The reader loads it.',
      then: 'The complete saved value is returned.',
    },
  ],
  assumptions: [],
  questions: [],
  artifacts: [],
  review: {required: true, reason: 'Independent behavior and source review is required.'},
};
const planBusiness = {
  title: 'Implement reliable fixture readback',
  objective: 'Return the complete saved fixture value.',
  context: specBusiness.context,
  current: {
    summary: 'The reader can omit part of the saved value.',
    components: ['Fixture reader'],
    contracts: ['Read saved fixture values.'],
  },
  target: {
    summary: 'The reader returns the complete saved value.',
    components: ['Fixture reader'],
    contracts: ['Preserve the complete saved value.'],
  },
  phases: [
    {
      id: 'readback',
      title: 'Preserve the complete value',
      outcome: 'The reader returns the complete value.',
      dependsOn: [],
      affectedPaths: ['source.ts'],
      newPaths: [],
      contracts: ['Preserve the complete saved value.'],
      acceptance: [
        {
          id: 'read-complete',
          criterion: 'Complete value is returned.',
          verification: 'Read and compare the full saved value.',
          requirementIds: ['read'],
          scenarioIds: ['readback'],
        },
      ],
      safeBoundary: 'One local readback contract remains independently working.',
    },
  ],
  decisions: [
    {
      id: 'reuse-reader',
      question: 'Which reader should own the fix?',
      selection: 'no-better-alternative',
      selected: 'Retain the current fixture reader.',
      alternatives: [],
      rationale: 'The current reader owns this contract.',
      affectedPhases: ['readback'],
      authority: 'orchestrator',
    },
  ],
  openQuestions: [],
  review: {required: true, reason: 'An independent architecture review is required.'},
};
const setupWithCleanup = Effect.fn('test.nativeAuthoring.setup')(function* (
  cleanupRoot?: (root: string) => Effect.Effect<void>,
  indexed = true,
) {
  const f = yield* nativeFixture({}, cleanupRoot);
  yield* runCommandEffect('git', ['-C', f.repo, 'add', 'source.ts']);
  yield* runCommandEffect('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-m',
    'Fixture source',
  ]);
  const system = yield* SystemInfo;
  const repo = yield* f.fs.realPath(f.repo);
  const home = yield* f.fs.realPath(f.home);
  const config = {...f.config, agentContextHome: home, manifestPath: f.path.join(home, 'manifest.json')};
  const scoped = {...system, currentDirectory: () => repo, homeDirectory: home};
  yield* applyDevSkills(config, 'install', {agent: 'codex'}).pipe(Effect.provideService(SystemInfo, scoped));
  if (indexed)
    expect((yield* (yield* CodeGraphIndexer).index({cwd: repo, threadnoteHome: home})).snapshot.state).toBe('ready');
  const mcp = new EffectMcpServerAdapter('test', '1', 'private authoring fixture');
  registerWorkflowTaskTool(mcp, config);
  const author = (input: object) =>
    mcp.invokeTool('workflow_task_author', {callerCwd: repo, ...input}).pipe(
      Effect.provideService(SystemInfo, scoped),
      Effect.map(envelope => {
        const response = object(envelope);
        if (response.isError) throw new Error(JSON.stringify(response));
        return object(response.structuredContent);
      }),
    );
  return {...f, config, repo, home, scoped, author, mcp};
});

const setup = setupWithCleanup();

effectIt.effect('starts standard authoring without a published graph while strict still refuses before init', () =>
  Effect.gen(function* () {
    const f = yield* setupWithCleanup(undefined, false);
    const contentFile = f.path.join(f.root, 'spec-business.json');
    yield* f.fs.writeFileString(contentFile, JSON.stringify(specBusiness));
    const request = {
      command: 'start',
      callerCwd: f.repo,
      featureName: 'Graphless fixture',
      kind: 'spec',
      contentFile,
      installationTarget: 'codex',
    } as const;
    expect(
      yield* runNativeTaskAuthoring(f.config, {...request, workflowProfile: 'strict'}).pipe(
        Effect.provideService(SystemInfo, f.scoped),
        Effect.result,
      ),
    ).toMatchObject({failure: {code: 'evidence-unavailable'}});
    const started = yield* runNativeTaskAuthoring(f.config, {...request, workflowProfile: 'standard'}).pipe(
      Effect.provideService(SystemInfo, f.scoped),
    );
    expect(started).toMatchObject({status: 'draft'});
  }).pipe(TestClock.withLive, provideNative),
);

const snapshotAuthoringJobFiles = Effect.fn('test.snapshotAuthoringJobFiles')(function* (
  f: Effect.Success<typeof setup>,
  directory: string,
) {
  const names = [...(yield* f.fs.readDirectory(directory, {recursive: true}))].sort();
  const contents: Array<readonly [string, string]> = [];
  for (const name of names) {
    const file = f.path.join(directory, name);
    if ((yield* f.fs.stat(file)).type === 'File')
      contents.push([name, Buffer.from(yield* f.fs.readFile(file)).toString('base64')]);
  }
  return contents;
});

effectIt.effect(
  'authors and approves a spec, transfers its exact source into a reviewed plan, and admits local work through public task interfaces',
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const specFile = f.path.join(f.root, 'spec-business.json');
      const planFile = f.path.join(f.root, 'plan-business.json');
      yield* f.fs.writeFileString(specFile, JSON.stringify(specBusiness));
      yield* f.fs.writeFileString(planFile, JSON.stringify(planBusiness));
      const start = {
        command: 'start',
        featureName: 'Reliable fixture',
        kind: 'spec',
        contentFile: specFile,
        installationTarget: 'codex',
      };
      const draft = yield* f.author(start);
      expect(draft.status).toBe('draft');
      const statePath = f.statePath(String(draft.runId));
      const beforeReplay = yield* f.fs.readFileString(statePath);
      expect(yield* f.author(start)).toMatchObject({status: 'draft', replayed: true, authoringRef: draft.authoringRef});
      expect(yield* f.fs.readFileString(statePath)).toBe(beforeReplay);
      const foreign = f.path.join(f.root, 'other', 'repo');
      yield* f.fs.makeDirectory(foreign, {recursive: true});
      yield* runCommandEffect('git', ['init', '--initial-branch=main', foreign]);
      expect(
        yield* runNativeTaskAuthoring(f.config, {
          command: 'read',
          callerCwd: foreign,
          authoringRef: draft.authoringRef,
          detail: 'document',
        }).pipe(Effect.result),
      ).toMatchObject({failure: {code: 'binding-drift'}});
      expect(yield* f.fs.readFileString(statePath)).toBe(beforeReplay);
      const missingRunId = 'task-' + EffectString.slice(0, 48)(sha256HexSync('repo\nmissing-resources'));
      expect(
        yield* runNativeTaskAuthoring(f.config, {
          command: 'start',
          callerCwd: f.repo,
          featureName: 'Missing resources',
          kind: 'spec',
          contentFile: specFile,
        }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result),
      ).toMatchObject({failure: {code: 'needs-resources'}});
      expect(yield* readNativeWorkflowState(f.config, missingRunId)).toBeUndefined();

      const read = yield* f.author({command: 'read', authoringRef: draft.authoringRef, detail: 'document'});
      const spec = yield* Schema.decodeUnknownEffect(NativeAuthoringSpecDocumentSchema)(read.document);
      expect(spec.title).toBe(specBusiness.title);
      expect(spec.scenarios).toEqual(specBusiness.scenarios);
      expect(spec.source?.files[0]?.path).toBe('source.ts');
      expect(
        yield* f.author({
          command: 'decide',
          authoringRef: draft.authoringRef,
          userDecision: 'approve',
          userResponse: 'I approve the exact displayed readback specification.',
        }),
      ).toMatchObject({status: 'needs-review'});
      expect(yield* f.fs.readFileString(statePath)).toBe(beforeReplay);
      const readySpec = yield* f.author({
        command: 'decide',
        authoringRef: draft.authoringRef,
        userDecision: 'approve',
        userResponse: 'I approve the exact displayed readback specification.',
        review: {outcome: 'accepted', blockingIssueCount: 0},
      });
      expect(readySpec.status).toBe('ready');
      const planDraft = yield* f.author({
        command: 'start',
        featureName: 'Reliable fixture',
        kind: 'plan',
        contentFile: planFile,
        specRef: readySpec.authoringRef,
      });
      expect(planDraft.status).toBe('draft');
      const loadedPlan = yield* f.author({command: 'read', authoringRef: planDraft.authoringRef, detail: 'document'});
      const plan = yield* Schema.decodeUnknownEffect(NativeAuthoringPlanDocumentSchema)(loadedPlan.document);
      expect(plan.requirements).toEqual(spec.requirements);
      expect(plan.spec?.scenarios).toEqual(spec.scenarios);
      expect(plan.spec?.root).toEqual(readySpec.root);
      expect(plan.current.diagram).toBe('');
      expect(plan.target.diagram).toBe('');
      const beforeUnapproved = yield* f.fs.readFileString(statePath);
      const unapproved = yield* runNativeTaskAuthoring(f.config, {
        command: 'admit',
        callerCwd: f.repo,
        authoringRef: planDraft.authoringRef,
        bindings: {readback: {branch: 'main', baseBranch: 'main'}},
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(unapproved).toMatchObject({failure: {code: 'approval-required'}});
      expect(yield* f.fs.readFileString(statePath)).toBe(beforeUnapproved);
      const approvedPlan = yield* f.author({
        command: 'decide',
        authoringRef: planDraft.authoringRef,
        userDecision: 'approve',
        userResponse: 'I approve this exact source-linked readback plan.',
        review: {outcome: 'accepted', blockingIssueCount: 0},
      });
      expect(approvedPlan.status).toBe('ready');
      const admission = {
        command: 'admit',
        authoringRef: approvedPlan.authoringRef,
        bindings: {readback: {branch: 'main', baseBranch: 'main'}},
      };
      expect(yield* f.author(admission)).toMatchObject({status: 'admitted'});
      const afterAdmit = yield* f.fs.readFileString(statePath);
      expect(yield* f.author(admission)).toMatchObject({status: 'admitted', replayed: true});
      expect(yield* f.fs.readFileString(statePath)).toBe(afterAdmit);
      expect(yield* readNativeTaskView(f.config, {runId: String(draft.runId), callerCwd: f.repo})).toMatchObject({
        next: {action: 'implement', phaseId: 'readback'},
      });
      const workEnvelope = object(
        yield* f.mcp
          .invokeTool('workflow_task_work', {
            runId: String(draft.runId),
            callerCwd: f.repo,
            capacity: {
              model: 'fixture-background',
              effort: 'low',
              selection: 'least-sufficient',
              risk: 'settled',
              reason: 'One scoped source file.',
              catalogEvidence: 'Private fixture capability record.',
            },
            anchors: [{path: 'source.ts', pattern: 'export const fixture'}],
            ownership: ['source.ts'],
            checks: ['focused fixture readback check'],
          })
          .pipe(Effect.provideService(SystemInfo, f.scoped)),
      );
      expect(workEnvelope.isError).not.toBe(true);
      expect(object(workEnvelope.structuredContent)).toMatchObject({status: 'ready', phaseId: 'readback'});
    }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('selects a configured graph project on task-author start in an ambiguous checkout', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    yield* f.fs.makeDirectory(f.path.join(f.repo, 'apps', 'alpha'), {recursive: true});
    yield* f.fs.makeDirectory(f.path.join(f.repo, 'apps', 'beta'), {recursive: true});
    yield* f.fs.writeFileString(
      f.path.join(f.repo, 'package.json'),
      JSON.stringify({private: true, workspaces: ['apps/*']}),
    );
    yield* f.fs.writeFileString(
      f.path.join(f.repo, 'apps', 'alpha', 'package.json'),
      JSON.stringify({name: '@fixture/alpha'}),
    );
    yield* f.fs.writeFileString(
      f.path.join(f.repo, 'apps', 'beta', 'package.json'),
      JSON.stringify({name: '@fixture/beta'}),
    );
    yield* f.fs.writeFileString(f.path.join(f.repo, 'apps', 'alpha', 'source.ts'), 'export const selected = true;\n');
    yield* f.fs.writeFileString(f.path.join(f.repo, 'apps', 'beta', 'source.ts'), 'export const other = true;\n');
    yield* runCommandEffect('git', ['-C', f.repo, 'add', '.']);
    yield* runCommandEffect('git', [
      '-C',
      f.repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'Graph projects',
    ]);
    const projects = A.map(['Alpha', 'Beta'], name => ({
      name,
      path: f.repo,
      seed: [],
      uri: `threadnote://resources/repos/${EffectString.toLowerCase(name)}`,
      graph: {closure: 'dependencies' as const, roots: [`apps/${EffectString.toLowerCase(name)}`]},
    }));
    yield* f.fs.writeFileString(f.config.manifestPath, JSON.stringify({version: 1, projects}));
    const contentFile = f.path.join(f.root, 'graph-spec-business.json');
    yield* f.fs.writeFileString(
      contentFile,
      JSON.stringify({...specBusiness, context: {...specBusiness.context, codeRefs: ['apps/alpha/source.ts']}}),
    );
    const request = {
      command: 'start',
      callerCwd: f.repo,
      featureName: 'Graph scope fixture',
      kind: 'spec',
      contentFile,
      installationTarget: 'codex',
    };
    const unselected = yield* runNativeTaskAuthoring(f.config, request).pipe(
      Effect.provideService(SystemInfo, f.scoped),
      Effect.result,
    );
    expect(unselected).toMatchObject({failure: {code: 'graph-scope-required'}});
    if (unselected._tag !== 'Failure') throw new Error('Expected ambiguous graph scope to block start');
    expect(unselected.failure.message).toContain('graphProject');
    expect(unselected.failure.message).toContain('--graph-project');
    expect(unselected.failure.message).toContain('Alpha');
    expect(unselected.failure.message).toContain('Beta');
    expect(unselected.failure.message).not.toContain(f.root);
    const index = yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home, project: projects[0]});
    expect(index.snapshot.state).toBe('ready');
    const selected = yield* f.author({...request, graphProject: ' alpha '});
    expect(selected.status).toBe('draft');
    const state = yield* readNativeWorkflowState(f.config, String(selected.runId));
    expect(state?.state.graphProject).toBe('Alpha');
    if (!state) throw new Error('Expected selected run state');
    const body = 'Outside selected graph.\n';
    const outside = yield* runWorkflowMemory(f.config, {
      protocolVersion: 1,
      action: 'create',
      bindingId: state.state.bindingId,
      operationId: 'outside-scope',
      artifactKey: 'outside',
      sourceRunId: state.state.runId,
      role: 'evidence',
      body,
      bodySha256: sha256HexSync(body),
      expectedRevision: null,
      storageKind: 'durable',
      codeRefs: ['apps/beta/source.ts'],
      citationPolicy: 'require-current',
    }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
    expect(outside).toMatchObject({failure: {failureCode: 'outside-project-graph'}});
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('reports field-specific schema failures on task-author start and save without changing state', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const validPlan = {
      ...planBusiness,
      requirements: specBusiness.requirements,
      phases: A.map(planBusiness.phases, phase => ({
        ...phase,
        acceptance: A.map(phase.acceptance, item => ({...item, scenarioIds: []})),
      })),
    };
    const invalidPlan = {...validPlan, phases: [{...validPlan.phases[0], affectedPaths: ['src/']}]};
    const marker = 'private-code-ref-marker';
    const oversizedRefsPlan = {
      ...validPlan,
      context: {...validPlan.context, codeRefs: A.makeBy(9, index => `${marker}/${index}.ts`)},
    };
    const invalidFile = f.path.join(f.root, 'invalid-plan.json');
    const validFile = f.path.join(f.root, 'valid-plan.json');
    const oversizedRefsFile = f.path.join(f.root, 'oversized-refs-plan.json');
    yield* f.fs.writeFileString(invalidFile, JSON.stringify(invalidPlan));
    yield* f.fs.writeFileString(validFile, JSON.stringify(validPlan));
    yield* f.fs.writeFileString(oversizedRefsFile, JSON.stringify(oversizedRefsPlan));
    const invalidStart = yield* f
      .author({
        command: 'start',
        featureName: 'Invalid path plan',
        kind: 'plan',
        contentFile: invalidFile,
        installationTarget: 'codex',
      })
      .pipe(Effect.result);
    expect(invalidStart).toMatchObject({failure: {code: 'invalid-content'}});
    if (invalidStart._tag !== 'Failure') throw new Error('Invalid plan unexpectedly started.');
    expect(JSON.stringify(invalidStart)).toContain('phases[0].affectedPaths[0]');
    expect(JSON.stringify(invalidStart)).toContain('a trailing separator');
    const invalidRunId =
      'task-' +
      EffectString.slice(
        0,
        48,
      )(sha256HexSync(workflowTitleSlug(f.path.basename(f.repo)) + '\n' + workflowTitleSlug('Invalid path plan')));
    expect(yield* readNativeWorkflowState(f.config, invalidRunId)).toBeUndefined();
    const draft = yield* f.author({
      command: 'start',
      featureName: 'Save path plan',
      kind: 'plan',
      contentFile: validFile,
      installationTarget: 'codex',
    });
    expect(draft.runId).toBeTruthy();
    const statePath = f.statePath(String(draft.runId));
    const before = yield* f.fs.readFileString(statePath);
    const invalidSave = yield* f
      .author({command: 'save', authoringRef: draft.authoringRef, contentFile: invalidFile})
      .pipe(Effect.result);
    expect(invalidSave).toMatchObject({failure: {code: 'invalid-content'}});
    if (invalidSave._tag !== 'Failure') throw new Error('Invalid plan unexpectedly saved.');
    expect(JSON.stringify(invalidSave)).toContain('phases[0].affectedPaths[0]');
    expect(JSON.stringify(invalidSave)).toContain('a trailing separator');
    const oversizedRefsSave = yield* f
      .author({command: 'save', authoringRef: draft.authoringRef, contentFile: oversizedRefsFile})
      .pipe(Effect.result);
    expect(oversizedRefsSave).toMatchObject({
      failure: {
        code: 'invalid-content',
        detail: {path: 'context.codeRefs', limit: 8},
        next: {tool: 'workflow_task_author', command: 'read'},
      },
    });
    expect(JSON.stringify(oversizedRefsSave)).not.toContain(marker);
    const kindFile = f.path.join(f.root, 'kind-plan.json');
    yield* f.fs.writeFileString(kindFile, JSON.stringify({...validPlan, kind: 'plan'}));
    const kindSave = yield* f
      .author({command: 'save', authoringRef: draft.authoringRef, contentFile: kindFile})
      .pipe(Effect.result);
    expect(kindSave).toMatchObject({failure: {code: 'invalid-content', detail: {path: 'kind'}}});
    expect(JSON.stringify(kindSave)).toContain('`kind`');
    const missingDecision = yield* runNativeTaskAuthoring(f.config, {
      command: 'decide',
      callerCwd: f.repo,
      authoringRef: draft.authoringRef,
      userResponse: 'I approve this plan.',
    }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
    expect(missingDecision).toMatchObject({failure: {code: 'invalid-request'}});
    if (missingDecision._tag !== 'Failure') throw new Error('A decision without userDecision was accepted.');
    expect(missingDecision.failure.message).toContain('decide');
    expect(missingDecision.failure.message).toContain('userDecision');
    expect(yield* f.fs.readFileString(statePath)).toBe(before);
    const openQuestionFile = f.path.join(f.root, 'open-question-plan.json');
    yield* f.fs.writeFileString(
      openQuestionFile,
      JSON.stringify({...validPlan, openQuestions: ['Which reader owns the retry path?']}),
    );
    const openDraft = yield* f.author({
      command: 'start',
      featureName: 'Open question plan',
      kind: 'plan',
      contentFile: openQuestionFile,
      installationTarget: 'codex',
    });
    const blocked = yield* f.author({
      command: 'decide',
      authoringRef: openDraft.authoringRef,
      userDecision: 'approve',
      userResponse: 'I approve this plan.',
      review: {outcome: 'accepted', blockingIssueCount: 0},
    });
    expect(blocked).toMatchObject({status: 'needs-planning', issues: [{path: 'openQuestions[0]'}]});
    yield* f.fs.writeFileString(openQuestionFile, JSON.stringify(validPlan));
    const resolved = yield* f.author({
      command: 'save',
      authoringRef: blocked.authoringRef,
      contentFile: openQuestionFile,
    });
    expect(resolved.status).toBe('draft');
    expect(
      yield* f.author({
        command: 'decide',
        authoringRef: resolved.authoringRef,
        userDecision: 'approve',
        userResponse: 'I approve the plan with its question resolved.',
        review: {outcome: 'accepted', blockingIssueCount: 0},
      }),
    ).toMatchObject({status: 'ready'});
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('admits commit delivery, recovers an unreviewed snapshot, and delivers reviewed source', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const file = f.path.join(f.root, 'commit-plan-business.json');
    const direct = {
      ...planBusiness,
      requirements: specBusiness.requirements,
      phases: A.map(planBusiness.phases, phase => ({
        ...phase,
        acceptance: A.map(phase.acceptance, item => ({...item, scenarioIds: []})),
      })),
    };
    yield* f.fs.writeFileString(file, JSON.stringify(direct));
    const draft = yield* f.author({
      command: 'start',
      featureName: 'Commit delivery task',
      kind: 'plan',
      contentFile: file,
      installationTarget: 'codex',
    });
    const read = yield* f.author({command: 'read', authoringRef: draft.authoringRef, detail: 'document'});
    expect(read.document).toMatchObject({title: direct.title, phases: [{id: 'readback'}]});
    const ready = yield* f.author({
      command: 'decide',
      authoringRef: read.authoringRef,
      userDecision: 'approve',
      userResponse: 'I approve this exact commit-delivery plan after its required independent review.',
      review: {outcome: 'accepted', blockingIssueCount: 0},
    });
    const bindings = {readback: {branch: 'main', baseBranch: 'main'}};
    const bindingsFile = f.path.join(f.root, 'commit-bindings.json');
    yield* f.fs.writeFileString(bindingsFile, JSON.stringify(bindings));
    const cli = Command.make('threadnote').pipe(
      Command.withSubcommands([makeNativeTaskAuthoringCommand(program => program(f.config))]),
    );
    yield* Command.runWith(cli, {version: 'fixture'})([
      'task-author',
      '--operation',
      'admit',
      '--caller-cwd',
      f.repo,
      '--authoring-ref',
      String(ready.authoringRef),
      '--delivery',
      'commit',
      '--bindings-file',
      bindingsFile,
    ]).pipe(provideTestLayer(cliLayer), Effect.provideService(SystemInfo, f.scoped));
    const admittedState = yield* readNativeWorkflowState(f.config, String(draft.runId));
    expect(admittedState?.state.cycle?.state.plan.delivery).toBe('commit');
    expect((yield* readNativeWorkflowState(f.config, String(draft.runId)))?.state.cycle?.state.plan).toMatchObject({
      delivery: 'commit',
      phases: [{id: 'readback', branch: 'main', baseBranch: 'main'}],
    });

    const runId = String(draft.runId);
    const action = (request: Record<string, unknown>) =>
      runNativeTaskAction(f.config, {runId, callerCwd: f.repo, ...request}).pipe(
        Effect.provideService(SystemInfo, f.scoped),
      );
    const task = yield* readNativeTaskView(f.config, {runId, callerCwd: f.repo});
    expect(task.next.action).toBe('implement');
    const begun = object(yield* action({command: 'begin', taskRef: String(task.taskRef)}));
    expect(begun.status).toBe('begun');
    const work = object(
      yield* action({
        command: 'work',
        packet: {
          capacity: {
            model: 'fixture-background',
            effort: 'low',
            selection: 'least-sufficient',
            risk: 'settled',
            reason: 'Exercise the one-phase commit workflow in a private fixture.',
            catalogEvidence: 'Synthetic local test capability record; not provider evidence.',
          },
          anchors: [{path: 'source.ts', pattern: 'export const fixture'}],
          ownership: ['source.ts'],
          checks: ['focused fixture check'],
        },
      }),
    );
    yield* f.fs.writeFileString(
      f.path.join(f.repo, 'source.ts'),
      'export const fixture = "first private candidate";\n',
    );
    const commit = (message: string) =>
      Effect.gen(function* () {
        yield* runCommandEffect('git', ['-C', f.repo, 'add', 'source.ts']);
        yield* runCommandEffect('git', [
          '-C',
          f.repo,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-m',
          message,
        ]);
      });
    yield* commit('First private candidate');
    const first = object(yield* action({command: 'record-snapshot', workRef: String(work.workRef)}));
    const firstRef = String(first.snapshotRef);

    yield* f.fs.writeFileString(
      f.path.join(f.repo, 'source.ts'),
      'export const fixture = "corrected private candidate";\n',
    );
    yield* commit('Corrected private candidate');
    const mcpSnapshot = (snapshot: Record<string, unknown>) =>
      f.mcp.invokeTool('workflow_task_snapshot', {runId, callerCwd: f.repo, snapshot}).pipe(
        Effect.provideService(SystemInfo, f.scoped),
        Effect.map(result => object(result)),
      );
    const beforeRecovery = yield* f.fs.readFileString(f.statePath(runId));
    const reason = 'Correct the candidate before any review and require a full independent review.';
    const recoveredEnvelope = yield* mcpSnapshot({command: 'supersede-unreviewed', snapshotRef: firstRef, reason});
    expect(recoveredEnvelope.isError).not.toBe(true);
    const recovered = object(recoveredEnvelope.structuredContent);
    expect(recovered).toMatchObject({status: 'recorded', replayed: false});
    expect(object(object(recovered.snapshot).snapshot)).toMatchObject({
      supersedes: object(object(first.snapshot).snapshot).snapshotId,
    });
    const afterRecovery = yield* f.fs.readFileString(f.statePath(runId));
    expect(afterRecovery).not.toBe(beforeRecovery);
    const replay = yield* mcpSnapshot({command: 'supersede-unreviewed', snapshotRef: firstRef, reason});
    expect(object(replay.structuredContent)).toMatchObject({
      status: 'recorded',
      replayed: true,
      snapshot: recovered.snapshot,
    });
    expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(afterRecovery);
    const staleRecovery = yield* f.mcp
      .invokeTool('workflow_task_snapshot', {
        runId,
        callerCwd: f.repo,
        snapshot: {
          command: 'supersede-unreviewed',
          snapshotRef: firstRef,
          reason: reason + ' changed after admission',
        },
      })
      .pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
    expect(staleRecovery).toMatchObject({failure: {code: 'stale-snapshot-ref'}});
    expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(afterRecovery);

    const snapshotRef = String(recovered.snapshotRef);
    const report = {
      mode: 'full',
      selected: ['correctness', 'simplicity'],
      lanes: [
        {name: 'correctness', status: 'complete'},
        {name: 'simplicity', status: 'complete'},
      ],
      findings: [],
    };
    yield* action({command: 'record-review', snapshotRef, report});
    const validation = object(
      yield* action({
        command: 'record-validation',
        snapshotRef,
        validation: {
          checks: [
            {command: 'private fixture check', result: 'passed', evidence: 'The exact corrected fixture tree passed.'},
          ],
          acceptance: [
            {
              criterion: 'Complete value is returned.',
              result: 'passed',
              evidence: 'The canonical business-admitted plan completed.',
            },
          ],
        },
      }),
    );
    const validationRef = String(validation.validationRef);
    const evidence = 'Synthetic private fixture commit evidence; not a provider or human authentication claim.';
    const deliveredEnvelope = object(
      yield* f.mcp
        .invokeTool('workflow_task_deliver', {
          runId,
          callerCwd: f.repo,
          delivery: {command: 'commit', validationRef, commitEvidence: evidence},
        })
        .pipe(Effect.provideService(SystemInfo, f.scoped)),
    );
    expect(deliveredEnvelope.isError).not.toBe(true);
    expect(object(deliveredEnvelope.structuredContent)).toMatchObject({
      status: 'delivered',
      replayed: false,
      receipt: {delivery: 'commit', commitEvidence: evidence},
    });
    const stateAfterDelivery = yield* f.fs.readFileString(f.statePath(runId));
    const replayed = object(
      yield* f.mcp
        .invokeTool('workflow_task_deliver', {
          runId,
          callerCwd: f.repo,
          delivery: {command: 'commit', validationRef, commitEvidence: evidence},
        })
        .pipe(Effect.provideService(SystemInfo, f.scoped)),
    );
    expect(object(replayed.structuredContent)).toMatchObject({status: 'delivered', replayed: true});
    expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(stateAfterDelivery);
    const invalidFinish = yield* action({command: 'finish'}).pipe(Effect.result);
    expect(invalidFinish).toMatchObject({failure: {code: 'invalid-request'}});
    expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(stateAfterDelivery);
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect(
  'background semantic authoring replays one durable job identity without claiming pending work completed',
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const file = f.path.join(f.root, 'background-spec.json');
      yield* f.fs.writeFileString(file, JSON.stringify(specBusiness));
      const start = {
        command: 'start',
        featureName: 'Background semantic authoring',
        kind: 'spec',
        contentFile: file,
        installationTarget: 'codex',
        saveMode: 'background',
      };
      const first = yield* f.author(start).pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false));
      expect(first.status).toBe('accepted');
      expect(String(first.jobRef)).toMatch(/^authorjob-v1\./u);
      const statePath = f.statePath(String(first.runId));
      const stateAfterAdmission = yield* f.fs.readFileString(statePath);
      const replay = yield* f.author(start).pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false));
      expect(replay.jobRef).toBe(first.jobRef);
      expect(yield* f.fs.readFileString(statePath)).toBe(stateAfterAdmission);
      const status = yield* f.author({command: 'job', jobRef: first.jobRef, operation: 'status'});
      expect(status).toMatchObject({status: 'accepted', jobRef: first.jobRef});
      const pendingResult = yield* f.author({command: 'job', jobRef: first.jobRef, operation: 'result'});
      expect(pendingResult).toMatchObject({status: 'accepted', jobRef: first.jobRef});
      expect(pendingResult).not.toHaveProperty('authoring');
    }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('rejects same-basename foreign job continuations without changing canonical run or job bytes', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const file = f.path.join(f.root, 'foreign-job-spec.json');
    yield* f.fs.writeFileString(file, JSON.stringify(specBusiness));
    const accepted = yield* f
      .author({
        command: 'start',
        featureName: 'Foreign job owner binding',
        kind: 'spec',
        contentFile: file,
        installationTarget: 'codex',
        saveMode: 'background',
      })
      .pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false));
    const runId = String(accepted.runId);
    const jobRef = String(accepted.jobRef);
    const jobPayload = object(
      JSON.parse(
        Buffer.from(
          EffectString.replaceAll(
            '_',
            '/',
          )(EffectString.replaceAll('-', '+')(EffectString.slice('authorjob-v1.'.length)(jobRef))),
          'base64',
        ).toString('utf8'),
      ),
    );
    const run = yield* readNativeWorkflowState(f.config, runId);
    if (!run) throw new Error('The submitted job has no native run.');
    const foreignRepo = f.path.join(f.root, 'foreign', 'repo');
    yield* f.fs.makeDirectory(foreignRepo, {recursive: true});
    yield* f.fs.writeFileString(f.path.join(foreignRepo, 'source.ts'), 'export const foreign = true;\n');
    yield* runCommandEffect('git', ['init', '--initial-branch=main', foreignRepo]);
    const foreignSystem = {...f.scoped, currentDirectory: () => foreignRepo};
    const jobDirectory = f.path.join(f.home, 'workflow-automations', 'native-v1', 'jobs', runId);
    const snapshotJobFiles = () => snapshotAuthoringJobFiles(f, jobDirectory);
    const beforeRun = yield* f.fs.readFileString(f.statePath(runId));
    const beforeJobs = yield* snapshotJobFiles();
    const operations = ['status', 'result', 'cancel', 'resume'] as const;
    for (const operation of operations) {
      const foreignAttempt = yield* runNativeTaskAuthoring(f.config, {
        command: 'job',
        callerCwd: foreignRepo,
        jobRef,
        operation,
      }).pipe(Effect.provideService(SystemInfo, foreignSystem), Effect.result);
      expect(foreignAttempt).toMatchObject({failure: {code: 'binding-drift'}});
      const lowLevelAttempt = yield* runNativeJob(
        f.config,
        {
          protocolVersion: 1,
          executorVersion: 1,
          action: 'job',
          command: operation,
          runId,
          generation: run.state.generation,
          jobId: jobPayload.jobId,
        },
        () => Effect.void,
      ).pipe(Effect.provideService(SystemInfo, foreignSystem), Effect.result);
      expect(lowLevelAttempt).toMatchObject({failure: {code: 'binding-drift'}});
      expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(beforeRun);
      expect(yield* snapshotJobFiles()).toEqual(beforeJobs);
    }
    expect(yield* f.author({command: 'job', jobRef, operation: 'status'})).toMatchObject({
      status: 'accepted',
      jobRef,
    });
    const ownerResumeWithoutTarget = yield* f.author({command: 'job', jobRef, operation: 'resume'}).pipe(Effect.result);
    expect(ownerResumeWithoutTarget).toMatchObject({failure: {code: 'needs-resources'}});
    expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(beforeRun);
    expect(yield* snapshotJobFiles()).toEqual(beforeJobs);
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('reads accepted authoring job progress while native run and journal writers are held', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const file = f.path.join(f.root, 'held-run-lock-spec.json');
    yield* f.fs.writeFileString(file, JSON.stringify(specBusiness));
    const accepted = yield* f
      .author({
        command: 'start',
        featureName: 'Held run lock status',
        kind: 'spec',
        contentFile: file,
        installationTarget: 'codex',
        saveMode: 'background',
      })
      .pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false));
    const runId = String(accepted.runId);
    const jobRef = String(accepted.jobRef);
    const status = yield* withNativeWorkflowLock(
      f.config,
      runId,
      false,
      f.author({command: 'job', jobRef, operation: 'status'}),
    );
    expect(status).toMatchObject({status: 'accepted', jobRef});
    const admitted = yield* readNativeWorkflowState(f.config, runId);
    if (!admitted) throw new Error('The accepted job has no native run.');
    const job = object(accepted.job);
    const receipt = f.path.join(
      yield* f.fs.realPath(f.home),
      'workflow-automations',
      'native-v1',
      'jobs',
      runId,
      String(job.jobId) + '.json',
    );
    const progress = {verifiedOperations: 2, rootVerified: false, stage: 'canonical-work', lastProgressAt: 23};
    yield* f.fs.writeFileString(
      receipt,
      JSON.stringify({
        ...object(JSON.parse(yield* f.fs.readFileString(receipt))),
        status: 'running',
        started: true,
        progress,
      }),
    );
    const beforeReceipt = yield* f.fs.readFileString(receipt);
    const acquired = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    // Fork from the unlocked caller so readers cannot inherit the writer's reentrant lock capability.
    const writer = yield* withWorkflowLock(
      f.config,
      admitted.state.bindingId,
      Effect.gen(function* () {
        yield* Deferred.succeed(acquired, undefined);
        yield* Deferred.await(release);
      }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(acquired).pipe(Effect.timeout('5 seconds'));
    yield* Effect.gen(function* () {
      for (const operation of ['status', 'result']) {
        const response = yield* f.author({command: 'job', jobRef, operation}).pipe(Effect.timeout('5 seconds'));
        expect(response).toMatchObject({status: 'running', jobRef, job: {progress}});
        expect(response).not.toHaveProperty('authoring');
      }
      expect(Option.isNone(yield* Deferred.poll(release))).toBe(true);
      expect(yield* f.fs.readFileString(receipt)).toBe(beforeReceipt);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    yield* Fiber.join(writer);
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect(
  'resumes an accepted authoring job after its enabled target updates, while rejecting changed retained bytes',
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const file = f.path.join(f.root, 'generation-job-spec.json');
      yield* f.fs.writeFileString(file, JSON.stringify(specBusiness));
      const accepted = yield* f
        .author({
          command: 'start',
          featureName: 'Resume generation binding',
          kind: 'spec',
          contentFile: file,
          installationTarget: 'codex',
          saveMode: 'background',
        })
        .pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false));
      const runId = String(accepted.runId);
      const jobRef = String(accepted.jobRef);
      const admitted = yield* readNativeWorkflowState(f.config, runId);
      if (!admitted) throw new Error('The submitted job has no native run.');
      const jobDirectory = f.path.join(f.home, 'workflow-automations', 'native-v1', 'jobs', runId);
      const snapshotJobFiles = () => snapshotAuthoringJobFiles(f, jobDirectory);

      const sourceRoot = f.path.join(f.root, 'updated-skill-source');
      const currentSource = Bun.fileURLToPath(new URL('../../../../', import.meta.url));
      const sourceBundle = yield* loadDevSkillsBundleAt(currentSource, '5.3.0-beta.7', false);
      const changedSkillPath = 'dev-spec/SKILL.md';
      for (const [key, encoded] of EffectRecord.toEntries(sourceBundle.files)) {
        const destination = f.path.join(sourceRoot, 'config', 'agent-skills', key);
        yield* f.fs.makeDirectory(f.path.dirname(destination), {recursive: true});
        const content = Buffer.from(encoded, 'base64');
        yield* f.fs.writeFile(
          destination,
          key === changedSkillPath ? Buffer.concat([content, Buffer.from('\nUpdated test generation.\n')]) : content,
        );
      }
      const inventory = {
        schemaVersion: sourceBundle.manifest.schemaVersion,
        nativeRequirements: sourceBundle.manifest.nativeRequirements,
        workflowProtocol: sourceBundle.manifest.workflowProtocol,
        stateSchema: sourceBundle.manifest.stateSchema,
        minimumRuntime: sourceBundle.manifest.minimumRuntime,
        skills: sourceBundle.manifest.skills,
      };
      yield* f.fs.makeDirectory(f.path.join(sourceRoot, 'config'), {recursive: true});
      yield* f.fs.writeFileString(f.path.join(sourceRoot, 'config', 'dev-skills.json'), JSON.stringify(inventory));
      const updatedSource = {root: sourceRoot, runtimeVersion: sourceBundle.manifest.releaseVersion};
      const updated = yield* applyDevSkills(f.config, 'update', {agent: 'codex'}).pipe(
        Effect.provideService(SystemInfo, f.scoped),
        Effect.provideService(DevSkillsSource, updatedSource),
      );
      expect(updated.applied).toBe(true);
      const installed = yield* statusDevSkills(f.config, {agent: 'codex'}).pipe(
        Effect.provideService(SystemInfo, f.scoped),
        Effect.provideService(DevSkillsSource, updatedSource),
      );
      expect(installed.targets).toHaveLength(1);
      expect(installed.targets[0]).toMatchObject({
        enrolled: true,
        enabled: true,
        installationState: 'current',
        installedDigest: installed.bundle.digest,
      });
      expect(installed.bundle.digest).not.toBe(admitted.state.generation);

      expect(yield* f.author({command: 'job', jobRef, operation: 'status'})).toMatchObject({
        status: 'accepted',
        jobRef,
      });
      expect(yield* f.author({command: 'job', jobRef, operation: 'cancel'})).toMatchObject({
        status: 'accepted',
        jobRef,
        job: expect.objectContaining({stopRequested: true}),
      });

      const beforeResumeRun = yield* f.fs.readFileString(f.statePath(runId));
      const executor = yield* CommandExecutor;
      let spawnCalls = 0;
      const observedExecutor = CommandExecutor.of({
        ...executor,
        spawnDetached: () =>
          Effect.sync(() => {
            spawnCalls += 1;
            return false;
          }),
      });
      const resumed = yield* f
        .author({command: 'job', jobRef, operation: 'resume', installationTarget: 'codex'})
        .pipe(
          Effect.provideService(DevSkillsSource, updatedSource),
          Effect.provideService(CommandExecutor, observedExecutor),
          Effect.provideService(CurrentNativeJobAutoLaunch, false),
        );
      expect(resumed).toMatchObject({status: 'accepted', jobRef, job: {stopRequested: false}});
      const resumedWithUpdateAvailable = yield* f
        .author({command: 'job', jobRef, operation: 'resume', installationTarget: 'codex'})
        .pipe(
          Effect.provideService(CommandExecutor, observedExecutor),
          Effect.provideService(CurrentNativeJobAutoLaunch, false),
        );
      expect(resumedWithUpdateAvailable).toMatchObject({status: 'accepted', jobRef});
      expect(spawnCalls).toBe(0);
      expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(beforeResumeRun);
      const retainedFile = f.path.join(
        installed.targets[0].target.skillRoot,
        '.threadnote-dev-skills',
        'generations',
        admitted.state.generation,
        changedSkillPath,
      );
      yield* f.fs.writeFileString(retainedFile, 'Changed retained generation.\n');
      const beforeTamperedResume = yield* snapshotJobFiles();
      const tampered = yield* f
        .author({command: 'job', jobRef, operation: 'resume', installationTarget: 'codex'})
        .pipe(Effect.provideService(DevSkillsSource, updatedSource), Effect.result);
      expect(tampered).toMatchObject({failure: {code: 'needs-resources'}});
      expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(beforeResumeRun);
      expect(yield* snapshotJobFiles()).toEqual(beforeTamperedResume);
    }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect(
  'runs background semantic authoring in an owned real worker process and verifies its canonical readback',
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const system = yield* SystemInfo;
      const expectedWorkerCwd = yield* f.fs.realPath(f.repo);
      const executor = yield* CommandExecutor;
      const environmentPolicy = yield* ChildEnvironmentPolicy;
      const executablePath = yield* f.fs.realPath(system.executablePath);
      const developmentEntrypoint = yield* f.fs.realPath(system.developmentEntrypoint);
      const expectedEntrypoint = yield* f.fs.realPath(
        Bun.fileURLToPath(new URL('../../src/standalone.ts', import.meta.url)),
      );
      const expectedExecutable = yield* f.fs.realPath(process.execPath);
      expect(executablePath).toBe(expectedExecutable);
      expect(developmentEntrypoint).toBe(expectedEntrypoint);
      const executableDigest = sha256HexSync(yield* f.fs.readFile(executablePath));
      const entrypointDigest = sha256HexSync(yield* f.fs.readFile(developmentEntrypoint));
      type OwnedWorker = {
        readonly child: ReturnType<typeof Bun.spawn>;
        readonly executable: string;
        readonly args: readonly string[];
        readonly cwd: string | undefined;
        readonly env: NodeJS.ProcessEnv | undefined;
        readonly processStartIdentity: string | undefined;
      };
      const ownedWorkers = yield* Ref.make<readonly OwnedWorker[]>([]);
      const bodySucceeded = yield* Ref.make(false);
      const processStartIdentity = (pid: number, remaining: number): Effect.Effect<string | undefined> =>
        (
          system.canonicalProcessStartIdentity?.(pid) ?? Effect.void.pipe(Effect.as(undefined as string | undefined))
        ).pipe(
          Effect.filterOrElse(
            identity => identity !== undefined || remaining <= 0,
            () => Effect.sleep('10 millis').pipe(Effect.flatMap(() => processStartIdentity(pid, remaining - 1))),
          ),
        );
      const adapter = CommandExecutor.of({
        ...executor,
        spawnDetached: (executable, args, options) =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              const env = commandEnvironment(executable, options?.env, system.environment(), environmentPolicy);
              const child = yield* Effect.sync(() =>
                Bun.spawn([executable, ...args], {
                  cwd: options?.cwd,
                  env,
                  detached: true,
                  stdin: 'ignore',
                  stdout: 'ignore',
                  stderr: 'ignore',
                }),
              );
              const entry: OwnedWorker = {
                child,
                executable,
                args: [...args],
                cwd: options?.cwd,
                env,
                processStartIdentity: undefined,
              };
              yield* Ref.update(ownedWorkers, current => [...current, entry]);
              const childIdentity = yield* processStartIdentity(child.pid, 20);
              const updated: OwnedWorker = {...entry, processStartIdentity: childIdentity};
              yield* Ref.update(ownedWorkers, current =>
                A.map(current, item => (item.child === child ? updated : item)),
              );
              return childIdentity !== undefined;
            }).pipe(Effect.catchCause(() => Effect.succeed(false))),
          ),
      });
      const author = (input: object) => f.author(input).pipe(Effect.provideService(CommandExecutor, adapter));
      const finalDiagnostic = yield* Ref.make<
        | (() => Effect.Effect<
            void,
            never,
            | CodeGraphQueryService
            | CodeGraphStore
            | CommandExecutor
            | FileSystem.FileSystem
            | Path.Path
            | ResourceStore
            | SecureRandom.SecureRandom
            | SystemInfo
          >)
        | undefined
      >(undefined);
      const safeWrite = (line: string) =>
        Effect.sync(() => {
          try {
            process.stdout.write(`${line}\n`);
          } catch {
            // Diagnostic output must not replace the primary worker outcome.
          }
        });

      const file = f.path.join(f.root, 'spawned-background-spec.json');
      yield* f.fs.writeFileString(file, JSON.stringify(specBusiness));
      const start = {
        command: 'start',
        featureName: 'Spawned background authoring',
        kind: 'spec',
        contentFile: file,
        installationTarget: 'codex',
        saveMode: 'background',
      };
      const useWorker = Effect.gen(function* () {
        // CurrentNativeJobAutoLaunch defaults to true; the wrapper observes and owns its real OS child.
        const accepted = yield* author(start);
        const acceptedJob = object(accepted.job);
        const runId = typeof accepted.runId === 'string' ? accepted.runId : undefined;
        const jobId = typeof acceptedJob.jobId === 'string' ? acceptedJob.jobId : undefined;
        const jobRef = typeof accepted.jobRef === 'string' ? accepted.jobRef : undefined;
        const generation = typeof acceptedJob.generation === 'string' ? acceptedJob.generation : undefined;
        const safeId = (value: string | undefined) =>
          value !== undefined &&
          /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value) &&
          !EffectString.includes('..')(value);
        const knownIdentity = safeId(runId) && safeId(jobId);
        const launch = (yield* Ref.get(ownedWorkers))[0];
        const statePath = knownIdentity && runId ? f.statePath(runId) : undefined;
        const jobPath =
          knownIdentity && runId && jobId
            ? f.path.join(f.home, 'workflow-automations', 'native-v1', 'jobs', runId, `${jobId}.json`)
            : undefined;
        const inputPath = jobPath ? `${jobPath}.input.json` : undefined;
        const lockPath = jobPath ? `${jobPath}.worker.lock` : undefined;
        const lastResult = yield* Ref.make<Record<string, unknown>>(accepted);
        const primaryFailureCode = yield* Ref.make<string | undefined>(undefined);
        const failureReason = yield* Ref.make('worker-test-failed-or-interrupted');
        const asRecord = (value: unknown): Record<string, unknown> =>
          typeof value === 'object' && value !== null && !EffectArray.isArray(value)
            ? EffectRecord.fromEntries(EffectRecord.toEntries(value))
            : {};
        const parseRecord = (value: string | undefined) => {
          try {
            return value ? asRecord(JSON.parse(value)) : {};
          } catch {
            return {};
          }
        };
        const finiteJobStatus = (value: unknown) =>
          value === 'accepted' ||
          value === 'running' ||
          value === 'completed' ||
          value === 'failed' ||
          value === 'blocked-with-progress' ||
          value === 'stopped-with-progress'
            ? value
            : undefined;
        // Project the durable worker error into a closed, non-text diagnostic.
        // Never emit the receipt's arbitrary code or any free-form receipt field.
        const finiteFailure = (value: unknown) => {
          if (typeof value !== 'string') return {code: 'unknown', stage: 'unknown'};
          const stages: Record<string, string> = {
            'job-controller-drift': 'controller-check',
            'job-target-drift': 'target-check',
            'job-closeout-drift': 'closeout-check',
            'job-source-drift': 'source-check',
            'source-drift': 'source-check',
            'job-capability': 'admission-or-witness-check',
            'invalid-job-state': 'input-or-request-check',
            'job-busy': 'lock-acquisition',
            'job-stopped': 'cancellation-boundary',
            'binding-drift': 'authoring-dispatch',
            'revision-conflict': 'authoring-dispatch',
            'not-ready': 'authoring-dispatch',
            'job-failed': 'untyped-dispatch-failure',
          };
          const stage = stages[value];
          return stage ? {code: value, stage} : {code: 'other-known-or-unknown', stage: 'unknown'};
        };
        const captureAfterExit = () =>
          Effect.gen(function* () {
            if (!knownIdentity || !jobPath || !inputPath || !lockPath || !runId || !jobId) {
              yield* safeWrite(
                `THREADNOTE_P4_REAL_JOB_DIAGNOSTIC ${JSON.stringify({version: 2, reason: 'job-identity-unavailable', fileCapture: 'skipped'})}`,
              );
              return;
            }
            const last = yield* Ref.get(lastResult);
            const failureCode = yield* Ref.get(primaryFailureCode);
            const reason = yield* Ref.get(failureReason);
            const lowerStatus = generation
              ? yield* Effect.result(
                  runNativeJob(
                    f.config,
                    {
                      protocolVersion: 1,
                      executorVersion: 1,
                      action: 'job',
                      command: 'status',
                      runId,
                      jobId,
                      generation,
                    },
                    () => Effect.void,
                  ),
                )
              : undefined;
            const typedStatus = lowerStatus
              ? lowerStatus._tag === 'Success'
                ? asRecord(lowerStatus.success)
                : {
                    code: 'job-status-unavailable',
                  }
              : undefined;
            const [receiptBytes, inputBytes, lockBytes, lockExists] = yield* Effect.all([
              f.fs.readFileString(jobPath).pipe(Effect.option),
              f.fs.readFileString(inputPath).pipe(Effect.option),
              f.fs.readFileString(lockPath).pipe(Effect.option),
              f.fs.exists(lockPath).pipe(Effect.option),
            ]);
            const receiptText = Option.getOrUndefined(receiptBytes);
            const inputText = Option.getOrUndefined(inputBytes);
            const lockText = Option.getOrUndefined(lockBytes);
            const receipt = parseRecord(receiptText);
            const failure = finiteFailure(receipt.code);
            const admittedInput = parseRecord(inputText);
            const admittedDocument = asRecord(asRecord(admittedInput.work).document);
            const controller = yield* readNativeWorkflowState(f.config, runId).pipe(Effect.option);
            const controllerState = Option.getOrUndefined(controller)?.state;
            const documentIdMatches =
              typeof admittedDocument.id === 'string' &&
              controllerState !== undefined &&
              admittedDocument.id === controllerState.featureId;
            const documentProjectMatches =
              typeof admittedDocument.project === 'string' &&
              controllerState !== undefined &&
              admittedDocument.project === controllerState.project;
            const bindingPredicate =
              failure.code === 'binding-drift'
                ? documentIdMatches && documentProjectMatches
                  ? 'document-identity-matches'
                  : documentIdMatches
                    ? 'document-project-mismatch'
                    : documentProjectMatches
                      ? 'document-feature-id-mismatch'
                      : controllerState &&
                          typeof admittedDocument.id === 'string' &&
                          typeof admittedDocument.project === 'string'
                        ? 'document-feature-id-and-project-mismatch'
                        : 'identity-comparison-unavailable'
                : undefined;
            const responseJob = asRecord(last.job);
            const typedStatusJob = asRecord(typedStatus);
            const body = {
              version: 2,
              reason,
              runId,
              jobId,
              privateHome: f.home,
              privateManifest: launch?.env?.THREADNOTE_MANIFEST,
              primaryFailureCode: failureCode ? 'typed-failure' : undefined,
              lastResult: {
                status: finiteJobStatus(last.status),
                jobStatus: finiteJobStatus(responseJob.status),
                stopRequested: responseJob.stopRequested === true,
                progress: responseJob.progress,
              },
              typedStatus: {
                status: finiteJobStatus(typedStatusJob.status),
                progress: typedStatusJob.progress,
              },
              receipt: receiptText
                ? {
                    sha256: sha256HexSync(receiptText),
                    status: finiteJobStatus(receipt.status),
                    failure,
                    bindingPredicate,
                    started: receipt.started === true,
                    stopRequested: receipt.stopRequested === true,
                  }
                : {available: false},
              input: inputText ? {sha256: sha256HexSync(inputText)} : {available: false},
              workerLock: {
                checked: Option.isSome(lockExists),
                exists: Option.getOrUndefined(lockExists),
                sha256: lockText ? sha256HexSync(lockText) : undefined,
              },
            };
            yield* safeWrite(`THREADNOTE_P4_REAL_JOB_DIAGNOSTIC ${JSON.stringify(body)}`);
          }).pipe(
            Effect.timeoutOption('3 seconds'),
            Effect.flatMap(result =>
              Option.isSome(result)
                ? Effect.void
                : safeWrite(
                    `THREADNOTE_P4_REAL_JOB_DIAGNOSTIC ${JSON.stringify({version: 2, capture: 'timed-out', fileCapture: 'incomplete'})}`,
                  ),
            ),
            Effect.catchCauseIf(
              cause => !Cause.hasInterrupts(cause),
              () => safeWrite(`THREADNOTE_P4_REAL_JOB_DIAGNOSTIC ${JSON.stringify({version: 2, capture: 'failed'})}`),
            ),
          );
        if (knownIdentity) yield* Ref.set(finalDiagnostic, captureAfterExit);
        expect(accepted.status).toBe('accepted');
        expect(jobRef).toMatch(/^authorjob-v1\./u);
        expect(knownIdentity).toBe(true);
        const exactRunId = runId!;
        const exactJobId = jobId!;
        const exactJobRef = jobRef!;
        const exactStatePath = statePath!;
        expect(launch).toBeDefined();
        expect(yield* Ref.get(ownedWorkers)).toHaveLength(1);
        expect(launch?.executable).toBe(system.executablePath);
        expect(launch?.cwd).toBe(expectedWorkerCwd);
        expect(launch?.args).toEqual([
          system.developmentEntrypoint,
          'workflow-automation',
          'job-worker',
          '--run-id',
          exactRunId,
          '--job-id',
          exactJobId,
        ]);
        expect(launch?.env?.THREADNOTE_HOME).toBe(f.home);
        expect(launch?.env?.THREADNOTE_MANIFEST).toBe(f.config.manifestPath);
        expect(launch?.env?.THREADNOTE_ACCOUNT).toBe(f.config.account);
        expect(launch?.env?.THREADNOTE_USER).toBe(f.config.user);
        expect(launch?.env?.THREADNOTE_AGENT_ID).toBe(f.config.agentId);
        expect(launch?.processStartIdentity).toBeDefined();
        process.stdout.write(
          `THREADNOTE_P4_REAL_JOB_LAUNCH ${JSON.stringify({
            executable: launch?.executable,
            executableSha256: executableDigest,
            entrypoint: system.developmentEntrypoint,
            entrypointSha256: entrypointDigest,
            args: launch?.args,
            privateHome: f.home,
            privateManifest: launch?.env?.THREADNOTE_MANIFEST,
            runId,
            jobId,
            pid: launch?.child.pid,
            processStartIdentitySha256: launch?.processStartIdentity
              ? sha256HexSync(launch.processStartIdentity)
              : undefined,
          })}\n`,
        );

        const pollStartedAt = Number(yield* Clock.monotonicTimeNanos);
        const waitForCanonicalResult = (): ReturnType<typeof author> =>
          author({command: 'job', jobRef: exactJobRef, operation: 'result'}).pipe(
            // The worker may advance the run between the public read's two revisions.
            // Retry only its typed optimistic-read conflict, with the same continuation
            // and the existing overall polling deadline; every other failure stays fatal.
            Effect.catchIf(
              error => Schema.is(WorkflowAutomationError)(error) && error.code === 'state-conflict',
              error =>
                Clock.monotonicTimeNanos.pipe(
                  Effect.flatMap(now =>
                    Number(now) - pollStartedAt < 10_000_000_000
                      ? safeWrite('THREADNOTE_P4_REAL_JOB_RETRY {"code":"state-conflict"}').pipe(
                          Effect.andThen(Effect.sleep('100 millis')),
                          Effect.flatMap(waitForCanonicalResult),
                        )
                      : Effect.fail(error),
                  ),
                ),
            ),
            Effect.tap(result => Ref.set(lastResult, result)),
            Effect.tapCause(cause => {
              if (Cause.hasInterrupts(cause)) return Effect.void;
              const typedError = Option.getOrUndefined(Cause.findErrorOption(cause));
              return Ref.set(primaryFailureCode, typedError ? 'typed-failure' : 'mcp-result-error').pipe(
                Effect.andThen(Ref.set(failureReason, 'mcp-result-error')),
              );
            }),
            Effect.flatMap(result => {
              if (result.status === 'completed' && result.authoring) return Effect.succeed(result);
              const jobStatus = finiteJobStatus(asRecord(result.job).status);
              if (
                jobStatus === 'failed' ||
                jobStatus === 'blocked-with-progress' ||
                jobStatus === 'stopped-with-progress' ||
                jobStatus === 'completed'
              ) {
                const terminalReason = `terminal-${jobStatus}`;
                return Ref.set(failureReason, terminalReason).pipe(
                  Effect.andThen(
                    Effect.fail(
                      WorkflowAutomationError.make({
                        code: 'test-worker-terminal',
                        message: `Spawned authoring worker returned ${terminalReason}.`,
                      }),
                    ),
                  ),
                );
              }
              return Clock.monotonicTimeNanos.pipe(
                Effect.flatMap(now =>
                  Number(now) - pollStartedAt >= 10_000_000_000
                    ? Ref.set(failureReason, 'bounded-result-deadline').pipe(
                        Effect.andThen(
                          Effect.fail(
                            WorkflowAutomationError.make({
                              code: 'test-worker-incomplete',
                              message:
                                'Spawned authoring worker remained nonterminal past the fixture diagnostic deadline.',
                            }),
                          ),
                        ),
                      )
                    : Effect.sleep('100 millis').pipe(Effect.flatMap(waitForCanonicalResult)),
                ),
              );
            }),
          );
        const completed = yield* waitForCanonicalResult();
        expect(completed.jobRef).toBe(exactJobRef);
        const authoring = object(completed.authoring);
        expect(authoring.status).toBe('draft');
        const canonical = yield* Schema.decodeUnknownEffect(NativeAuthoringSpecDocumentSchema)(authoring.document);
        expect(canonical.title).toBe(specBusiness.title);
        expect(canonical.objective).toBe(specBusiness.objective);
        expect(canonical.scenarios).toEqual(specBusiness.scenarios);
        expect(authoring.documentHash).toBe(nativeAuthoringDigest(canonical));

        const completedState = yield* f.fs.readFileString(exactStatePath);
        const completedReceipt = yield* f.fs.readFileString(jobPath!);
        const completedInput = yield* f.fs.readFileString(inputPath!);
        const completedController = yield* readNativeWorkflowState(f.config, exactRunId);
        expect(
          A.filter(
            completedController?.state.operations ?? [],
            operation => operation.intent.role === 'authoring-root',
          ),
        ).toHaveLength(1);
        const replay = yield* author(start);
        expect(replay).toMatchObject({
          status: 'draft',
          runId: exactRunId,
          replayed: true,
          authoringRef: authoring.authoringRef,
          documentHash: nativeAuthoringDigest(canonical),
        });
        expect(yield* f.fs.readFileString(exactStatePath)).toBe(completedState);
        const resultReplay = yield* author({command: 'job', jobRef: exactJobRef, operation: 'result'});
        expect(resultReplay.status).toBe('completed');
        expect(resultReplay.jobRef).toBe(exactJobRef);
        expect(object(resultReplay.job).jobId).toBe(exactJobId);
        expect(object(resultReplay.authoring).document).toEqual(authoring.document);
        const status = yield* author({command: 'job', jobRef: exactJobRef, operation: 'status'});
        expect(status).toMatchObject({status: 'completed', jobRef: exactJobRef});
        expect(yield* author({command: 'job', jobRef: exactJobRef, operation: 'cancel'})).toMatchObject({
          status: 'completed',
          jobRef: exactJobRef,
        });
        expect(
          yield* author({
            command: 'job',
            jobRef: exactJobRef,
            operation: 'resume',
            installationTarget: 'codex',
          }),
        ).toMatchObject({
          status: 'completed',
          jobRef: exactJobRef,
        });
        const readback = yield* author({command: 'read', authoringRef: authoring.authoringRef, detail: 'document'});
        expect(readback.document).toEqual(authoring.document);
        expect(yield* f.fs.readFileString(exactStatePath)).toBe(completedState);
        expect(yield* f.fs.readFileString(jobPath!)).toBe(completedReceipt);
        expect(yield* f.fs.readFileString(inputPath!)).toBe(completedInput);
        expect(yield* Ref.get(ownedWorkers)).toHaveLength(1);
        yield* Ref.set(bodySucceeded, true);
      });
      const cleanup = Effect.gen(function* () {
        const workers = yield* Ref.get(ownedWorkers);
        let cleanupFailed = false;
        let allOwnedExitsObserved = workers.length > 0;
        for (const worker of workers) {
          const exited = Effect.tryPromise({
            try: () => worker.child.exited,
            catch: error => WorkflowAutomationError.make({code: 'test-worker-exit', message: String(error)}),
          }).pipe(Effect.timeoutOption('5 seconds'));
          let exitCode = Option.getOrUndefined(yield* exited);
          let forced: string | undefined;
          if (exitCode === undefined) {
            forced = 'SIGTERM';
            yield* Effect.try({try: () => worker.child.kill('SIGTERM'), catch: () => undefined});
            exitCode = Option.getOrUndefined(
              yield* Effect.tryPromise({
                try: () => worker.child.exited,
                catch: error => WorkflowAutomationError.make({code: 'test-worker-exit', message: String(error)}),
              }).pipe(Effect.timeoutOption('3 seconds')),
            );
          }
          if (exitCode === undefined) {
            forced = 'SIGKILL';
            yield* Effect.try({try: () => worker.child.kill('SIGKILL'), catch: () => undefined});
            exitCode = Option.getOrUndefined(
              yield* Effect.tryPromise({
                try: () => worker.child.exited,
                catch: error => WorkflowAutomationError.make({code: 'test-worker-exit', message: String(error)}),
              }).pipe(Effect.timeoutOption('3 seconds')),
            );
          }
          const exitEvidence = {pid: worker.child.pid, exitCode, forced: forced ?? null};
          yield* safeWrite(`THREADNOTE_P4_REAL_JOB_EXIT ${JSON.stringify(exitEvidence)}`);
          const succeeded = yield* Ref.get(bodySucceeded);
          if (exitCode === undefined) allOwnedExitsObserved = false;
          if (exitCode === undefined || (succeeded && (forced !== undefined || exitCode !== 0))) cleanupFailed = true;
        }
        const succeeded = yield* Ref.get(bodySucceeded);
        const captureAfterExit = yield* Ref.get(finalDiagnostic);
        if (!succeeded || cleanupFailed) {
          if (captureAfterExit && allOwnedExitsObserved) yield* captureAfterExit();
          else {
            const skippedReason =
              workers.length === 0
                ? 'owned-child-unavailable'
                : allOwnedExitsObserved
                  ? 'job-identity-unavailable'
                  : 'owned-exit-unobserved';
            yield* safeWrite(
              `THREADNOTE_P4_REAL_JOB_DIAGNOSTIC ${JSON.stringify({version: 2, reason: skippedReason, stateCapture: 'skipped'})}`,
            );
          }
        }
        if (cleanupFailed && succeeded)
          return yield* WorkflowAutomationError.make({
            code: 'test-worker-cleanup',
            message: 'Owned native job worker exit was not cleanly observed.',
          });
      });
      yield* Effect.acquireUseRelease(
        Effect.void,
        () => useWorker,
        () => cleanup,
      );
    }).pipe(TestClock.withLive, provideNative),
);

const cleanupGitKeys = ['core.fsmonitor', 'core.untrackedcache', 'gc.auto', 'maintenance.auto'] as const;
const parseCleanupGitSettings = (text: string) => {
  const fields = EffectString.split('\0')(text);
  const effective = new Map<string, {key: string; value: string; scope: string; origin: string}>();
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [key, ...rest] = EffectString.split('\n')(fields[index + 2]);
    if (!EffectArray.some(cleanupGitKeys, known => known === key)) continue;
    const raw = EffectString.toLowerCase(EffectArray.join(rest, '\n'));
    const safe = /^(?:true|false|yes|no|on|off|keep|[0-9]{1,9})$/u.test(raw);
    effective.set(key, {
      key,
      value: safe ? raw : 'custom-value-redacted',
      scope: /^(?:system|global|local|worktree|command)$/u.test(fields[index]) ? fields[index] : 'other',
      origin: EffectString.startsWith('file:')(fields[index + 1]) ? 'file' : 'other',
    });
  }
  return EffectArray.map(
    cleanupGitKeys,
    key => effective.get(key) ?? {key, value: 'unset', scope: 'none', origin: 'none'},
  );
};
type DirtyCleanupContext = {
  root: string;
  path: Path.Path;
  git: ReturnType<typeof parseCleanupGitSettings>;
  gitStatus: string;
  gitElapsedMs: number;
};
const collectCleanupLeftovers = async (root: string, path: Path.Path, signal: AbortSignal) => {
  const queue = [root];
  const entries: Array<{path: string; type: string; size?: number}> = [];
  let truncated = false;
  while (queue.length && entries.length < 32 && !signal.aborted) {
    const before = entries.length;
    const current = queue.shift()!;
    try {
      // lstat does not follow file symlinks or directory junctions; linked directories are never queued.
      const info = await lstat(current);
      const relative = path.relative(root, current) || '.';
      if (relative.length > 128) truncated = true;
      const type = info.isSymbolicLink()
        ? 'symlink'
        : info.isDirectory()
          ? 'directory'
          : info.isFile()
            ? 'file'
            : 'other';
      entries.push({path: EffectString.slice(0, 128)(relative), type, ...(type === 'file' ? {size: info.size} : {})});
      if (type === 'directory')
        for (const name of (await readdir(current)).sort()) {
          if (queue.length + entries.length >= 32) {
            truncated = true;
            break;
          }
          queue.push(path.join(current, name));
        }
    } catch {
      if (entries.length === before)
        entries.push({path: EffectString.slice(0, 128)(path.relative(root, current) || '.'), type: 'unreadable'});
      else truncated = true;
    }
  }
  return {entries, truncated: truncated || queue.length > 0, timedOut: signal.aborted};
};
const removeFixtureEntrywise = (root: string, path: Path.Path, removeFile: typeof unlink = unlink) => {
  let operation = 'lstat';
  let relative = '.';
  const perform = async <A>(method: string, file: string, action: () => Promise<A>) => {
    operation = method;
    relative = EffectString.slice(0, 128)(path.relative(root, file) || '.');
    return action();
  };
  const visit = async (file: string): Promise<void> => {
    const info = await perform('lstat', file, () => lstat(file));
    if (info.isDirectory() && !info.isSymbolicLink()) {
      const names = await perform('readdir', file, () => readdir(file));
      for (const name of names) await visit(path.join(file, name));
      await perform('rmdir', file, () => rmdir(file));
    } else await perform('unlink', file, () => removeFile(file));
  };
  return Effect.tryPromise({
    try: () => visit(root),
    catch: cause => ({
      reason: {
        module: 'FileSystem',
        method: 'makeTempDirectoryScoped',
        pathOrDescriptor: root,
        syscall: operation,
        relativePath: relative,
        cause,
      },
    }),
  }).pipe(Effect.orDie);
};
const cleanupAfterApplication =
  (scope: Scope.Scope, cleanup: (root: string) => Effect.Effect<void>) => (root: string) =>
    Scope.addFinalizer(scope, cleanup(root));

const preserveCleanupCause = <E, R>(cause: Cause.Cause<E>, diagnostic: Effect.Effect<void, unknown, R>) =>
  diagnostic.pipe(Effect.ignoreCause, Effect.andThen(Effect.failCause(cause)));
const reportDirtyCleanupFailure = (
  context: DirtyCleanupContext,
  cause: Cause.Cause<unknown>,
  emit: (line: string) => void = line => {
    process.stdout.write(line);
  },
) =>
  Effect.gen(function* () {
    const shape = Schema.Struct({
      reason: Schema.Struct({
        module: Schema.Literal('FileSystem'),
        method: Schema.Literal('makeTempDirectoryScoped'),
        pathOrDescriptor: Schema.String,
        syscall: Schema.optionalKey(Schema.String),
        relativePath: Schema.optionalKey(Schema.String),
        cause: Schema.optionalKey(Schema.Unknown),
      }),
    });
    const failure = EffectArray.findFirst(
      cause.reasons,
      reason => reason._tag === 'Die' && Schema.is(shape)(reason.defect),
    );
    if (Option.isNone(failure) || failure.value._tag !== 'Die' || !Schema.is(shape)(failure.value.defect)) return;
    const reason = failure.value.defect.reason;
    if (reason.pathOrDescriptor !== context.root) return;
    const native = Schema.is(Schema.Struct({code: Schema.String, errno: Schema.Finite}))(reason.cause)
      ? reason.cause
      : undefined;
    const remaining = Math.max(0, 2000 - context.gitElapsedMs);
    let collectionFailed = false;
    const observed =
      remaining > 0
        ? yield* Effect.tryPromise(signal => collectCleanupLeftovers(context.root, context.path, signal)).pipe(
            Effect.timeoutOption(remaining),
            Effect.catchCause(() =>
              Effect.sync(() => {
                collectionFailed = true;
                return Option.none();
              }),
            ),
          )
        : Option.none();
    const relativeCwd = context.path.relative(context.root, process.cwd());
    const inside =
      !context.path.isAbsolute(relativeCwd) &&
      relativeCwd !== '..' &&
      !EffectString.startsWith('..' + context.path.sep)(relativeCwd);
    const summary = {
      version: 1,
      role: 'dirty-source-cleanup',
      selfPid: process.pid,
      cwdRelation: relativeCwd === '' ? 'fixture-root' : inside ? 'fixture-descendant' : 'outside-fixture',
      errno: native?.errno,
      code: native && /^[A-Z0-9_]{1,24}$/u.test(native.code) ? native.code : 'unknown',
      syscall: ['rm', 'lstat', 'readdir', 'unlink', 'rmdir'].includes(reason.syscall ?? '') ? reason.syscall : 'other',
      ...(reason.relativePath ? {relativePath: EffectString.slice(0, 128)(reason.relativePath)} : {}),
      git: context.git,
      gitStatus: context.gitStatus,
      gitElapsedMs: context.gitElapsedMs,
      ownedChildren: [],
      childCoverage: 'authoring-auto-launch-disabled; internal-descendants-unobserved',
      ...Option.getOrElse(observed, () => ({entries: [], truncated: true, timedOut: !collectionFailed})),
      collectionFailed,
    };
    while (Buffer.byteLength(JSON.stringify(summary)) > 8000 && summary.entries.length) {
      summary.entries.pop();
      summary.truncated = true;
    }
    yield* Effect.sync(() => {
      emit('NATIVE_DIRTY_CLEANUP_DIAGNOSTICS ' + JSON.stringify(summary) + '\n');
    });
  });

effectIt.effect('bounds dirty cleanup evidence without following links or replacing the original failure', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({prefix: 'tn-cleanup-diagnostic-'});
    const outside = yield* fs.makeTempDirectoryScoped({prefix: 'tn-cleanup-outside-'});
    yield* fs.writeFileString(path.join(outside, 'private-sentinel'), 'Never read or emit this content.');
    if (process.platform !== 'win32')
      yield* Effect.tryPromise(() => symlink(outside, path.join(root, '00-link'), 'dir'));
    for (let index = 0; index < 40; index++)
      yield* fs.writeFileString(path.join(root, `entry-${index}`), 'private-data');
    const settings = parseCleanupGitSettings(
      'global\0file:/private/config\0core.fsmonitor\n/private/hook --secret\0local\0file:/private/local\0gc.auto\n0\0',
    );
    expect(settings[0]).toMatchObject({value: 'custom-value-redacted', scope: 'global', origin: 'file'});
    const cause = Cause.die({
      reason: {
        module: 'FileSystem',
        method: 'makeTempDirectoryScoped',
        pathOrDescriptor: root,
        syscall: 'rm',
        cause: {code: 'EBUSY', errno: -4082},
      },
    });
    const context = {root, path, git: settings, gitStatus: 'complete', gitElapsedMs: 0};
    const lines: string[] = [];
    yield* reportDirtyCleanupFailure(context, cause, line => {
      lines.push(line);
    });
    expect(Buffer.byteLength(lines[0])).toBeLessThanOrEqual(8192);
    expect(lines[0]).not.toContain('private-sentinel');
    expect(lines[0]).not.toContain('/private/config');
    expect(lines[0]).not.toContain('private-data');
    const evidence = object(JSON.parse(EffectString.slice('NATIVE_DIRTY_CLEANUP_DIAGNOSTICS '.length)(lines[0])));
    expect(evidence).toMatchObject({truncated: true, timedOut: false, code: 'EBUSY', errno: -4082, syscall: 'rm'});
    if (process.platform !== 'win32') expect(evidence.entries).toContainEqual({path: '00-link', type: 'symlink'});
    lines.length = 0;
    yield* reportDirtyCleanupFailure({...context, gitElapsedMs: 2000}, cause, line => {
      lines.push(line);
    });
    expect(object(JSON.parse(EffectString.slice('NATIVE_DIRTY_CLEANUP_DIAGNOSTICS '.length)(lines[0])))).toMatchObject({
      timedOut: true,
      truncated: true,
      entries: [],
    });
    let removedRoot = '';
    yield* Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* nativeFixture({}, root => removeFixtureEntrywise(root, path));
        removedRoot = fixture.root;
        yield* fs.makeDirectory(path.join(fixture.root, 'nested', 'deep'), {recursive: true});
        yield* fs.writeFileString(path.join(fixture.root, 'nested', 'deep', 'child'), 'fixture');
        if (process.platform !== 'win32')
          yield* Effect.tryPromise(() => symlink(outside, path.join(fixture.root, 'outside-link'), 'dir'));
      }),
    );
    expect(yield* fs.exists(removedRoot)).toBe(false);
    expect(yield* fs.exists(path.join(outside, 'private-sentinel'))).toBe(true);
    const blockedRoot = yield* fs.makeTempDirectoryScoped({prefix: 'tn-cleanup-blocked-'});
    const blockedChild = path.join(blockedRoot, 'child');
    yield* fs.writeFileString(blockedChild, 'fixture');
    const blocked = yield* Effect.scoped(
      Effect.acquireRelease(Effect.succeed(blockedRoot), root =>
        removeFixtureEntrywise(root, path, async () => {
          throw Object.assign(new Error('Owned child refuses removal'), {code: 'EBUSY', errno: -4082});
        }),
      ),
    ).pipe(Effect.exit);
    expect(blocked._tag).toBe('Failure');
    expect(yield* fs.exists(blockedRoot)).toBe(true);
    expect(yield* fs.exists(blockedChild)).toBe(true);
    if (blocked._tag === 'Failure') {
      lines.length = 0;
      yield* reportDirtyCleanupFailure({...context, root: blockedRoot}, blocked.cause, line => {
        lines.push(line);
      });
      expect(
        object(JSON.parse(EffectString.slice('NATIVE_DIRTY_CLEANUP_DIAGNOSTICS '.length)(lines[0]))),
      ).toMatchObject({code: 'EBUSY', errno: -4082, syscall: 'unlink', relativePath: 'child'});
    }
    const failed = yield* preserveCleanupCause(cause, Effect.die(new Error('Diagnostic failed'))).pipe(Effect.exit);
    expect(failed._tag).toBe('Failure');
    if (failed._tag === 'Failure') expect(failed.cause).toBe(cause);
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('closes application-owned graph cleanup before strict fixture root removal', () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const released = yield* Deferred.make<void>();
    let removed = false;
    class FixtureGraphRuntime extends Context.Service<
      FixtureGraphRuntime,
      Effect.Success<typeof makeCodeGraphStoreRuntime>
    >()('@threadnote/threadnote/test/dev-skills/native-task-authoring.test/FixtureGraphRuntime') {}
    yield* Effect.scoped(
      Effect.gen(function* () {
        const cleanupScope = yield* Effect.scope;
        yield* Effect.gen(function* () {
          // Match the real store's layer-owned scope, rather than a body-owned child fiber.
          const runtime = Context.get(
            yield* Layer.build(Layer.effect(FixtureGraphRuntime, makeCodeGraphStoreRuntime)),
            FixtureGraphRuntime,
          );
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const f = yield* nativeFixture(
            {},
            cleanupAfterApplication(cleanupScope, root =>
              Effect.gen(function* () {
                expect(yield* Deferred.isDone(released)).toBe(true);
                yield* removeFixtureEntrywise(root, path);
                expect(yield* fs.exists(root).pipe(Effect.orDie)).toBe(false);
                removed = true;
              }),
            ),
          );
          // Schema initialization does not start the indexer's competing opportunistic collectors.
          const databasePath = path.join(
            f.home,
            'indexes',
            'code-graph',
            'repositories',
            EffectString.repeat(64)('a'),
            `graph-v${CODE_GRAPH_SCHEMA_VERSION}.sqlite`,
          );
          yield* (yield* CodeGraphStore).initialize(databasePath);
          yield* runtime.startCompletedBuildCleanup(databasePath, undefined, false, {
            onCompletedBuildCleanupConnection: () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.interruptible,
                Effect.ensuring(Deferred.succeed(released, undefined)),
              ),
          });
          yield* Deferred.await(entered);
        }).pipe(provideNative);
      }),
    );
    expect(removed).toBe(true);
  }).pipe(TestClock.withLive),
);

effectIt.effect('dirty-source background preparation refuses without a synchronous authoring save fallback', () => {
  let cleanup: DirtyCleanupContext | undefined;
  return Effect.scoped(
    Effect.gen(function* () {
      const cleanupScope = yield* Effect.scope;
      return yield* Effect.gen(function* () {
        const path = yield* Path.Path;
        const f = yield* setupWithCleanup(
          process.platform === 'win32'
            ? cleanupAfterApplication(cleanupScope, root => removeFixtureEntrywise(root, path))
            : undefined,
        );
        if (process.platform === 'win32') {
          const started = performance.now();
          const git = yield* runCommandEffect(
            'git',
            [
              '-C',
              f.repo,
              'config',
              '--null',
              '--show-origin',
              '--show-scope',
              '--get-regexp',
              '^(core\\.(fsmonitor|untrackedcache)|gc\\.auto|maintenance\\.auto)$',
            ],
            {
              allowFailure: true,
              maxOutputBytes: 4096,
              timeoutMs: 400,
              forceKillAfterMilliseconds: 25,
              sensitiveOutput: true,
            },
          ).pipe(Effect.result);
          cleanup = {
            root: f.root,
            path: f.path,
            git: git._tag === 'Success' ? parseCleanupGitSettings(git.success.stdout) : parseCleanupGitSettings(''),
            gitStatus:
              git._tag === 'Success'
                ? git.success.exitCode <= 1
                  ? 'complete'
                  : 'unavailable'
                : git.failure._tag === 'CommandTimedOut'
                  ? 'timed-out'
                  : git.failure._tag === 'CommandOutputLimitExceeded'
                    ? 'truncated'
                    : 'unavailable',
            gitElapsedMs: Math.ceil(performance.now() - started),
          };
        }
        const file = f.path.join(f.root, 'dirty-background-spec.json');
        yield* f.fs.writeFileString(file, JSON.stringify(specBusiness));
        yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = "dirty";\n');
        const featureName = 'Dirty background authoring';
        const project = workflowTitleSlug(f.path.basename(f.repo));
        const featureId = workflowTitleSlug(featureName);
        const runId = 'task-' + EffectString.slice(0, 48)(sha256HexSync(project + '\n' + featureId));
        const result = yield* runNativeTaskAuthoring(f.config, {
          command: 'start',
          callerCwd: f.repo,
          featureName,
          kind: 'spec',
          contentFile: file,
          installationTarget: 'codex',
          saveMode: 'background',
        }).pipe(
          Effect.provideService(SystemInfo, f.scoped),
          Effect.provideService(CurrentNativeJobAutoLaunch, false),
          Effect.result,
        );
        expect(result).toMatchObject({failure: {code: 'evidence-unavailable'}});
        const state = yield* readNativeWorkflowState(f.config, runId);
        expect(state).toBeUndefined();
      }).pipe(TestClock.withLive, provideNative);
    }),
  ).pipe(
    Effect.catchCause(cause =>
      cleanup
        ? preserveCleanupCause(cause, reportDirtyCleanupFailure(cleanup, cause).pipe(TestClock.withLive))
        : Effect.failCause(cause),
    ),
  );
});

effectIt.effect('admits an approved standard plan as PR delivery through semantic authoring', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const file = f.path.join(f.root, 'pr-plan-business.json');
    const direct = {
      ...planBusiness,
      requirements: specBusiness.requirements,
      phases: A.map(planBusiness.phases, phase => ({
        ...phase,
        acceptance: A.map(phase.acceptance, item => ({...item, scenarioIds: []})),
      })),
    };
    yield* f.fs.writeFileString(file, JSON.stringify(direct));
    const draft = yield* f.author({
      command: 'start',
      featureName: 'PR task admission',
      kind: 'plan',
      contentFile: file,
      installationTarget: 'codex',
    });
    const ready = yield* f.author({
      command: 'decide',
      authoringRef: draft.authoringRef,
      userDecision: 'approve',
      userResponse: 'I approve the exact PR task plan after its required independent review.',
      review: {outcome: 'accepted', blockingIssueCount: 0},
    });
    yield* runCommandEffect('git', ['-C', f.repo, 'checkout', '-b', 'feature/readback']);
    const result = yield* f.author({
      command: 'admit',
      authoringRef: ready.authoringRef,
      delivery: 'pr',
      bindings: {readback: {branch: 'feature/readback', baseBranch: 'main'}},
    });
    expect(result).toMatchObject({status: 'admitted'});
    const state = yield* readNativeWorkflowState(f.config, String(draft.runId));
    expect(state?.state.cycle?.state.plan.delivery).toBe('pr');
    expect(yield* readNativeTaskView(f.config, {runId: String(draft.runId), callerCwd: f.repo})).toMatchObject({
      status: 'ready',
      next: {action: 'implement', phaseId: 'readback'},
    });
    const beforeReplay = yield* f.fs.readFileString(f.statePath(String(draft.runId)));
    expect(
      yield* f
        .author({
          command: 'admit',
          authoringRef: ready.authoringRef,
          delivery: 'local',
          bindings: {readback: {branch: 'feature/readback', baseBranch: 'main'}},
        })
        .pipe(Effect.result),
    ).toMatchObject({failure: {code: 'cycle-conflict'}});
    expect(yield* f.fs.readFileString(f.statePath(String(draft.runId)))).toBe(beforeReplay);
  }).pipe(TestClock.withLive, provideNative),
);

const cliLayer = Layer.mergeAll(
  Stdio.layerTest({}),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die('unused'),
      readInput: Effect.die('unused'),
      readLine: Effect.die('unused'),
      display: () => Effect.void,
    }),
  ),
);

effectIt.effect(
  'starts a direct approved-intent prose plan through CLI without inventing a spec, and refuses stale/source/metadata changes without mutation',
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const file = f.path.join(f.root, 'direct-plan.json');
      const direct = {
        ...planBusiness,
        requirements: specBusiness.requirements,
        phases: A.map(planBusiness.phases, phase => ({
          ...phase,
          acceptance: A.map(phase.acceptance, item => ({...item, scenarioIds: []})),
        })),
      };
      yield* f.fs.writeFileString(file, JSON.stringify(direct));
      const cli = Command.make('threadnote').pipe(
        Command.withSubcommands([makeNativeTaskAuthoringCommand(program => program(f.config))]),
      );
      yield* Command.runWith(cli, {version: 'fixture'})([
        'task-author',
        '--operation',
        'start',
        '--caller-cwd',
        f.repo,
        '--feature-name',
        'Direct intent',
        '--kind',
        'plan',
        '--content-file',
        file,
        '--installation-target',
        'codex',
      ]).pipe(provideTestLayer(cliLayer), Effect.provideService(SystemInfo, f.scoped));
      const draft = yield* f.author({
        command: 'start',
        featureName: 'Direct intent',
        kind: 'plan',
        contentFile: file,
        installationTarget: 'codex',
      });
      expect(draft).toMatchObject({status: 'draft', replayed: true});
      const read = yield* f.author({command: 'read', authoringRef: draft.authoringRef, detail: 'document'});
      const document = yield* Schema.decodeUnknownEffect(NativeAuthoringPlanDocumentSchema)(read.document);
      expect(document.spec).toBeUndefined();
      expect(document.current.summary).toBe(direct.current.summary);
      expect(document.current.diagram).toBe('');
      const statePath = f.statePath(String(draft.runId));
      const bytes = yield* f.fs.readFileString(statePath);
      yield* f.fs.remove(f.path.join(f.repo, 'source.ts'));
      const missingExistingSource = yield* runNativeTaskAuthoring(f.config, {
        command: 'decide',
        callerCwd: f.repo,
        authoringRef: draft.authoringRef,
        userDecision: 'approve',
        userResponse: 'I approve the originally displayed plan.',
        review: {outcome: 'accepted', blockingIssueCount: 0},
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(missingExistingSource).toMatchObject({failure: {code: 'source-path-unavailable'}});
      if (missingExistingSource._tag !== 'Failure') throw new Error('Missing existing source unexpectedly approved.');
      expect(missingExistingSource.failure.message).toContain('context.codeRefs[0]');
      expect(missingExistingSource.failure.message).not.toContain(f.repo);
      expect(yield* f.fs.readFileString(statePath)).toBe(bytes);
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = true;\n');
      yield* f.fs.writeFileString(
        f.path.join(f.repo, 'source.ts'),
        'export const fixture = "changed after presentation";\n',
      );
      const changedSource = yield* runNativeTaskAuthoring(f.config, {
        command: 'decide',
        callerCwd: f.repo,
        authoringRef: draft.authoringRef,
        userDecision: 'approve',
        userResponse: 'I approve the originally displayed plan.',
        review: {outcome: 'accepted', blockingIssueCount: 0},
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(changedSource).toMatchObject({failure: {code: 'source-drift'}});
      if (changedSource._tag !== 'Failure') throw new Error('Changed source unexpectedly approved.');
      expect(changedSource.failure.message).toContain('context.codeRefs[0] (source.ts)');
      expect(changedSource.failure.message).not.toContain(f.repo);
      expect(yield* f.fs.readFileString(statePath)).toBe(bytes);
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = true;\n');
      yield* f.fs.writeFileString(file, JSON.stringify({...direct, project: 'foreign'}));
      expect(
        yield* runNativeTaskAuthoring(f.config, {
          command: 'save',
          callerCwd: f.repo,
          authoringRef: draft.authoringRef,
          contentFile: file,
        }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result),
      ).toMatchObject({failure: {code: 'invalid-content'}});
      expect(yield* f.fs.readFileString(statePath)).toBe(bytes);
      yield* f.fs.writeFileString(
        file,
        JSON.stringify({...direct, objective: 'Preserve the complete fixture value after a reload.'}),
      );
      const updated = yield* f.author({command: 'save', authoringRef: draft.authoringRef, contentFile: file});
      expect(updated.status).toBe('draft');
      const updatedBytes = yield* f.fs.readFileString(statePath);
      expect(
        yield* runNativeTaskAuthoring(f.config, {
          command: 'decide',
          callerCwd: f.repo,
          authoringRef: draft.authoringRef,
          userDecision: 'approve',
          userResponse: 'The earlier approval cannot authorize changed intent.',
          review: {outcome: 'accepted', blockingIssueCount: 0},
        }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result),
      ).toMatchObject({failure: {code: 'stale-authoring-ref'}});
      expect(yield* f.fs.readFileString(statePath)).toBe(updatedBytes);
      const approved = yield* f.author({
        command: 'decide',
        authoringRef: updated.authoringRef,
        userDecision: 'approve',
        userResponse: 'I approve the complete current direct-intent plan.',
        review: {outcome: 'accepted', blockingIssueCount: 0},
      });
      expect(approved.status).toBe('ready');
    }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect(
  'invalidates an old approved spec transfer when an explicit specification update changes its canonical revision',
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const specFile = f.path.join(f.root, 'spec.json');
      const planFile = f.path.join(f.root, 'plan.json');
      yield* f.fs.writeFileString(specFile, JSON.stringify(specBusiness));
      yield* f.fs.writeFileString(planFile, JSON.stringify(planBusiness));
      const draft = yield* f.author({
        command: 'start',
        featureName: 'Spec revision',
        kind: 'spec',
        contentFile: specFile,
        installationTarget: 'codex',
      });
      const ready = yield* f.author({
        command: 'decide',
        authoringRef: draft.authoringRef,
        userDecision: 'approve',
        userResponse: 'I approve the exact original specification.',
        review: {outcome: 'accepted', blockingIssueCount: 0},
      });
      const beforeSourceChange = yield* f.fs.readFileString(f.statePath(String(draft.runId)));
      yield* f.fs.remove(f.path.join(f.repo, 'source.ts'));
      const missingTransferSource = yield* runNativeTaskAuthoring(f.config, {
        command: 'start',
        callerCwd: f.repo,
        featureName: 'Spec revision',
        kind: 'plan',
        contentFile: planFile,
        specRef: ready.authoringRef,
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(missingTransferSource).toMatchObject({failure: {code: 'source-path-unavailable'}});
      if (missingTransferSource._tag !== 'Failure')
        throw new Error('Missing approved source unexpectedly transferred.');
      expect(missingTransferSource.failure.message).toContain('context.codeRefs[0]');
      expect(missingTransferSource.failure.message).not.toContain(f.repo);
      expect(yield* f.fs.readFileString(f.statePath(String(draft.runId)))).toBe(beforeSourceChange);
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = true;\n');
      yield* f.fs.writeFileString(
        f.path.join(f.repo, 'source.ts'),
        'export const fixture = "drift before spec transfer";\n',
      );
      const driftedTransfer = yield* runNativeTaskAuthoring(f.config, {
        command: 'start',
        callerCwd: f.repo,
        featureName: 'Spec revision',
        kind: 'plan',
        contentFile: planFile,
        specRef: ready.authoringRef,
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(driftedTransfer).toMatchObject({failure: {code: 'source-drift'}});
      if (driftedTransfer._tag !== 'Failure') throw new Error('Drifted spec source unexpectedly transferred.');
      expect(driftedTransfer.failure.message).toContain('context.codeRefs[0] (source.ts)');
      expect(yield* f.fs.readFileString(f.statePath(String(draft.runId)))).toBe(beforeSourceChange);
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = true;\n');
      yield* f.fs.writeFileString(
        specFile,
        JSON.stringify({...specBusiness, objective: 'Read the complete value and its updated metadata.'}),
      );
      const updated = yield* f.author({command: 'save', authoringRef: ready.authoringRef, contentFile: specFile});
      expect(updated.status).toBe('draft');
      const statePath = f.statePath(String(draft.runId));
      const before = yield* f.fs.readFileString(statePath);
      expect(
        yield* runNativeTaskAuthoring(f.config, {
          command: 'start',
          callerCwd: f.repo,
          featureName: 'Spec revision',
          kind: 'plan',
          contentFile: planFile,
          specRef: ready.authoringRef,
        }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result),
      ).toMatchObject({failure: {code: 'stale-spec-ref'}});
      expect(yield* f.fs.readFileString(statePath)).toBe(before);
    }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('reports bounded field-specific source path failures before creating an authoring run', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const directory = 'source-directory';
    const oversized = 'oversized-source.ts';
    yield* f.fs.makeDirectory(f.path.join(f.repo, directory));
    yield* f.fs.writeFileString(f.path.join(f.repo, oversized), EffectString.repeat(1_000_001)('x'));
    const cases = [
      {
        featureName: 'Missing path diagnostics',
        fileName: 'missing-path.json',
        kind: 'plan' as const,
        content: {
          ...planBusiness,
          context: {...planBusiness.context, codeRefs: ['missing-source.ts']},
          phases: A.map(planBusiness.phases, (phase, index) =>
            index === 0 ? {...phase, affectedPaths: ['missing-source.ts']} : phase,
          ),
        },
        field: 'context.codeRefs[0]',
        path: 'missing-source.ts',
        code: 'source-path-unavailable',
      },
      {
        featureName: 'Directory path diagnostics',
        fileName: 'directory-path.json',
        kind: 'plan' as const,
        content: {
          ...planBusiness,
          context: {...planBusiness.context, codeRefs: ['source.ts']},
          phases: A.map(planBusiness.phases, (phase, index) =>
            index === 0 ? {...phase, affectedPaths: [directory]} : phase,
          ),
        },
        field: 'phases[0].affectedPaths[0]',
        path: directory,
        code: 'source-path-not-file',
      },
      {
        featureName: 'Oversized path diagnostics',
        fileName: 'oversized-path.json',
        kind: 'spec' as const,
        content: {...specBusiness, context: {...specBusiness.context, codeRefs: [oversized]}},
        field: 'context.codeRefs[0]',
        path: oversized,
        code: 'source-path-too-large',
      },
    ];
    for (const item of cases) {
      const contentFile = f.path.join(f.root, item.fileName);
      yield* f.fs.writeFileString(contentFile, JSON.stringify(item.content));
      const result = yield* runNativeTaskAuthoring(f.config, {
        command: 'start',
        callerCwd: f.repo,
        featureName: item.featureName,
        kind: item.kind,
        contentFile,
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(result).toMatchObject({failure: {code: item.code}});
      if (result._tag !== 'Failure') throw new Error('A rejected source path unexpectedly created an authoring run.');
      expect(result.failure.message).toContain(item.field);
      expect(result.failure.message).toContain(item.path);
      expect(result.failure.message).not.toContain(f.repo);
      const runId =
        'task-' +
        EffectString.slice(
          0,
          48,
        )(sha256HexSync(workflowTitleSlug(f.path.basename(f.repo)) + '\n' + workflowTitleSlug(item.featureName)));
      expect(yield* readNativeWorkflowState(f.config, runId)).toBeUndefined();
    }
    const exactLimit = 'exact-limit-source.ts';
    yield* f.fs.writeFileString(f.path.join(f.repo, exactLimit), EffectString.repeat(1_000_000)('x'));
    const inspected = yield* inspectNativeSourcePaths(f.repo, [exactLimit], ['context.codeRefs[0]']);
    expect(inspected.files).toHaveLength(1);
    expect(inspected.files[0]?.path).toBe(exactLimit);
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect(
  'diagnoses malformed evidence references and read-only detail without echoing values or writing state',
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const featureNames = [
        'Malformed evidence reference diagnostics',
        'Read-only detail diagnostics',
        'Missing evidence references diagnostics',
      ] as const;
      const contentFile = f.path.join(f.root, 'malformed-evidence.json');
      const marker = 'sensitive-evidence-value-must-not-be-echoed';
      yield* f.fs.writeFileString(
        contentFile,
        JSON.stringify({
          ...specBusiness,
          context: {
            ...specBusiness.context,
            evidenceRefs: [
              {uri: 'threadnote://fixture/valid', memoryId: 'tn_fixture', revision: EffectString.repeat(64)('a')},
              {uri: marker, memoryId: marker, revision: marker, private: marker},
            ],
          },
        }),
      );
      const malformed = yield* runNativeTaskAuthoring(f.config, {
        command: 'start',
        callerCwd: f.repo,
        featureName: featureNames[0],
        kind: 'spec',
        contentFile,
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(malformed).toMatchObject({failure: {code: 'invalid-content'}});
      if (malformed._tag !== 'Failure') throw new Error('Malformed evidence unexpectedly initialized a run.');
      expect(malformed.failure.message).toContain('context.evidenceRefs[1]');
      expect(malformed.failure.message).toContain('{uri,memoryId,revision}');
      expect(malformed.failure.message).not.toContain(marker);
      const missingEvidenceRunId =
        'task-' +
        EffectString.slice(
          0,
          48,
        )(sha256HexSync(workflowTitleSlug(f.path.basename(f.repo)) + '\n' + workflowTitleSlug(featureNames[0])));
      expect(yield* readNativeWorkflowState(f.config, missingEvidenceRunId)).toBeUndefined();

      const missingFeature = featureNames[2];
      const {evidenceRefs: _omittedEvidenceRefs, ...contextWithoutEvidenceRefs} = specBusiness.context;
      yield* f.fs.writeFileString(
        contentFile,
        JSON.stringify({
          ...specBusiness,
          objective: marker,
          context: contextWithoutEvidenceRefs,
        }),
      );
      const missing = yield* runNativeTaskAuthoring(f.config, {
        command: 'start',
        callerCwd: f.repo,
        featureName: missingFeature,
        kind: 'spec',
        contentFile,
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(missing).toMatchObject({failure: {code: 'invalid-content'}});
      if (missing._tag !== 'Failure') throw new Error('Missing evidence references unexpectedly initialized a run.');
      expect(missing.failure.message).toContain('context.evidenceRefs');
      expect(missing.failure.message).toContain('{uri,memoryId,revision}');
      expect(missing.failure.message).not.toContain(marker);
      const omittedEvidenceRunId =
        'task-' +
        EffectString.slice(
          0,
          48,
        )(sha256HexSync(workflowTitleSlug(f.path.basename(f.repo)) + '\n' + workflowTitleSlug(missingFeature)));
      expect(yield* readNativeWorkflowState(f.config, omittedEvidenceRunId)).toBeUndefined();

      const excessiveFeature = 'Too many evidence references';
      const validEvidence = {
        uri: 'threadnote://fixture/valid',
        memoryId: 'tn_fixture',
        revision: EffectString.repeat(64)('a'),
      };
      yield* f.fs.writeFileString(
        contentFile,
        JSON.stringify({
          ...specBusiness,
          context: {...specBusiness.context, evidenceRefs: A.makeBy(17, () => validEvidence)},
        }),
      );
      const excessive = yield* runNativeTaskAuthoring(f.config, {
        command: 'start',
        callerCwd: f.repo,
        featureName: excessiveFeature,
        kind: 'spec',
        contentFile,
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(excessive).toMatchObject({failure: {code: 'invalid-content'}});
      if (excessive._tag !== 'Failure')
        throw new Error('Excessive evidence references unexpectedly initialized a run.');
      expect(excessive.failure.message).toContain('context.evidenceRefs');
      expect(excessive.failure.message).toContain('16');
      const excessiveRunId =
        'task-' +
        EffectString.slice(
          0,
          48,
        )(sha256HexSync(workflowTitleSlug(f.path.basename(f.repo)) + '\n' + workflowTitleSlug(excessiveFeature)));
      expect(yield* readNativeWorkflowState(f.config, excessiveRunId)).toBeUndefined();

      const detail = yield* runNativeTaskAuthoring(f.config, {
        command: 'start',
        callerCwd: f.repo,
        featureName: featureNames[1],
        kind: 'spec',
        contentFile,
        detail: 'document',
      }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
      expect(detail).toMatchObject({failure: {code: 'invalid-request'}});
      if (detail._tag !== 'Failure') throw new Error('A non-read detail request unexpectedly initialized a run.');
      expect(detail.failure.message).toContain('applies only to read');
      const detailRunId =
        'task-' +
        EffectString.slice(
          0,
          48,
        )(sha256HexSync(workflowTitleSlug(f.path.basename(f.repo)) + '\n' + workflowTitleSlug(featureNames[1])));
      expect(yield* readNativeWorkflowState(f.config, detailRunId)).toBeUndefined();
    }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('pins a plain threadnote:// evidence URI to its memory identity and revision', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const project = workflowTitleSlug(f.path.basename(f.repo));
    const directory = `threadnote://user/${uriSegment(f.config.user)}/memories/durable/projects/${project}`;
    const uri = `${directory}/fixture-evidence.md`;
    const content = formatMemoryDocument(
      'MEMORY',
      {
        kind: 'durable',
        status: 'active',
        project,
        topic: 'fixture-evidence',
        memoryId: 'tn_fixture_evidence',
        sourceAgentClient: 'fixture',
        timestamp: '2026-11-19T00:00:00.000Z',
      },
      'The fixture reader owns saved-value readback.\n',
    );
    const store = yield* ResourceStore;
    const location = {account: f.config.account, home: f.config.agentContextHome, user: f.config.user};
    yield* store.makeDirectory(location, directory);
    yield* store.write(location, uri, content, {mode: 'create'});
    const contentFile = f.path.join(f.root, 'uri-evidence.json');
    yield* f.fs.writeFileString(
      contentFile,
      JSON.stringify({...specBusiness, context: {...specBusiness.context, evidenceRefs: [uri]}}),
    );
    const draft = yield* f.author({
      command: 'start',
      featureName: 'URI evidence fixture',
      kind: 'spec',
      contentFile,
      installationTarget: 'codex',
    });
    expect(draft.status).toBe('draft');
    const read = yield* f.author({command: 'read', authoringRef: draft.authoringRef, detail: 'document'});
    const spec = yield* Schema.decodeUnknownEffect(NativeAuthoringSpecDocumentSchema)(read.document);
    expect(spec.context.evidenceRefs).toEqual([
      {uri, memoryId: 'tn_fixture_evidence', revision: sha256HexSync(content)},
    ]);
    const foreignFile = f.path.join(f.root, 'foreign-evidence.json');
    yield* f.fs.writeFileString(
      foreignFile,
      JSON.stringify({
        ...specBusiness,
        context: {
          ...specBusiness.context,
          evidenceRefs: [EffectString.replace(`/projects/${project}/`, '/projects/other/')(uri)],
        },
      }),
    );
    const foreign = yield* f
      .author({
        command: 'start',
        featureName: 'Foreign evidence fixture',
        kind: 'spec',
        contentFile: foreignFile,
        installationTarget: 'codex',
      })
      .pipe(Effect.result);
    expect(foreign).toMatchObject({failure: {code: 'out-of-scope'}});
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect.each(['head', 'bytes'] as const)(
  'refreshes source-only authoring evidence after %s drift while retaining intent confirmation and requiring fresh review',
  drift =>
    Effect.gen(function* () {
      const f = yield* setup;
      const file = f.path.join(f.root, 'source-refresh-plan.json');
      const direct = {
        ...planBusiness,
        requirements: specBusiness.requirements,
        phases: A.map(planBusiness.phases, phase => ({
          ...phase,
          acceptance: A.map(phase.acceptance, item => ({...item, scenarioIds: []})),
        })),
      };
      yield* f.fs.writeFileString(file, JSON.stringify(direct));
      const draft = yield* f.author({
        command: 'start',
        featureName: 'Source refresh',
        kind: 'plan',
        contentFile: file,
        installationTarget: 'codex',
      });
      const approval = 'I approve this exact source-linked plan intent.';
      const ready = yield* f.author({
        command: 'decide',
        authoringRef: draft.authoringRef,
        userDecision: 'approve',
        userResponse: approval,
        review: {outcome: 'accepted', blockingIssueCount: 0},
      });
      const before = yield* f.author({command: 'read', authoringRef: ready.authoringRef, detail: 'document'});
      const priorDocument = yield* Schema.decodeUnknownEffect(NativeAuthoringPlanDocumentSchema)(before.document);
      const priorSource = priorDocument.source;
      if (drift === 'head') {
        yield* f.fs.writeFileString(f.path.join(f.repo, 'unrelated.ts'), 'export const unrelated = true;\n');
        yield* runCommandEffect('git', ['-C', f.repo, 'add', 'unrelated.ts']);
        yield* runCommandEffect('git', [
          '-C',
          f.repo,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-m',
          'Unrelated source change',
        ]);
      } else {
        yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = "refreshed";\n');
      }
      expect((yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home})).snapshot.state).toBe(
        'ready',
      );
      const refreshed = yield* f.author({command: 'save', authoringRef: ready.authoringRef, contentFile: file});
      expect(refreshed).toMatchObject({status: 'draft', replayed: false, intentHash: ready.intentHash});
      expect(refreshed.authoringRef).not.toBe(ready.authoringRef);
      const readback = yield* f.author({command: 'read', authoringRef: refreshed.authoringRef, detail: 'document'});
      const updated = yield* Schema.decodeUnknownEffect(NativeAuthoringPlanDocumentSchema)(readback.document);
      if (drift === 'head') {
        expect(updated.source?.head).not.toBe(priorSource?.head);
        expect(updated.source?.files).toEqual(priorSource?.files);
      } else {
        expect(updated.source?.head).toBe(priorSource?.head);
        expect(updated.source?.files).not.toEqual(priorSource?.files);
      }
      const state = yield* readNativeWorkflowState(f.config, String(draft.runId));
      const rootOperation = A.findFirst(
        [...(state?.state.operations ?? [])].reverse(),
        operation => operation.status === 'verified' && operation.intent.role === 'authoring-root',
      );
      const root = decodeAuthoringArtifact(Option.getOrThrow(rootOperation).artifact!.body, AuthoringRootSchema);
      expect(root.confirmation).toMatchObject({decision: 'approved', response: approval, intentHash: ready.intentHash});
      expect(root.review?.documentHash).not.toBe(root.documentHash);
      const reapproved = yield* f.author({
        command: 'decide',
        authoringRef: refreshed.authoringRef,
        userDecision: 'approve',
        userResponse: approval,
        review: {outcome: 'accepted', blockingIssueCount: 0},
      });
      expect(reapproved.status).toBe('ready');
      const replay = yield* f.author({command: 'save', authoringRef: reapproved.authoringRef, contentFile: file});
      expect(replay).toMatchObject({status: 'ready', replayed: true, authoringRef: reapproved.authoringRef});
      expect(
        yield* f.author({
          command: 'admit',
          authoringRef: reapproved.authoringRef,
          bindings: {readback: {branch: 'main', baseBranch: 'main'}},
        }),
      ).toMatchObject({status: 'admitted'});
    }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect(
  'keeps a confirmed compact plan and its phase through a path-only edit after a switch to standard',
  () =>
    Effect.gen(function* () {
      const f = yield* setup;
      const intent = {
        title: 'Switch a running fixture',
        currentBehavior: 'Fixture data is returned unchanged.',
        desiredChange: 'Fixture data is trimmed before it is returned.',
        affectedPaths: ['source.ts'],
        acceptanceCriterion: 'Fixture data is trimmed before return.',
        verification: 'Exercise padded fixture data and observe the trim.',
        eligibilityRationale: 'One behavior and one inspected file are explicit with no unresolved decision.',
        eligibility: {status: 'eligible' as const},
        review: {required: false, reason: 'Routine operator maintenance.'},
      };
      const started = object(
        yield* runNativeTaskStart(f.config, {
          callerCwd: f.repo,
          featureName: 'Running profile switch',
          installationTarget: 'codex',
          intent,
        }).pipe(Effect.provideService(SystemInfo, f.scoped)),
      );
      const runId = String(started.taskRef);
      const action = (input: Record<string, unknown>) =>
        runNativeTaskAction(f.config, {runId, callerCwd: f.repo, ...input}).pipe(
          Effect.provideService(SystemInfo, f.scoped),
          Effect.map(object),
        );
      const view = () => readNativeTaskView(f.config, {runId, callerCwd: f.repo}).pipe(Effect.map(object));
      const latestRoot = () =>
        Effect.gen(function* () {
          const state = yield* readNativeWorkflowState(f.config, runId);
          const operation = A.findFirst(
            [...(state?.state.operations ?? [])].reverse(),
            item => item.status === 'verified' && item.intent.role === 'authoring-root',
          );
          return decodeAuthoringArtifact(Option.getOrThrow(operation).artifact!.body, AuthoringRootSchema);
        });
      const draft = yield* action({command: 'compact-start', intent});
      yield* action({
        command: 'compact-confirm',
        presentedIntentHash: String(draft.intentHash),
        userDecision: 'approve',
        userResponse: 'I approve this exact compact trim intent.',
        baseBranch: 'main',
      });
      expect((yield* latestRoot()).planIntentPolicyVersion).toBe(2);
      expect(
        yield* action({
          command: 'set-profile',
          profile: 'standard',
          reason: 'Loosen the running task.',
          userAuthority: 'User: loosen this running task.',
        }),
      ).toMatchObject({status: 'changed'});
      const authoringRef = String(object(object((yield* view()).authoring).continuation).authoringRef);
      const read = object(yield* f.author({command: 'read', authoringRef, detail: 'document'}));
      const document = yield* Schema.decodeUnknownEffect(NativeAuthoringPlanDocumentSchema)(read.document);
      const business: Record<string, unknown> = {
        ...document,
        phases: A.map(document.phases, phase => ({...phase, affectedPaths: [...phase.affectedPaths, 'notes.md']})),
      };
      for (const key of [
        'format',
        'schemaVersion',
        'id',
        'project',
        'source',
        'sourceFreeReason',
        'kind',
        'spec',
        'compactOrigin',
      ])
        delete business[key];
      yield* f.fs.writeFileString(f.path.join(f.repo, 'notes.md'), 'Fixture notes.\n');
      yield* runCommandEffect('git', ['-C', f.repo, 'add', 'notes.md']);
      yield* runCommandEffect('git', [
        '-C',
        f.repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-m',
        'Fixture notes',
      ]);
      expect((yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home})).snapshot.state).toBe(
        'ready',
      );
      const contentFile = f.path.join(f.root, 'running-profile-switch.json');
      yield* f.fs.writeFileString(contentFile, JSON.stringify(business));
      expect(yield* f.author({command: 'save', authoringRef: String(read.authoringRef), contentFile})).toMatchObject({
        status: 'ready',
      });
      const root = yield* latestRoot();
      expect(root).toMatchObject({planIntentPolicyVersion: 3, confirmation: {decision: 'approved'}});
      expect(root.confirmation?.intentHash).toBe(root.intentHash);
      const card = yield* view();
      expect(object(card.next)).toMatchObject({action: 'reconcile-plan'});
      const reconciled = yield* action({command: 'reconcile', taskRef: String(card.taskRef), reason: 'Own the notes.'});
      expect(object(reconciled.cycle).affected).toEqual([]);
      expect(object((yield* view()).next)).toMatchObject({action: 'implement'});
    }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('starts a compact task that only creates files and resumes it after the file exists', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const intent = {
      title: 'Add a fixture note',
      currentBehavior: 'The fixture has no note file.',
      desiredChange: 'The fixture ships a note file.',
      affectedPaths: [],
      newPaths: ['fixture-note.md'],
      acceptanceCriterion: 'The note file exists.',
      verification: 'Read the note file.',
      eligibilityRationale: 'One behavior and one new file are explicit with no unresolved decision.',
      eligibility: {status: 'eligible' as const},
      review: {required: false, reason: 'Routine addition.'},
    };
    const start = () =>
      runNativeTaskStart(f.config, {
        callerCwd: f.repo,
        featureName: 'Create only note',
        installationTarget: 'codex',
        intent,
      }).pipe(Effect.provideService(SystemInfo, f.scoped));
    const started = object(yield* start());
    const runId = String(started.taskRef);
    expect(started.status).not.toBe('needs-planning');
    // The change creates the declared file, then the same start is retried.
    yield* f.fs.writeFileString(f.path.join(f.repo, 'fixture-note.md'), 'note\n');
    const retried = object(yield* start());
    expect(retried.taskRef).toBe(runId);
    const other = yield* runNativeTaskStart(f.config, {
      callerCwd: f.repo,
      featureName: 'Different create only note',
      installationTarget: 'codex',
      intent: {...intent, title: 'Add the same note again'},
    }).pipe(Effect.provideService(SystemInfo, f.scoped), Effect.result);
    expect(other).toMatchObject({failure: {code: 'new-path-exists'}});
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('refreshes compact-origin source through the current task-view authoring continuation', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const intent = {
      title: 'Refresh expired fixture data',
      currentBehavior: 'Expired fixture data is returned without a freshness check.',
      desiredChange: 'Expired fixture data is refreshed before it is returned.',
      affectedPaths: ['source.ts'],
      acceptanceCriterion: 'Expired fixture data is refreshed before return.',
      verification: 'Exercise expired fixture data and observe the refresh.',
      eligibilityRationale: 'One behavior and one inspected file are explicit with no unresolved decision.',
      eligibility: {status: 'eligible' as const},
      review: {required: false, reason: 'Routine operator maintenance.'},
    };
    const started = object(
      yield* runNativeTaskStart(f.config, {
        callerCwd: f.repo,
        featureName: 'Compact source refresh',
        installationTarget: 'codex',
        intent,
      }).pipe(Effect.provideService(SystemInfo, f.scoped)),
    );
    const runId = String(started.taskRef);
    const draft = object(
      yield* runNativeTaskAction(f.config, {
        command: 'compact-start',
        runId,
        callerCwd: f.repo,
        intent,
      }).pipe(Effect.provideService(SystemInfo, f.scoped)),
    );
    const initialDocument = object(object(draft.packet).document);
    const approved = object(
      yield* runNativeTaskAction(f.config, {
        command: 'compact-confirm',
        runId,
        callerCwd: f.repo,
        presentedIntentHash: String(draft.intentHash),
        userDecision: 'approve',
        userResponse: 'I approve this exact compact source refresh intent.',
        baseBranch: 'main',
      }).pipe(Effect.provideService(SystemInfo, f.scoped)),
    );
    expect(approved).toMatchObject({status: 'admitted'});
    const beforeView = object(yield* readNativeTaskView(f.config, {runId, callerCwd: f.repo}));
    const beforeAuthoring = object(beforeView.authoring);
    const continuation = object(beforeAuthoring.continuation);
    const authoringRef = String(continuation.authoringRef);
    expect(beforeAuthoring.authoringRef).toBe(authoringRef);
    expect(continuation).toMatchObject({
      tool: 'workflow_task_author',
      read: {command: 'read', detail: 'document'},
      save: {command: 'save'},
    });

    const business = {...initialDocument};
    for (const key of [
      'format',
      'schemaVersion',
      'id',
      'project',
      'source',
      'sourceFreeReason',
      'kind',
      'spec',
      'compactOrigin',
    ])
      delete business[key];
    const contentFile = f.path.join(f.root, 'compact-source-refresh.json');
    yield* f.fs.writeFileString(contentFile, JSON.stringify(business));
    const previousSource = object(initialDocument.source);
    yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = "refreshed";\n');
    expect((yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home})).snapshot.state).toBe(
      'ready',
    );
    const refreshed = object(yield* f.author({command: 'save', authoringRef, contentFile}));
    expect(refreshed).toMatchObject({status: 'ready', replayed: false});
    expect(refreshed.authoringRef).not.toBe(authoringRef);
    const readback = object(
      yield* f.author({command: 'read', authoringRef: String(refreshed.authoringRef), detail: 'document'}),
    );
    const document = yield* Schema.decodeUnknownEffect(NativeAuthoringPlanDocumentSchema)(readback.document);
    expect(document.compactOrigin).toEqual(initialDocument.compactOrigin);
    expect(document.source?.files).not.toEqual(previousSource.files);
    const state = yield* readNativeWorkflowState(f.config, runId);
    const rootOperation = A.findFirst(
      [...(state?.state.operations ?? [])].reverse(),
      operation => operation.status === 'verified' && operation.intent.role === 'authoring-root',
    );
    const root = decodeAuthoringArtifact(Option.getOrThrow(rootOperation).artifact!.body, AuthoringRootSchema);
    expect(root.confirmation).toMatchObject({
      decision: 'approved',
      response: 'I approve this exact compact source refresh intent.',
    });

    const afterView = object(yield* readNativeTaskView(f.config, {runId, callerCwd: f.repo}));
    expect(object(afterView.authoring)).toMatchObject({
      authoringRef: refreshed.authoringRef,
      continuation: {
        tool: 'workflow_task_author',
        authoringRef: refreshed.authoringRef,
        read: {command: 'read', detail: 'document'},
        save: {command: 'save'},
      },
    });

    const savedState = yield* f.fs.readFileString(f.statePath(runId));
    const changedBusiness = {
      ...business,
      objective: 'Silently change the approved compact business intent.',
      current: {
        summary: 'The existing behavior is inspected.',
        components: ['Fixture'],
        contracts: [],
        diagram: 'flowchart TD\n  Fixture --> Current',
      },
      target: {
        summary: 'The requested behavior is defined.',
        components: ['Fixture', 'Refresh'],
        contracts: [],
        diagram: 'flowchart TD\n  Fixture --> Refresh',
      },
    };
    yield* f.fs.writeFileString(contentFile, JSON.stringify(changedBusiness));
    const stale = yield* f.author({command: 'save', authoringRef, contentFile}).pipe(Effect.result);
    expect(stale).toMatchObject({failure: {code: 'stale-authoring-ref'}});
    expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(savedState);
    const changed = yield* f
      .author({
        command: 'save',
        authoringRef: String(refreshed.authoringRef),
        contentFile,
      })
      .pipe(Effect.result);
    // A structurally valid changed plan cannot shed the compact-origin confirmation obligation.
    expect(changed).toMatchObject({failure: {code: 'compact-confirmation-required'}});
    expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(savedState);
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect('background source refresh keeps the confirmed intent in its exact idempotent pending job', () =>
  Effect.gen(function* () {
    const f = yield* setup;
    const file = f.path.join(f.root, 'background-source-refresh-plan.json');
    const direct = {
      ...planBusiness,
      requirements: specBusiness.requirements,
      phases: A.map(planBusiness.phases, phase => ({
        ...phase,
        acceptance: A.map(phase.acceptance, item => ({...item, scenarioIds: []})),
      })),
    };
    yield* f.fs.writeFileString(file, JSON.stringify(direct));
    const draft = yield* f.author({
      command: 'start',
      featureName: 'Background source refresh',
      kind: 'plan',
      contentFile: file,
      installationTarget: 'codex',
    });
    const approval = 'I approve this exact background source-linked plan intent.';
    const ready = yield* f.author({
      command: 'decide',
      authoringRef: draft.authoringRef,
      userDecision: 'approve',
      userResponse: approval,
      review: {outcome: 'accepted', blockingIssueCount: 0},
    });
    yield* f.fs.writeFileString(f.path.join(f.repo, 'unrelated.ts'), 'export const unrelated = true;\n');
    yield* runCommandEffect('git', ['-C', f.repo, 'add', 'unrelated.ts']);
    yield* runCommandEffect('git', [
      '-C',
      f.repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'Background source refresh head',
    ]);
    expect((yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home})).snapshot.state).toBe(
      'ready',
    );
    const request = {
      command: 'save',
      authoringRef: ready.authoringRef,
      contentFile: file,
      saveMode: 'background',
    };
    const accepted = yield* f.author(request).pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false));
    expect(accepted.status).toBe('accepted');
    const jobId = String(object(accepted.job).jobId);
    const inputPath = f.path.join(
      f.home,
      'workflow-automations',
      'native-v1',
      'jobs',
      String(draft.runId),
      `${jobId}.json.input.json`,
    );
    const originalInput = yield* f.fs.readFileString(inputPath);
    const work = object(object(JSON.parse(originalInput)).work);
    expect(work).toMatchObject({
      action: 'authoring',
      command: 'save',
      ready: false,
      confirmation: {decision: 'approved', response: approval, intentHash: ready.intentHash},
    });
    expect(work).not.toHaveProperty('review');
    const stateAfterAdmission = yield* f.fs.readFileString(f.statePath(String(draft.runId)));
    const replay = yield* f.author(request).pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false));
    expect(replay.jobRef).toBe(accepted.jobRef);
    expect(yield* f.fs.readFileString(inputPath)).toBe(originalInput);
    expect(yield* f.fs.readFileString(f.statePath(String(draft.runId)))).toBe(stateAfterAdmission);
  }).pipe(TestClock.withLive, provideNative),
);

effectIt.effect.each([
  'initial-source',
  'update-source',
  'update-changed-source',
  'update-history',
  'update-root',
  'verified-root',
  'promote-root',
  'promote-verified',
] as const)('resumes the exact public standard save at %s without duplicate artifact effects', cut =>
  Effect.gen(function* () {
    const f = yield* setup;
    const file = f.path.join(f.root, 'fault-spec.json');
    yield* f.fs.writeFileString(file, JSON.stringify(specBusiness));
    const start = {
      command: 'start',
      featureName: 'Fault recovery',
      kind: 'spec',
      contentFile: file,
      installationTarget: 'codex',
    };
    const prior = cut === 'initial-source' ? undefined : yield* f.author(start);
    if (cut === 'update-changed-source') {
      // The admitted update inspects source that differs from its predecessor draft.
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = "revised";\n');
      yield* runCommandEffect('git', ['-C', f.repo, 'add', 'source.ts']);
      yield* runCommandEffect('git', [
        '-C',
        f.repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-m',
        'Revised fixture source',
      ]);
      expect((yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home})).snapshot.state).toBe(
        'ready',
      );
    }
    const runId = prior
      ? String(prior.runId)
      : 'task-' + EffectString.slice(0, 48)(sha256HexSync('repo\nfault-recovery'));
    const promotion = cut === 'promote-root' || cut === 'promote-verified';
    const intended =
      cut === 'initial-source' || promotion
        ? specBusiness
        : {...specBusiness, objective: 'Keep the complete revised specification available.'};
    yield* f.fs.writeFileString(file, JSON.stringify(intended));
    const action =
      promotion && prior
        ? {
            command: 'decide',
            authoringRef: prior.authoringRef,
            userDecision: 'approve',
            userResponse: 'I approve the exact displayed specification after independent review.',
            review: {outcome: 'accepted', blockingIssueCount: 0},
          }
        : prior
          ? {command: 'save', authoringRef: prior.authoringRef, contentFile: file}
          : start;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* ResourceStore;
    const statePath = f.path.join(f.config.agentContextHome, 'workflow-automations', 'native-v1', runId + '.json');
    const observe = () =>
      readNativeWorkflowState(f.config, runId).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.orDie,
      );
    let injected = false;
    const writes = new Map<string, number>();
    const resource = ResourceStore.of({
      ...store,
      writeChecked: (...args) =>
        store.writeChecked(...args).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              const current = yield* observe();
              const operation = current?.state.operations.at(-1);
              if (operation)
                writes.set(operation.intent.operationId, (writes.get(operation.intent.operationId) ?? 0) + 1);
              const hint = operation?.intent.nameHint;
              if (
                !injected &&
                operation?.status === 'prepared' &&
                (cut === 'initial-source' || cut === 'update-source' || cut === 'update-changed-source'
                  ? hint === 'source'
                  : cut === 'update-history'
                    ? hint === 'history'
                    : (cut === 'update-root' || cut === 'promote-root') && operation.intent.role === 'authoring-root')
              ) {
                injected = true;
                return yield* Effect.die(new Error('Injected standard save acknowledgement loss at ' + cut));
              }
            }),
          ),
        ),
    });
    const failingFs = FileSystem.make({
      ...fs,
      rename: (from, to) =>
        fs.rename(from, to).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if (to !== statePath || injected || (cut !== 'verified-root' && cut !== 'promote-verified')) return;
              const current = yield* observe();
              const reservation = current?.state.authoringSave;
              const operation = current?.state.operations.at(-1);
              if (
                reservation &&
                current &&
                current.state.operations.length > reservation.operationStart &&
                operation?.status === 'verified' &&
                operation.intent.role === 'authoring-root'
              ) {
                injected = true;
                return yield* Effect.die(new Error('Injected verified root before reservation finalization'));
              }
            }),
          ),
        ),
    });
    const interrupted = yield* f
      .author(action)
      .pipe(
        Effect.provideService(ResourceStore, resource),
        Effect.provideService(FileSystem.FileSystem, failingFs),
        Effect.exit,
      );
    expect(interrupted._tag).toBe('Failure');
    expect(injected).toBe(true);
    const pending = yield* readNativeWorkflowState(f.config, runId);
    if (!pending?.state.authoringSave) throw new Error('The real native fault must retain its exact reservation.');
    const prefix = pending.state.operations;
    const pendingBytes = yield* f.fs.readFileString(statePath);
    const journal = yield* f.fs.readFileString(f.journalPath(pending.state.bindingId));
    yield* f.fs.writeFileString(
      file,
      JSON.stringify({...intended, objective: 'Changed intent cannot reuse the admitted save.'}),
    );
    expect(
      yield* runNativeTaskAuthoring(f.config, {
        callerCwd: f.repo,
        ...action,
        ...(promotion ? {userResponse: 'A different response cannot reuse this admitted approval.'} : {}),
      }).pipe(
        Effect.provideService(SystemInfo, f.scoped),
        Effect.provideService(ResourceStore, resource),
        Effect.result,
      ),
    ).toMatchObject({failure: {code: 'pending-operation'}});
    expect(yield* f.fs.readFileString(statePath)).toBe(pendingBytes);
    expect(yield* f.fs.readFileString(f.journalPath(pending.state.bindingId))).toBe(journal);
    yield* f.fs.writeFileString(file, JSON.stringify(intended));
    const recovered = yield* f.author(action).pipe(Effect.provideService(ResourceStore, resource));
    expect(recovered.status).toBe(promotion ? 'ready' : 'draft');
    const after = yield* readNativeWorkflowState(f.config, runId);
    expect(after?.state.authoringSave).toBeUndefined();
    if (!after) throw new Error('The original canonical run must remain.');
    expect(after.state.generation).toBe(pending.state.generation);
    expect(after.state.bindingId).toBe(pending.state.bindingId);
    expect(A.map(after.state.operations.slice(0, prefix.length), operation => operation.intent)).toEqual(
      A.map(prefix, operation => operation.intent),
    );
    expect(new Set(A.map(after.state.operations, operation => operation.intent.operationId)).size).toBe(
      after.state.operations.length,
    );
    expect(A.every([...writes.values()], count => count === 1)).toBe(true);
    const detail = yield* f.author({command: 'read', authoringRef: recovered.authoringRef, detail: 'document'});
    expect(object(detail.document).objective).toBe(intended.objective);
    // Independent native authoring read is an oracle, never a caller recovery step.
    const canonical = object(
      object(
        yield* f.call({
          ...f.base('authoring', runId, after.state.generation),
          command: 'load',
          uri: object(recovered.root).uri,
          detail: 'document',
        }),
      ).authoring,
    ).document;
    expect(detail.document).toEqual(canonical);
    const operation = after.state.operations.at(-1);
    if (!operation?.artifact) throw new Error('The final root must have a verified artifact.');
    const root = decodeAuthoringArtifact(operation.artifact.body, AuthoringRootSchema);
    if (prior) {
      expect(root.previous).toBeDefined();
      if (!root.previous) throw new Error('An update must preserve its previous root.');
      const historical = decodeAuthoringArtifact(
        yield* Schema.decodeUnknownEffect(Schema.String)(
          object(
            object(yield* f.call({...f.base('read', runId, after.state.generation), uri: root.previous.uri})).artifact,
          ).body,
        ),
        AuthoringRootSchema,
      );
      expect(historical.documentHash).toBe(prior.documentHash);
    }
    const completeBytes = yield* f.fs.readFileString(statePath);
    const count = A.reduce([...writes.values()], 0, (sum, value) => sum + value);
    expect(yield* f.author(action).pipe(Effect.provideService(ResourceStore, resource))).toMatchObject({
      replayed: true,
      authoringRef: recovered.authoringRef,
    });
    expect(yield* f.fs.readFileString(statePath)).toBe(completeBytes);
    expect(A.reduce([...writes.values()], 0, (sum, value) => sum + value)).toBe(count);
  }).pipe(TestClock.withLive, provideNative),
);

const asciiId = fc.string({unit: fc.constantFrom('a', 'b', '0', '9', '-', '_'), minLength: 1, maxLength: 24});
const hexDigest = fc.string({unit: fc.constantFrom('0', '1', 'a', 'b', 'e', 'f'), minLength: 64, maxLength: 64});
fcEffectProp(
  effectIt,
  'round-trips bounded canonical authoring continuations without a store or source dependency',
  {
    kind: fc.constantFrom('spec' as const, 'plan' as const),
    suffix: asciiId,
    documentHash: hexDigest,
    stateRevision: hexDigest,
    generationHash: hexDigest,
  },
  value =>
    Effect.gen(function* () {
      const expected = {
        version: 1 as const,
        kind: value.kind,
        runId: 'run-' + value.suffix,
        operationId: 'author-' + value.suffix,
        documentHash: value.documentHash,
        stateRevision: value.stateRevision,
        generationHash: value.generationHash,
      };
      const encoded = encodeNativeAuthoringTaskRef(expected);
      expect(encoded.length).toBeLessThan(4096);
      expect(encoded).toMatch(/^authorref-v1\.[A-Za-z0-9_-]+$/u);
      expect(yield* decodeNativeAuthoringTaskRef(encoded)).toEqual(expected);
      expect(encodeNativeAuthoringTaskRef(yield* decodeNativeAuthoringTaskRef(encoded))).toBe(encoded);
    }),
  {fastCheck: {numRuns: 32}},
);

fcEffectProp(
  effectIt,
  'foreign same-basename roots cannot mutate authoring job state for any generated cancel or resume attempt',
  {
    operation: fc.constantFrom('cancel' as const, 'resume' as const),
    suffix: asciiId,
  },
  value =>
    Effect.gen(function* () {
      const f = yield* setup;
      const file = f.path.join(f.root, 'foreign-property-spec.json');
      yield* f.fs.writeFileString(file, JSON.stringify(specBusiness));
      const accepted = yield* f
        .author({
          command: 'start',
          featureName: 'Generated foreign job owner binding',
          kind: 'spec',
          contentFile: file,
          installationTarget: 'codex',
          saveMode: 'background',
        })
        .pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false));
      const runId = String(accepted.runId);
      const jobRef = String(accepted.jobRef);
      const jobPayload = object(
        JSON.parse(
          Buffer.from(
            EffectString.replaceAll(
              '_',
              '/',
            )(EffectString.replaceAll('-', '+')(EffectString.slice('authorjob-v1.'.length)(jobRef))),
            'base64',
          ).toString('utf8'),
        ),
      );
      const run = yield* readNativeWorkflowState(f.config, runId);
      if (!run) throw new Error('The submitted job has no native run.');
      const foreignRepo = f.path.join(f.root, 'generated-' + value.suffix, 'repo');
      yield* f.fs.makeDirectory(foreignRepo, {recursive: true});
      yield* f.fs.writeFileString(f.path.join(foreignRepo, 'source.ts'), 'export const foreign = true;\n');
      yield* runCommandEffect('git', ['init', '--initial-branch=main', foreignRepo]);
      const beforeRun = yield* f.fs.readFileString(f.statePath(runId));
      const jobDirectory = f.path.join(f.home, 'workflow-automations', 'native-v1', 'jobs', runId);
      const beforeJobs = yield* snapshotAuthoringJobFiles(f, jobDirectory);
      const result = yield* runNativeJob(
        f.config,
        {
          protocolVersion: 1,
          executorVersion: 1,
          action: 'job',
          command: value.operation,
          runId,
          generation: run.state.generation,
          jobId: jobPayload.jobId,
        },
        () => Effect.void,
      ).pipe(Effect.provideService(SystemInfo, {...f.scoped, currentDirectory: () => foreignRepo}), Effect.result);
      expect(result).toMatchObject({failure: {code: 'binding-drift'}});
      expect(yield* f.fs.readFileString(f.statePath(runId))).toBe(beforeRun);
      const afterJobs = yield* snapshotAuthoringJobFiles(f, jobDirectory);
      expect(afterJobs).toEqual(beforeJobs);
    }).pipe(TestClock.withLive, provideNative),
  {fastCheck: {numRuns: 4}},
);
