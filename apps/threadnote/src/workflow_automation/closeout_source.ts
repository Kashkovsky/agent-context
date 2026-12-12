import {Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import {runCommandEffect} from '@threadnote/platform/command';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import type {NativeCycleState} from '@threadnote/workflow-automations/cycle';
import {requireCanonicalNativeCloseoutMerges} from './cycle_delivery.js';
import {captureNativeCycleSource} from './cycle_git.js';

type CloseoutSource = {readonly repo: string; readonly head: string; readonly tree: string};

/**
 * The verified head of the merged last phase of a PR cycle and the merge commit that delivered it, such as a squash
 * merge, when recorded; undefined when closeout follows the live checkout.
 */
export const nativeCloseoutDelivery = (cycle: NativeCycleState) => {
  if (cycle.plan.delivery !== 'pr') return undefined;
  const receipt = cycle.phases[cycle.plan.phases.at(-1)?.id ?? '']?.delivery;
  return receipt?.pr?.state === 'merged'
    ? {head: receipt.mergedSource?.headSha ?? receipt.headSha, mergeCommit: receipt.mergedSource?.mergeCommit}
    : undefined;
};

/** The verified head of the merged last phase of a PR cycle, or undefined when closeout follows the live checkout. */
export const nativeCloseoutDeliveredHead = (cycle: NativeCycleState): string | undefined =>
  nativeCloseoutDelivery(cycle)?.head;

/** True when the merged-source check of this cycle accepts the source. */
export const nativeCloseoutAcceptsSource = (cycle: NativeCycleState) => (source: CloseoutSource) =>
  requireCanonicalNativeCloseoutMerges(cycle, source).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const resolveCommitTree = (repo: string, commit: string) =>
  runCommandEffect(
    'git',
    [
      '--no-optional-locks',
      '-C',
      repo,
      'rev-parse',
      '--revs-only',
      '--end-of-options',
      `${commit}^{commit}`,
      `${commit}^{tree}`,
    ],
    {timeoutMs: 30_000, maxOutputBytes: 4096, allowFailure: true},
  ).pipe(
    Effect.map(result => {
      const [head, tree] = EffectString.split(/\r?\n/u)(EffectString.trim(result.stdout));
      return result.exitCode === 0 && head === commit && tree ? tree : undefined;
    }),
  );

/** A committed closeout source read from the object store, without the live checkout HEAD or worktree. */
export const captureNativeCloseoutCommit = Effect.fn('workflowAutomation.closeout.captureCommit')(function* (
  repo: string,
  commit: string,
) {
  const root = yield* (yield* FileSystem.FileSystem).realPath(repo);
  const tree = yield* resolveCommitTree(root, commit);
  if (!tree)
    return yield* WorkflowAutomationError.make({
      code: 'closeout-source-drift',
      message: `Closeout source commit ${commit} is not in this repository. Fetch it from the PR remote, then retry.`,
    });
  return {repo: root, head: commit, tree};
});

/** The clean live HEAD as a closeout source when the merged-source check accepts it, otherwise undefined. */
export const acceptedNativeCloseoutLiveSource = <R>(
  repo: string,
  accepts: (source: CloseoutSource) => Effect.Effect<boolean, never, R>,
) =>
  Effect.gen(function* () {
    const live = yield* Effect.result(captureNativeCycleSource(repo, 'HEAD'));
    return live._tag === 'Success' && live.success.tree === live.success.baseTree && (yield* accepts(live.success))
      ? {repo: live.success.repo, head: live.success.head, tree: live.success.tree, clean: true}
      : undefined;
  });

/**
 * Selects the closeout source. After a merged PR the source is anchored to a commit: the commit an admitted closeout
 * job already anchored on; else the delivered commit when the merged-source check accepts it; else the accepted clean
 * live HEAD; otherwise the delivered commit. The delivered commit comes before the live HEAD, so a checkout that moves
 * on does not move the closeout source. Other deliveries use the live checkout as it is.
 */
export const captureNativeCloseoutSource = <R>(
  repo: string,
  delivered: string | undefined,
  accepts: (source: CloseoutSource) => Effect.Effect<boolean, never, R>,
  admitted?: string,
) =>
  Effect.gen(function* () {
    if (!delivered) {
      const live = yield* captureNativeCycleSource(repo, 'HEAD');
      return {repo: live.repo, head: live.head, tree: live.tree, clean: live.tree === live.baseTree};
    }
    if (admitted) return {...(yield* captureNativeCloseoutCommit(repo, admitted)), clean: true};
    const commit = yield* Effect.result(captureNativeCloseoutCommit(repo, delivered));
    if (commit._tag === 'Success' && (yield* accepts(commit.success))) return {...commit.success, clean: true};
    const live = yield* acceptedNativeCloseoutLiveSource(repo, accepts);
    if (live) return live;
    if (commit._tag === 'Failure') return yield* commit.failure;
    return {...commit.success, clean: true};
  });

/** Observes an admitted closeout source again: its anchored commit after a merged PR, otherwise the live checkout. */
export const observeNativeCloseoutSource = (cycle: NativeCycleState, source: Pick<CloseoutSource, 'repo' | 'head'>) =>
  nativeCloseoutDeliveredHead(cycle)
    ? captureNativeCloseoutCommit(source.repo, source.head)
    : captureNativeCycleSource(source.repo, 'HEAD');
