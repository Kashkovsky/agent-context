import {runNativeTaskAuthoring} from '../../workflow_automation/task_authoring.js';
import {Effect, Schema, Struct} from 'effect';
import {McpInput} from '../../effect/ai/mcp.js';
import {readNativeTaskNoticeView, readNativeTaskView} from '../../workflow_automation/task.js';
import {
  NativeTaskPrDeliveryFieldsSchema,
  NativeTaskSupplementalAttachFieldsSchema,
  NativeTaskInvalidTailFieldsSchema,
  NativeTaskPrWatchFieldsSchema,
  NativeTaskCloseoutProposalSchema,
  runNativeTaskAction,
  runNativeTaskStart,
} from '../../workflow_automation/task_actions.js';
import {NativeCyclePacketOptionsSchema} from '@threadnote/workflow-automations/cycle-packet';
import {NativeCycleReviewSchema} from '@threadnote/workflow-automations/cycle-review';
import {NativeCycleValidationInputSchema, nativeCyclePublicationField} from '@threadnote/workflow-automations/cycle';
import {NativeTaskAnchorSchema} from '@threadnote/workflow-automations/task';
import {NativeCompactIntentSchema, NativePlanBusinessShapeSchema} from '@threadnote/workflow-automations/authoring';
import {
  fillNativeNext,
  nativeNextForTaskAction,
  nativeNext,
  nativeRefusal,
  nativeWorkflowPolicies,
} from '@threadnote/workflow-automations/gates';
import type {RuntimeConfig} from './common.js';
import type {EffectMcpServerAdapter} from '../../effect/ai/mcp.js';

export function registerWorkflowTaskTool(server: EffectMcpServerAdapter, config: RuntimeConfig): void {
  server.registerTool(
    'workflow_task_author',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description:
        'Author specs/plans from business JSON: start/save, read full content, record caller responses and independent reviews, admit approved local/commit/PR plans, or share by current authoringRef and writable team for a portable reference. Actor identity is caller-asserted, not authenticated; reads are nonmutating.',
      inputSchema: {
        command: Schema.Literals(['start', 'read', 'save', 'decide', 'admit', 'share', 'job']),
        callerCwd: McpInput.requiredString('Absolute original checkout'),
        featureName: McpInput.string('Feature name for start'),
        kind: Schema.optionalKey(Schema.Literals(['spec', 'plan'])),
        contentFile: McpInput.string(
          'Business JSON file; omit format/id/project/source/spec/compactOrigin metadata; evidenceRefs may be URIs',
        ),
        saveMode: Schema.optionalKey(Schema.Literal('background')),
        installationTarget: McpInput.string('Required for start; installed target for authoring job resume'),
        graphProject: McpInput.string('New task graph project'),
        authoringRef: McpInput.string('Current authoring continuation'),
        team: McpInput.string('Writable sharing team'),
        jobRef: McpInput.string('Accepted authoring job ref'),
        operation: Schema.optionalKey(Schema.Literals(['status', 'result', 'cancel', 'resume'])),
        specRef: McpInput.string('Approved spec reference for plan start'),
        detail: Schema.optionalKey(Schema.Literals(['summary', 'document'])),
        userDecision: Schema.optionalKey(Schema.Literals(['approve', 'reject', 'defer'])),
        userResponse: McpInput.string('Actual full-document response'),
        delivery: Schema.optionalKey(Schema.Literals(['local', 'commit', 'pr'])),
        review: Schema.optionalKey(
          Schema.Struct({
            outcome: Schema.Literals(['accepted', 'changes-requested']),
            blockingIssueCount: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
          }),
        ),
        bindings: Schema.optionalKey(
          Schema.Record(Schema.String, Schema.Struct({branch: Schema.String, baseBranch: Schema.String})),
        ),
      },
    },
    Effect.fn('mcp.workflowTaskAuthor')(function* (input) {
      const result = yield* runNativeTaskAuthoring(config, input);
      return {content: [{type: 'text' as const, text: JSON.stringify(result)}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_start',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description:
        'Start/resume bounded business intent after verifying installed workflow resources; runtime owns native run metadata.',
      inputSchema: {
        callerCwd: McpInput.requiredString('Absolute checkout path for this task'),
        featureName: McpInput.string('Stable compact-task name'),
        installationTarget: McpInput.requiredString('Installed host target; verifies current bundle on start/resume'),
        taskRef: McpInput.string('Prior start task ref'),
        sharedPlanRef: McpInput.string('Verified portable plan ref'),
        graphProject: McpInput.string('New run graph project'),
        intent: Schema.optionalKey(NativeCompactIntentSchema),
        delivery: Schema.optionalKey(Schema.Literals(['local', 'commit', 'pr'])),
        bindings: Schema.optionalKey(
          Schema.Record(Schema.String, Schema.Struct({branch: Schema.String, baseBranch: Schema.String})),
        ),
        userResponse: McpInput.string('Actual shared-plan execution authority'),
        review: Schema.optionalKey(
          Schema.Struct({outcome: Schema.Literal('accepted'), blockingIssueCount: Schema.Literal(0)}),
        ),
      },
    },
    Effect.fn('mcp_server.workflowTaskStart')(function* (input) {
      const {
        callerCwd,
        featureName,
        installationTarget,
        taskRef,
        graphProject,
        intent,
        sharedPlanRef,
        delivery,
        bindings,
        userResponse,
        review,
      } = input;
      const result = yield* runNativeTaskStart(config, {
        callerCwd,
        ...(installationTarget === undefined ? {} : {installationTarget}),
        ...(featureName === undefined ? {} : {featureName}),
        ...(taskRef === undefined ? {} : {taskRef}),
        ...(graphProject === undefined ? {} : {graphProject}),
        ...(intent === undefined ? {} : {intent}),
        ...(sharedPlanRef === undefined ? {} : {sharedPlanRef}),
        ...(delivery === undefined ? {} : {delivery}),
        ...(bindings === undefined ? {} : {bindings}),
        ...(userResponse === undefined ? {} : {userResponse}),
        ...(review === undefined ? {} : {review}),
      });
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_compact_start',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description: 'Save a bounded compact task intent as a draft and return its exact approval packet.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString(),
        intent: NativeCompactIntentSchema,
      },
    },
    Effect.fn('mcp_server.workflowTaskCompactStart')(function* ({runId, callerCwd, intent}) {
      const result = yield* runNativeTaskAction(config, {command: 'compact-start', runId, callerCwd, intent});
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_compact_expand',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description: 'Prepare an expanded plan from workflow_task_author plan business JSON on the compact-origin root.',
      inputSchema: {
        runId: McpInput.requiredString('runId from workflow_task_start'),
        callerCwd: McpInput.requiredString(),
        document: NativePlanBusinessShapeSchema,
      },
    },
    Effect.fn('mcp_server.workflowTaskCompactExpand')(function* ({runId, callerCwd, document}) {
      const result = yield* runNativeTaskAction(config, {command: 'compact-expand', runId, callerCwd, document});
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_compact_confirm',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description: 'Record an actual user response to the exact intent; admit or reconcile the same run.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString(),
        presentedIntentHash: McpInput.requiredString('Complete approval packet intent hash'),
        userResponse: McpInput.string('Actual displayed exact-intent response'),
        userDecision: Schema.optionalKey(Schema.Literals(['approve', 'reject', 'defer'])),
        baseBranch: McpInput.string('Exact base branch for a new cycle'),
        delivery: Schema.optionalKey(Schema.Literals(['local', 'commit', 'pr'])),
        reconcileReason: McpInput.string('Reconciliation reason'),
        bindings: Schema.optionalKey(
          Schema.Record(Schema.String, Schema.Struct({branch: Schema.String, baseBranch: Schema.String})),
        ),
        review: Schema.optionalKey(
          Schema.Struct({
            documentHash: Schema.String,
            outcome: Schema.Literals(['accepted', 'changes-requested']),
            blockingIssueCount: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
          }),
        ),
      },
    },
    Effect.fn('mcp_server.workflowTaskCompactConfirm')(function* (input) {
      const result = yield* runNativeTaskAction(config, {command: 'compact-confirm', ...input});
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_view',
    {
      annotations: {readOnlyHint: true, destructiveHint: false},
      description: 'Read a task or recover an exact PR watch notice.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString('Absolute path'),
        role: McpInput.string('Role'),
        cursor: McpInput.string('Cursor'),
        phaseId: McpInput.string('Watch phase'),
        noticeRoute: McpInput.string('Exact notice Route JSON'),
        detail: Schema.optionalKey(Schema.Literals(['summary', 'packet'])),
        outputKey: McpInput.string('Listed closeout body key; detail=packet'),
      },
    },
    Effect.fn('mcp_server.workflowTaskView')(function* ({
      runId,
      callerCwd,
      role,
      cursor,
      phaseId,
      noticeRoute,
      detail,
      outputKey,
    }) {
      const input = {
        runId,
        callerCwd,
        ...(role === undefined ? {} : {role}),
        ...(cursor === undefined ? {} : {cursor}),
        ...(phaseId === undefined ? {} : {phaseId}),
        ...(detail === undefined ? {} : {detail}),
        ...(outputKey === undefined ? {} : {outputKey}),
      };
      if (noticeRoute !== undefined) {
        const recovered = yield* readNativeTaskNoticeView(config, {...input, noticeRoute});
        return {content: [{type: 'text' as const, text: JSON.stringify(recovered)}], structuredContent: recovered};
      }
      const result = yield* readNativeTaskView(config, input);
      const next = fillNativeNext(nativeNextForTaskAction(result.next.action, runId, callerCwd, result.delivery), {
        taskRef: result.taskRef,
        snapshotRef: result.phase?.snapshot?.snapshotRef,
        validationRef: result.phase?.validationRef,
      });
      const response =
        next.tool === 'workflow_task_view'
          ? result
          : {...result, next: {...result.next, tool: next.tool, arguments: next.arguments}};
      const text = JSON.stringify(response);
      return {content: [{type: 'text' as const, text}], structuredContent: response};
    }),
  );
  server.registerTool(
    'workflow_task_work',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description: 'Prepare a source-checked implementation packet for the current native phase.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString(),
        capacity: NativeCyclePacketOptionsSchema.fields.capacity,
        anchors: Schema.Array(NativeTaskAnchorSchema).check(Schema.isBetweenLength(1, 128)),
        ownership: NativeCyclePacketOptionsSchema.fields.ownership,
        checks: NativeCyclePacketOptionsSchema.fields.checks,
        budgetBytes: NativeCyclePacketOptionsSchema.fields.budgetBytes,
        detailRefs: NativeCyclePacketOptionsSchema.fields.detailRefs,
      },
    },
    Effect.fn('mcp_server.workflowTaskWork')(function* ({
      runId,
      callerCwd,
      capacity,
      anchors,
      ownership,
      checks,
      budgetBytes,
      detailRefs,
    }) {
      const result = yield* runNativeTaskAction(config, {
        command: 'work',
        runId,
        callerCwd,
        packet: {
          capacity,
          anchors,
          ownership,
          checks,
          ...(budgetBytes === undefined ? {} : {budgetBytes}),
          ...(detailRefs === undefined ? {} : {detailRefs}),
        },
      });
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_control',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description:
        'Phase control: lifecycle, plan reconcile, review budget, review waiver, run profile. Authority is caller-asserted.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString(),
        taskRef: Schema.optionalKey(McpInput.requiredString()),
        control: Schema.Union([
          Schema.Struct({command: Schema.Literal('begin')}),
          Schema.Struct({
            command: Schema.Literal('resume'),
            reason: McpInput.requiredString(),
          }),
          Schema.Struct({
            command: Schema.Literal('reopen'),
            phaseId: McpInput.requiredString(),
            reason: McpInput.requiredString(),
          }),
          Schema.Struct({
            command: Schema.Literal('reconcile'),
            reason: McpInput.requiredString(),
            bindings: Schema.optionalKey(
              Schema.Record(Schema.String, Schema.Struct({branch: Schema.String, baseBranch: Schema.String})),
            ),
          }),
          Schema.Struct({
            command: Schema.Literal('waive'),
            gate: McpInput.requiredString(),
            reason: McpInput.requiredString(),
            userAuthority: McpInput.requiredString(),
          }),
          Schema.Struct({
            command: Schema.Literal('set-profile'),
            profile: Schema.Literals(nativeWorkflowPolicies),
            reason: McpInput.requiredString(),
            userAuthority: McpInput.string(),
          }),
          Schema.Struct({
            command: Schema.Literal('extend-review-budget'),
            additionalReviews: Schema.Finite.check(Schema.isInt(), Schema.isBetween({minimum: 1, maximum: 251})),
            reason: McpInput.requiredString(),
            userAuthority: McpInput.requiredString(),
          }),
        ]).pipe(Schema.toTaggedUnion('command')),
      },
    },
    Effect.fn('mcp_server.workflowTaskControl')(function* ({runId, callerCwd, taskRef, control}) {
      if (taskRef === undefined && control.command !== 'waive' && control.command !== 'set-profile')
        return yield* nativeRefusal('invalid-request', `Control ${control.command} needs the current card taskRef.`, {
          next: nativeNext.view({runId, callerCwd}),
        });
      const request =
        control.command === 'begin'
          ? {command: control.command, runId, callerCwd, taskRef}
          : control.command === 'resume'
            ? {command: control.command, runId, callerCwd, taskRef, reason: control.reason}
            : control.command === 'reopen'
              ? {command: control.command, runId, callerCwd, taskRef, phaseId: control.phaseId, reason: control.reason}
              : control.command === 'set-profile'
                ? {
                    command: control.command,
                    runId,
                    callerCwd,
                    profile: control.profile,
                    reason: control.reason,
                    ...(control.userAuthority === undefined ? {} : {userAuthority: control.userAuthority}),
                  }
                : control.command === 'waive'
                  ? {
                      command: control.command,
                      runId,
                      callerCwd,
                      gate: control.gate,
                      reason: control.reason,
                      userAuthority: control.userAuthority,
                    }
                  : control.command === 'reconcile'
                    ? {
                        command: control.command,
                        runId,
                        callerCwd,
                        taskRef,
                        reason: control.reason,
                        ...(control.bindings === undefined ? {} : {bindings: control.bindings}),
                      }
                    : {
                        command: control.command,
                        runId,
                        callerCwd,
                        taskRef,
                        additionalReviews: control.additionalReviews,
                        reason: control.reason,
                        userAuthority: control.userAuthority,
                      };
      const result = yield* runNativeTaskAction(config, request);
      return {content: [{type: 'text' as const, text: JSON.stringify(result)}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_snapshot',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description:
        'Record the current tree; the newest snapshot supersedes an unreviewed one. Strict recovery: supersede, rebase, base or invalid-tail requalification.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString(),
        snapshot: Schema.Union([
          Schema.Struct({
            command: Schema.Literal('record'),
            workRef: McpInput.string(),
            reason: McpInput.string(),
          }),
          Schema.Struct({
            command: Schema.Literal('supersede-unreviewed'),
            snapshotRef: McpInput.requiredString(),
            reason: McpInput.requiredString(),
          }),
          Schema.Struct({
            command: Schema.Literal('recover-unreviewed-rebase'),
            snapshotRef: McpInput.requiredString(),
            reason: McpInput.requiredString(),
            userAuthority: McpInput.requiredString(),
          }),
          Schema.Struct({
            command: Schema.Literal('requalify-base'),
            snapshotRef: McpInput.requiredString(),
            reason: McpInput.requiredString(),
            userAuthority: McpInput.requiredString(),
          }),
          Schema.Struct({
            command: Schema.Literal('requalify-invalid-tail'),
            ...NativeTaskInvalidTailFieldsSchema.fields,
          }),
        ]).pipe(Schema.toTaggedUnion('command')),
      },
    },
    Effect.fn('mcp_server.workflowTaskSnapshot')(function* ({runId, callerCwd, snapshot}) {
      const request =
        snapshot.command === 'record'
          ? {
              command: 'record-snapshot',
              runId,
              callerCwd,
              ...(snapshot.workRef === undefined ? {} : {workRef: snapshot.workRef}),
              ...(snapshot.reason === undefined ? {} : {reason: snapshot.reason}),
            }
          : snapshot.command === 'recover-unreviewed-rebase'
            ? {
                command: 'recover-unreviewed-rebase-snapshot',
                runId,
                callerCwd,
                snapshotRef: snapshot.snapshotRef,
                reason: snapshot.reason,
                userAuthority: snapshot.userAuthority,
              }
            : snapshot.command === 'supersede-unreviewed'
              ? {
                  command: 'supersede-unreviewed-snapshot',
                  runId,
                  callerCwd,
                  snapshotRef: snapshot.snapshotRef,
                  reason: snapshot.reason,
                }
              : snapshot.command === 'requalify-invalid-tail'
                ? {...snapshot, runId, callerCwd}
                : {
                    command: 'requalify-base-snapshot',
                    runId,
                    callerCwd,
                    snapshotRef: snapshot.snapshotRef,
                    reason: snapshot.reason,
                    userAuthority: snapshot.userAuthority,
                  };
      const result = yield* runNativeTaskAction(config, request);
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_record_review',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description: 'Record an independent snapshot review; lanes default to selected.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString('Absolute bound checkout'),
        snapshotRef: McpInput.requiredString('Snapshot ref'),
        taskRef: McpInput.string('Blocked recovery taskRef'),
        userAuthority: McpInput.string('Human authority for blocked retry'),
        mode: NativeCycleReviewSchema.fields.mode,
        selected: NativeCycleReviewSchema.fields.selected,
        lanes: Schema.optionalKey(NativeCycleReviewSchema.fields.lanes),
        findings: NativeCycleReviewSchema.fields.findings,
      },
    },
    Effect.fn('mcp_server.workflowTaskRecordReview')(function* ({
      runId,
      callerCwd,
      snapshotRef,
      taskRef,
      userAuthority,
      mode,
      selected,
      lanes,
      findings,
    }) {
      const result = yield* runNativeTaskAction(config, {
        command: 'record-review',
        runId,
        callerCwd,
        snapshotRef,
        ...(taskRef === undefined ? {} : {taskRef}),
        ...(userAuthority === undefined ? {} : {userAuthority}),
        report: {mode, selected, ...(lanes === undefined ? {} : {lanes}), findings},
      });
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_record_validation',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description:
        'Record passed checks and acceptance for the reviewed snapshot; acceptance entry: id from acceptanceRefs or exact criterion.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString(),
        snapshotRef: McpInput.requiredString('Reviewed snapshot ref'),
        checks: NativeCycleValidationInputSchema.fields.checks,
        acceptance: NativeCycleValidationInputSchema.fields.acceptance,
      },
    },
    Effect.fn('mcp_server.workflowTaskRecordValidation')(function* ({
      runId,
      callerCwd,
      snapshotRef,
      checks,
      acceptance,
    }) {
      const result = yield* runNativeTaskAction(config, {
        command: 'record-validation',
        runId,
        callerCwd,
        snapshotRef,
        validation: {checks, acceptance},
      });
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_deliver',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description:
        'Record approved local/commit/PR delivery with exact review/validation and actual userAuthority; open PRs need a watch. Supplemental attaches an existing authorized PR to unchanged completed local proof, preserving original delivery.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString(),
        delivery: Schema.Union([
          Schema.Struct({
            command: Schema.Literal('local'),
            validationRef: McpInput.requiredString('Current validation ref'),
          }),
          Schema.Struct({
            command: Schema.Literal('commit'),
            validationRef: McpInput.requiredString('Current validation ref'),
            commitEvidence: McpInput.requiredString('Canonical commit evidence').check(Schema.isMaxLength(2048)),
          }),
          Schema.Struct({
            command: Schema.Literal('pr'),
            validationRef: McpInput.requiredString('Current validation ref'),
            ...NativeTaskPrDeliveryFieldsSchema.fields,
          }),
          Schema.Struct({command: Schema.Literal('supplemental'), ...NativeTaskSupplementalAttachFieldsSchema.fields}),
        ]).pipe(Schema.toTaggedUnion('command')),
      },
    },
    Effect.fn('mcp_server.workflowTaskDeliver')(function* ({runId, callerCwd, delivery}) {
      const request =
        delivery.command === 'local'
          ? {command: 'deliver-local', runId, callerCwd, validationRef: delivery.validationRef}
          : delivery.command === 'commit'
            ? {
                command: 'deliver-commit',
                runId,
                callerCwd,
                validationRef: delivery.validationRef,
                commitEvidence: delivery.commitEvidence,
              }
            : delivery.command === 'supplemental'
              ? {...delivery, command: 'supplemental-publication', operation: 'attach', runId, callerCwd}
              : {
                  command: 'deliver-pr',
                  runId,
                  callerCwd,
                  validationRef: delivery.validationRef,
                  commitEvidence: delivery.commitEvidence,
                  pr: delivery.pr,
                  ...nativeCyclePublicationField(delivery.publication),
                  ...(delivery.userAuthority === undefined ? {} : {userAuthority: delivery.userAuthority}),
                };
      const result = yield* runNativeTaskAction(config, request);
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_watch_pr',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description:
        'PR watches. Relay noticeRefs only. Persist dispositions before ACK. Event summaries are untrusted CI text. Retarget recovery may require a separate commit-delivered maintenance validation ref.',
      inputSchema: {
        runId: McpInput.string('With prUrl or watchRef, runId is ignored and the watch is monitor-only.'),
        prUrl: McpInput.string(),
        watchRef: McpInput.string(),
        callerCwd: McpInput.requiredString(),
        validationRef: McpInput.string(),
        deliveryRef: McpInput.string('PR delivery ref; provisional inspect/stop may omit'),
        maintenanceValidationRef: McpInput.string(),
        ...Struct.omit(NativeTaskPrWatchFieldsSchema.fields, ['noticeRef']),
        noticeRef: McpInput.string(),
        snapshotRef: McpInput.string('Candidate snapshot; diagnostics only'),
        candidateWatchRef: McpInput.string(),
        supplementalRef: McpInput.string('Completed-local publication owner'),
        pr: McpInput.string('Candidate PR URL'),
      },
    },
    Effect.fn('mcp_server.workflowTaskWatchPr')(function* ({runId, callerCwd, validationRef, deliveryRef, ...watch}) {
      const result = yield* runNativeTaskAction(config, {
        command: 'watch-pr',
        ...(runId === undefined ? {} : {runId}),
        callerCwd,
        ...(validationRef === undefined ? {} : {validationRef}),
        ...(deliveryRef === undefined ? {} : {deliveryRef}),
        ...watch,
      });
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
  server.registerTool(
    'workflow_task_finish',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description:
        'Finish an eligible completed cycle after verified delivery. A verified PR merge can close out without a watch notification.',
      inputSchema: {
        runId: McpInput.requiredString(),
        callerCwd: McpInput.requiredString(),
        proposal: Schema.optionalKey(NativeTaskCloseoutProposalSchema),
        prepareRef: McpInput.string('Prior prepare ref'),
        finishRef: McpInput.string('Prior finish ref'),
        resume: McpInput.boolean('Resume the same closeout ref'),
      },
    },
    Effect.fn('mcp_server.workflowTaskFinish')(function* ({runId, callerCwd, proposal, prepareRef, finishRef, resume}) {
      const result = yield* runNativeTaskAction(config, {
        command: 'finish',
        runId,
        callerCwd,
        ...(proposal === undefined ? {} : {proposal}),
        ...(prepareRef === undefined ? {} : {prepareRef}),
        ...(finishRef === undefined ? {} : {finishRef}),
        ...(resume === true ? {resume: true} : {}),
      });
      const text = JSON.stringify(result);
      return {content: [{type: 'text' as const, text}], structuredContent: result};
    }),
  );
}
