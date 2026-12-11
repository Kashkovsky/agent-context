import {Array as EffectArray, Option as EffectOption, Predicate, Schema} from 'effect';
import * as EffectRecord from 'effect/Record';
import {
  NATIVE_COMPACT_PHASE_ID,
  NativeCompactIntentSchema,
  type NativeCompactIntent,
} from '@threadnote/workflow-automations/authoring';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {stableJson} from '../workflow_memory/protocol.js';
import {busyRefusalCodes, startRetryNext, withBusyRetry, withSupersededRetry} from './busy_refusal.js';
import {runtimeSupersededCode} from './task_admission.js';
import {fillNativeNext, nativeNext, nativeNextCommand} from '@threadnote/workflow-automations/gates';
import {NativeBranchBindingsSchema, NativeTaskStartRequestSchema} from '@threadnote/workflow-automations/task';

export const decodeStoredBindings = (value: unknown) =>
  Schema.decodeUnknownOption(NativeBranchBindingsSchema)(value).pipe(EffectOption.getOrUndefined);

/** A compact plan has one phase, so a start refuses other binding keys instead of echoing them into a failing confirm. */
export const compactBindingsMessage = (bindings: object | undefined) =>
  bindings === undefined || (EffectRecord.keys(bindings).length === 1 && NATIVE_COMPACT_PHASE_ID in bindings)
    ? undefined
    : `A compact plan has one phase, ${NATIVE_COMPACT_PHASE_ID}. Key bindings by that phase ID, not by project: {"${NATIVE_COMPACT_PHASE_ID}":{"branch":"<branch>","baseBranch":"<base>"}}.`;

/** A compact confirm with no base branch returns the callable retry, keeping the call's delivery and approval. */
export const missingCompactBaseBranch = (
  scope: {readonly runId: string; readonly callerCwd: string},
  intentHash: string,
  request: {
    readonly delivery?: string | undefined;
    readonly userDecision?: string | undefined;
    readonly userResponse?: string | undefined;
  },
) => ({
  status: 'missing-input' as const,
  intentHash,
  missingInputs: ['baseBranch for the local cycle'],
  next: fillNativeNext(
    nativeNext.compactConfirm(scope, request.delivery === undefined ? ['baseBranch'] : ['delivery', 'baseBranch']),
    {intentHash, delivery: request.delivery, userDecision: request.userDecision, userResponse: request.userResponse},
  ),
});

/** Names the phase IDs that compact-confirm bindings must cover. */
export const phaseBindingsInput = (phaseIds: ReadonlyArray<string>) =>
  `An exact branch/base-branch binding for every phase, keyed by phase ID: ${EffectArray.join(phaseIds, ', ')}`;

/** A compact start that received delivery or bindings returns a confirm hint with them already filled in. */
export const withConfirmArguments = <A extends object>(
  started: A,
  request: {readonly delivery?: string | undefined; readonly bindings?: object | undefined},
  runId: string,
  callerCwd: string,
) => {
  const intentHash = 'intentHash' in started ? started.intentHash : undefined;
  if ((request.delivery === undefined && request.bindings === undefined) || typeof intentHash !== 'string')
    return started;
  const scope = {runId, callerCwd};
  const chosen: Record<string, unknown> = {
    ...(request.delivery === undefined ? {} : {delivery: request.delivery}),
    ...(request.bindings === undefined ? {} : {bindings: request.bindings}),
  };
  const cliChosen: Record<string, string> = EffectRecord.map(chosen, value =>
    typeof value === 'string' ? value : JSON.stringify(value),
  );
  const next = nativeNextCommand(
    'workflow_task_compact_confirm',
    'compact-confirm',
    {
      command: 'task-action compact-confirm',
      flags: {
        ...scope,
        intentHash,
        ...cliChosen,
        userDecision: '<userDecision>',
        userResponse: '<userResponse>',
      },
    },
    {
      ...scope,
      presentedIntentHash: intentHash,
      ...chosen,
      userDecision: '<userDecision>',
      userResponse: '<userResponse>',
    },
  );
  // The consent step stays in `instruction`: the command is pre-filled but still needs the user's real response.
  return {
    ...started,
    instruction:
      'next' in started && typeof started.next === 'string' ? started.next : 'Collect a real user response first.',
    next,
  };
};
export const nativeCompactPlanReviewInstruction =
  'Get an independent review of the plan document. Then call workflow_task_compact_confirm again with only review.documentHash, review.outcome and review.blockingIssueCount.';

const blockerCode = (blocker: unknown) => (Predicate.isObject(blocker) && 'code' in blocker ? blocker.code : undefined);

/**
 * The compact confirm result when the saved plan is not ready. The review instruction and next command appear only
 * when a readiness blocker is `review-required` and the saved document has a hash to review.
 */
export const nativeCompactAwaitingReview = (
  scope: {readonly runId: string; readonly callerCwd: string},
  intentHash: string,
  saved: Readonly<Record<string, unknown>>,
  confirmation: Record<string, unknown>,
) => {
  const blockers = EffectArray.isArray(saved.readinessBlockers) ? saved.readinessBlockers : [];
  const reviewRequired = EffectArray.some(blockers, blocker => blockerCode(blocker) === 'review-required');
  const documentHash = typeof saved.documentHash === 'string' ? saved.documentHash : undefined;
  return {
    status: 'awaiting-review' as const,
    intentHash,
    ...(reviewRequired && documentHash !== undefined
      ? {
          instruction: nativeCompactPlanReviewInstruction,
          next: nativeNext.compactPlanReview(scope, intentHash, documentHash),
        }
      : {}),
    root: saved.root,
    blockers,
    confirmation,
    actorIdentity: 'caller-asserted; not independently verified by this local command boundary',
  };
};

const compactIntentFields = NativeCompactIntentSchema.fields;
const fieldShape = (field: string) =>
  field === 'eligibility'
    ? 'eligibility {status: "eligible"}'
    : field === 'review'
      ? 'review {required, reason}'
      : field;
const requiredIntentFields = EffectArray.filter(
  EffectRecord.keys(compactIntentFields),
  field => !compactIntentFields[field].ast.context?.isOptional,
);

/** Names every compact intent field, so a caller that never saw the schema can build one. */
export const nativeCompactIntentRequirement = `intent with ${EffectArray.join(
  EffectArray.map(requiredIntentFields, fieldShape),
  ', ',
)}; newPaths is optional`;

/** A start without intent can only resume; a new task needs the complete compact intent. */
export const nativeTaskStartMissingIntentMessage = (featureName: string) =>
  `No task named "${featureName}" exists in this checkout, so the start needs a new compact ${nativeCompactIntentRequirement}. To resume an existing task, repeat its exact featureName.`;

const intentShapeMessage = (intent: unknown) => {
  if (!Predicate.isObject(intent)) return `intent must be an object: ${nativeCompactIntentRequirement}.`;
  const supplied = EffectRecord.keys(intent);
  const foreign = EffectArray.filter(supplied, field => !(field in compactIntentFields));
  const missing = EffectArray.filter(requiredIntentFields, field => !EffectArray.contains(supplied, field));
  const invalid = EffectArray.filter(
    EffectRecord.keys(compactIntentFields),
    field => EffectArray.contains(supplied, field) && !Schema.is(compactIntentFields[field])(intent[field]),
  );
  const parts = [
    ...(missing.length ? [`missing ${EffectArray.join(EffectArray.map(missing, fieldShape), ', ')}`] : []),
    ...(invalid.length ? [`invalid ${EffectArray.join(invalid, ', ')}`] : []),
    ...(foreign.length ? [`unknown ${EffectArray.join(foreign, ', ')}`] : []),
  ];
  return `The compact intent is incomplete (${parts.length ? EffectArray.join(parts, '; ') : 'invalid field values'}). Send ${nativeCompactIntentRequirement}.`;
};

/** Names the fields that do not belong to, or are missing from, the chosen start shape. */
export const nativeTaskStartShapeMessage = (input: unknown) => {
  const fields = Predicate.isObject(input) ? EffectRecord.keys(input) : [];
  const shared = EffectArray.contains(fields, 'sharedPlanRef');
  const [compact, sharedPlan] = NativeTaskStartRequestSchema.members;
  const shapeFields: Readonly<Record<string, Schema.Top>> = shared ? sharedPlan.fields : compact.fields;
  const label = shared ? 'A shared-plan' : 'A compact';
  const foreign = EffectArray.filter(fields, field => !(field in shapeFields));
  if (foreign.length) {
    const confirmTime = !shared && EffectArray.contains(foreign, 'baseBranch');
    return `${label} start does not accept ${EffectArray.join(foreign, ', ')}.${confirmTime ? ' Choose baseBranch at compact-confirm, or supply bindings.' : ''}`;
  }
  const missing = EffectArray.filter(
    EffectRecord.keys(shapeFields),
    field => !shapeFields[field].ast.context?.isOptional && !EffectArray.contains(fields, field),
  );
  if (!missing.length) {
    const record = Predicate.isObject(input) ? input : {};
    if (!shared && 'intent' in record && !Schema.is(NativeCompactIntentSchema)(record.intent))
      return intentShapeMessage(record.intent);
    if ('delivery' in record && !Schema.is(Schema.Literals(['local', 'commit', 'pr']))(record.delivery))
      return 'delivery must be local, commit or pr.';
    if ('bindings' in record && !Schema.is(NativeBranchBindingsSchema)(record.bindings))
      return 'bindings must map phase IDs to {branch, baseBranch}.';
  }
  if (!missing.length)
    return 'Provide a feature name, absolute checkout path, bounded compact intent, and an optional installed target or task reference.';
  const resume = !shared && EffectArray.contains(fields, 'taskRef');
  return `${label} ${resume ? 'resume' : 'start'} requires ${EffectArray.join(missing, ', ')}.${resume ? ' A resume repeats the original intent with the taskRef.' : ''}`;
};

/**
 * The move rule: a file listed in newPaths that already exists is an edit, so it goes to the end of affectedPaths.
 */
export const placeNewPaths = (intent: NativeCompactIntent, isExisting: (path: string) => boolean) => {
  const moved = EffectArray.dedupe(EffectArray.filter(intent.newPaths ?? [], isExisting));
  if (moved.length === 0) return {intent, moved};
  const {newPaths = [], ...rest} = intent;
  const absent = EffectArray.filter(newPaths, path => !moved.includes(path));
  const affectedPaths = [
    ...intent.affectedPaths,
    ...EffectArray.filter(moved, path => !intent.affectedPaths.includes(path)),
  ];
  const placed: NativeCompactIntent = {...rest, affectedPaths, ...(absent.length ? {newPaths: absent} : {})};
  return {intent: placed, moved};
};

/** The start result field that reports moved paths. */
export const movedPathFields = (moved: readonly string[]) => (moved.length === 0 ? {} : {movedToAffectedPaths: moved});

/**
 * A saved compact plan document repeats exactly this business intent, or returns undefined. Saved newPaths tell which
 * supplied ones the start moved, so no filesystem read decides a resume: a file that the change created exists too.
 */
export const compactIntentDocumentMatch = (intent: NativeCompactIntent, value: unknown) => {
  if (!Predicate.isObject(value) || value.kind !== 'plan' || !Predicate.isObject(value.compactOrigin)) return;
  const phases = value.phases;
  const current = value.current;
  const target = value.target;
  const requirements = value.requirements;
  if (
    !EffectArray.isArray(phases) ||
    phases.length !== 1 ||
    !Predicate.isObject(phases[0]) ||
    !Predicate.isObject(current) ||
    !Predicate.isObject(target) ||
    !EffectArray.isArray(requirements) ||
    requirements.length !== 1 ||
    !Predicate.isObject(requirements[0])
  )
    return;
  const phase = phases[0];
  const acceptance = phase.acceptance;
  const newPaths = phase.newPaths ?? [];
  if (!EffectArray.isArray(newPaths)) return;
  const placed = placeNewPaths(intent, path => !newPaths.includes(path));
  const matches =
    value.title === intent.title &&
    current.summary === intent.currentBehavior &&
    target.summary === intent.desiredChange &&
    requirements[0].behavior === intent.desiredChange &&
    stableJson(phase.affectedPaths) === stableJson(placed.intent.affectedPaths) &&
    stableJson(newPaths) === stableJson(placed.intent.newPaths ?? []) &&
    EffectArray.isArray(acceptance) &&
    acceptance.length === 1 &&
    Predicate.isObject(acceptance[0]) &&
    acceptance[0].criterion === intent.acceptanceCriterion &&
    acceptance[0].verification === intent.verification &&
    Predicate.isObject(value.review) &&
    value.review.required === intent.review.required &&
    value.review.reason === intent.review.reason &&
    value.compactOrigin.eligibilityRationale === intent.eligibilityRationale &&
    intent.eligibility.status === 'eligible';
  return matches ? movedPathFields(placed.moved) : undefined;
};

export const busyStartCodes = ['admission-busy', 'memory-busy'];

/**
 * A busy refusal can stop after part of the start was saved. Only the same start resumes that part, so `next` repeats
 * the original arguments.
 */
export const withBusyStartGuidance = (input: unknown, error: WorkflowAutomationError) =>
  error.code === runtimeSupersededCode
    ? withSupersededRetry(error, startRetryNext(input))
    : withBusyRetry(error, busyRefusalCodes.has(error.code) ? startRetryNext(input) : undefined);
