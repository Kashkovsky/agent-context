/** Busy and not-ready refusals: an estimated wait, and a `next` command that repeats the refused request. */
import {Array as EffectArray, Predicate, Result} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {shellQuote} from '@threadnote/platform/command';
import {WorkflowAutomationError, type WorkflowNextCommand} from '@threadnote/workflow-automations/contracts';

/** Refusals that clear by themselves when the contention or the background graph build ends. */
export const busyRefusalCodes: ReadonlySet<string> = new Set([
  'admission-busy',
  'evidence-busy',
  'evidence-not-ready',
  'job-busy',
  'memory-busy',
  'state-busy',
]);
/** The wait of a busy refusal that names none, and after a contention-blocked job resumed by itself. */
export const defaultBusyRetryMilliseconds = 5_000;
/** One retry never waits longer than this; the caller polls again if the blocker remains. */
export const busyRetryCapMilliseconds = 60_000;

/**
 * A background job that only contention blocked: its code clears by itself. A stop request, a failure, or a block for
 * another reason still needs an explicit resume. A resume runs the job once, so each poll resumes it at most once.
 */
export const contentionBlockedJob = (job: unknown) =>
  Predicate.isObject(job) &&
  job.status === 'blocked-with-progress' &&
  job.stopRequested !== true &&
  typeof job.code === 'string' &&
  busyRefusalCodes.has(job.code);

const repeatsRequest = 'After retryAfterMilliseconds, call next; it repeats this request.';
/** How to run a `finishRetryNext` CLI line that names its proposal by placeholder. */
export const finishProposalPlaceholderHint =
  'In next.cli, replace <proposal> with the proposal JSON from next.arguments, quoted for the shell.';
const placeholderHints = [
  ['<proposal>', finishProposalPlaceholderHint],
  ['<bindingsFile>', 'In next.cli, replace <bindingsFile> with a file that holds the bindings from next.arguments.'],
] as const;

/** The job resume hint of a job lock refusal. A `next` that repeats the request replaces it. */
export const jobResumeHint = (runId: string, jobId: string) =>
  `Inspect status/result and existing canonical receipts, then resume job ${jobId} in run ${runId} with the same operation IDs after contention clears.`;
const jobResumeHintPattern =
  / ?Inspect status\/result and existing canonical receipts, then resume job \S+ in run \S+ with the same operation IDs after contention clears\./u;

/**
 * A refused proposal whose preparation is already admitted continues at once by its prepareRef. A request that
 * already carried a prepareRef keeps the wait of the contention that refused it.
 */
const movesToPreparation = (request: Readonly<Record<string, unknown>>, next: WorkflowNextCommand | undefined) =>
  request.prepareRef === undefined &&
  next?.tool === 'workflow_task_finish' &&
  typeof next.arguments.prepareRef === 'string';

const placeholderHintsOf = (next: WorkflowNextCommand) =>
  EffectArray.filterMap(placeholderHints, ([token, hint]) =>
    EffectString.includes(token)(next.cli) ? Result.succeed(hint) : Result.failVoid,
  );

/**
 * An MCP server process that an update superseded cannot serve the request, and an agent cannot restart it. The CLI
 * runs the active release, so a `next` that repeats the request is the recovery.
 */
export const withSupersededRetry = (error: WorkflowAutomationError, next: WorkflowNextCommand | undefined) =>
  next === undefined
    ? error
    : WorkflowAutomationError.make({
        code: error.code,
        message: EffectArray.join(
          [error.message, 'Run next.cli; it repeats this request.', ...placeholderHintsOf(next)],
          ' ',
        ),
        next,
      });

/**
 * A busy refusal is retryable and names its wait, capped for each retry. A `next` that repeats the request replaces
 * the refusal's own next command; without one the message does not claim that `next` repeats it.
 */
export const withBusyRetry = (error: WorkflowAutomationError, next?: WorkflowNextCommand, atOnce = false) => {
  if (!busyRefusalCodes.has(error.code)) return error;
  const wait = atOnce ? 0 : (error.retryAfterMilliseconds ?? defaultBusyRetryMilliseconds);
  const repeat = next ?? error.next;
  const base = next ? EffectString.replace(jobResumeHintPattern, '')(error.message) : error.message;
  const hints = next ? placeholderHintsOf(next) : [];
  return WorkflowAutomationError.make({
    code: error.code,
    message:
      next && !EffectString.includes(repeatsRequest)(base)
        ? EffectArray.join([base, repeatsRequest, ...hints], ' ')
        : base,
    retryable: true,
    retryAfterMilliseconds: Math.min(busyRetryCapMilliseconds, Math.max(0, Math.ceil(wait))),
    ...(error.gate === undefined ? {} : {gate: error.gate}),
    ...(error.detail === undefined ? {} : {detail: error.detail}),
    ...(repeat === undefined ? {} : {next: repeat}),
  });
};

type CliFlag = readonly [flag: string, value: unknown];
const cliValue = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));
/** One CLI line; `true` is a bare switch, an array repeats its flag, and an object is JSON. */
const cliLine = (command: string, flags: ReadonlyArray<CliFlag>) =>
  EffectArray.join(
    [
      'threadnote workflow-automation',
      command,
      ...EffectArray.flatMap(flags, ([flag, value]) =>
        value === undefined || value === false
          ? []
          : value === true
            ? [`--${flag}`]
            : EffectArray.map(
                EffectArray.isArray(value) ? value : [value],
                item => `--${flag} ${shellQuote(cliValue(item))}`,
              ),
      ),
    ],
    ' ',
  );

const pick = (input: Readonly<Record<string, unknown>>, keys: ReadonlyArray<string>): Record<string, unknown> =>
  EffectRecord.fromEntries(
    EffectArray.flatMap(keys, key => (input[key] === undefined ? [] : [[key, input[key]] as const])),
  );

/**
 * The same finish again. An opaque finish or prepare reference replaces the proposal: it binds the proposal digest,
 * so the large proposal is not sent again. Before a reference exists the original proposal is repeated in full.
 */
export const finishRetryNext = (input: Readonly<Record<string, unknown>>): WorkflowNextCommand => {
  const ref =
    typeof input.finishRef === 'string'
      ? {finishRef: input.finishRef}
      : typeof input.prepareRef === 'string'
        ? {prepareRef: input.prepareRef}
        : undefined;
  const args: Record<string, unknown> = {
    ...pick(input, ['runId', 'callerCwd']),
    ...(ref ?? pick(input, ['proposal'])),
    ...(input.resume === true ? {resume: true} : {}),
  };
  return {
    tool: 'workflow_task_finish',
    command: 'finish',
    cli: cliLine('task-action finish', [
      ['run-id', args.runId],
      ['caller-cwd', args.callerCwd],
      ['finish-ref', args.finishRef],
      ['prepare-ref', args.prepareRef],
      // The proposal is in next.arguments; the CLI line names it by placeholder instead of repeating it.
      ['proposal', args.proposal === undefined ? undefined : '<proposal>'],
      ['resume', args.resume],
    ]),
    arguments: args,
  };
};

/** A finish refusal that already names an opaque reference keeps it: that reference continues the request. */
const referencedFinishNext = (error: WorkflowAutomationError) =>
  error.next?.tool === 'workflow_task_finish' &&
  (typeof error.next.arguments.prepareRef === 'string' || typeof error.next.arguments.finishRef === 'string')
    ? error.next
    : undefined;

const compactConfirmRetryNext = (input: Readonly<Record<string, unknown>>): WorkflowNextCommand => {
  const args = pick(input, [
    'runId',
    'callerCwd',
    'presentedIntentHash',
    'userResponse',
    'userDecision',
    'baseBranch',
    'delivery',
    'reconcileReason',
    'bindings',
    'review',
  ]);
  return {
    tool: 'workflow_task_compact_confirm',
    command: 'compact-confirm',
    cli: cliLine('task-action compact-confirm', [
      ['run-id', args.runId],
      ['caller-cwd', args.callerCwd],
      ['intent-hash', args.presentedIntentHash],
      ['user-response', args.userResponse],
      ['user-decision', args.userDecision],
      ['base-branch', args.baseBranch],
      ['delivery', args.delivery],
      ['reconcile-reason', args.reconcileReason],
      ['bindings', args.bindings],
      ['review', args.review],
    ]),
    arguments: args,
  };
};

/** A task action refusal, with the same-request `next` for the actions that can repeat it as given. */
export const busyTaskRefusal = (input: unknown, error: WorkflowAutomationError) => {
  if (!busyRefusalCodes.has(error.code)) return error;
  const request = Predicate.isObject(input) ? input : {};
  const next =
    typeof request.runId !== 'string' || typeof request.callerCwd !== 'string'
      ? undefined
      : request.command === 'finish'
        ? (referencedFinishNext(error) ?? finishRetryNext(request))
        : request.command === 'compact-confirm'
          ? compactConfirmRetryNext(request)
          : undefined;
  return withBusyRetry(error, next, movesToPreparation(request, next));
};

/** The same start again with the original arguments; a start is idempotent and resumes where it stopped. */
export const startRetryNext = (input: unknown): WorkflowNextCommand | undefined => {
  if (!Predicate.isObject(input) || typeof input.callerCwd !== 'string') return undefined;
  const intent = Predicate.isObject(input.intent) ? input.intent : undefined;
  const eligibility = intent && Predicate.isObject(intent.eligibility) ? intent.eligibility : undefined;
  const review = intent && Predicate.isObject(intent.review) ? intent.review : undefined;
  return {
    tool: 'workflow_task_start',
    command: 'start',
    cli: cliLine('task-start', [
      ['caller-cwd', input.callerCwd],
      ['installation-target', input.installationTarget],
      ['feature-name', input.featureName],
      ['task-ref', input.taskRef],
      ['shared-plan-ref', input.sharedPlanRef],
      ['graph-project', input.graphProject],
      ['workflow-profile', input.workflowProfile],
      ['delivery', input.delivery],
      ['bindings-file', input.bindings === undefined ? undefined : '<bindingsFile>'],
      ['response', input.userResponse],
      ['review-outcome', Predicate.isObject(input.review) ? input.review.outcome : undefined],
      ['title', intent?.title],
      ['current-behavior', intent?.currentBehavior],
      ['desired-change', intent?.desiredChange],
      ['affected-path', intent?.affectedPaths],
      ['new-path', intent?.newPaths],
      ['acceptance', intent?.acceptanceCriterion],
      ['verification', intent?.verification],
      ['eligibility-rationale', intent?.eligibilityRationale],
      ['eligibility', eligibility?.status],
      ['missing-decision', eligibility?.missingDecision],
      ['evidence-ref', eligibility?.evidenceRefs],
      ['review-required', review?.required === true],
      ['review-reason', review?.reason],
    ]),
    arguments: {...input},
  };
};
