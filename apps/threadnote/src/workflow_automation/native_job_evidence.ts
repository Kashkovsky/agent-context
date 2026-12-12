import {Effect} from 'effect';
import * as EffectString from 'effect/String';
import {graphShareCommitIsAncestor} from '@threadnote/graph/sharing/git';
import {runCommandEffect} from '@threadnote/platform/command';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {shellQuote} from '../utils.js';
import {warmWorkflowCheckoutGraph, warmWorkflowDeliveredCommitGraph} from './graph.js';

// Source drift and graph evidence recovery for background native jobs.

/**
 * True when a submitted closeout preparation replaces its existing job: the job is blocked by source drift. The same
 * proposal submitted again then admits the job for the current source.
 */
export const replaceableNativeJobSourceDrift = (
  state: {readonly status: string; readonly code?: string | undefined},
  work: {readonly action?: unknown; readonly command?: unknown},
) =>
  work.action === 'closeout' &&
  work.command === 'prepare' &&
  state.status === 'blocked-with-progress' &&
  state.code === 'job-source-drift';

/**
 * The next action after a job source drift. An anchored job reads its commit from the object store, so it needs only
 * that commit; a live job needs its checkout back at the admitted HEAD. A closeout preparation job can instead be
 * replaced: the same proposal submitted again admits a new job for the current source.
 */
export const nativeJobSourceDriftAction = (
  view: {readonly head: string; readonly repo: string; readonly anchored?: true | undefined},
  replaceable = false,
  retry = 'resume this job',
) =>
  view.anchored
    ? `Fetch commit ${view.head} into ${view.repo}, then ${retry}.`
    : `Check out ${view.head} in ${view.repo} with no uncommitted changes, then ${retry}${
        replaceable
          ? ', or submit the same proposal again without its reference to admit a new preparation job for the current source'
          : ''
      }.`;

const gitSucceeds = (repo: string, args: readonly string[]) =>
  runCommandEffect('git', ['--no-optional-locks', '-C', repo, ...args], {
    timeoutMs: 30_000,
    maxOutputBytes: 4096,
    allowFailure: true,
  }).pipe(Effect.map(result => result.exitCode === 0));
export const graphIndexCommand = (project: string | undefined) =>
  `threadnote graph index --no-vectors${project === undefined ? '' : ` --project ${shellQuote(project)}`}`;
/**
 * The refusal when no ready snapshot has the cited source of a commit: a delivered closeout at admission, or the
 * admitted source of a job whose capture needs the checkout graph. It is a busy refusal only while a background index
 * of the clean checkout HEAD can make one: HEAD is that commit, or (for a delivery) contains it with the same cited
 * files, and no ready clean snapshot at HEAD exists yet. Otherwise a delivery indexes the source commit in a separate
 * detached worktree, which a checkout that switches branches does not disturb, or names the commands that do so; a live
 * job names the index to run in its checkout. A failed or absent build never gives a busy refusal, so a job does not
 * loop. Each message names the delivered commit.
 */
export const graphEvidenceRefusal = Effect.fn('nativeJobs.graphEvidenceRefusal')(function* (
  config: RuntimeConfig,
  root: string,
  project: string | undefined,
  anchored: string,
  delivery: {readonly head: string; readonly mergeCommit?: string | undefined} | undefined,
  paths: readonly string[],
  job?: {readonly runId: string; readonly jobId: string; readonly delivered: boolean; readonly closeout: boolean},
) {
  const live = job !== undefined && !job.delivered;
  const mergeCommit = delivery?.mergeCommit;
  const head = yield* gitText(root, ['rev-parse', '--verify', 'HEAD']);
  const dirty = (yield* gitText(root, ['status', '--porcelain=v2', '-z', '--ignore-submodules=none'])).length > 0;
  // A live job reads its exact admitted HEAD, so only that HEAD can make its evidence.
  const contains =
    !live &&
    ((yield* graphShareCommitIsAncestor(root, anchored, head)) ||
      (mergeCommit !== undefined && (yield* graphShareCommitIsAncestor(root, mergeCommit, head))));
  const sameFiles =
    head === anchored || (contains && (yield* gitSucceeds(root, ['diff', '--quiet', anchored, head, '--', ...paths])));
  const build = !dirty && sameFiles ? yield* warmWorkflowCheckoutGraph(config, root, project, head) : undefined;
  const missing = `No ready graph snapshot has the cited source of ${
    live
      ? `admitted commit ${anchored}`
      : delivery && delivery.head !== anchored
        ? `closeout source commit ${anchored}, which contains delivered commit ${delivery.head}`
        : `delivered commit ${anchored}`
  }.`;
  const resume = job ? `resume job ${job.jobId} in run ${job.runId}` : undefined;
  const retry = resume ? `Then ${resume}.` : 'Then retry the same request. No job was accepted.';
  // Only a build that runs or waits for another build makes the snapshot; a failed or absent one needs the user.
  if (build?.state === 'live' || build?.state === 'repository' || build?.state === 'started')
    return yield* WorkflowAutomationError.make({
      code: 'evidence-not-ready',
      message: `${missing} The checkout ${root} has that source at HEAD ${head}. ${build.sentence} ${
        !job
          ? 'Retry after retryAfterMilliseconds. No job was accepted.'
          : job.closeout
            ? 'The same workflow_task_finish resumes the job after retryAfterMilliseconds.'
            : `After about ${Math.ceil(build.retryAfterMilliseconds / 1000)} seconds, ${resume}.`
      }`,
      retryable: true,
      retryAfterMilliseconds: build.retryAfterMilliseconds,
    });
  if (build && live)
    return yield* WorkflowAutomationError.make({
      code: 'job-capability',
      message: `${missing} The checkout ${root} has that source at HEAD ${head}, but no background index will make it ready. ${build.sentence} ${retry}`,
    });
  if (live)
    return yield* WorkflowAutomationError.make({
      code: 'job-capability',
      message: `${missing} The checkout ${root} ${
        dirty
          ? 'has uncommitted changes'
          : head !== anchored
            ? `is at HEAD ${head}`
            : `already has a ready snapshot at HEAD ${head} without the cited source`
      }. With ${anchored} checked out there and no uncommitted changes, run \`${graphIndexCommand(project)}\` in ${root}. ${retry}`,
    });
  // A checkout index that does not run falls back to the detached index of the source commit below.
  const reason = build
    ? `has that source at HEAD ${head}, but its own index will not make it ready (${build.sentence})`
    : dirty
      ? 'has uncommitted changes'
      : !contains
        ? `is at HEAD ${head}, which does not contain the delivery`
        : !sameFiles
          ? `has other cited file content at HEAD ${head}`
          : `already has a ready snapshot at HEAD ${head} without the delivered source`;
  const repo = shellQuote(root);
  const fetch = (yield* gitSucceeds(root, ['cat-file', '-e', `${anchored}^{commit}`]))
    ? ''
    : `git -C ${repo} fetch origin ${anchored} && `;
  // A delivered commit present here is indexed by one detached job in its own temporary worktree.
  const background =
    fetch === '' ? yield* warmWorkflowDeliveredCommitGraph(config, root, project, anchored) : undefined;
  if (background?.state === 'started' || background?.state === 'live')
    return yield* WorkflowAutomationError.make({
      code: 'evidence-not-ready',
      message: `${missing} The checkout ${root} ${reason}, so a background job indexes the delivered commit in a temporary detached worktree and then removes that worktree. Its log is ${background.statusPath}. ${
        !job
          ? 'Retry after retryAfterMilliseconds. No job was accepted.'
          : job.closeout
            ? 'The same workflow_task_finish resumes the job after retryAfterMilliseconds.'
            : `After about ${Math.ceil(background.retryAfterMilliseconds / 1000)} seconds, ${resume}.`
      }`,
      retryable: true,
      retryAfterMilliseconds: background.retryAfterMilliseconds,
    });
  const failed =
    background?.state === 'failed'
      ? ` The background index of the delivered commit did not make it ready: ${background.reason} (log: ${background.statusPath}).`
      : background?.state === 'done'
        ? ` The background index of the delivered commit finished, but no ready snapshot has the cited source (log: ${background.statusPath}).`
        : '';
  // The snapshot stays in the graph store after the temporary worktree is removed.
  const command = `${fetch}tmp=$(mktemp -d) && git -C ${repo} worktree add --detach "$tmp" ${anchored} && (cd "$tmp" && ${graphIndexCommand(project)}); git -C ${repo} worktree remove --force "$tmp"`;
  return yield* WorkflowAutomationError.make({
    code: 'job-capability',
    message: `${missing} The checkout ${root} ${reason}, so no index was started there.${failed} This command indexes the delivered commit in a temporary detached worktree and then removes that worktree; the checkout stays as it is: \`${command}\`. ${retry}`,
  });
});
export const gitText = (repo: string, args: readonly string[]) =>
  runCommandEffect('git', ['--no-optional-locks', '-C', repo, ...args], {timeoutMs: 30_000, maxOutputBytes: 4096}).pipe(
    Effect.map(result => EffectString.trim(result.stdout)),
  );
