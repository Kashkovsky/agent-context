/** Completes a compact start before it runs: the task name it omitted and the new paths that already exist. */
import {Array as EffectArray, Effect, FileSystem, Option as EffectOption, Path, Schedule, Schema} from 'effect';
import * as EffectString from 'effect/String';
import type {NativeCompactIntent} from '@threadnote/workflow-automations/authoring';
import {runCommandEffect} from '@threadnote/platform/command';
import {workflowTitleSlug} from '@threadnote/workflow-automations/naming';
import {decodeNativeTaskStartReference, NativeTaskStartRequestSchema} from '@threadnote/workflow-automations/task';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {nativeWorkflowError} from './memory.js';
import {readNativeWorkflowState} from './store.js';
import {fail} from './task_action_helpers.js';
import {
  busyStartCodes,
  nativeCompactIntentRequirement,
  placeNewPaths,
  withBusyStartGuidance,
} from './task_start_support.js';

/** Family slug limit. A derived name must already be its own slug. */
const derivedNameBytes = 80;
const derivedNameDigestCharacters = 12;

/** Which list a path is in does not change the name: the corrected shape of a start reaches the same run. */
const derivedTaskName = (intent: NativeCompactIntent) =>
  Effect.try({
    try: () => {
      const paths = [...new Set([...intent.affectedPaths, ...(intent.newPaths ?? [])])].sort();
      const digest = EffectString.slice(
        0,
        derivedNameDigestCharacters,
      )(sha256HexSync(stableJson({...intent, affectedPaths: paths, newPaths: undefined})));
      // The slug is ASCII, so characters are bytes.
      const title = EffectString.slice(
        0,
        derivedNameBytes - derivedNameDigestCharacters - 1,
      )(workflowTitleSlug(intent.title));
      return `${EffectString.replace(/-+$/u, '')(title)}-${digest}`;
    },
    catch: () => fail('invalid-feature', 'The intent title cannot name a task; send a featureName.'),
  });

/**
 * A compact start may omit featureName. The saved run named by taskRef, or else the supplied intent, decides it, so the
 * same start always reaches the same run. `featureName` is returned only when the caller did not send it. Inputs that
 * do not decode pass through, so the start reports their shape.
 */
const resolveNativeTaskStartName = Effect.fn('workflowAutomation.task.resolveStartName')(function* (
  config: RuntimeConfig,
  input: unknown,
) {
  const decoded = Schema.decodeUnknownOption(NativeTaskStartRequestSchema, {onExcessProperty: 'error'})(input);
  if (EffectOption.isNone(decoded)) return {input, featureName: undefined};
  const request = decoded.value;
  if ('sharedPlanRef' in request || request.featureName !== undefined) return {input, featureName: undefined};
  const named = (featureName: string) => ({input: {...request, featureName}, featureName});
  if (request.taskRef !== undefined) {
    const reference = decodeNativeTaskStartReference(request.taskRef);
    if (!reference)
      return yield* fail('invalid-task-ref', 'Provide a canonical run ID or current task-view reference.');
    const stored = yield* readNativeWorkflowState(config, reference.runId);
    if (stored) return named(stored.state.featureId);
    return yield* fail(
      'run-not-found',
      'The supplied taskRef does not resolve to an existing native task. Use the runId that workflow_task_start returned.',
    );
  }
  if (request.intent === undefined)
    return yield* fail(
      'invalid-request',
      `A start without intent resumes a task, so it needs featureName or taskRef. A new task needs a compact ${nativeCompactIntentRequirement}.`,
    );
  return named(yield* derivedTaskName(request.intent));
});

/** Admission waits no time while an account is held, so a lock another process releases within seconds is transient. */
const nativeTaskStartAdmissionRetries = 3;
const nativeTaskStartAdmissionBackoffMilliseconds = 250;

/**
 * Starting is idempotent under the same intent: the run ID derives from the project and feature, and a repeated start
 * resumes any pending compact save. A transient admission-busy or memory-busy failure (a recall embedding worker can
 * hold the canonical-account lock for a while) therefore retries the whole start a few times. Every other failure
 * still surfaces at once.
 */
export const runNamedNativeTaskStart = <A extends object, E, R>(
  config: RuntimeConfig,
  input: unknown,
  start: (input: unknown) => Effect.Effect<A, E, R>,
) =>
  resolveNativeTaskStartName(config, input).pipe(
    Effect.mapError(nativeWorkflowError),
    Effect.flatMap(({input: resolved, featureName}) =>
      start(resolved).pipe(
        Effect.mapError(nativeWorkflowError),
        Effect.retry({
          schedule: Schedule.exponential(nativeTaskStartAdmissionBackoffMilliseconds),
          times: nativeTaskStartAdmissionRetries,
          while: error => busyStartCodes.includes(error.code),
        }),
        Effect.mapBoth({
          onFailure: error => withBusyStartGuidance(input, error),
          onSuccess: (result): A & {readonly featureName?: string} =>
            featureName === undefined ? result : {...result, featureName},
        }),
      ),
    ),
  );

/**
 * A file listed in newPaths that HEAD tracks is an edit. Untracked files, symbolic links and directories stay in
 * newPaths for inspection to judge, so a file that appears between retries does not change the placement.
 */
export const placeExistingNewPaths = Effect.fn('workflowAutomation.task.placeExistingNewPaths')(function* (
  checkout: string,
  intent: NativeCompactIntent,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: string[] = [];
  for (const relative of intent.newPaths ?? []) {
    const target = path.join(checkout, relative);
    const linked = yield* fs.readLink(target).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (linked) continue;
    const stat = yield* fs.stat(target).pipe(Effect.orElseSucceed(() => undefined));
    if (stat?.type === 'File') files.push(relative);
  }
  // ls-tree without paths would list the whole tree.
  const listed = files.length
    ? (yield* runCommandEffect(
        'git',
        ['-C', checkout, '--literal-pathspecs', 'ls-tree', '-z', 'HEAD', '--', ...files],
        {timeoutMs: 10_000},
      )).stdout
    : '';
  const tracked = new Set(
    EffectArray.flatMap(EffectString.split(listed, '\0'), entry => {
      const match = /^100(?:644|755) blob [a-f0-9]+\t([\s\S]+)$/u.exec(entry);
      return match ? [match[1]] : [];
    }),
  );
  const placed = placeNewPaths(intent, relative => tracked.has(relative));
  if (placed.moved.length && placed.intent.affectedPaths.length > 16)
    return yield* fail(
      'invalid-scope',
      `newPaths lists existing files that belong in affectedPaths, which then has ${placed.intent.affectedPaths.length} paths; the limit is 16. Narrow the task.`,
    );
  return placed;
});
