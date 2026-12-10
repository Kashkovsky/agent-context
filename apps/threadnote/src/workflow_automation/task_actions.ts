import {runNativeTaskWaiver, withNativeTaskWaivers, runNativeTaskSetProfile} from './task_policy_actions.js';
import {
  nativeWorkflowPolicyOf,
  fillNativeNext,
  nativeNextForTaskAction,
  withNativeNext,
  nativeRefusal,
  decideGate,
  nativeNext,
  nativeWaivableGateIds,
  nativeWorkflowPolicies,
  resolveNativeWorkflowPolicy,
} from '@threadnote/workflow-automations/gates';
import {runStandalonePrWatch} from './standalone_pr_watch.js';
import {SystemInfo} from '@threadnote/platform/system';
import {
  decodeNativeAuthoringDocument,
  NativeCompactIntentSchema,
  NativeCompactSourceSnapshotSchema,
  nativeSpecIntentDigest,
  projectNativeCompactIntent,
  nativePlanIntentPolicyFor,
} from '@threadnote/workflow-automations/authoring';
import {NativeCloseoutProposalSchema} from '@threadnote/workflow-automations/closeout';
import {
  NativeCyclePublicationAuthoritySchema,
  NativeCycleValidationInputSchema,
  resolveNativeCycleAcceptance,
} from '@threadnote/workflow-automations/cycle';
import {NativeCyclePacketOptionsSchema} from '@threadnote/workflow-automations/cycle-packet';
import * as CycleOutput from '@threadnote/workflow-automations/cycle-output';
import {NativeCycleReviewSchema} from '@threadnote/workflow-automations/cycle-review';
import {
  nativeCyclePhaseReviewUsage,
  nativeCycleCoverage,
  nativeCycleCoverageWaiver,
  nativeCycleLatestSnapshot,
} from '@threadnote/workflow-automations/cycle-runtime';
import {workflowTitleSlug} from '@threadnote/workflow-automations/naming';
import {
  decodeNativeTaskActionRef,
  decodeNativeTaskStartReference,
  encodeNativeTaskActionRef,
  nativeTaskStartReferenceIsCurrent,
  nativeTaskStartRunId,
  NativeTaskAnchorSchema,
  NativeTaskStartRequestSchema,
  projectNativeTaskView,
} from '@threadnote/workflow-automations/task';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  Effect,
  Array as EffectArray,
  Option as EffectOption,
  pipe as EffectPipe,
  FileSystem,
  Path,
  Predicate,
  Schedule,
  Schema,
} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {gitValue, resolveRepoName} from '../utils.js';
import {inspectWorkflowJournal, withWorkflowLock} from '../workflow_memory/journal.js';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {validateWorkflowGraphProject} from '../workflow_memory/graph_scope.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {
  authoringSaveIntentMismatch,
  compactSavePrefixMismatch,
  inspectNativeNewPaths,
  inspectNativeSourcePaths,
} from './authoring.js';
import {makeWorkflowGitAdapter} from './cycle_git.js';
import {requireWorkflowGraphScope} from './graph.js';
import {readNativeTaskInstalledTarget} from './task_admission.js';
import {runCompactOriginAuthoringSave, runWorkflowAutomation} from './index.js';
import {nativePlanDocumentFromBusiness} from './task_authoring.js';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {nativeWorkflowError} from './memory.js';
import {readNativeWorkflowState} from './store.js';
import {
  busyStartCodes,
  compactIntentMatchesDocument,
  decodeStoredBindings,
  withBusyStartGuidance,
  nativeCompactIntentRequirement,
  nativeTaskStartMissingIntentMessage,
  nativeTaskStartShapeMessage,
  withConfirmArguments,
} from './task_start_support.js';
import {resumeReopenedNativeTaskPhase} from './task_reopen.js';
import {nativeRunNotFoundMessage, readNativeTaskView, verifyNativeTaskReopen} from './task.js';
import {inspectOldBindingOwners} from './task_binding_transition.js';
import {
  NativeTaskPrWatchFieldsSchema,
  sourceChangedCodes,
  validateNativeTaskWatchMaintenanceRoute,
  watchRecovery,
} from './task_pr_watch.js';
import {
  cycleRequest,
  currentNativeTaskRef,
  runNativeTaskSameLabelIntegration,
  NativeTaskSameLabelIntegrationSchema,
  fail,
  hasApprovedBasePlanTransition,
  hasExactAcceptedFullReview,
  inCheckout,
  isCurrentTaskTargetForRequalification,
  nativeTaskBindingsCanReconcile,
  reviewAttemptRef,
  reviewRecoveryDecision,
  reviewReplayAuthorityMatches,
  requalificationSnapshotId,
  snapshotRefMatchesBaseline,
  taskActionSnapshotRef,
  unwrapCycle,
  unwrapAuthoring,
  verifyRequalificationWitness,
  reviewSourceHint,
} from './task_action_helpers.js';
import {runNativeTaskFinish} from './task_closeout_action.js';
import {runNativeTaskSnapshotAction} from './task_snapshot_actions.js';
import {runNativeSharedPlanStart} from './portable_plan_start.js';
import {runNativeTaskSupplementalPublication} from './task_supplemental_publication.js';
import {requalifyInvalidNativeTaskTail} from './task_review_requalification.js';
import {
  runNativeTaskLocalDelivery,
  runNativeTaskCommitDelivery,
  runNativeTaskPrDelivery,
  runNativeTaskWatchAction,
} from './task_delivery_actions.js';
const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));
const packetInputSchema = Schema.Struct({
  capacity: NativeCyclePacketOptionsSchema.fields.capacity,
  anchors: Schema.Array(NativeTaskAnchorSchema).check(Schema.isBetweenLength(1, 128)),
  ownership: NativeCyclePacketOptionsSchema.fields.ownership,
  checks: NativeCyclePacketOptionsSchema.fields.checks,
  budgetBytes: NativeCyclePacketOptionsSchema.fields.budgetBytes,
  detailRefs: NativeCyclePacketOptionsSchema.fields.detailRefs,
});
const reviewInputSchema = Schema.Struct({
  mode: NativeCycleReviewSchema.fields.mode,
  selected: NativeCycleReviewSchema.fields.selected,
  lanes: Schema.optionalKey(NativeCycleReviewSchema.fields.lanes),
  findings: NativeCycleReviewSchema.fields.findings,
});
const compactReviewSchema = Schema.Struct({
  documentHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  outcome: Schema.Literals(['accepted', 'changes-requested']),
  blockingIssueCount: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
const prDeliverySchema = Schema.Struct({
  url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  headSha: Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),
  branch: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  baseBranch: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  state: Schema.Literals(['open', 'merged']),
});
export const NativeTaskPrDeliveryFieldsSchema = Schema.Struct({
  // Optional only for exact replay of legacy receipts; new delivery requires explicit text.
  userAuthority: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
  commitEvidence: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  pr: prDeliverySchema,
  publication: Schema.optionalKey(NativeCyclePublicationAuthoritySchema),
});
export type NativeTaskPrDeliveryFields = typeof NativeTaskPrDeliveryFieldsSchema.Type;
export const NativeTaskCommitDeliveryFieldsSchema = Schema.Struct({
  commitEvidence: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
});
export type NativeTaskCommitDeliveryFields = typeof NativeTaskCommitDeliveryFieldsSchema.Type;
export {NativeTaskPrWatchFieldsSchema} from './task_pr_watch.js';
export type NativeTaskPrWatchFields = typeof NativeTaskPrWatchFieldsSchema.Type;
const boundedRef = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192));
export const NativeTaskSupplementalAttachFieldsSchema = Schema.Struct({
  taskRef: boundedRef,
  phaseId: id,
  pr: prDeliverySchema,
  userAuthority: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
});
export const NativeTaskInvalidTailFieldsSchema = Schema.Struct({
  taskRef: boundedRef,
  predecessorRef: boundedRef,
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  userAuthority: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  phaseOwnedPaths: Schema.Array(
    Schema.Struct({
      phaseId: id,
      paths: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))).check(
        Schema.isBetweenLength(1, 256),
      ),
    }),
  ).check(Schema.isBetweenLength(1, 128)),
});
const closeoutProposalFields = {...NativeCloseoutProposalSchema.fields};
delete (closeoutProposalFields as Partial<typeof closeoutProposalFields>).watchWork;
export const NativeTaskCloseoutProposalSchema = Schema.Struct(closeoutProposalFields);
const requestSchema = Schema.Union([
  Schema.Struct({
    command: Schema.Literal('compact-start'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    intent: NativeCompactIntentSchema,
  }),
  Schema.Struct({
    command: Schema.Literal('compact-expand'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    document: Schema.Unknown,
  }),
  Schema.Struct({
    command: Schema.Literal('compact-confirm'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    presentedIntentHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    userResponse: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
    userDecision: Schema.optionalKey(Schema.Literals(['approve', 'reject', 'defer'])),
    baseBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
    delivery: Schema.optionalKey(Schema.Literals(['local', 'commit', 'pr'])),
    reconcileReason: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
    bindings: Schema.optionalKey(Schema.Record(id, Schema.Struct({branch: Schema.String, baseBranch: Schema.String}))),
    review: Schema.optionalKey(compactReviewSchema),
  }),
  Schema.Struct({
    command: Schema.Literal('begin'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    taskRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    command: Schema.Literal('resume'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    taskRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    command: Schema.Literal('reopen'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    taskRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    phaseId: id,
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    command: Schema.Literal('reconcile'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    taskRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    bindings: Schema.optionalKey(
      Schema.Record(
        id,
        Schema.Struct({
          branch: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
          baseBranch: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
        }),
      ),
    ),
  }),
  Schema.Struct({
    command: Schema.Literal('extend-review-budget'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    taskRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    additionalReviews: Schema.Finite.check(Schema.isInt(), Schema.isBetween({minimum: 1, maximum: 251})),
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    userAuthority: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    command: Schema.Literal('set-profile'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    profile: Schema.Literals(nativeWorkflowPolicies),
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    userAuthority: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
  }),
  Schema.Struct({
    command: Schema.Literal('waive'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    gate: Schema.Literals(nativeWaivableGateIds),
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    userAuthority: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    command: Schema.Literal('work'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    packet: packetInputSchema,
  }),
  Schema.Struct({
    command: Schema.Literal('record-snapshot'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    workRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
    reason: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
  }),
  Schema.Struct({
    command: Schema.Literal('supersede-unreviewed-snapshot'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    snapshotRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    command: Schema.Literal('recover-unreviewed-rebase-snapshot'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    snapshotRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    userAuthority: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    command: Schema.Literal('requalify-base-snapshot'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    snapshotRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    userAuthority: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  NativeTaskSameLabelIntegrationSchema,
  Schema.Struct({
    command: Schema.Literal('record-review'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    snapshotRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    taskRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
    userAuthority: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
    report: reviewInputSchema,
  }),
  Schema.Struct({
    command: Schema.Literal('record-validation'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    snapshotRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    validation: NativeCycleValidationInputSchema,
  }),
  Schema.Struct({
    command: Schema.Literal('deliver-local'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    validationRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    command: Schema.Literal('deliver-commit'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    validationRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    ...NativeTaskCommitDeliveryFieldsSchema.fields,
  }),
  Schema.Struct({
    command: Schema.Literal('deliver-pr'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    validationRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    ...NativeTaskPrDeliveryFieldsSchema.fields,
  }),
  Schema.Struct({
    command: Schema.Literal('watch-pr'),
    runId: Schema.optionalKey(id),
    prUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))),
    watchRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16384))),
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    validationRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
    deliveryRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192))),
    maintenanceValidationRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
    ...NativeTaskPrWatchFieldsSchema.fields,
    snapshotRef: Schema.optionalKey(boundedRef),
    candidateWatchRef: Schema.optionalKey(boundedRef),
    supplementalRef: Schema.optionalKey(boundedRef),
    pr: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048))),
  }),
  Schema.Struct({
    command: Schema.Literal('supplemental-publication'),
    runId: id,
    callerCwd: boundedRef,
    operation: Schema.Literal('attach'),
    ...NativeTaskSupplementalAttachFieldsSchema.fields,
  }),
  Schema.Struct({
    command: Schema.Literal('requalify-invalid-tail'),
    runId: id,
    callerCwd: boundedRef,
    ...NativeTaskInvalidTailFieldsSchema.fields,
  }),
  Schema.Struct({
    command: Schema.Literal('finish'),
    runId: id,
    callerCwd: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    proposal: Schema.optionalKey(NativeTaskCloseoutProposalSchema),
    prepareRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
    finishRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
    resume: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type NativeTaskActionRequest = typeof requestSchema.Type;
const runNativeTaskStartOnce = (config: RuntimeConfig, input: unknown) =>
  Effect.gen(function* () {
    const request = yield* Schema.decodeUnknownEffect(NativeTaskStartRequestSchema, {onExcessProperty: 'error'})(
      input,
    ).pipe(Effect.mapError(() => fail('invalid-request', nativeTaskStartShapeMessage(input))));
    if ('sharedPlanRef' in request) return yield* runNativeSharedPlanStart(config, request);
    // Delivery and bindings are chosen at compact-confirm, which owns the approval; start only returns them to repeat.
    const taskStartReference = request.taskRef ? decodeNativeTaskStartReference(request.taskRef) : undefined;
    if (request.taskRef && !taskStartReference)
      return yield* fail('invalid-task-ref', 'Provide a canonical run ID or current task-view reference.');
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    if (!path.isAbsolute(request.callerCwd))
      return yield* fail('invalid-request', 'callerCwd must be an absolute checkout path.');
    const cwd = yield* fs
      .realPath(request.callerCwd)
      .pipe(Effect.mapError(() => fail('workspace-not-found', 'callerCwd must resolve to an existing checkout.')));
    const reportedCheckout = yield* gitValue(['rev-parse', '--show-toplevel'], cwd);
    if (!reportedCheckout) return yield* fail('workspace-not-found', 'callerCwd must be inside a Git checkout.');
    const checkout = yield* fs
      .realPath(reportedCheckout)
      .pipe(Effect.mapError(() => fail('workspace-not-found', 'The Git checkout root could not be resolved.')));
    const repositoryName = (yield* resolveRepoName(checkout)) ?? path.basename(checkout);
    const project = yield* Effect.try({
      try: () => workflowTitleSlug(repositoryName),
      catch: () => fail('invalid-project', 'The repository name cannot be used as a workflow project name.'),
    });
    const featureId = yield* Effect.try({
      try: () => workflowTitleSlug(request.featureName),
      catch: () => fail('invalid-feature', 'featureName must be a stable, nonblank task name.'),
    });
    const runId = nativeTaskStartRunId(taskStartReference, project, featureId);
    const stored = yield* readNativeWorkflowState(config, runId);
    const identity = {featureId, project};
    const currentSystem = yield* SystemInfo;
    const inCallerCheckout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(SystemInfo, {...currentSystem, currentDirectory: () => checkout}));
    const graphProject =
      request.graphProject === undefined
        ? undefined
        : yield* validateWorkflowGraphProject(config, checkout, request.graphProject);
    const requireGraphScope = (
      generation: string,
      profile: 'desktop' | 'codex-cloud-personal' | 'cursor-cloud-personal',
      team?: string,
    ) =>
      requireWorkflowGraphScope(config, {
        checkout,
        runId,
        project,
        featureId,
        generation,
        profile,
        policy: nativeWorkflowPolicyOf(stored?.state ?? resolveNativeWorkflowPolicy(config, request.workflowProfile)),
        recovery: stored ? 'new-task' : 'same-task',
        ...(team === undefined ? {} : {team}),
        ...((stored?.state.graphProject ?? graphProject) === undefined
          ? {}
          : {graphProject: stored?.state.graphProject ?? graphProject}),
      }).pipe(inCallerCheckout);
    if (stored) {
      if (graphProject !== undefined && graphProject !== stored.state.graphProject)
        return yield* fail(
          'graph-scope-conflict',
          'This run already has an immutable graph scope. Start a new task with a new feature name and graphProject or --graph-project, or make the manifest unambiguous.',
        );
      // The run title only names its memory family; saved intent is compared below, so re-authored intent continues.
      if (stored.state.project !== project || stored.state.featureId !== featureId)
        return yield* fail(
          'task-identity-conflict',
          'This task name already belongs to different canonical intent. Resume its current task card or choose a new feature name.',
        );
      if (request.workflowProfile !== undefined && request.workflowProfile !== nativeWorkflowPolicyOf(stored.state))
        return yield* fail(
          'workflow-profile-conflict',
          'This task already runs under another workflow profile. Resume it without --workflow-profile or start a new feature name.',
        );
      const storedProfile = stored.state.profile ?? 'desktop';
      const selectedTarget = yield* readNativeTaskInstalledTarget(config, request.installationTarget, checkout, [
        storedProfile,
      ]);
      const view = yield* readNativeTaskView(config, {runId, callerCwd: checkout, detail: 'packet'});
      if (!nativeTaskStartReferenceIsCurrent(taskStartReference, stored, [request.taskRef, view.taskRef]))
        return yield* fail('stale-task-ref', 'Read the current task card before starting or resuming this task.');
      if (selectedTarget.installedDigest !== stored.state.generation) {
        const owners = yield* inspectOldBindingOwners(config, stored);
        const repeatedOwners = yield* inspectOldBindingOwners(config, stored);
        const latest = yield* readNativeWorkflowState(config, runId).pipe(Effect.result);
        const unresolved = [...owners.unresolved];
        if (stableJson(owners) !== stableJson(repeatedOwners))
          unresolved.push({owner: 'readback', status: 'changed', reason: 'run-owned-owner-readback-changed'});
        if (latest._tag !== 'Success' || latest.success?.revision !== stored.revision)
          unresolved.push({
            owner: 'canonical-run',
            status: 'changed',
            reason: 'run-revision-changed-during-cutover-inspection',
          });
        const outcome = unresolved.length === 0 ? 'drained' : 'needs-drain';
        return {
          status: 'binding-transition' as const,
          outcome,
          runId,
          taskRef: runId,
          binding: {
            runId: stored.state.runId,
            generation: stored.state.generation,
            bindingId: stored.state.bindingId,
            profile: storedProfile,
          },
          selectedTarget: {
            surfaceId: selectedTarget.target.surfaceId,
            profile: selectedTarget.target.profile,
            installedDigest: selectedTarget.installedDigest,
          },
          owners: unresolved.length > 0 ? unresolved : [],
          view,
        };
      }
      const root = EffectArray.findFirst(
        [...stored.state.operations].reverse(),
        operation =>
          operation.status === 'verified' &&
          operation.intent.artifactKey === 'author-root-plan' &&
          operation.artifact !== undefined,
      );
      const reservation = stored.state.authoringSave;
      if (root._tag === 'Some' && !reservation) {
        if (request.intent === undefined) return {status: 'resumed' as const, runId, taskRef: runId, view};
        const loaded = yield* inCallerCheckout(
          runWorkflowAutomation(
            config,
            authoringRequest(stored, 'load', {uri: root.value.artifact!.uri, detail: 'document'}),
          ).pipe(Effect.map(unwrapAuthoring)),
        );
        const document = yield* Effect.try({
          try: () => decodeNativeAuthoringDocument(loaded.document),
          catch: nativeWorkflowError,
        });
        if (!compactIntentMatchesDocument(request.intent, document))
          return yield* fail(
            'task-intent-conflict',
            'The saved task has different business intent. Continue its current task or choose a new feature name; existing intent was not overwritten.',
          );
        return {status: 'resumed' as const, runId, taskRef: runId, view};
      }
      // Only the initial compact save continues here; the saver verifies its complete digest and receipt prefix.
      const pendingCompactSave = reservation?.operationStart === 0 && reservation.rootUri === null;
      const savedTitle = stored.state.title === undefined ? '' : ` (title "${stored.state.title}")`;
      if (request.intent === undefined) {
        if (pendingCompactSave)
          return yield* fail(
            'task-intent-missing',
            `This task has an unfinished compact save. Repeat workflow_task_start with this featureName and its original intent${savedTitle} to finish it, or start a new featureName.`,
          );
        if (stored.state.operations.length > 0 || reservation)
          return {status: 'resumed' as const, runId, taskRef: runId, view};
        return yield* fail(
          'task-intent-missing',
          `This task has no saved intent yet. Repeat workflow_task_start with this featureName and ${nativeCompactIntentRequirement}.`,
        );
      }
      if ((stored.state.operations.length > 0 || reservation) && !pendingCompactSave)
        return yield* fail(
          'task-intent-missing',
          'This task has unrelated workflow history; no replacement intent was written.',
        );
      if (request.intent.eligibility.status === 'needs-planning') {
        if (pendingCompactSave)
          return yield* fail(
            'task-intent-conflict',
            'Resume the admitted compact save with its original eligible business intent; no intent was changed.',
          );
        return {
          status: 'needs-planning' as const,
          missingDecision: request.intent.eligibility.missingDecision,
          evidenceRefs: request.intent.eligibility.evidenceRefs,
          eligibilityRationale: request.intent.eligibilityRationale,
        };
      }
      const source = yield* inCallerCheckout(inspectNativeSourcePaths(checkout, request.intent.affectedPaths));
      // The saved run proves this start is a resume: the change may already have created a declared file.
      yield* inCallerCheckout(inspectNativeNewPaths(checkout, request.intent.newPaths ?? [], true));
      const projected = projectNativeCompactIntent(request.intent, identity, source);
      if (projected.status !== 'eligible') return projected;
      yield* requireGraphScope(stored.state.generation, stored.state.profile, stored.state.team);
      const started = yield* runNativeTaskAction(config, {
        command: 'compact-start',
        runId,
        callerCwd: checkout,
        intent: request.intent,
      }).pipe(
        Effect.mapError(error =>
          pendingCompactSave && intentMismatchMessages.has(error.message)
            ? WorkflowAutomationError.make({
                ...error,
                message: `This task has an unfinished compact save from different intent${savedTitle}. Repeat that exact original intent to finish it, or start a new featureName; nothing was overwritten.`,
              })
            : error,
        ),
      );
      return {
        ...withConfirmArguments(started, request, runId, checkout),
        runId,
        taskRef: runId,
        resumed: true,
        ...(pendingCompactSave ? {recovered: true} : {}),
      };
    }
    if (request.taskRef)
      return yield* fail(
        'run-not-found',
        'The supplied taskRef does not resolve to an existing native task. Use the runId that workflow_task_start returned.',
      );
    if (request.intent === undefined)
      return yield* fail('invalid-request', nativeTaskStartMissingIntentMessage(request.featureName));
    if (request.intent.eligibility.status === 'needs-planning')
      return {
        status: 'needs-planning' as const,
        missingDecision: request.intent.eligibility.missingDecision,
        evidenceRefs: request.intent.eligibility.evidenceRefs,
        eligibilityRationale: request.intent.eligibilityRationale,
      };
    const target = yield* readNativeTaskInstalledTarget(config, request.installationTarget, checkout);
    const source = yield* inCallerCheckout(inspectNativeSourcePaths(checkout, request.intent.affectedPaths));
    yield* inCallerCheckout(inspectNativeNewPaths(checkout, request.intent.newPaths ?? []));
    const projected = projectNativeCompactIntent(request.intent, identity, source);
    if (projected.status !== 'eligible') return projected;
    yield* requireGraphScope(target.installedDigest, target.target.profile);
    const initialized = yield* inCallerCheckout(
      runWorkflowAutomation(config, {
        protocolVersion: 1,
        executorVersion: 1,
        action: 'init',
        runId,
        project,
        featureId,
        generation: target.installedDigest,
        profile: target.target.profile,
        title: request.intent.title,
        ...(graphProject === undefined ? {} : {graphProject}),
        ...(request.workflowProfile === undefined ? {} : {policy: request.workflowProfile}),
      }),
    );
    const initResult: unknown = initialized;
    if (Predicate.isObject(initResult) && initResult.status === 'error')
      return yield* fail(
        typeof initResult.code === 'string' ? initResult.code : 'task-start-failed',
        typeof initResult.message === 'string' ? initResult.message : 'The native task could not be initialized.',
      );
    const started = yield* runNativeTaskAction(config, {
      command: 'compact-start',
      runId,
      callerCwd: checkout,
      intent: request.intent,
    });
    return {...withConfirmArguments(started, request, runId, checkout), runId, taskRef: runId};
  }).pipe(
    Effect.catchDefect(error => Effect.fail(nativeWorkflowError(error))),
    Effect.mapError(nativeWorkflowError),
  );
const authoringRequest = (
  stored: NonNullable<Effect.Success<ReturnType<typeof readNativeWorkflowState>>>,
  command: string,
  fields: object,
) => ({
  protocolVersion: 1,
  executorVersion: 1,
  action: 'authoring',
  command,
  runId: stored.state.runId,
  generation: stored.state.generation,
  ...fields,
});

const requireEffectValue = <A>(value: A | undefined, message: string): A => {
  if (value === undefined) throw fail('invalid-state', message);
  return value;
};

const standardRefusedRecoveries = new Set<string>([
  'supersede-unreviewed-snapshot',
  'recover-unreviewed-rebase-snapshot',
  'requalify-base-snapshot',
  'requalify-invalid-tail',
]);

/** Admission waits no time while an account is held, so a lock another process releases within seconds is transient. */
const nativeTaskStartAdmissionRetries = 3;
const nativeTaskStartAdmissionBackoffMilliseconds = 250;
/** The saver's refusals when a repeated start sends other intent than the admitted compact save. */
const intentMismatchMessages = new Set([authoringSaveIntentMismatch, compactSavePrefixMismatch]);

/**
 * Starting is idempotent under the same intent: the run ID derives from the project and feature, and a repeated start
 * resumes any pending compact save. A transient admission-busy or memory-busy failure (a recall embedding worker can
 * hold the canonical-account lock for a while) therefore retries the whole start a few times. Every other failure
 * still surfaces at once.
 */
export const runNativeTaskStart = (config: RuntimeConfig, input: unknown) =>
  runNativeTaskStartOnce(config, input).pipe(
    Effect.retry({
      schedule: Schedule.exponential(nativeTaskStartAdmissionBackoffMilliseconds),
      times: nativeTaskStartAdmissionRetries,
      while: error => busyStartCodes.includes(nativeWorkflowError(error).code),
    }),
    Effect.mapError(withBusyStartGuidance),
  );

/** Typed task operations over the existing cycle state; references never authorize a mutation by themselves. */
export const runNativeTaskAction = (config: RuntimeConfig, input: unknown) =>
  runNativeTaskActionCore(config, input).pipe(Effect.catch(error => withTaskNext(config, input, error)));

/**
 * A refusal without a named next command points at the action on the current task card, or at reopen when a deliver
 * card's source changed. Placeholders the card or the request already answer are filled; a refused reference is never
 * one of them, so the card's current reference takes its place.
 */
const withTaskNext = (config: RuntimeConfig, input: unknown, cause: unknown) =>
  Effect.gen(function* () {
    const error = watchRecovery(input, nativeWorkflowError(cause));
    if (!Predicate.isObject(input) || typeof input.runId !== 'string' || typeof input.callerCwd !== 'string')
      return yield* error;
    const {runId, callerCwd} = input;
    // Project the card from stored state only: a refusal must not reach providers or watches.
    const current = yield* readNativeWorkflowState(config, runId).pipe(Effect.exit);
    const stored = current._tag === 'Success' ? current.value : undefined;
    const view = stored ? projectNativeTaskView(stored.state, stored.revision) : undefined;
    const reopenPhase =
      view?.next.action === 'deliver' && sourceChangedCodes.has(error.code) ? view.next.phaseId : undefined;
    const next =
      error.next ??
      (!view
        ? nativeNext.view({runId, callerCwd})
        : reopenPhase
          ? nativeNext.reopen({runId, callerCwd}, reopenPhase)
          : nativeNextForTaskAction(view.next.action, runId, callerCwd, stored?.state.cycle?.state.plan.delivery));
    return yield* withNativeNext(
      error,
      fillNativeNext(next, {
        taskRef: view?.taskRef,
        snapshotRef: view?.phase?.snapshot?.snapshotRef,
        validationRef:
          typeof input.validationRef === 'string' && !/-ref$/u.test(error.code)
            ? input.validationRef
            : view?.phase?.validationRef,
      }),
    );
  });

const runNativeTaskActionCore = (config: RuntimeConfig, input: unknown) =>
  Effect.gen(function* () {
    const request = yield* Schema.decodeUnknownEffect(requestSchema, {onExcessProperty: 'error'})(input).pipe(
      Effect.mapError(error =>
        fail('invalid-request', `Invalid task-action input: ${EffectString.slice(0, 768)(error.message)}`),
      ),
    );
    if (request.command === 'integrate-same-label-base-snapshot')
      return yield* runNativeTaskSameLabelIntegration(config, request);
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    if (!path.isAbsolute(request.callerCwd))
      return yield* fail('invalid-request', 'callerCwd must be an absolute checkout path.');
    const callerCwd = yield* fs
      .realPath(request.callerCwd)
      .pipe(Effect.mapError(() => fail('workspace-not-found', 'callerCwd must resolve to an existing checkout.')));
    const reportedCheckout = yield* gitValue(['rev-parse', '--show-toplevel'], callerCwd);
    if (!reportedCheckout) return yield* fail('workspace-not-found', 'callerCwd must be inside a Git checkout.');
    // Canonicalize both filesystem roots: Windows Git may report a different casing or separator.
    const checkout = yield* fs
      .realPath(reportedCheckout)
      .pipe(Effect.mapError(() => fail('workspace-not-found', 'The Git checkout root could not be resolved.')));
    if (request.command === 'watch-pr') {
      // An explicit PR identity always selects monitor-only standalone monitoring; runId alone never grants it proof.
      const workflowProof = EffectArray.some(
        [
          request.validationRef,
          request.deliveryRef,
          request.phaseId,
          request.snapshotRef,
          request.candidateWatchRef,
          request.supplementalRef,
          request.pr,
        ],
        value => value !== undefined,
      );
      const standalone = request.prUrl !== undefined || request.watchRef !== undefined || request.runId === undefined;
      yield* validateNativeTaskWatchMaintenanceRoute(request, standalone);
      if (standalone && workflowProof)
        return yield* fail(
          'invalid-request',
          request.prUrl !== undefined || request.watchRef !== undefined
            ? 'Remove prUrl and watchRef for a workflow-bound watch, or remove the workflow proof fields for a monitor-only standalone watch.'
            : 'Add runId for a workflow-bound watch, or use prUrl without workflow proof fields for a monitor-only standalone watch.',
        );
      if (standalone) {
        const {runId: _runId, ...standaloneRequest} = request;
        return yield* runStandalonePrWatch(config, standaloneRequest, checkout);
      }
    }
    if (request.runId === undefined) return yield* fail('invalid-request', 'Use the workflow run identifier.');
    const runId = request.runId;
    const stored = yield* readNativeWorkflowState(config, request.runId);
    if (!stored) return yield* fail('run-not-found', nativeRunNotFoundMessage);
    const journal = yield* inCheckout(
      withWorkflowLock(config, stored.state.bindingId, inspectWorkflowJournal(config, stored.state.bindingId)),
      checkout,
    );
    if ((yield* fs.realPath(journal.state.binding.repo)) !== checkout)
      return yield* fail('wrong-checkout', 'Use the checkout bound to this native run.');
    if (request.command === 'set-profile') return yield* runNativeTaskSetProfile(config, request, stored, checkout);
    // A standard run keeps one way to record source: the newest tree supersedes an unreviewed snapshot and a moved
    // base needs no requalification, so the strict recovery commands would only mix receipt lineages.
    if (standardRefusedRecoveries.has(request.command) && nativeWorkflowPolicyOf(stored.state) === 'standard')
      return yield* nativeRefusal(
        'standard-profile-recovery',
        'A standard-profile run records the current tree with record-snapshot instead of this strict recovery.',
        {next: nativeNext.snapshot({runId: request.runId, callerCwd: checkout})},
      );

    if (
      request.command === 'compact-start' ||
      request.command === 'compact-expand' ||
      request.command === 'compact-confirm'
    ) {
      const authoring = (command: string, fields: object = {}, compactOriginCreation = false) =>
        inCheckout(
          (compactOriginCreation ? runCompactOriginAuthoringSave : runWorkflowAutomation)(
            config,
            authoringRequest(stored, command, fields),
          ).pipe(Effect.map(unwrapAuthoring)),
          checkout,
        );
      const rootOperation = EffectArray.findFirst(
        [...stored.state.operations].reverse(),
        operation =>
          operation.status === 'verified' &&
          operation.intent.artifactKey === 'author-root-plan' &&
          operation.artifact !== undefined,
      );
      const root = rootOperation?._tag === 'Some' ? rootOperation.value.artifact : undefined;
      const loadRoot = () =>
        Effect.gen(function* () {
          if (!root) return yield* fail('authoring-root-missing', 'Create a compact task draft before confirming it.');
          const loaded = yield* authoring('load', {uri: root.uri, detail: 'document'});
          const document = yield* Effect.try({
            try: () => decodeNativeAuthoringDocument(loaded.document),
            catch: nativeWorkflowError,
          });
          return {document, uri: root.uri, revision: root.revision, metadata: loaded};
        });

      if (request.command === 'compact-start') {
        if (request.intent.eligibility.status === 'needs-planning')
          return projectNativeCompactIntent(
            request.intent,
            {featureId: stored.state.featureId, project: stored.state.project},
            {head: EffectPipe('0', EffectString.repeat(40)), files: []},
          );
        const inspected = yield* authoring('scope-inspect', {
          paths: request.intent.affectedPaths,
          ...(request.intent.newPaths === undefined ? {} : {newPaths: request.intent.newPaths}),
          literalOnly: true,
          // A fresh start checked absence before the run existed; a retry or resume may find created files.
          allowExistingNewPaths: true,
        });
        const sourceSnapshot = yield* Schema.decodeUnknownEffect(NativeCompactSourceSnapshotSchema)(
          inspected.source,
        ).pipe(Effect.mapError(nativeWorkflowError));
        const projection = projectNativeCompactIntent(
          request.intent,
          {featureId: stored.state.featureId, project: stored.state.project},
          sourceSnapshot,
        );
        if (projection.status !== 'eligible') return projection;
        let document = projection.document;
        if (root) {
          const previous = yield* loadRoot();
          if (previous.document.kind !== 'plan' || !previous.document.compactOrigin)
            return yield* fail(
              'compact-origin-required',
              'This run already has a standard plan. Continue through its existing authoring flow.',
            );
          if (previous.document.compactOrigin.expanded)
            return yield* fail(
              'compact-already-expanded',
              'Continue through the expanded plan flow; a new compact start cannot replace this run’s material design.',
            );
          document = decodeNativeAuthoringDocument({
            ...document,
            compactOrigin: {
              ...previous.document.compactOrigin,
              eligibilityRationale: request.intent.eligibilityRationale,
            },
          });
        }
        const packet = yield* authoring('acceptance-packet', {document, detail: 'document'});
        const initialSave =
          stored.state.authoringSave?.operationStart === 0 && stored.state.authoringSave.rootUri === null;
        const saved = yield* authoring(
          'save',
          {
            document,
            ready: false,
            // A verified root can still belong to the unfinished original draft save.
            // Keep that save's runtime-owned CAS rather than inventing a second update.
            ...(initialSave
              ? {expectedRevision: null}
              : root
                ? {uri: root.uri, expectedRevision: root.revision}
                : {expectedRevision: null}),
          },
          true,
        );
        return {
          status: 'awaiting-user-confirmation',
          packet,
          root: saved.root,
          documentHash: saved.documentHash,
          intentHash: saved.intentHash,
          readiness: saved.readiness,
          next: 'Present the complete packet and collect a real user response for its exact intentHash.',
        };
      }

      if (request.command === 'compact-expand') {
        const previous = yield* loadRoot();
        if (previous.document.kind !== 'plan' || !previous.document.compactOrigin)
          return yield* fail('compact-origin-required', 'Only a compact-origin plan can be expanded in place.');
        const previousPlan = previous.document;
        // Business JSON is the contract. MCP accepts only business JSON; the CLI still accepts a complete document.
        const supplied =
          Predicate.isObject(request.document) && 'format' in request.document
            ? yield* Effect.try({
                try: () => decodeNativeAuthoringDocument(request.document),
                catch: nativeWorkflowError,
              })
            : yield* inCheckout(
                nativePlanDocumentFromBusiness(config, request.document, {
                  checkout,
                  featureId: stored.state.featureId,
                  project: stored.state.project,
                  previous: previousPlan,
                }),
                checkout,
              );
        if (
          supplied.kind !== 'plan' ||
          supplied.id !== stored.state.featureId ||
          supplied.project !== stored.state.project
        )
          return yield* fail('binding-drift', 'The expanded plan must retain this run’s plan identity.');
        if (supplied.openQuestions.length > 0 || supplied.decisions.length === 0)
          return {
            status: 'needs-planning',
            missingDecision:
              supplied.openQuestions[0] ?? 'Record the resolved product or design decision before expanding this run.',
            evidenceRefs: [],
          };
        const document = decodeNativeAuthoringDocument({
          ...supplied,
          compactOrigin: {...previous.document.compactOrigin, expanded: true},
        });
        const packet = yield* authoring('acceptance-packet', {document, detail: 'document'});
        const saved = yield* authoring('save', {
          document,
          ready: false,
          uri: previous.uri,
          expectedRevision: previous.revision,
        });
        return {
          status: 'awaiting-user-confirmation',
          packet,
          root: saved.root,
          documentHash: saved.documentHash,
          intentHash: saved.intentHash,
          readiness: saved.readiness,
          previousRoot: previous.uri,
          next: 'The earlier response does not approve this expanded intent; collect a response for this exact intentHash.',
        };
      }

      const current = yield* loadRoot();
      if (current.document.kind !== 'plan' || !current.document.compactOrigin)
        return yield* fail('compact-origin-required', 'This plan has no compact-origin confirmation obligation.');
      const intentHash = nativeSpecIntentDigest(current.document, nativePlanIntentPolicyFor(stored.state));
      if (request.presentedIntentHash !== intentHash)
        return yield* fail(
          'stale-intent',
          'The displayed compact intent changed. Run workflow_task_view for this run to retrieve the current packet, then present that packet before confirming.',
        );
      const existingCycle = stored.state.cycle?.state;
      if (existingCycle && request.delivery !== undefined && request.delivery !== existingCycle.plan.delivery)
        return yield* fail(
          'delivery-conflict',
          `This run admitted ${existingCycle.plan.delivery} delivery, and an admitted cycle keeps its delivery. Omit delivery, or start a new task for ${request.delivery} delivery.`,
        );
      const currentBranch = yield* gitValue(['branch', '--show-current'], checkout);
      // A replay that omits bindings reuses those the earlier confirming call stored with its confirmation.
      const storedConfirmation = current.metadata.confirmation;
      const storedBindings =
        Predicate.isObject(storedConfirmation) && storedConfirmation.intentHash === intentHash
          ? decodeStoredBindings(storedConfirmation.bindings)
          : undefined;
      if (!existingCycle && !request.baseBranch && !request.bindings && !storedBindings)
        return {status: 'missing-input', intentHash, missingInputs: ['baseBranch for the local cycle']};
      const priorBindings = new Map(
        EffectArray.map(
          existingCycle?.plan.phases ?? [],
          phase => [phase.id, {branch: phase.branch, baseBranch: phase.baseBranch}] as const,
        ),
      );
      // Precedence: explicit bindings, then the admitted cycle's bindings, then an explicit baseBranch, then stored ones.
      const bindings =
        request.bindings ??
        EffectRecord.fromEntries(
          EffectArray.map(current.document.phases, phase => {
            const fresh = request.baseBranch
              ? {branch: currentBranch ?? '', baseBranch: request.baseBranch}
              : (storedBindings?.[phase.id] ?? {branch: currentBranch ?? '', baseBranch: ''});
            return [phase.id, priorBindings.get(phase.id) ?? fresh] as const;
          }),
        );
      if (
        !currentBranch ||
        EffectArray.some(
          current.document.phases,
          phase => !bindings[phase.id]?.branch || !bindings[phase.id]?.baseBranch,
        ) ||
        EffectRecord.keys(bindings).length !== current.document.phases.length
      )
        return {
          status: 'missing-input',
          intentHash,
          missingInputs: ['An exact branch/base-branch binding for every phase'],
        };
      const existingConfirmation = Predicate.isObject(current.metadata.confirmation)
        ? current.metadata.confirmation
        : undefined;
      const priorResponse =
        existingConfirmation?.decision === 'approved' &&
        existingConfirmation.intentHash === intentHash &&
        typeof existingConfirmation.response === 'string'
          ? existingConfirmation.response
          : undefined;
      // Implicit replay requires no new response and a stored approval for the exact current intent.
      const implicitReplay = request.userDecision === undefined && request.userResponse === undefined;
      // The approval covers the delivery mode, so a replay cannot change the mode the user approved.
      // An older binary stored no delivery in the confirmation, so an admitted cycle supplies the approved mode.
      const approvedMode =
        priorResponse === undefined ? undefined : (existingConfirmation?.delivery ?? existingCycle?.plan.delivery);
      const approvedDelivery = approvedMode === 'commit' || approvedMode === 'pr' ? approvedMode : 'local';
      if (implicitReplay && priorResponse && request.delivery !== undefined && request.delivery !== approvedDelivery)
        return yield* fail(
          'delivery-not-confirmed',
          `The stored approval covers ${approvedDelivery} delivery. Present ${request.delivery} delivery with the compact-intent packet and record the user’s new response.`,
        );
      const delivery = request.delivery ?? existingCycle?.plan.delivery ?? approvedDelivery;
      const userDecision = request.userDecision ?? (implicitReplay && priorResponse ? 'approve' : undefined);
      const userResponse = request.userResponse ?? (implicitReplay ? priorResponse : undefined);
      if (!userDecision || !userResponse || (request.userDecision !== undefined && !request.userResponse))
        return {
          status: 'awaiting-user-confirmation',
          intentHash,
          delivery,
          missingDecision: `Provide the user’s actual response and an explicit approve/reject/defer decision for the displayed compact-intent packet with ${delivery} delivery.`,
          actorIdentity: 'caller-asserted; not independently verified by this local command boundary',
        };
      const confirmationResult = yield* authoring('confirm', {
        document: current.document,
        presentedIntentHash: request.presentedIntentHash,
        userResponse,
        userDecision,
      });
      if (!Predicate.isObject(confirmationResult.confirmation))
        return {
          status: userDecision,
          intentHash,
          response: userResponse,
          actorIdentity: 'caller-asserted; not independently verified by this local command boundary',
        };

      const confirmation = {...confirmationResult.confirmation, ...(delivery === 'local' ? {} : {delivery}), bindings};
      const saved = yield* authoring('save', {
        document: current.document,
        ready: true,
        uri: current.uri,
        expectedRevision: current.revision,
        confirmation,
        ...(request.review ? {review: request.review} : {}),
      });
      if (saved.readiness !== 'ready')
        return {
          status: 'awaiting-review',
          intentHash,
          root: saved.root,
          blockers: saved.readinessBlockers ?? [],
          confirmation,
          actorIdentity: 'caller-asserted; not independently verified by this local command boundary',
        };
      const exportPacket = yield* authoring('export-dev-cycle', {
        uri: current.uri,
        delivery,
        bindings,
      });
      const latest = yield* readNativeWorkflowState(config, request.runId);
      if (!latest) return yield* fail('run-not-found', 'The compact task run disappeared before cycle admission.');
      const cycle = unwrapCycle(
        yield* inCheckout(
          runWorkflowAutomation(
            config,
            cycleRequest(latest, {
              command: existingCycle ? 'reconcile' : 'init',
              expectedRevision: latest.revision,
              plan: exportPacket,
              ...(existingCycle
                ? {reason: request.reconcileReason ?? 'Admit the newly confirmed compact-origin plan on this same run.'}
                : {}),
            }),
          ),
          checkout,
        ),
      );
      const task = yield* inCheckout(readNativeTaskView(config, {runId: request.runId, callerCwd: checkout}), checkout);
      return {
        status: 'admitted',
        intentHash,
        root: saved.root,
        cycle,
        task,
        taskReadiness: task.status,
        actorIdentity: 'caller-asserted; not independently verified by this local command boundary',
      };
    }

    if (!stored.state.cycle) return yield* fail('cycle-not-found', 'This run has no admitted native cycle.');
    const runtime = stored.state.cycle;
    const state = runtime.state;
    if (
      request.command !== 'supersede-unreviewed-snapshot' &&
      state.plan.delivery !== 'local' &&
      state.plan.delivery !== 'commit' &&
      state.plan.delivery !== 'pr'
    )
      return yield* fail('task-scope', 'Task actions support approved local, commit, or PR-delivery cycles.');

    const taskView = () => readNativeTaskView(config, {runId: request.runId, callerCwd: checkout});
    const currentTaskRef = (view: Effect.Success<ReturnType<typeof taskView>>, action: string) =>
      currentNativeTaskRef(
        'taskRef' in request ? request.taskRef : undefined,
        stored.state,
        stored.revision,
        runId,
        action,
        view,
      );

    if (request.command === 'begin') {
      const view = yield* taskView();
      const currentPhaseId = 'phaseId' in view.next ? view.next.phaseId : undefined;
      if (!currentPhaseId) return yield* fail('task-not-ready', 'The current task card has no eligible phase.');
      const replayRef = decodeNativeTaskActionRef(request.taskRef);
      const existingBaseline = runtime.baselines[currentPhaseId];
      if (
        existingBaseline &&
        replayRef?.kind === 'task' &&
        replayRef.runId === request.runId &&
        replayRef.generationHash === sha256HexSync(stored.state.generation) &&
        replayRef.taskAction === 'implement' &&
        replayRef.phaseId === currentPhaseId &&
        replayRef.phaseHash === state.phases[currentPhaseId]?.phaseHash
      )
        return {
          status: 'begun',
          replayed: true,
          phaseId: currentPhaseId,
          phaseHash: state.phases[currentPhaseId]?.phaseHash,
          baseline: existingBaseline,
          task: view,
        };
      const ref = currentTaskRef(view, 'implement');
      if (!ref) return yield* fail('stale-task-ref', 'Read the current task card before beginning this phase.');
      const phaseId = currentPhaseId;
      const phaseHash = state.phases[phaseId]?.phaseHash;
      const baseline = runtime.baselines[phaseId];
      if (baseline) {
        if (ref.phaseHash !== phaseHash)
          return yield* fail('stale-task-ref', 'The phase contract changed after this task card was issued.');
        return {status: 'begun', replayed: true, phaseId, phaseHash, baseline, task: view};
      }
      const cycle = unwrapCycle(
        yield* inCheckout(
          runWorkflowAutomation(
            config,
            cycleRequest(stored, {command: 'begin-phase', phaseId, expectedRevision: stored.revision}),
          ),
          checkout,
        ),
      );
      const latest = yield* readNativeWorkflowState(config, request.runId);
      const latestBaseline = latest?.state.cycle?.baselines[phaseId];
      if (!latestBaseline) return yield* fail('phase-not-begun', 'The canonical phase baseline was not persisted.');
      return {
        status: 'begun',
        replayed: false,
        phaseId,
        phaseHash,
        baseline: latestBaseline,
        cycle,
        task: yield* taskView(),
      };
    }

    if (request.command === 'resume') {
      const ref = decodeNativeTaskActionRef(request.taskRef);
      const prior = ref?.phaseId ? state.phases[ref.phaseId] : undefined;
      if (
        ref?.kind === 'task' &&
        ref.runId === request.runId &&
        ref.generationHash === sha256HexSync(stored.state.generation) &&
        ref.taskAction === 'blocked' &&
        ref.phaseId &&
        ref.phaseHash === prior?.phaseHash &&
        prior?.reason === request.reason &&
        ['pending', 'active'].includes(prior.status)
      )
        return {status: 'resumed', replayed: true, phaseId: ref.phaseId, task: yield* taskView()};
      const view = yield* taskView();
      const current = currentTaskRef(view, 'blocked');
      if (!current) return yield* fail('stale-task-ref', 'Read the current blocked phase card before resuming.');
      const phaseId = current.phaseId;
      if (!phaseId || !['stale', 'blocked'].includes(state.phases[phaseId]?.status ?? ''))
        return yield* fail('phase-not-resumable', 'Only the current stale or blocked phase can be resumed.');
      if (!EffectString.trim(request.reason))
        return yield* fail('invalid-request', 'Record the concrete recovery reason.');
      const cycle = unwrapCycle(
        yield* inCheckout(
          runWorkflowAutomation(
            config,
            cycleRequest(stored, {
              command: 'resume-phase',
              phaseId,
              reason: request.reason,
              expectedRevision: stored.revision,
            }),
          ),
          checkout,
        ),
      );
      return {status: 'resumed', replayed: false, phaseId, cycle, task: yield* taskView()};
    }

    if (request.command === 'reopen') {
      if (!EffectString.trim(request.reason))
        return yield* fail('invalid-request', 'Record the observed reason for reopening the phase.');
      const phaseId = yield* verifyNativeTaskReopen(config, stored, checkout, request);
      const invalidation = cycleRequest(stored, {
        command: 'invalidate',
        phaseId,
        reason: request.reason,
        expectedRevision: stored.revision,
      });
      const invalidated = unwrapCycle(yield* inCheckout(runWorkflowAutomation(config, invalidation), checkout));
      // The reopened phase returns to pending at once so the card stays on it; dependents stay stale.
      const resumed = yield* resumeReopenedNativeTaskPhase(config, stored, invalidated.revision, request, checkout);
      return {status: 'reopened', phaseId, cycle: resumed ?? invalidated, task: yield* taskView()};
    }

    if (request.command === 'reconcile') {
      const planResult = yield* inCheckout(
        runWorkflowAutomation(config, authoringRequest(stored, 'current-plan', {detail: 'document'})),
        checkout,
      );
      const planValue: unknown =
        Predicate.isObject(planResult) && 'authoring' in planResult ? planResult.authoring : undefined;
      const currentPlan = Predicate.isObject(planValue) ? planValue.currentPlan : undefined;
      if (!Predicate.isObject(currentPlan) || !Predicate.isObject(currentPlan.root))
        return {status: 'needs-planning', missingInputs: ['A verified current ready approved plan root']};
      const planRefDigest = sha256HexSync(
        stableJson({
          uri: currentPlan.root.uri,
          revision: currentPlan.root.revision,
          documentHash: currentPlan.documentHash,
          intentHash: currentPlan.intentHash,
        }),
      );
      const suppliedRef = decodeNativeTaskActionRef(request.taskRef);
      if (
        !suppliedRef ||
        suppliedRef.kind !== 'task' ||
        suppliedRef.runId !== request.runId ||
        suppliedRef.generationHash !== sha256HexSync(stored.state.generation) ||
        suppliedRef.taskAction !== 'reconcile-plan' ||
        suppliedRef.payloadDigest !== planRefDigest
      )
        return yield* fail(
          'stale-task-ref',
          'The approved plan changed. Read workflow_task_view for its current action.',
        );
      if (currentPlan.status !== 'awaiting-admission' && currentPlan.status !== 'admitted')
        return {
          status: 'needs-planning',
          missingInputs: ['Current plan approval and its required independent review before reconciliation'],
        };
      const currentReconcileView = yield* taskView();
      const currentReconcileTask =
        currentReconcileView.next.action === 'reconcile-plan' && currentReconcileView.taskRef === request.taskRef;
      const loaded = yield* inCheckout(
        runWorkflowAutomation(
          config,
          authoringRequest(stored, 'load', {uri: currentPlan.root.uri, detail: 'document'}),
        ),
        checkout,
      );
      const loadedValue: unknown = Predicate.isObject(loaded) && 'authoring' in loaded ? loaded.authoring : undefined;
      if (!Predicate.isObject(loadedValue) || !Predicate.isObject(loadedValue.document))
        return {status: 'needs-planning', missingInputs: ['The approved plan document readback']};
      const document = decodeNativeAuthoringDocument(loadedValue.document);
      // A standard compact plan keeps its confirmed intent through a path-only edit, so it reconciles without decisions.
      const confirmedCompact =
        document.kind === 'plan' && !!document.compactOrigin && nativeWorkflowPolicyOf(stored.state) === 'standard';
      if (
        document.kind !== 'plan' ||
        document.openQuestions.length > 0 ||
        (document.decisions.length === 0 && !confirmedCompact)
      )
        return {status: 'needs-planning', missingInputs: ['Resolved plan questions and a recorded design decision']};
      const suppliedBindings = request.bindings ?? {};
      // An admitted replay must reproduce the reconciled plan exactly. This also
      // lets an ambiguous retry repeat a base transition already accepted by the
      // native cycle; any changed binding remains runtime-owned.
      const replayPredecessor =
        currentPlan.status === 'admitted' && stableJson(runtime.plans.at(-1)) === stableJson(state.plan)
          ? runtime.plans.at(-2)
          : undefined;
      if (
        !(yield* nativeTaskBindingsCanReconcile(
          checkout,
          state.plan.phases,
          suppliedBindings,
          replayPredecessor !== undefined,
        ))
      )
        return yield* fail(
          'invalid-request',
          'An existing phase base can change only during plan reconciliation while its branch remains unchanged.',
        );
      const bindings = EffectRecord.fromEntries(
        EffectArray.map(document.phases, phase => {
          const prior = EffectOption.getOrUndefined(
            EffectArray.findFirst(state.plan.phases, item => item.id === phase.id),
          );
          const supplied = suppliedBindings[phase.id];
          return [
            phase.id,
            prior ? {branch: prior.branch, baseBranch: supplied?.baseBranch ?? prior.baseBranch} : supplied,
          ] as const;
        }),
      );
      if (
        EffectArray.some(document.phases, phase => !bindings[phase.id]?.branch || !bindings[phase.id]?.baseBranch) ||
        EffectArray.some(
          EffectRecord.keys(suppliedBindings),
          phaseId => !EffectArray.some(document.phases, phase => phase.id === phaseId),
        )
      )
        return {
          status: 'needs-planning',
          missingInputs: ['A branch and base-branch choice for each new approved phase'],
        };
      const exported = yield* inCheckout(
        runWorkflowAutomation(
          config,
          authoringRequest(stored, 'export-dev-cycle', {
            uri: currentPlan.root.uri,
            delivery: state.plan.delivery,
            bindings,
          }),
        ),
        checkout,
      );
      const exportValue: unknown =
        Predicate.isObject(exported) && 'authoring' in exported ? exported.authoring : undefined;
      if (!Predicate.isObject(exportValue))
        return {status: 'needs-planning', missingInputs: ['A verified export of the current approved plan']};
      if (currentPlan.status === 'admitted') {
        const currentHash = stableJson(state.plan);
        if (currentHash === stableJson(exportValue))
          return {status: 'reconciled', replayed: true, task: currentReconcileView};
        if (suppliedRef.stateRevision !== stored.revision)
          return yield* fail('stale-task-ref', 'The current approved plan action changed. Read the latest task card.');
        if (!currentReconcileTask)
          return yield* fail('stale-task-ref', 'The task reference cannot reconcile changed plan content.');
      }
      if (!currentReconcileTask || suppliedRef.stateRevision !== stored.revision)
        return yield* fail('stale-task-ref', 'Read workflow_task_view for the current plan reconciliation task.');
      const cycle = unwrapCycle(
        yield* inCheckout(
          runWorkflowAutomation(
            config,
            cycleRequest(stored, {
              command: 'reconcile',
              plan: exportValue,
              reason: request.reason,
              expectedRevision: stored.revision,
            }),
          ),
          checkout,
        ),
      );
      return {status: 'reconciled', replayed: false, cycle, task: yield* taskView()};
    }

    if (request.command === 'extend-review-budget') {
      const requestDigest = sha256HexSync(
        stableJson({
          taskRef: request.taskRef,
          additionalReviews: request.additionalReviews,
          reason: request.reason,
          userAuthority: request.userAuthority,
        }),
      );
      const priorExpansion = EffectOption.getOrUndefined(
        EffectArray.findFirst(runtime.reviewExpansions, item => item.requestDigest === requestDigest),
      );
      if (priorExpansion)
        return {status: 'extended', replayed: true, expansion: priorExpansion, task: yield* taskView()};
      const view = yield* taskView();
      const ref = currentTaskRef(view, 'expand-review-budget');
      if (!ref)
        return yield* fail('stale-task-ref', 'Read the current exhausted review-budget card before extending it.');
      const phaseId = ref.phaseId;
      const currentSnapshotId = 'snapshotId' in view.next ? view.next.snapshotId : undefined;
      if (!phaseId || ref.phaseHash !== state.phases[phaseId]?.phaseHash || ref.snapshotId !== currentSnapshotId)
        return yield* fail('stale-task-ref', 'The review budget reference does not match this phase snapshot.');
      const usage = nativeCyclePhaseReviewUsage(runtime, phaseId);
      if (!usage.exhausted)
        return yield* fail('review-budget', 'The current phase has not exhausted its review budget.');
      const reviewLimit = usage.limit + request.additionalReviews;
      if (reviewLimit > 256)
        return yield* fail('review-budget', 'The requested addition exceeds the maximum supported review budget.');
      const cycle = unwrapCycle(
        yield* inCheckout(
          runWorkflowAutomation(
            config,
            cycleRequest(stored, {
              command: 'extend-reviews',
              phaseId,
              reviewLimit,
              userAuthority: request.userAuthority,
              reviewExpansionReason: request.reason,
              reviewExpansionDigest: requestDigest,
              expectedRevision: stored.revision,
            }),
          ),
          checkout,
        ),
      );
      const latest = yield* readNativeWorkflowState(config, request.runId);
      const expansion = latest?.state.cycle
        ? EffectOption.getOrUndefined(
            EffectArray.findFirst(latest.state.cycle.reviewExpansions, item => item.requestDigest === requestDigest),
          )
        : undefined;
      if (!expansion)
        return yield* fail('review-budget-not-recorded', 'The authorized budget increase was not persisted.');
      return {status: 'extended', replayed: false, expansion, cycle, task: yield* taskView()};
    }

    if (request.command === 'finish')
      return withNativeTaskWaivers(yield* runNativeTaskFinish(config, request, stored, checkout, state), runtime);
    if (request.command === 'waive') return yield* runNativeTaskWaiver(config, request, stored, checkout, runtime);

    if (request.command === 'record-review') {
      const ref = decodeNativeTaskActionRef(request.snapshotRef);
      if (
        !ref ||
        ref.kind !== 'snapshot' ||
        ref.runId !== request.runId ||
        ref.generationHash !== sha256HexSync(stored.state.generation) ||
        !ref.phaseId ||
        !ref.phaseHash ||
        !ref.snapshotId ||
        !ref.sourceHead ||
        !ref.sourceTree ||
        !ref.baselineHead ||
        !ref.baselineTree ||
        !ref.baselineRef
      )
        return yield* fail('invalid-snapshot-ref', 'Restart with the current review task for this run.');
      const entry = EffectOption.getOrUndefined(
        EffectArray.findFirst(runtime.snapshots, item => item.snapshot.snapshotId === ref.snapshotId),
      );
      if (
        !entry ||
        entry.snapshot.phaseId !== ref.phaseId ||
        entry.snapshot.phaseHash !== ref.phaseHash ||
        entry.snapshot.head !== ref.sourceHead ||
        entry.snapshot.tree !== ref.sourceTree
      )
        return yield* fail('stale-snapshot-ref', 'The referenced immutable snapshot is unavailable.');
      const snapshotBaseline = runtime.baselines[ref.phaseId];
      if (!snapshotRefMatchesBaseline(ref, snapshotBaseline))
        return yield* fail(
          'stale-snapshot-ref',
          'The immutable snapshot reference does not match its admitted baseline.',
        );
      const report = {
        snapshotId: entry.snapshot.snapshotId,
        phaseHash: entry.snapshot.phaseHash,
        snapshotTree: entry.snapshot.tree,
        status: 'complete' as const,
        ...request.report,
        lanes: request.report.lanes ?? EffectArray.map(request.report.selected, name => ({name, status: 'complete'})),
      };
      const reportJson = stableJson(report);
      const reportDigest = sha256HexSync(reportJson);
      const attemptId = `attempt-${EffectString.slice(0, 48)(sha256HexSync(stableJson([ref.snapshotId, reportDigest])))}`;
      if (ref.attemptId !== undefined && (ref.attemptId !== attemptId || ref.payloadDigest !== reportDigest))
        return yield* fail('review-conflict', 'The review reference is bound to different report content.');
      const attemptRef = reviewAttemptRef(ref, attemptId, reportDigest);
      const prior = EffectOption.getOrUndefined(EffectArray.findFirst(runtime.attempts, item => item.id === attemptId));
      if (prior) {
        if (prior.snapshotId !== ref.snapshotId || prior.digest !== reportDigest)
          return yield* fail(
            'review-conflict',
            'This review identity is already bound to different canonical evidence.',
          );
        if (!reviewReplayAuthorityMatches(prior.authority, request.taskRef, request.userAuthority))
          return yield* fail('review-authority', 'Replay the review with the same recovery authority inputs.');
        return {
          status: prior.status === 'accepted' ? 'recorded' : 'invalid',
          replayed: true,
          snapshotRef: attemptRef,
          attempt: prior,
          ...(yield* reviewSourceHint(prior, request.runId, checkout, entry.snapshot, runtime.state.plan.phases)),
        };
      }
      const view = yield* readNativeTaskView(config, {
        runId: request.runId,
        callerCwd: checkout,
        role: 'review',
      });
      const recovery = reviewRecoveryDecision(view, request.taskRef, request.userAuthority, currentTaskRef);
      if (recovery === 'missing-authority')
        return yield* fail(
          'review-authority',
          'A corrected review requires the current taskRef and nonblank userAuthority.',
        );
      if (recovery === 'stale-task-ref')
        return yield* fail('stale-task-ref', 'Read the current blocked review-recovery card before retrying.');
      if (recovery === 'normal' && (view.status !== 'ready' || view.next.action !== 'review')) {
        return yield* fail(
          'review-not-ready',
          EffectArray.join(view.missingInputs, ' ') || 'Follow the current native review task.',
        );
      }
      const userAuthority = recovery === 'authorized' ? request.userAuthority : undefined;
      if (view.next.snapshotId !== ref.snapshotId)
        return yield* fail('stale-snapshot-ref', 'The current review task no longer references this snapshot.');
      yield* inCheckout(
        runWorkflowAutomation(
          config,
          cycleRequest(stored, {
            command: 'validate-review',
            phaseId: ref.phaseId,
            snapshotId: ref.snapshotId,
            attemptId,
            report,
            ...(userAuthority === undefined ? {} : {userAuthority}),
            expectedRevision: stored.revision,
          }),
        ),
        checkout,
      );
      const latest = yield* readNativeWorkflowState(config, request.runId);
      const attempt = latest?.state.cycle
        ? EffectOption.getOrUndefined(EffectArray.findFirst(latest.state.cycle.attempts, item => item.id === attemptId))
        : undefined;
      if (!attempt) return yield* fail('review-not-recorded', 'The canonical review attempt was not persisted.');
      return {
        status: attempt.status === 'accepted' ? 'recorded' : 'invalid',
        replayed: false,
        snapshotRef: attemptRef,
        attempt,
        ...(yield* reviewSourceHint(attempt, request.runId, checkout, entry.snapshot, runtime.state.plan.phases)),
      };
    }
    if (request.command === 'record-validation') {
      const ref = decodeNativeTaskActionRef(request.snapshotRef);
      if (
        !ref ||
        (ref.kind !== 'snapshot' && ref.kind !== 'validation') ||
        ref.runId !== request.runId ||
        ref.generationHash !== sha256HexSync(stored.state.generation) ||
        !ref.phaseId ||
        !ref.phaseHash ||
        !ref.snapshotId ||
        !ref.sourceHead ||
        !ref.sourceTree
      )
        return yield* fail('invalid-snapshot-ref', 'Restart with the current validation task for this run.');
      const matches = EffectArray.filter(
        runtime.snapshots,
        item =>
          item.snapshot.snapshotId === ref.snapshotId &&
          item.snapshot.phaseId === ref.phaseId &&
          item.snapshot.phaseHash === ref.phaseHash &&
          item.snapshot.head === ref.sourceHead &&
          item.snapshot.tree === ref.sourceTree,
      );
      const entry = matches[0];
      if (matches.length !== 1 || !entry)
        return yield* fail(
          'snapshot-ambiguous',
          'Recovery requires one unique canonical snapshot for this validation.',
        );
      // The phase's latest snapshot decides coverage, as on the task card and at delivery.
      const latestSource = nativeCycleLatestSnapshot(runtime, ref.phaseId, ref.phaseHash) ?? entry;
      if (latestSource.snapshot.tree !== entry.snapshot.tree)
        return yield* nativeRefusal(
          'stale-snapshot-ref',
          'A later snapshot of this phase recorded another tree. Read workflow_task_view for the current one.',
          {next: nativeNext.view({runId: request.runId, callerCwd: checkout})},
        );
      const coverage = nativeCycleCoverage(runtime, latestSource.snapshot);
      const reviewDecision = decideGate(
        nativeWorkflowPolicyOf(stored.state),
        'review.required',
        coverage._tag === 'pending' ? {} : undefined,
        coverage._tag === 'waived' ? coverage.waiver : undefined,
        nativeNext.waive({runId: request.runId, callerCwd: checkout}, 'review.required'),
      );
      if (reviewDecision._tag === 'refuse')
        return yield* nativeRefusal(
          'review-pending',
          'Record the complete accepted review before validation.',
          reviewDecision,
        );
      const proof = state.phases[ref.phaseId];
      const head = proof?.validation ? proof.head : yield* gitValue(['rev-parse', 'HEAD'], checkout);
      if (!head) return yield* fail('source-unavailable', 'Could not read the current validation source head.');
      const waiver = nativeCycleCoverageWaiver(coverage);
      const acceptance = yield* Effect.try({
        try: () => resolveNativeCycleAcceptance(state.plan, ref.phaseId, request.validation.acceptance),
        catch: nativeWorkflowError,
      });
      const validation = {
        snapshotTree: entry.snapshot.tree,
        ...(coverage._tag === 'reviewed' ? {reviewTree: coverage.snapshot.tree} : {}),
        ...(waiver ? {waiverId: waiver.id} : {}),
        head,
        status: 'passed' as const,
        productState: 'working' as const,
        checks: request.validation.checks,
        acceptance,
      };
      const validationDigest = sha256HexSync(stableJson(validation));
      const validationRef = encodeNativeTaskActionRef({
        ...ref,
        kind: 'validation',
        payloadDigest: validationDigest,
      });
      if (proof?.validation) {
        if (
          proof.phaseHash !== ref.phaseHash ||
          proof.head !== validation.head ||
          proof.tree !== entry.snapshot.tree ||
          stableJson(proof.validation) !== stableJson(validation) ||
          (ref.kind === 'validation' && ref.payloadDigest !== validationDigest)
        )
          return yield* fail('validation-conflict', 'This phase already has different canonical validation evidence.');
        return {status: 'recorded', replayed: true, validationRef, validation: proof.validation};
      }
      if (ref.kind === 'validation')
        return yield* fail('stale-validation-ref', 'This validation reference has no matching canonical phase proof.');
      unwrapCycle(
        yield* inCheckout(
          runWorkflowAutomation(
            config,
            cycleRequest(stored, {
              command: 'ready',
              phaseId: ref.phaseId,
              snapshotId: ref.snapshotId,
              acceptedHead: head,
              validation,
              expectedRevision: stored.revision,
            }),
          ),
          checkout,
        ),
      );
      const latest = yield* readNativeWorkflowState(config, request.runId);
      const accepted = latest?.state.cycle?.state.phases[ref.phaseId]?.validation;
      if (!accepted) return yield* fail('validation-not-recorded', 'The canonical phase validation was not persisted.');
      return {status: 'recorded', replayed: false, validationRef, validation: accepted};
    }
    if (request.command === 'deliver-local')
      return withNativeTaskWaivers(
        yield* runNativeTaskLocalDelivery(config, request, stored, checkout, runtime),
        runtime,
      );

    if (request.command === 'deliver-commit')
      return withNativeTaskWaivers(
        yield* runNativeTaskCommitDelivery(config, request, stored, checkout, runtime),
        runtime,
      );

    if (request.command === 'deliver-pr')
      return withNativeTaskWaivers(yield* runNativeTaskPrDelivery(config, request, stored, checkout, runtime), runtime);

    if (request.command === 'supplemental-publication')
      return yield* runNativeTaskSupplementalPublication(config, request, stored, checkout, runtime);
    if (request.command === 'requalify-invalid-tail') {
      const {command: _command, ...input} = request;
      return yield* requalifyInvalidNativeTaskTail(config, input);
    }
    if (request.command === 'watch-pr')
      return yield* runNativeTaskWatchAction(config, {...request, runId}, stored, checkout, runtime);

    if (request.command === 'work') {
      const view = yield* readNativeTaskView(config, {
        runId: request.runId,
        callerCwd: checkout,
        role: 'implementation',
      });
      if (view.status !== 'ready' || !['implement', 'validate'].includes(view.next.action) || !view.next.phaseId)
        return yield* fail(
          'task-not-ready',
          EffectArray.join(view.missingInputs, ' ') || 'Follow the current native task action.',
        );
      const phaseId = view.next.phaseId;
      let current = yield* readNativeWorkflowState(config, request.runId);
      if (!current?.state.cycle) return yield* fail('cycle-not-found', 'This run has no admitted native cycle.');
      if (!current.state.cycle.baselines[phaseId]) {
        unwrapCycle(
          yield* inCheckout(
            runWorkflowAutomation(
              config,
              cycleRequest(current, {
                command: 'begin-phase',
                phaseId,
                expectedRevision: current.revision,
              }),
            ),
            checkout,
          ),
        );
        current = yield* readNativeWorkflowState(config, request.runId);
      }
      if (!current?.state.cycle) return yield* fail('cycle-not-found', 'This run has no admitted native cycle.');
      const head = yield* gitValue(['rev-parse', 'HEAD'], checkout);
      const tree = yield* gitValue(['rev-parse', 'HEAD^{tree}'], checkout);
      if (!head || !tree) return yield* fail('source-unavailable', 'Could not read the current source tree.');
      const source = yield* inCheckout(
        Effect.gen(function* () {
          const git = yield* makeWorkflowGitAdapter();
          return yield* git.inspect(checkout, [
            ...new Set(EffectArray.map(request.packet.anchors, anchor => anchor.path)),
          ]);
        }),
        checkout,
      );
      if (source.head !== head || source.tree !== tree)
        return yield* fail('source-drift', 'Source changed while deriving task anchor evidence.');
      const packetAnchors = EffectArray.map(request.packet.anchors, anchor => {
        const sha256 = source.files[anchor.path];
        if (sha256 === undefined) throw fail('invalid-anchor', `Could not derive checkout bytes for ${anchor.path}.`);
        return {...anchor, sha256};
      });
      const packet = unwrapCycle(
        yield* inCheckout(
          runWorkflowAutomation(
            config,
            cycleRequest(current, {
              command: 'packet',
              phaseId,
              acceptedHead: head,
              ...CycleOutput.nativeCyclePacketRequestOptions(request.packet.budgetBytes),
              packet: {...request.packet, anchors: packetAnchors},
            }),
          ),
          checkout,
        ),
      );
      const packetRecovery = CycleOutput.nativeCyclePacketRecovery(packet, phaseId);
      if (packetRecovery) return packetRecovery;
      const packetFailure = CycleOutput.nativeCyclePacketFailure(packet);
      if (packetFailure) return yield* fail(packetFailure.code, packetFailure.message);
      const latest = yield* readNativeWorkflowState(config, request.runId);
      const baseline = requireEffectValue(
        latest?.state.cycle?.baselines[phaseId],
        'The phase baseline is unavailable.',
      );
      const phaseHash = requireEffectValue(
        latest?.state.cycle?.state.phases[phaseId]?.phaseHash,
        'The phase contract is unavailable.',
      );
      const workRef = encodeNativeTaskActionRef({
        version: 1,
        kind: 'work',
        runId: request.runId,
        generationHash: sha256HexSync(latest!.state.generation),
        stateRevision: latest!.revision,
        phaseId,
        phaseHash,
        baselineHead: baseline.head,
        baselineTree: baseline.tree,
        baselineRef: baseline.pinnedRef,
        sourceHead: head,
        sourceTree: tree,
        payloadDigest: sha256HexSync(JSON.stringify(request.packet)),
      });
      return {status: 'ready', phaseId, workRef, packet};
    }
    const readCanonicalSnapshot = (snapshotId: string, previousRevision?: string) =>
      Effect.gen(function* () {
        const latest = yield* readNativeWorkflowState(config, request.runId);
        const entry = EffectArray.findFirst(
          latest?.state.cycle?.snapshots ?? [],
          item => item.snapshot.snapshotId === snapshotId,
        );
        if (entry._tag === 'None' || (previousRevision !== undefined && latest?.revision === previousRevision))
          return yield* fail('snapshot-not-recorded', 'The canonical snapshot was not persisted.');
        return entry.value;
      });

    if (request.command === 'requalify-base-snapshot') {
      const ref = decodeNativeTaskActionRef(request.snapshotRef);
      const generationHash = sha256HexSync(stored.state.generation);
      if (
        !ref ||
        ref.kind !== 'snapshot' ||
        ref.runId !== request.runId ||
        ref.generationHash !== generationHash ||
        !ref.phaseId ||
        !ref.phaseHash ||
        !ref.snapshotId ||
        !ref.sourceHead ||
        !ref.sourceTree ||
        !ref.baselineHead ||
        !ref.baselineTree ||
        !ref.baselineRef
      )
        return yield* fail('invalid-snapshot-ref', 'Select the exact reviewed predecessor from the current task view.');
      if (!EffectString.trim(request.reason) || !EffectString.trim(request.userAuthority))
        return yield* fail(
          'invalid-base-requalification',
          'Provide the concrete requalification reason and caller-provided human authority statement; actor identity is not independently authenticated.',
        );
      const phaseEntries = EffectArray.filter(runtime.snapshots, item => item.snapshot.snapshotId === ref.snapshotId);
      const entry = phaseEntries[0];
      const baseline = runtime.baselines[ref.phaseId];
      if (
        phaseEntries.length !== 1 ||
        !entry ||
        !baseline ||
        entry.snapshot.phaseId !== ref.phaseId ||
        entry.snapshot.phaseHash !== ref.phaseHash ||
        entry.snapshot.head !== ref.sourceHead ||
        entry.snapshot.tree !== ref.sourceTree ||
        baseline.head !== ref.baselineHead ||
        baseline.tree !== ref.baselineTree ||
        baseline.pinnedRef !== ref.baselineRef
      )
        return yield* fail(
          'stale-snapshot-ref',
          'The predecessor reference does not match one canonical snapshot and baseline.',
        );
      const existingId = requalificationSnapshotId(
        request.runId,
        generationHash,
        ref.phaseId,
        ref.snapshotId,
        request.reason,
        request.userAuthority,
      );
      const existing = EffectArray.findFirst(runtime.snapshots, item => item.snapshot.snapshotId === existingId);
      if (existing._tag === 'Some') {
        const admitted = existing.value;
        const qualification = admitted.snapshot.baseRequalification;
        if (
          admitted.snapshot.phaseId !== ref.phaseId ||
          (admitted.snapshot.previous ?? admitted.snapshot.supersedes) !== ref.snapshotId ||
          !qualification ||
          qualification.reason !== request.reason ||
          qualification.authority !== request.userAuthority ||
          qualification.preRebaseHead !== entry.snapshot.head ||
          qualification.priorDeclaredBaseHead !== entry.snapshot.declaredBaseHead ||
          qualification.ontoHead !== admitted.snapshot.declaredBaseHead ||
          qualification.rebasedHead !== admitted.snapshot.head ||
          admitted.snapshot.acceptedHead !== admitted.snapshot.head
        )
          return yield* fail(
            'snapshot-conflict',
            'The deterministic requalification identity is bound to different evidence.',
          );
        return {
          status: 'recorded',
          replayed: true,
          snapshot: admitted,
          snapshotRef: taskActionSnapshotRef(
            {
              version: 1,
              kind: 'work',
              runId: request.runId,
              generationHash,
              phaseId: ref.phaseId,
              phaseHash: admitted.snapshot.phaseHash,
              baselineHead: baseline.head,
              baselineTree: baseline.tree,
              baselineRef: baseline.pinnedRef,
            },
            admitted,
          ),
        };
      }
      const view = yield* taskView();
      if (
        view.revision !== stored.revision ||
        !isCurrentTaskTargetForRequalification(view, ref.phaseId) ||
        view.baseRequalification?.phaseId !== ref.phaseId ||
        view.baseRequalification.predecessorRef !== request.snapshotRef
      )
        return yield* fail(
          'stale-snapshot-ref',
          'Requalification requires the exact reviewed predecessor on the current eligible task view.',
        );
      if (!hasExactAcceptedFullReview(runtime, ref.phaseId, ref.snapshotId))
        return yield* fail(
          'review-history',
          'Base requalification requires the latest exact predecessor with an accepted full review.',
        );
      const planPhases = EffectArray.filter(state.plan.phases, phase => phase.id === ref.phaseId);
      const selected = planPhases[0];
      if (
        planPhases.length !== 1 ||
        !selected ||
        !hasApprovedBasePlanTransition(
          runtime,
          entry.snapshot,
          view.baseRequalification.fromBaseBranch,
          selected.baseBranch,
        )
      )
        return yield* fail(
          'invalid-base-requalification',
          'The canonical plans do not contain this reviewed-base transition.',
        );
      const witness = yield* verifyRequalificationWitness(
        checkout,
        selected.branch,
        selected.baseBranch,
        entry.snapshot.head,
        entry.snapshot.declaredBaseHead,
        view.baseRequalification.fromBaseBranch,
      );
      const result = unwrapCycle(
        yield* inCheckout(
          runWorkflowAutomation(
            config,
            cycleRequest(stored, {
              command: 'snapshot',
              phaseId: ref.phaseId,
              snapshotId: existingId,
              previous: ref.snapshotId,
              acceptedHead: witness.rebasedHead,
              reason: request.reason,
              userAuthority: request.userAuthority,
              baseRequalification: witness,
              expectedRevision: stored.revision,
            }),
          ),
          checkout,
        ),
      );
      const admitted = yield* readCanonicalSnapshot(existingId, stored.revision);
      return {
        status: 'recorded',
        replayed: false,
        snapshot: admitted,
        snapshotRef: taskActionSnapshotRef(
          {
            version: 1,
            kind: 'work',
            runId: request.runId,
            generationHash,
            phaseId: ref.phaseId,
            phaseHash: admitted.snapshot.phaseHash,
            baselineHead: baseline.head,
            baselineTree: baseline.tree,
            baselineRef: baseline.pinnedRef,
          },
          admitted,
        ),
        cycle: result,
      };
    }

    return yield* runNativeTaskSnapshotAction(config, request, stored, checkout, runtime);
  });
