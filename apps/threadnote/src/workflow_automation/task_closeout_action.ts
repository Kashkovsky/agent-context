import {
  NativeCloseoutProposalSchema,
  NativeCloseoutWatchWorkSchema,
  nativeCloseoutProposalPlaceholders,
  type NativeCloseoutProposal,
} from '@threadnote/workflow-automations/closeout';
import {nextNativeCycle} from '@threadnote/workflow-automations/cycle';
import {nativeNext} from '@threadnote/workflow-automations/gates';
import {decodeNativeTaskActionRef, encodeNativeTaskActionRef} from '@threadnote/workflow-automations/task';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {Effect, Array as EffectArray, Option, Predicate, Schema} from 'effect';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import * as EffectString from 'effect/String';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {decodeJournal, readNativeCloseoutJobEpoch} from './closeout_request_schema.js';
import {
  busyRefusalCodes,
  busyTaskRefusal,
  contentionBlockedJob,
  defaultBusyRetryMilliseconds,
  finishProposalPlaceholderHint,
  finishRetryNext,
} from './busy_refusal.js';
import {readNativeCloseoutJournal} from './closeout_store.js';
import {
  CurrentNativeCloseoutMerge,
  fetchMissingNativeReceiptCommits,
  hasCanonicalNativeMergeProof,
  nativeLaterPhaseWitnesses,
  verifyNativeMergedPhaseHead,
} from './cycle_delivery.js';
import {runWorkflowAutomation} from './index.js';
import {isNativeJobWitnessRefusal, nativeJobId, readNativeCloseoutJobProposal} from './native_jobs.js';
import {nativeCloseoutDeliveredHead} from './closeout_source.js';
import {
  readNativeTaskPhaseWatchIds,
  readNativeTaskPhaseWatch,
  nativeTaskWatchIdentityForConsumer,
} from './task_pr_watch.js';
import {nativeWorkflowError} from './memory.js';
import {readNativeWorkflowState} from './store.js';

import type {NativeTaskCycleRuntime, NativeTaskStoredState} from './task_action_helpers.js';
import {cycleRequest, fail, inCheckout, unwrapCycle} from './task_action_helpers.js';
import type {NativeTaskActionRequest} from './task_actions.js';

const closeoutValidationInputSchema = Schema.Struct({
  status: Schema.Literal('ok'),
  phases: Schema.Array(Schema.Struct({id: Schema.String, acceptanceCriteria: Schema.Array(Schema.String)})),
  decisions: Schema.Array(Schema.Struct({id: Schema.String})),
  scenarios: Schema.Array(Schema.Struct({id: Schema.String})),
});

const sameIds = (actual: readonly string[], expected: readonly string[]) =>
  actual.length === expected.length &&
  new Set(actual).size === actual.length &&
  EffectArray.every(actual, id => expected.includes(id));

const taskJobSummary = (value: unknown): Record<string, unknown> => {
  if (!Predicate.isObject(value) || typeof value.status !== 'string')
    return {status: 'unknown', nextAction: 'Inspect this task action using its opaque continuation reference.'};
  return {
    status: value.status,
    ...(Predicate.isObject(value.progress) ? {progress: value.progress} : {}),
    ...(typeof value.code === 'string' ? {code: value.code} : {}),
    ...(value.code === 'closeout-conflict'
      ? {
          nextAction:
            'The closeout journal advanced after this job started. Retry with resume:true and the same reference; while the same closeout is still in progress, the runtime continues it in a new job on its current revision.',
        }
      : value.code === 'job-source-drift' && typeof value.nextAction === 'string'
        ? {nextAction: `${value.nextAction} Retry with resume:true and the same reference.`}
        : value.code === 'invalid-closeout' && value.status === 'failed'
          ? {
              nextAction:
                'This preparation proposal cannot be retried. Match its phase evidence, decisions, and scenarios to the pinned plan and spec, then submit a corrected new finish request.',
            }
          : value.status === 'blocked-with-progress' ||
              value.status === 'stopped-with-progress' ||
              value.status === 'failed'
            ? {
                nextAction:
                  'Resolve the reported issue, then explicitly retry this task action with resume:true and the same reference.',
              }
            : value.status === 'accepted'
              ? {nextAction: 'Wait for this accepted task action, then query again with the same reference.'}
              : value.status === 'running'
                ? {nextAction: 'Wait for this task action, then query again with the same reference.'}
                : {}),
  };
};

type PhaseWatchState = Effect.Success<ReturnType<typeof readNativeTaskPhaseWatch>>['watch']['envelope']['state'];
type CloseoutWatchWork = NonNullable<NativeCloseoutProposal['watchWork']>[number];
const closeoutUndeliveredRowLimit = 16;
const closeoutWatchWorkByteBudget = 4_000;
const exceedsWatchWorkBudget = (rows: readonly CloseoutWatchWork[]) =>
  Buffer.byteLength(JSON.stringify(rows, null, 2)) > closeoutWatchWorkByteBudget;
const decodeCloseoutWatchWork = Schema.decodeUnknownEffect(NativeCloseoutWatchWorkSchema, {onExcessProperty: 'error'});

const closeoutIntentDigest = ({
  watchWork: _watchWork,
  watchWorkIncomplete: _coverage,
  ...proposal
}: NativeCloseoutProposal) => sha256HexSync(stableJson(proposal));

/** Actionable events only; CI progress, head moves, source errors and watcher lifecycle are not work. */
const actionableUndelivered = (event: PhaseWatchState['events'][number]) =>
  event.source === 'comments' || event.source === 'reviews' || event.source === 'threads'
    ? event.kind !== 'removed'
    : event.source === 'checks' || event.source === 'statuses'
      ? event.kind === 'ci_error'
      : event.kind === 'merge_conflict';
/** Keep provider text, private URL parameters, and raw CI keys in the live watch. */
const closeoutEvent = ({summary: _summary, ...event}: PhaseWatchState['events'][number]) => {
  if (event.source !== 'checks' && event.source !== 'statuses') return event;
  const {url: _url, ...ci} = event;
  return {...ci, key: event.id};
};
/**
 * Open and blocked work, plus each actionable event that has no disposition yet, so closeout never drops an event that
 * was still undelivered at merge. A long backlog keeps its first rows and one aggregate row for the rest.
 */
const closeoutWorkOf = (state: PhaseWatchState): CloseoutWatchWork[] => {
  const disposed = new Set(EffectArray.map(state.work, item => item.eventId));
  const undelivered = EffectArray.filter(
    state.events,
    event => !disposed.has(event.id) && actionableUndelivered(event),
  );
  const row = (event: PhaseWatchState['events'][number], reason: string): CloseoutWatchWork => ({
    eventId: event.id,
    status: 'open',
    reason,
    evidence: state.pr,
    event: closeoutEvent(event),
    at: event.at,
  });
  const excess = undelivered.slice(closeoutUndeliveredRowLimit);
  const first = excess[0];
  const last = excess.at(-1);
  return [
    ...EffectArray.flatMap(state.work, item =>
      item.status === 'open' || item.status === 'blocked'
        ? [
            {
              eventId: item.eventId,
              status: item.status,
              reason: item.reason,
              evidence: item.event.source === 'checks' || item.event.source === 'statuses' ? state.pr : item.evidence,
              event: closeoutEvent(item.event),
              at: item.at,
            },
          ]
        : [],
    ),
    ...EffectArray.map(undelivered.slice(0, closeoutUndeliveredRowLimit), event =>
      row(event, 'Undelivered watch event at merge.'),
    ),
    ...(first && last
      ? [
          row(
            first,
            `${excess.length} more undelivered watch events (${first.id}..${last.id}); relay them and persist dispositions before ACK.`,
          ),
        ]
      : []),
  ];
};

/** Snapshot readable watch work for the report. The watch remains the record of every omitted row. */
const collectCloseoutWatchWork = (config: RuntimeConfig, runId: string, state: NativeTaskCycleRuntime['state']) =>
  Effect.gen(function* () {
    const rows: CloseoutWatchWork[] = [];
    let incomplete = false;
    for (const phase of state.plan.phases) {
      const proof = state.phases[phase.id];
      const inventory = yield* readNativeTaskPhaseWatchIds(config, runId, phase.id).pipe(Effect.option);
      if (Option.isNone(inventory)) incomplete = true;
      const ids = new Set(Option.getOrElse(inventory, () => []));
      for (const prior of [proof, ...(proof.history ?? [])]) {
        const receipt = prior.delivery;
        if (receipt?.delivery !== 'pr' || !receipt.pr || !receipt.watch?.consumerId) continue;
        const identity = nativeTaskWatchIdentityForConsumer(runId, phase.id, receipt.pr.url, receipt.watch.consumerId);
        if (identity) ids.add(identity.watchId);
      }
      for (const id of ids) {
        const retained = yield* readNativeTaskPhaseWatch(config, runId, phase.id, id).pipe(Effect.option);
        if (Option.isNone(retained)) {
          incomplete = true;
          continue;
        }
        for (const row of closeoutWorkOf(retained.value.watch.envelope.state)) {
          const decoded = yield* decodeCloseoutWatchWork(row).pipe(Effect.option);
          if (Option.isNone(decoded) || exceedsWatchWorkBudget([...rows, decoded.value])) incomplete = true;
          else rows.push(decoded.value);
        }
      }
    }
    return {watchWork: rows, ...(incomplete ? {watchWorkIncomplete: true as const} : {})};
  });

type CloseoutValidationInput = typeof closeoutValidationInputSchema.Type;
const proposalFields =
  'architecture (summary, components, contracts, invariants, unknowns, deviations, codeRefs), architectureVerification, combinedChecks, phaseEvidence, scenarios, decisions';
/**
 * A finish without a proposal names the proposal fields. When the pinned phases are readable, its next carries a
 * proposal template with the pinned ids and exact acceptance criteria; the proposal schema refuses every <...>
 * placeholder, so the template cannot be submitted as it is. Otherwise next opens the task view.
 */
const missingProposalRefusal = (
  request: Extract<NativeTaskActionRequest, {command: 'finish'}>,
  specified: boolean,
  input: CloseoutValidationInput | undefined,
) => {
  const scope = {runId: request.runId, callerCwd: request.callerCwd};
  const fields = `The proposal has the fields ${proposalFields}${specified ? ', behaviorVerification' : ''}.`;
  if (!input?.phases.length)
    return WorkflowAutomationError.make({
      code: 'invalid-request',
      message: `workflow_task_finish needs the semantic closeout proposal, or its exact prepareRef or finishRef. ${fields} The pinned phases could not be read; next opens the task view.`,
      next: nativeNext.view(scope),
    });
  const blank = nativeCloseoutProposalPlaceholders;
  const template = {
    architecture: {
      summary: blank.summary,
      components: [blank.component],
      contracts: [],
      invariants: [],
      unknowns: [],
      deviations: [],
      codeRefs: [blank.codeRef],
    },
    architectureVerification: blank.architectureVerification,
    combinedChecks: [{command: blank.command, result: 'passed', evidence: blank.evidence}],
    phaseEvidence: EffectArray.map(input.phases, phase => ({
      id: phase.id,
      acceptance: EffectArray.map(phase.acceptanceCriteria, criterion => ({criterion, evidence: blank.evidence})),
    })),
    scenarios: EffectArray.map(input.scenarios, scenario => ({id: scenario.id, evidence: blank.evidence})),
    decisions: EffectArray.map(input.decisions, decision => ({
      id: decision.id,
      implemented: blank.implemented,
      rationale: blank.rationale,
    })),
    ...(specified ? {behaviorVerification: blank.behaviorVerification} : {}),
  };
  return WorkflowAutomationError.make({
    code: 'invalid-request',
    message: `workflow_task_finish needs the semantic closeout proposal, or its exact prepareRef or finishRef. ${fields} next.arguments.proposal is a template with the pinned phase ids, their exact acceptance criteria, and the scenario and decision ids: replace every <...> value with real evidence, then call next. In next.cli, replace <proposal> with the completed proposal JSON, quoted for the shell.`,
    next: finishRetryNext({...scope, proposal: template}),
  });
};

export const runNativeTaskFinish = (
  config: RuntimeConfig,
  request: Extract<NativeTaskActionRequest, {command: 'finish'}>,
  initialStored: NativeTaskStoredState,
  checkout: string,
  initialState: NativeTaskCycleRuntime['state'],
) =>
  Effect.gen(function* () {
    let stored = initialStored;
    let state = initialState;
    // A stale reference cannot be continued. Its next repeats the finish with the stored (or sent) proposal, which
    // replays the active closeout and returns its current reference.
    const staleRef = (message: string) =>
      Effect.gen(function* () {
        const journal = yield* readNativeCloseoutJournal(config, request.runId, decodeJournal).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const proposal = journal?.state.proposal ?? request.proposal;
        return yield* WorkflowAutomationError.make({
          code: 'stale-closeout-ref',
          message: `${message} ${proposal === undefined ? 'Send the closeout proposal again.' : 'Call next: it sends the closeout proposal again and returns the current reference.'}`,
          ...(proposal === undefined
            ? {}
            : {next: finishRetryNext({runId: request.runId, callerCwd: request.callerCwd, proposal})}),
        });
      });
    if (request.prepareRef && request.finishRef)
      return yield* fail('invalid-request', 'Continue one closeout reference at a time.');
    if (request.resume && !request.prepareRef && !request.finishRef)
      return yield* fail('invalid-request', 'Explicit job resume requires its exact prepareRef or finishRef.');
    const generationHash = sha256HexSync(stored.state.generation);
    const decodedFinishRef = request.finishRef === undefined ? undefined : decodeNativeTaskActionRef(request.finishRef);
    const prepareRef = request.prepareRef === undefined ? undefined : decodeNativeTaskActionRef(request.prepareRef);
    if (
      request.finishRef !== undefined &&
      (!decodedFinishRef ||
        decodedFinishRef.kind !== 'closeout-finish' ||
        decodedFinishRef.runId !== request.runId ||
        decodedFinishRef.generationHash !== generationHash ||
        !decodedFinishRef.jobId ||
        !decodedFinishRef.transactionId ||
        !decodedFinishRef.payloadDigest)
    )
      return yield* staleRef('The finish reference does not match the active canonical closeout.');
    if (
      request.prepareRef !== undefined &&
      (!prepareRef ||
        prepareRef.kind !== 'closeout-prepare' ||
        prepareRef.runId !== request.runId ||
        prepareRef.generationHash !== generationHash ||
        !prepareRef.jobId ||
        !prepareRef.payloadDigest)
    )
      return yield* fail('closeout-intent-conflict', 'The prepare reference is bound to different proposal content.');
    const invalidProposal = fail(
      'invalid-closeout-proposal',
      'The semantic closeout proposal could not retain canonical PR watch work.',
    );
    const proposed =
      request.proposal === undefined
        ? undefined
        : yield* Schema.decodeEffect(NativeCloseoutProposalSchema, {onExcessProperty: 'error'})(request.proposal).pipe(
            Effect.mapError(() => invalidProposal),
          );
    if (nextNativeCycle(state).action !== 'complete')
      return yield* fail('finish-scope', 'Task finish requires the current canonical phase completion gate.');
    const readValidationInput = Effect.gen(function* () {
      const validation = yield* inCheckout(
        runWorkflowAutomation(config, {
          protocolVersion: 1,
          executorVersion: 1,
          action: 'closeout',
          command: 'validation-input',
          runId: request.runId,
          generation: stored.state.generation,
        }),
        checkout,
      );
      return yield* Schema.decodeUnknownEffect(closeoutValidationInputSchema)(validation).pipe(
        Effect.mapError(() => fail('closeout-not-ready', 'The canonical closeout validation inputs are unavailable.')),
      );
    });
    if (!request.prepareRef && !request.finishRef && request.proposal === undefined)
      return yield* missingProposalRefusal(
        request,
        state.plan.spec !== undefined,
        Option.getOrUndefined(yield* Effect.option(readValidationInput)),
      );
    let intentValidated = false;
    const validateIntent = (proposed: NativeCloseoutProposal) =>
      Effect.gen(function* () {
        const validationInput = yield* readValidationInput;
        const mismatches: string[] = [];
        // Each refusal names the pinned values, so the caller can correct the proposal without decoding the plan.
        const expected: string[] = [];
        const expectedIds = (field: string, ids: readonly string[]) =>
          expected.push(`${field}: ${JSON.stringify(ids)}`);
        if (
          !sameIds(
            EffectArray.map(proposed.phaseEvidence, item => item.id),
            EffectArray.map(validationInput.phases, item => item.id),
          )
        ) {
          mismatches.push('phaseEvidence');
          expectedIds(
            'phaseEvidence ids',
            EffectArray.map(validationInput.phases, item => item.id),
          );
        }
        for (const phaseInput of validationInput.phases) {
          const evidence = EffectArray.findFirst(proposed.phaseEvidence, item => item.id === phaseInput.id);
          if (
            evidence._tag === 'None' ||
            !sameIds(
              EffectArray.map(evidence.value.acceptance, item => item.criterion),
              phaseInput.acceptanceCriteria,
            )
          ) {
            mismatches.push('acceptance');
            expectedIds(`phase ${phaseInput.id} acceptance criteria`, phaseInput.acceptanceCriteria);
            break;
          }
        }
        if (
          validationInput.decisions.length > 0 &&
          !sameIds(
            EffectArray.map(proposed.decisions, item => item.id),
            EffectArray.map(validationInput.decisions, item => item.id),
          )
        ) {
          mismatches.push('decisions');
          expectedIds(
            'decision ids',
            EffectArray.map(validationInput.decisions, item => item.id),
          );
        }
        if (
          !sameIds(
            EffectArray.map(proposed.scenarios, item => item.id),
            EffectArray.map(validationInput.scenarios, item => item.id),
          )
        ) {
          mismatches.push('scenarios');
          expectedIds(
            'scenario ids',
            EffectArray.map(validationInput.scenarios, item => item.id),
          );
        }
        if (state.plan.spec !== undefined && proposed.behaviorVerification === undefined)
          mismatches.push('behaviorVerification');
        if (mismatches.length > 0)
          return yield* fail(
            'invalid-closeout-proposal',
            `Closeout proposal fields ${EffectArray.join(mismatches, ', ')} must match the pinned plan and spec. Correct the proposal and submit a new finish request.${expected.length > 0 ? ` Expected ${EffectArray.join(expected, '; ')}.` : ''}`,
          );
        intentValidated = true;
      });
    const phase = state.plan.phases[0];
    const phaseReceipt = phase ? state.phases[phase.id]?.delivery : undefined;
    const journal = yield* readNativeCloseoutJournal(config, request.runId, decodeJournal);
    const retainedProposal = journal?.state.status !== 'superseded' ? journal?.state.proposal : undefined;
    let watchEvidence: Pick<NativeCloseoutProposal, 'watchWork' | 'watchWorkIncomplete'> | undefined;
    if (state.plan.delivery === 'local') {
      if (!phase || phaseReceipt?.delivery !== 'local')
        return yield* fail('finish-scope', 'Local closeout requires its exact canonical local delivery receipt.');
    } else if (state.plan.delivery === 'commit') {
      if (
        !EffectArray.every(state.plan.phases, item => {
          const receipt = state.phases[item.id]?.delivery;
          return receipt?.delivery === 'commit' && EffectString.trim(receipt.commitEvidence ?? '').length > 0;
        })
      )
        return yield* fail('finish-scope', 'Commit closeout requires every phase’s exact canonical commit receipt.');
    } else {
      if (state.plan.delivery !== 'pr')
        return yield* fail('finish-scope', 'PR closeout requires a canonical PR delivery plan.');
      if (!request.prepareRef && !request.finishRef) {
        yield* validateIntent(proposed!);
        for (const planPhase of state.plan.phases) {
          const receipt = state.phases[planPhase.id]?.delivery;
          if (receipt?.delivery !== 'pr' || !receipt.pr)
            return yield* fail('finish-scope', `Phase ${planPhase.id} needs a canonical PR delivery receipt.`);
          if (hasCanonicalNativeMergeProof(receipt)) {
            // Existing guarded terminal receipts already passed delivery verification.
            if (!receipt.mergedSource && receipt.watch?.state === 'terminal') {
              yield* fetchMissingNativeReceiptCommits(checkout, receipt, [receipt.headSha, receipt.watch.headSha]);
              const runtime = stored.state.cycle;
              yield* verifyNativeMergedPhaseHead(
                checkout,
                receipt.headSha,
                receipt.watch.headSha,
                runtime ? nativeLaterPhaseWitnesses(runtime, planPhase.id, receipt.pr.url) : [],
              );
            }
            continue;
          }
          // Preserve the exact cycle hash of a legacy admission. The finish worker rechecks its merged receipt.
          if (retainedProposal && receipt.pr.state === 'merged') continue;
          const result = yield* inCheckout(
            runWorkflowAutomation(
              config,
              cycleRequest(stored, {
                command: 'record-delivery',
                phaseId: planPhase.id,
                delivery: receipt,
                expectedRevision: stored.revision,
              }),
            ).pipe(Effect.provideService(CurrentNativeCloseoutMerge, true)),
            checkout,
          );
          yield* Effect.try({try: () => unwrapCycle(result), catch: nativeWorkflowError});
          const fresh = yield* readNativeWorkflowState(config, request.runId);
          if (!fresh?.state.cycle) return yield* fail('cycle-not-found', 'This run no longer has its canonical cycle.');
          stored = fresh;
          state = fresh.state.cycle.state;
        }
        watchEvidence = retainedProposal
          ? {
              ...(retainedProposal.watchWork === undefined ? {} : {watchWork: retainedProposal.watchWork}),
              ...(retainedProposal.watchWorkIncomplete ? {watchWorkIncomplete: true} : {}),
            }
          : yield* collectCloseoutWatchWork(config, request.runId, state);
      }
    }
    const continuedProposal =
      state.plan.delivery !== 'pr'
        ? undefined
        : proposed && prepareRef?.jobId
          ? yield* readNativeCloseoutJobProposal(config, stored.state, prepareRef.jobId)
          : proposed && decodedFinishRef
            ? retainedProposal
            : undefined;
    if (continuedProposal && closeoutIntentDigest(continuedProposal) !== closeoutIntentDigest(proposed!))
      return yield* fail('closeout-intent-conflict', 'The closeout reference is bound to different proposal content.');
    let closeoutProposal = continuedProposal;
    if (!closeoutProposal && proposed) {
      const {watchWork: _callerWatchWork, watchWorkIncomplete: _callerCoverage, ...proposedIntent} = proposed;
      closeoutProposal = yield* Schema.decodeEffect(NativeCloseoutProposalSchema, {onExcessProperty: 'error'})({
        ...(state.plan.delivery === 'pr' ? proposedIntent : proposed),
        ...watchEvidence,
      }).pipe(Effect.mapError(() => invalidProposal));
    }
    let proposalDigest = closeoutProposal ? sha256HexSync(stableJson(closeoutProposal)) : undefined;
    let expectedPreparedRevision: string | undefined;
    // A refused source witness names the same finish with its proposal, without a busy wait: an unchanged repeat is
    // refused the same way, so the caller calls next only after the cited source or its snapshots change.
    const withWitnessRetry = (error: WorkflowAutomationError) => {
      const proposal = request.proposal ?? closeoutProposal ?? retainedProposal;
      if (proposal === undefined) return error;
      const next = finishRetryNext({runId: request.runId, callerCwd: request.callerCwd, proposal});
      return WorkflowAutomationError.make({
        code: error.code,
        message: `${error.message} After the cited source or its graph snapshot changes, call next; it repeats this finish with the proposal. ${finishProposalPlaceholderHint}`,
        next,
      });
    };
    const jobRequest = (command: 'submit' | 'result' | 'resume', jobId?: string, work?: unknown) =>
      runWorkflowAutomation(config, {
        protocolVersion: 1,
        executorVersion: 1,
        action: 'job',
        command,
        runId: request.runId,
        generation: stored.state.generation,
        ...(jobId === undefined ? {} : {jobId}),
        ...(work === undefined ? {} : {work}),
      }).pipe(Effect.catchIf(isNativeJobWitnessRefusal, error => Effect.fail(withWitnessRetry(error))));
    const prepareWork = closeoutProposal
      ? {
          protocolVersion: 1,
          executorVersion: 1,
          action: 'closeout',
          command: 'prepare',
          runId: request.runId,
          generation: stored.state.generation,
          proposal: closeoutProposal,
        }
      : undefined;
    // A busy refusal before preparation names the preparation already admitted for this exact proposal, if any, so
    // the caller continues it by reference instead of sending the proposal again.
    const withAdmittedPrepareRef = (error: WorkflowAutomationError) =>
      Effect.gen(function* () {
        if (!prepareWork || !proposalDigest || !busyRefusalCodes.has(error.code)) return yield* error;
        const digest = proposalDigest;
        const prepareRef = yield* Effect.gen(function* () {
          const epoch = yield* readNativeCloseoutJobEpoch(config, request.runId, stored.state.generation, 'prepare');
          const jobId = nativeJobId(stored.state.bindingId, prepareWork, epoch);
          yield* inCheckout(jobRequest('result', jobId), checkout);
          return encodeNativeTaskActionRef({
            version: 1,
            kind: 'closeout-prepare',
            runId: request.runId,
            generationHash: sha256HexSync(stored.state.generation),
            payloadDigest: digest,
            jobId,
          });
        }).pipe(Effect.option);
        return yield* Option.isSome(prepareRef)
          ? busyTaskRefusal(
              {command: 'finish', runId: request.runId, callerCwd: request.callerCwd, prepareRef: prepareRef.value},
              error,
            )
          : error;
      });
    const finishWorkAt = (revision: string) => ({
      protocolVersion: 1,
      executorVersion: 1,
      action: 'closeout',
      command: 'finish',
      runId: request.runId,
      generation: stored.state.generation,
      expectedRevision: revision,
    });
    // A job that only contention blocked resumes by itself and the caller polls the same reference after the wait.
    // The wait is capped, and each poll resumes the job at most once, so contention that persists never spins.
    const afterContention = <
      A extends {readonly status: string; readonly prepareRef?: string; readonly finishRef?: string},
    >(
      job: unknown,
      pending: A,
    ) =>
      pending.status !== 'pending' || !contentionBlockedJob(job)
        ? pending
        : {
            ...pending,
            retryAfterMilliseconds: defaultBusyRetryMilliseconds,
            next: finishRetryNext({
              runId: request.runId,
              callerCwd: request.callerCwd,
              ...(pending.finishRef === undefined ? {prepareRef: pending.prepareRef} : {finishRef: pending.finishRef}),
            }),
          };
    // A finish job binds its work to the journal revision it started from, and the finish worker advances that
    // revision as it records each output. A replay of a stopped job after such progress can only refuse with
    // closeout-conflict, so a resume continues the same transaction in a new job bound to the current revision.
    // When the revision is unchanged, the caller resumes the original job as a genuine replay. A stopped job whose
    // transaction another job already completed reports that completion, so the task view and finish agree.
    const continueFinishOnCurrentRevision = (
      stoppedJobId: string,
      transactionId: string,
      payloadDigest: string,
      currentFinishRef: string,
      resume: boolean,
    ) =>
      Effect.gen(function* () {
        const latest = yield* readNativeCloseoutJournal(config, request.runId, decodeJournal);
        if (
          !latest ||
          latest.state.transactionId !== transactionId ||
          latest.state.generation !== stored.state.generation ||
          latest.state.bindingId !== stored.state.bindingId ||
          sha256HexSync(stableJson(latest.state.proposal)) !== payloadDigest
        )
          return undefined;
        if (latest.state.status === 'complete')
          return {
            status: 'complete',
            stage: 'finish',
            replayed: true,
            finishRef: currentFinishRef,
            closeout: {
              transactionId: latest.state.transactionId,
              documentDigest: latest.state.documentDigest,
              outputs: latest.state.outputs,
              archives: latest.state.archives,
            },
          };
        if (!resume || (latest.state.status !== 'prepared' && latest.state.status !== 'archiving')) return undefined;
        const work = finishWorkAt(latest.revision);
        const jobId = nativeJobId(stored.state.bindingId, work, latest.state.admissionEpoch);
        if (jobId === stoppedJobId) return undefined;
        const submitted = yield* inCheckout(jobRequest('submit', undefined, work), checkout);
        const submittedValue: unknown = submitted;
        if (!Predicate.isObject(submittedValue) || submittedValue.jobId !== jobId)
          return yield* fail('closeout-job-not-admitted', 'The continued closeout finish job was not admitted.');
        return {
          status: 'pending',
          stage: 'finish',
          finishRef: encodeNativeTaskActionRef({
            version: 1,
            kind: 'closeout-finish',
            runId: request.runId,
            generationHash: sha256HexSync(stored.state.generation),
            payloadDigest,
            closeoutRevision: latest.revision,
            transactionId,
            jobId,
          }),
          job: taskJobSummary(submittedValue),
        };
      });
    if (request.finishRef) {
      const ref = decodedFinishRef;
      if (
        !ref ||
        ref.kind !== 'closeout-finish' ||
        ref.runId !== request.runId ||
        ref.generationHash !== sha256HexSync(stored.state.generation) ||
        !ref.jobId ||
        !ref.transactionId ||
        !ref.payloadDigest ||
        (proposalDigest !== undefined && proposalDigest !== ref.payloadDigest) ||
        !journal ||
        journal.state.transactionId !== ref.transactionId ||
        journal.state.status === 'superseded' ||
        sha256HexSync(stableJson(journal.state.proposal)) !== ref.payloadDigest
      )
        return yield* staleRef('The finish reference does not match the active canonical closeout.');
      const result = yield* inCheckout(jobRequest('result', ref.jobId), checkout);
      const status = Predicate.isObject(result) && typeof result.status === 'string' ? result.status : 'unknown';
      if (status !== 'completed') {
        if (status === 'blocked-with-progress' || status === 'stopped-with-progress' || status === 'failed') {
          const contended = contentionBlockedJob(result);
          const continued = yield* continueFinishOnCurrentRevision(
            ref.jobId,
            ref.transactionId,
            ref.payloadDigest,
            request.finishRef,
            request.resume === true || contended,
          );
          if (continued) return afterContention(result, continued);
          if (!request.resume && !contended)
            return {status: 'blocked', stage: 'finish', finishRef: request.finishRef, job: taskJobSummary(result)};
          const resumed = yield* inCheckout(jobRequest('resume', ref.jobId), checkout);
          const pending = {
            status: 'pending',
            stage: 'finish',
            finishRef: request.finishRef,
            job: taskJobSummary(resumed),
          };
          return afterContention(result, pending);
        }
        if (status === 'accepted' || status === 'running') {
          if (!request.resume)
            return {status: 'pending', stage: 'finish', finishRef: request.finishRef, job: taskJobSummary(result)};
          const resumed = yield* inCheckout(jobRequest('resume', ref.jobId), checkout);
          return {status: 'pending', stage: 'finish', finishRef: request.finishRef, job: taskJobSummary(resumed)};
        }
        return yield* fail('invalid-job-state', 'The canonical finish job has an unrecognized lifecycle state.');
      }
      const latestJournal = yield* readNativeCloseoutJournal(config, request.runId, decodeJournal);
      if (
        !latestJournal ||
        latestJournal.state.status !== 'complete' ||
        latestJournal.state.transactionId !== ref.transactionId ||
        latestJournal.state.runId !== request.runId ||
        latestJournal.state.generation !== stored.state.generation ||
        latestJournal.state.bindingId !== stored.state.bindingId
      )
        return yield* fail(
          'closeout-incomplete',
          'The finish job completed without canonical completed closeout evidence.',
        );
      return {
        status: 'complete',
        replayed: true,
        finishRef: request.finishRef,
        closeout: {
          transactionId: latestJournal.state.transactionId,
          documentDigest: latestJournal.state.documentDigest,
          outputs: latestJournal.state.outputs,
          archives: latestJournal.state.archives,
        },
      };
    }
    if (request.prepareRef) {
      const ref = prepareRef;
      if (
        !ref ||
        ref.kind !== 'closeout-prepare' ||
        ref.runId !== request.runId ||
        ref.generationHash !== sha256HexSync(stored.state.generation) ||
        !ref.jobId ||
        !ref.payloadDigest ||
        (proposalDigest !== undefined && ref.payloadDigest !== proposalDigest)
      )
        return yield* fail('closeout-intent-conflict', 'The prepare reference is bound to different proposal content.');
      const result = yield* inCheckout(jobRequest('result', ref.jobId), checkout);
      const status = Predicate.isObject(result) && typeof result.status === 'string' ? result.status : 'unknown';
      if (status !== 'completed') {
        if (status === 'blocked-with-progress' || status === 'stopped-with-progress' || status === 'failed') {
          if (
            status === 'failed' &&
            Predicate.isObject(result) &&
            'code' in result &&
            result.code === 'invalid-closeout'
          )
            return {status: 'blocked', stage: 'prepare', prepareRef: request.prepareRef, job: taskJobSummary(result)};
          const contended = contentionBlockedJob(result);
          if (!request.resume && !contended)
            return {status: 'blocked', stage: 'prepare', prepareRef: request.prepareRef, job: taskJobSummary(result)};
          const resumed = yield* inCheckout(jobRequest('resume', ref.jobId), checkout);
          const pending = {
            status: 'pending',
            stage: 'prepare',
            prepareRef: request.prepareRef,
            job: taskJobSummary(resumed),
          };
          return afterContention(result, pending);
        }
        if (status === 'accepted' || status === 'running') {
          if (!request.resume)
            return {status: 'pending', stage: 'prepare', prepareRef: request.prepareRef, job: taskJobSummary(result)};
          const resumed = yield* inCheckout(jobRequest('resume', ref.jobId), checkout);
          return {status: 'pending', stage: 'prepare', prepareRef: request.prepareRef, job: taskJobSummary(resumed)};
        }
        return yield* fail('invalid-job-state', 'The canonical preparation job has an unrecognized lifecycle state.');
      }
      const resultValue: unknown = result;
      const completedResult =
        Predicate.isObject(resultValue) && Predicate.isObject(resultValue.result) ? resultValue.result : undefined;
      const preparedRevision =
        completedResult &&
        Predicate.isObject(completedResult.closeout) &&
        typeof completedResult.closeout.revision === 'string'
          ? completedResult.closeout.revision
          : undefined;
      const preparedAdmissionEpoch =
        completedResult &&
        Predicate.isObject(completedResult.closeout) &&
        typeof completedResult.closeout.admissionEpoch === 'string'
          ? completedResult.closeout.admissionEpoch
          : undefined;
      if (!preparedRevision)
        return yield* fail(
          'closeout-result-unavailable',
          'The canonical prepare job lacks its journal revision readback.',
        );
      proposalDigest = ref.payloadDigest;
      if (
        journal &&
        journal.state.runId === request.runId &&
        journal.state.generation === stored.state.generation &&
        journal.state.bindingId === stored.state.bindingId &&
        sha256HexSync(stableJson(journal.state.proposal)) === proposalDigest &&
        journal.state.admissionEpoch === preparedAdmissionEpoch &&
        ['prepared', 'archiving', 'complete'].includes(journal.state.status)
      ) {
        const admittedFinishWork = finishWorkAt(preparedRevision);
        const admittedFinishJobId = nativeJobId(stored.state.bindingId, admittedFinishWork, preparedAdmissionEpoch);
        const finishRef = encodeNativeTaskActionRef({
          version: 1,
          kind: 'closeout-finish',
          runId: request.runId,
          generationHash: sha256HexSync(stored.state.generation),
          payloadDigest: proposalDigest,
          closeoutRevision: preparedRevision,
          transactionId: journal.state.transactionId,
          jobId: admittedFinishJobId,
        });
        const admittedFinish = yield* Effect.result(inCheckout(jobRequest('result', admittedFinishJobId), checkout));
        if (admittedFinish._tag === 'Success') {
          const finishStatus =
            Predicate.isObject(admittedFinish.success) && typeof admittedFinish.success.status === 'string'
              ? admittedFinish.success.status
              : 'unknown';
          if (finishStatus === 'completed') {
            const completed = yield* readNativeCloseoutJournal(config, request.runId, decodeJournal);
            if (
              !completed ||
              completed.state.status !== 'complete' ||
              completed.state.runId !== request.runId ||
              completed.state.generation !== stored.state.generation ||
              completed.state.bindingId !== stored.state.bindingId ||
              completed.state.transactionId !== journal.state.transactionId ||
              completed.state.admissionEpoch !== preparedAdmissionEpoch ||
              sha256HexSync(stableJson(completed.state.proposal)) !== proposalDigest
            )
              return yield* fail(
                'closeout-incomplete',
                'The finish job completed without canonical completed closeout evidence for this admission.',
              );
            return {
              status: 'complete',
              stage: 'finish',
              replayed: true,
              finishRef,
              closeout: {
                transactionId: completed.state.transactionId,
                documentDigest: completed.state.documentDigest,
                outputs: completed.state.outputs,
                archives: completed.state.archives,
              },
            };
          }
          if (
            finishStatus === 'blocked-with-progress' ||
            finishStatus === 'stopped-with-progress' ||
            finishStatus === 'failed'
          ) {
            const contended = contentionBlockedJob(admittedFinish.success);
            const continued = yield* continueFinishOnCurrentRevision(
              admittedFinishJobId,
              journal.state.transactionId,
              proposalDigest,
              finishRef,
              request.resume === true || contended,
            );
            if (continued) return afterContention(admittedFinish.success, continued);
            if (request.resume || contended) {
              const resumed = yield* inCheckout(jobRequest('resume', admittedFinishJobId), checkout);
              const pending = {status: 'pending', stage: 'finish', finishRef, job: taskJobSummary(resumed)};
              return afterContention(admittedFinish.success, pending);
            }
            return {status: 'blocked', stage: 'finish', finishRef, job: taskJobSummary(admittedFinish.success)};
          }
          if (finishStatus === 'accepted' || finishStatus === 'running')
            return {status: 'pending', stage: 'finish', finishRef, job: taskJobSummary(admittedFinish.success)};
        }
      }
      const prepared = yield* readNativeCloseoutJournal(config, request.runId, decodeJournal);
      if (
        !prepared ||
        prepared.revision !== preparedRevision ||
        prepared.state.status !== 'prepared' ||
        sha256HexSync(stableJson(prepared.state.proposal)) !== proposalDigest
      )
        return yield* staleRef(
          'This preparation reference no longer identifies the current canonical closeout admission.',
        );
      expectedPreparedRevision = preparedRevision;
    } else {
      // A delivered closeout takes its code evidence at the delivered commit in the preparation job, so the live
      // worktree graph does not need to be current.
      const delivered = stored.state.cycle && nativeCloseoutDeliveredHead(stored.state.cycle.state) !== undefined;
      if (!delivered) {
        const graphResult = yield* inCheckout(
          runWorkflowAutomation(config, {
            protocolVersion: 1,
            executorVersion: 1,
            action: 'graph-ready',
            runId: request.runId,
            generation: stored.state.generation,
          }),
          checkout,
        ).pipe(Effect.catch(cause => nativeWorkflowError(cause).pipe(withAdmittedPrepareRef)));
        const graphValue: unknown = graphResult;
        if (
          !Predicate.isObject(graphValue) ||
          graphValue.status !== 'ok' ||
          !Predicate.isObject(graphValue.graph) ||
          graphValue.graph.state !== 'ready'
        )
          return yield* fail('graph-not-ready', 'Refresh or repair current graph evidence before starting closeout.');
      }
      if (!intentValidated) yield* validateIntent(proposed!);
      const submitted = yield* inCheckout(jobRequest('submit', undefined, prepareWork), checkout);
      const submittedValue: unknown = submitted;
      if (!Predicate.isObject(submittedValue) || typeof submittedValue.jobId !== 'string')
        return yield* fail('closeout-job-not-admitted', 'The canonical closeout preparation job was not admitted.');
      const prepareRef = encodeNativeTaskActionRef({
        version: 1,
        kind: 'closeout-prepare',
        runId: request.runId,
        generationHash: sha256HexSync(stored.state.generation),
        payloadDigest: proposalDigest,
        jobId: submittedValue.jobId,
      });
      return {status: 'pending', stage: 'prepare', prepareRef, job: taskJobSummary(submittedValue)};
    }
    const prepared = yield* readNativeCloseoutJournal(config, request.runId, decodeJournal);
    if (
      !prepared ||
      (expectedPreparedRevision !== undefined && prepared.revision !== expectedPreparedRevision) ||
      prepared.state.status !== 'prepared' ||
      (request.prepareRef && !request.proposal && proposalDigest === undefined) ||
      proposalDigest === undefined ||
      sha256HexSync(stableJson(prepared.state.proposal)) !== proposalDigest
    )
      return yield* fail(
        'closeout-not-prepared',
        'The preparation job completed without its exact prepared transaction.',
      );
    const finishWork = finishWorkAt(expectedPreparedRevision ?? prepared.revision);
    const submitted = yield* inCheckout(jobRequest('submit', undefined, finishWork), checkout);
    const submittedValue: unknown = submitted;
    if (!Predicate.isObject(submittedValue) || typeof submittedValue.jobId !== 'string')
      return yield* fail('closeout-job-not-admitted', 'The canonical closeout finish job was not admitted.');
    const finishRef = encodeNativeTaskActionRef({
      version: 1,
      kind: 'closeout-finish',
      runId: request.runId,
      generationHash: sha256HexSync(stored.state.generation),
      payloadDigest: proposalDigest,
      closeoutRevision: prepared.revision,
      transactionId: prepared.state.transactionId,
      jobId: submittedValue.jobId,
    });
    return {status: 'pending', stage: 'finish', finishRef, job: taskJobSummary(submittedValue)};
  });
