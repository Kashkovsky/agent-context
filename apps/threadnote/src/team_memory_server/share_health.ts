/** The push health of one share. Writes are accepted unless the share is `stuck`; reads are always served. */
export type ShareHealthState = 'degraded' | 'healthy' | 'stuck';

/** Why a share is not healthy. */
export type ShareHealthReason =
  | 'git-unavailable'
  | 'permanent-error'
  | 'rebase-stuck'
  | 'recovering'
  | 'retrying'
  | 'unpushed-age'
  | 'unchecked-files'
  | 'unpushed-count'
  | 'store-sync-age'
  | 'unresolved-files'
  | 'unresolved-remote-files';

/** A permanent failure of a share. Only the operator retry clears it. */
export type SharePermanentFailure = 'git-unavailable' | 'permanent-error' | 'rebase-stuck';

export interface ShareHealthLimits {
  /** The oldest unpushed commit, or a set store sync marker, may be this old before the share is `stuck`. */
  readonly stuckAgeMilliseconds: number;
  /** More unpushed commits than this make the share `stuck`. */
  readonly stuckPendingCommits: number;
}

export const DEFAULT_SHARE_HEALTH_LIMITS: ShareHealthLimits = Object.freeze({
  stuckAgeMilliseconds: 30 * 60 * 1000,
  stuckPendingCommits: 500,
});

export interface ShareHealthInput {
  /** Local commits that the remote does not have yet. */
  readonly pendingCommits: number;
  /** When the oldest unpushed commit was made, in epoch milliseconds. */
  readonly oldestPendingAt: number | undefined;
  /** A push failed with a retryable error and the pipeline retries it. */
  readonly retrying: boolean;
  /** The writer started with commits ahead of the remote and has not pushed them yet. */
  readonly recovering: boolean;
  /** A permanent failure. Only the operator retry clears it. */
  readonly permanentFailure: SharePermanentFailure | undefined;
  /** The store sync marker: since when the store may lag HEAD and the share refuses writes; `undefined` when clear. */
  readonly storeSync?: {readonly since: number} | undefined;
  /** Worktree files that a crash left uncommitted and that the writer could not prove; the operator decides. */
  readonly unresolvedFiles?: boolean;
  /** Git status failed, so the writer could not check for such files. */
  readonly uncheckedFiles?: boolean;
  /** Remote files that the store cannot load, such as content that does not parse or a changed memory identity. */
  readonly unresolvedRemoteFiles?: boolean;
}

export interface ShareHealth {
  readonly state: ShareHealthState;
  readonly reason?: ShareHealthReason;
}

/**
 * The health of a share at `now`. A permanent failure, a store sync marker or an unpushed commit older than the age
 * limit, or more unpushed commits than the count limit make the share `stuck`. The age and count conditions clear by
 * themselves when the backlog pushes or the store follows Git; a permanent failure clears only through the operator
 * retry. Remote files that the store cannot load make the share `degraded`.
 */
export function evaluateShareHealth(
  input: ShareHealthInput,
  now: number,
  limits: ShareHealthLimits = DEFAULT_SHARE_HEALTH_LIMITS,
): ShareHealth {
  if (input.permanentFailure !== undefined) return {reason: input.permanentFailure, state: 'stuck'};
  if (input.storeSync !== undefined && now - input.storeSync.since > limits.stuckAgeMilliseconds)
    return {reason: 'store-sync-age', state: 'stuck'};
  if (input.pendingCommits > limits.stuckPendingCommits) return {reason: 'unpushed-count', state: 'stuck'};
  if (
    input.pendingCommits > 0 &&
    input.oldestPendingAt !== undefined &&
    now - input.oldestPendingAt > limits.stuckAgeMilliseconds
  )
    return {reason: 'unpushed-age', state: 'stuck'};
  if (input.recovering) return {reason: 'recovering', state: 'degraded'};
  if (input.retrying) return {reason: 'retrying', state: 'degraded'};
  if (input.uncheckedFiles === true) return {reason: 'unchecked-files', state: 'degraded'};
  if (input.unresolvedFiles === true) return {reason: 'unresolved-files', state: 'degraded'};
  if (input.unresolvedRemoteFiles === true) return {reason: 'unresolved-remote-files', state: 'degraded'};
  return {state: 'healthy'};
}
