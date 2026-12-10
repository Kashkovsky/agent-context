import {makeNativeTaskAuthoringCommand, printWorkflowRefusal} from './task_authoring_cli.js';
import {Array as EffectArray, Console, Effect, FileSystem, Path, Schema, Stdio, Stream} from 'effect';
import {Command, Flag} from 'effect/cli';
import type {CliRuntimeRunner} from './cli.js';
import {runWorkflowAutomation} from '../workflow_automation/index.js';
import {nativeCyclePublicationField} from '@threadnote/workflow-automations/cycle';
import {nativeWorkflowError} from '../workflow_automation/memory.js';
import {WorkflowAutomationError, workflowAutomationErrorEnvelope} from '@threadnote/workflow-automations/contracts';
import {SystemInfo} from '@threadnote/platform/system';
import {runNativeWatchCollector} from '../workflow_automation/watch.js';
import {runNativeJobWorker} from '../workflow_automation/native_jobs.js';
import {
  makeNativeTaskActionCommands,
  makeNativeTaskPrDeliveryCommand,
  makeNativeTaskPrWatchCommand,
  makeNativeTaskSupplementalCommand,
  makeNativeTaskInvalidTailCommand,
  makeNativeTaskStartCommand,
  makeNativeTaskViewCommand,
  makeWorkflowLineageRepairCommand,
} from './workflow_cli.js';
import {runWorkflowLineageRepair} from '../workflow_automation/lineage_repair.js';
import {readNativeTaskNoticeView, readNativeTaskView} from '../workflow_automation/task.js';
import {runNativeTaskAction, runNativeTaskStart} from '../workflow_automation/task_actions.js';

export const nativeWorkflowInputByteLimit = 2_000_000;

/** Stop consuming before buffering an oversized or malformed UTF-8 request. */
export const readNativeWorkflowInput = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const decoder = new TextDecoder('utf-8', {fatal: true});
  const result = yield* stdio.stdin.pipe(
    Stream.runFoldEffect(
      () => ({bytes: 0, text: ''}),
      (previous, chunk) =>
        Effect.try({
          try: () => {
            const bytes = previous.bytes + chunk.byteLength;
            if (bytes > nativeWorkflowInputByteLimit)
              throw WorkflowAutomationError.make({
                code: 'invalid-request',
                message: 'Native workflow requests are limited to 2000000 UTF-8 bytes.',
              });
            return {bytes, text: previous.text + decoder.decode(chunk, {stream: true})};
          },
          catch: error =>
            Schema.is(WorkflowAutomationError)(error)
              ? error
              : WorkflowAutomationError.make({
                  code: 'invalid-request',
                  message: 'Native workflow input must be valid UTF-8.',
                }),
        }),
    ),
  );
  return yield* Effect.try({
    try: () => result.text + decoder.decode(),
    catch: () =>
      WorkflowAutomationError.make({code: 'invalid-request', message: 'Native workflow input must be valid UTF-8.'}),
  });
});

/** Print a task result as one JSON line; an actionable refusal also prints its rule and next command. */
const printTaskResult = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flatMap(value => Console.log(JSON.stringify(value))),
    Effect.mapError(nativeWorkflowError),
    Effect.tapError(printWorkflowRefusal),
  );

export function makeWorkflowAutomationCommand(withRuntime: CliRuntimeRunner) {
  return Command.make('workflow-automation', {}, () =>
    withRuntime(config =>
      Effect.gen(function* () {
        const input = yield* readNativeWorkflowInput;
        const request = yield* Effect.try({
          try: () => JSON.parse(input) as unknown,
          catch: () =>
            WorkflowAutomationError.make({
              code: 'invalid-json',
              message: 'Provide one native workflow JSON request on stdin.',
            }),
        });
        return yield* runWorkflowAutomation(config, request);
      }).pipe(
        Effect.catchDefect(error => Effect.fail(nativeWorkflowError(error))),
        Effect.catch(error => {
          const failure = nativeWorkflowError(error);
          return Effect.gen(function* () {
            (yield* SystemInfo).setExitCode(1);
            return {protocolVersion: 1, executorVersion: 1, ...workflowAutomationErrorEnvelope(failure)};
          });
        }),
        Effect.flatMap(result =>
          Effect.gen(function* () {
            if (typeof result === 'object' && result !== null && 'status' in result && result.status === 'error')
              (yield* SystemInfo).setExitCode(1);
            yield* Console.log(JSON.stringify(result));
          }),
        ),
      ),
    ),
  ).pipe(
    Command.withDescription('Opt-in structured native workflow execution for fresh runs'),
    Command.withSubcommands([
      makeNativeTaskAuthoringCommand(withRuntime),
      Command.make('watch-collector', {watchId: Flag.String('watch-id'), token: Flag.String('token')}, options =>
        withRuntime(config => runNativeWatchCollector(config, options.watchId, options.token)),
      ).pipe(Command.withDescription('Internal same-executable native watcher process')),
      Command.make('job-worker', {runId: Flag.String('run-id'), jobId: Flag.String('job-id')}, options =>
        withRuntime(config =>
          runNativeJobWorker(config, options.runId, options.jobId, request =>
            runWorkflowAutomation(config, request).pipe(Effect.mapError(nativeWorkflowError)),
          ).pipe(Effect.asVoid),
        ),
      ).pipe(Command.withDescription('Internal same-executable native job process')),
      makeNativeTaskViewCommand(({noticeRoute, ...options}) =>
        withRuntime(config =>
          Effect.gen(function* () {
            const input = {
              runId: options.runId,
              callerCwd: options.callerCwd,
              ...(options.role === undefined ? {} : {role: options.role}),
              ...(options.cursor === undefined ? {} : {cursor: options.cursor}),
              ...(options.phaseId === undefined ? {} : {phaseId: options.phaseId}),
              ...(options.detail === undefined ? {} : {detail: options.detail}),
              ...(options.outputKey === undefined ? {} : {outputKey: options.outputKey}),
            };
            if (noticeRoute === undefined) return yield* readNativeTaskView(config, input);
            return yield* readNativeTaskNoticeView(config, {...input, noticeRoute});
          }).pipe(printTaskResult),
        ),
      ),
      makeNativeTaskStartCommand(options =>
        withRuntime(config =>
          Effect.gen(function* () {
            const {
              eligibility,
              missingDecision,
              evidenceRefs,
              reviewRequired,
              reviewReason,
              sharedPlanRef,
              bindingsFile,
              delivery,
              userResponse,
              reviewOutcome,
              ...fields
            } = options;
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const raw =
              bindingsFile === undefined
                ? undefined
                : yield* fs.readFileString(
                    path.isAbsolute(bindingsFile) ? bindingsFile : path.join(fields.callerCwd, bindingsFile),
                  );
            const bindings =
              raw === undefined
                ? undefined
                : yield* Effect.try({
                    try: () => JSON.parse(raw) as unknown,
                    catch: () =>
                      WorkflowAutomationError.make({
                        code: 'invalid-bindings',
                        message: 'Provide local branch/base choices as JSON.',
                      }),
                  });
            if (sharedPlanRef !== undefined) {
              const result = yield* runNativeTaskStart(config, {
                callerCwd: fields.callerCwd,
                installationTarget: fields.installationTarget,
                sharedPlanRef,
                ...(fields.graphProject === undefined ? {} : {graphProject: fields.graphProject}),
                ...(delivery === undefined ? {} : {delivery}),
                ...(bindings === undefined ? {} : {bindings}),
                ...(userResponse === undefined ? {} : {userResponse}),
                ...(reviewOutcome === undefined ? {} : {review: {outcome: reviewOutcome, blockingIssueCount: 0}}),
              });
              yield* Console.log(JSON.stringify(result));
              return;
            }
            // A resume repeats only the feature name, so a start without any intent flag sends no intent.
            const intentSupplied =
              EffectArray.some(
                [
                  fields.title,
                  fields.currentBehavior,
                  fields.desiredChange,
                  fields.acceptanceCriterion,
                  fields.verification,
                  fields.eligibilityRationale,
                  eligibility,
                  missingDecision,
                  reviewReason,
                ],
                value => value !== undefined,
              ) ||
              reviewRequired ||
              fields.affectedPaths.length > 0 ||
              fields.newPaths.length > 0 ||
              evidenceRefs.length > 0;
            const intent = {
              title: fields.title,
              currentBehavior: fields.currentBehavior,
              desiredChange: fields.desiredChange,
              affectedPaths: fields.affectedPaths,
              ...(fields.newPaths.length === 0 ? {} : {newPaths: fields.newPaths}),
              acceptanceCriterion: fields.acceptanceCriterion,
              verification: fields.verification,
              eligibilityRationale: fields.eligibilityRationale,
              eligibility:
                eligibility === 'eligible'
                  ? {status: 'eligible' as const}
                  : {status: 'needs-planning' as const, missingDecision: missingDecision ?? '', evidenceRefs},
              review: {required: reviewRequired, reason: reviewReason},
            };
            return yield* runNativeTaskStart(config, {
              callerCwd: fields.callerCwd,
              ...(fields.featureName === undefined ? {} : {featureName: fields.featureName}),
              ...(fields.installationTarget === undefined ? {} : {installationTarget: fields.installationTarget}),
              ...(fields.taskRef === undefined ? {} : {taskRef: fields.taskRef}),
              ...(fields.graphProject === undefined ? {} : {graphProject: fields.graphProject}),
              ...(fields.workflowProfile === undefined ? {} : {workflowProfile: fields.workflowProfile}),
              ...(delivery === undefined ? {} : {delivery}),
              ...(bindings === undefined ? {} : {bindings}),
              ...(intentSupplied ? {intent} : {}),
            }).pipe(printTaskResult);
          }),
        ),
      ),
      makeNativeTaskPrDeliveryCommand(options =>
        withRuntime(config =>
          runNativeTaskAction(config, {
            command: 'deliver-pr',
            runId: options.runId,
            callerCwd: options.callerCwd,
            validationRef: options.validationRef,
            commitEvidence: options.commitEvidence,
            pr: options.pr,
            ...nativeCyclePublicationField(options.publication),
            ...(options.userAuthority === undefined ? {} : {userAuthority: options.userAuthority}),
          }).pipe(printTaskResult),
        ),
      ),
      makeNativeTaskPrWatchCommand(options =>
        withRuntime(config =>
          runNativeTaskAction(config, {
            command: 'watch-pr',
            ...(options.runId === undefined ? {} : {runId: options.runId}),
            ...(options.prUrl === undefined ? {} : {prUrl: options.prUrl}),
            ...(options.watchRef === undefined ? {} : {watchRef: options.watchRef}),
            callerCwd: options.callerCwd,
            ...(options.validationRef === undefined ? {} : {validationRef: options.validationRef}),
            ...(options.deliveryRef === undefined ? {} : {deliveryRef: options.deliveryRef}),
            ...(options.maintenanceValidationRef === undefined
              ? {}
              : {maintenanceValidationRef: options.maintenanceValidationRef}),
            ...(options.snapshotRef === undefined ? {} : {snapshotRef: options.snapshotRef}),
            ...(options.candidateWatchRef === undefined ? {} : {candidateWatchRef: options.candidateWatchRef}),
            ...(options.supplementalRef === undefined ? {} : {supplementalRef: options.supplementalRef}),
            ...(options.pr === undefined ? {} : {pr: options.pr}),
            ...(options.phaseId === undefined ? {} : {phaseId: options.phaseId}),
            operation: options.operation,
            ...('wakeup' in options && options.wakeup !== undefined ? {wakeup: options.wakeup} : {}),
            ...(options.takeover ? {takeover: true} : {}),
            ...(options.recoverWakeup ? {recoverWakeup: true} : {}),
            ...(options.noticeRef === undefined ? {} : {noticeRef: options.noticeRef}),
            ...(options.workEventRef === undefined ? {} : {workEventRef: options.workEventRef}),
            ...(options.offsetBytes === undefined ? {} : {offsetBytes: options.offsetBytes}),
            ...(options.sourceDigest === undefined ? {} : {sourceDigest: options.sourceDigest}),
            ...(options.workOffset === undefined ? {} : {workOffset: options.workOffset}),
            ...(options.workViewDigest === undefined ? {} : {workViewDigest: options.workViewDigest}),
            ...(options.watchDeliveryRef === undefined ? {} : {watchDeliveryRef: options.watchDeliveryRef}),
            ...(options.dispositions === undefined ? {} : {dispositions: options.dispositions}),
          }).pipe(printTaskResult),
        ),
      ),
      makeNativeTaskSupplementalCommand(options =>
        withRuntime(config =>
          runNativeTaskAction(config, {...options, command: 'supplemental-publication', operation: 'attach'}).pipe(
            printTaskResult,
          ),
        ),
      ),
      makeWorkflowLineageRepairCommand(options =>
        withRuntime(config =>
          runWorkflowLineageRepair(config, {
            ...(options.project === undefined ? {} : {project: options.project}),
            apply: options.apply,
            ...(options.intent === undefined ? {} : {intent: options.intent}),
          }).pipe(printTaskResult),
        ),
      ),
      makeNativeTaskInvalidTailCommand(options =>
        withRuntime(config =>
          runNativeTaskAction(config, {...options, command: 'requalify-invalid-tail'}).pipe(printTaskResult),
        ),
      ),
      makeNativeTaskActionCommands(
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'work',
              runId: options.runId,
              callerCwd: options.callerCwd,
              packet: options.packet,
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'record-snapshot',
              runId: options.runId,
              callerCwd: options.callerCwd,
              ...(options.workRef === undefined ? {} : {workRef: options.workRef}),
              ...(options.reason === undefined ? {} : {reason: options.reason}),
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'record-review',
              runId: options.runId,
              callerCwd: options.callerCwd,
              snapshotRef: options.snapshotRef,
              ...(options.taskRef === undefined ? {} : {taskRef: options.taskRef}),
              ...(options.userAuthority === undefined ? {} : {userAuthority: options.userAuthority}),
              report: options.report,
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'record-validation',
              runId: options.runId,
              callerCwd: options.callerCwd,
              snapshotRef: options.snapshotRef,
              validation: options.validation,
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'deliver-local',
              runId: options.runId,
              callerCwd: options.callerCwd,
              validationRef: options.validationRef,
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'finish',
              runId: options.runId,
              callerCwd: options.callerCwd,
              ...(options.proposal === undefined ? {} : {proposal: options.proposal}),
              ...(options.prepareRef === undefined ? {} : {prepareRef: options.prepareRef}),
              ...(options.finishRef === undefined ? {} : {finishRef: options.finishRef}),
              ...(options.resume ? {resume: true} : {}),
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'compact-start',
              runId: options.runId,
              callerCwd: options.callerCwd,
              intent: options.intent,
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'compact-expand',
              runId: options.runId,
              callerCwd: options.callerCwd,
              document: options.document,
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'compact-confirm',
              runId: options.runId,
              callerCwd: options.callerCwd,
              presentedIntentHash: options.presentedIntentHash,
              ...(options.userResponse === undefined ? {} : {userResponse: options.userResponse}),
              ...(options.userDecision === undefined ? {} : {userDecision: options.userDecision}),
              ...(options.baseBranch === undefined ? {} : {baseBranch: options.baseBranch}),
              ...(options.delivery === undefined ? {} : {delivery: options.delivery}),
              ...(options.reconcileReason === undefined ? {} : {reconcileReason: options.reconcileReason}),
              ...(options.bindings === undefined ? {} : {bindings: options.bindings}),
              ...(options.review === undefined ? {} : {review: options.review}),
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'supersede-unreviewed-snapshot',
              runId: options.runId,
              callerCwd: options.callerCwd,
              snapshotRef: options.snapshotRef,
              reason: options.reason,
            }).pipe(printTaskResult),
          ),
        options => withRuntime(config => runNativeTaskAction(config, options).pipe(printTaskResult)),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {command: 'requalify-base-snapshot', ...options}).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {command: 'deliver-commit', ...options}).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {command: 'integrate-same-label-base-snapshot', ...options}).pipe(
              printTaskResult,
            ),
          ),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'recover-unreviewed-rebase-snapshot',
              ...options,
            }).pipe(printTaskResult),
          ),
        options =>
          withRuntime(config => runNativeTaskAction(config, {command: 'waive', ...options}).pipe(printTaskResult)),
        options =>
          withRuntime(config =>
            runNativeTaskAction(config, {
              command: 'set-profile',
              runId: options.runId,
              callerCwd: options.callerCwd,
              profile: options.profile,
              reason: options.reason,
              ...(options.userAuthority === undefined ? {} : {userAuthority: options.userAuthority}),
            }).pipe(printTaskResult),
          ),
      ),
    ]),
  );
}
