/** The most successors that one closeout preparation can admit after source drift. */
export const maximumNativeJobDriftSuccessors = 8;

/**
 * True when a submitted closeout preparation replaces its existing job: the job is blocked by source drift and no
 * stop was requested. The same proposal submitted again then admits a successor for the current source.
 */
export const replaceableNativeJobSourceDrift = (
  state: {readonly status: string; readonly code?: string | undefined; readonly stopRequested: boolean},
  work: {readonly action?: unknown; readonly command?: unknown},
) =>
  work.action === 'closeout' &&
  work.command === 'prepare' &&
  state.status === 'blocked-with-progress' &&
  state.code === 'job-source-drift' &&
  !state.stopRequested;

/**
 * The next action after a job source drift. An anchored job reads its commit from the object store, so it needs only
 * that commit; a live job needs its checkout back at the admitted HEAD. A closeout preparation job can instead be
 * replaced: the same proposal submitted again admits a new job for the current source.
 */
export const nativeJobSourceDriftAction = (
  view: {readonly head: string; readonly repo: string; readonly anchored?: true | undefined},
  replaceable = false,
) =>
  view.anchored
    ? `Fetch commit ${view.head} into ${view.repo}, then resume this job.`
    : `Check out ${view.head} in ${view.repo} with no uncommitted changes, then resume this job${
        replaceable
          ? ', or submit the same proposal again without its reference to admit a new preparation job for the current source'
          : ''
      }.`;
