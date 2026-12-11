import {Context, Effect, Array as EffectArray, Option, Schema, String as EffectString} from 'effect';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {NativeCycleDeliverySchema, type NativeCyclePlan} from '@threadnote/workflow-automations/cycle';
import {
  nativeCycleCoverage,
  nativeCycleCoverageAccepts,
  nativeCycleLatestSnapshot,
  type NativeCycleRuntime,
} from '@threadnote/workflow-automations/cycle-runtime';
import type {NativeCycleSnapshot} from '@threadnote/workflow-automations/cycle-review';
import {
  bindNativeCycleDeliveryBase,
  fetchMissingNativeMergeCommits,
  readNativeCycleGitProof,
  verifyNativeCyclePrDelivery,
  verifyNativePrRepository,
} from './cycle_delivery.js';

const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const gitObjectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/** Set only by the task delivery route, so it alone can record the first receipt of an already merged PR. */
export const CurrentNativeFirstMergedDelivery = Context.Reference<boolean>('threadnote/NativeFirstMergedDelivery', {
  defaultValue: () => false,
});

/**
 * Select the reviewed and validated source that a merged PR head carries. The current validation answers when the
 * head has its tree. Otherwise a retained validation of the same phase contract answers, with an accepted snapshot of
 * that tree: a merged head cannot change, so a phase reopened after the merge still delivers what was merged.
 */
export const selectNativeFirstMergedSource = Effect.fn('workflowAutomation.cycle.selectFirstMergedSource')(function* (
  repo: string,
  runtime: NativeCycleRuntime,
  phaseId: string,
  prUrl: string,
  headSha: string,
) {
  const proof = runtime.state.phases[phaseId];
  if (!proof?.validation || !proof.head || !proof.tree || proof.delivery || proof.status !== 'validated')
    return yield* fail('not-ready', 'A merged PR delivery needs the current validation of the phase.');
  if (!gitObjectId.test(headSha)) return yield* fail('invalid-pr-receipt', 'The merged PR head is not a commit ID.');
  const {remote} = yield* verifyNativePrRepository(repo, prUrl);
  yield* fetchMissingNativeMergeCommits(repo, remote, [headSha]);
  const read = yield* readNativeCycleGitProof(repo, ['rev-parse', '--verify', '--end-of-options', `${headSha}^{tree}`]);
  const headTree = EffectString.trim(read.stdout);
  if (read.exitCode !== 0 || EffectString.trim(read.stderr) || !gitObjectId.test(headTree))
    return yield* fail(
      'merged-head-unavailable',
      `Git could not read the merged PR head ${headSha}. Fetch it from remote ${remote}, then retry.`,
    );
  const accepts = (snapshot: NativeCycleSnapshot) => nativeCycleCoverageAccepts(nativeCycleCoverage(runtime, snapshot));
  if (headTree === proof.tree) {
    const latest = nativeCycleLatestSnapshot(runtime, phaseId, proof.phaseHash);
    if (!latest || latest.snapshot.tree !== proof.tree || !accepts(latest.snapshot))
      return yield* fail('review-pending', 'Retain the current reviewed validation snapshot before delivery.');
    return {head: headSha, tree: proof.tree, validation: proof.validation, snapshot: latest.snapshot};
  }
  const retained = Option.getOrUndefined(
    EffectArray.findLast(proof.history ?? [], entry => entry.phaseHash === proof.phaseHash && entry.tree === headTree),
  );
  const snapshots = EffectArray.filter(
    runtime.snapshots,
    ({snapshot}) =>
      snapshot.phaseId === phaseId &&
      snapshot.phaseHash === retained?.phaseHash &&
      snapshot.tree === headTree &&
      accepts(snapshot),
  );
  const snapshot = Option.getOrUndefined(
    Option.orElse(
      EffectArray.findLast(snapshots, entry => entry.snapshot.head === headSha),
      () => EffectArray.last(snapshots),
    ),
  )?.snapshot;
  if (!retained || !snapshot)
    return yield* fail(
      'merged-source-unreviewed',
      `The merged PR head ${headSha} does not carry the validated tree of phase ${phaseId}, and this run keeps no reviewed and validated snapshot of its tree. A merged PR head cannot change: review and validate the source that was merged, or deliver a PR whose head carries the current validated tree.`,
    );
  return {head: headSha, tree: headTree, validation: retained.validation, snapshot};
});

/**
 * Verify the first receipt of a PR that the provider reports as merged. Live source and branch checks do not apply,
 * because the merge froze the PR head: the provider head must be exactly the receipt head, which carries a reviewed
 * and validated tree, and the merge commit must preserve that change on its base.
 */
export const verifyNativeFirstMergedDelivery = Effect.fn('workflowAutomation.cycle.verifyFirstMergedDelivery')(
  function* (repo: string, runtime: NativeCycleRuntime, phase: NativeCyclePlan['phases'][number], input: unknown) {
    const delivery = yield* Schema.decodeUnknownEffect(NativeCycleDeliverySchema)(input, {
      onExcessProperty: 'error',
    }).pipe(Effect.mapError(() => fail('invalid-pr-receipt', 'Invalid merged PR delivery receipt.')));
    const pr = delivery.pr;
    if (
      delivery.delivery !== 'pr' ||
      delivery.phaseId !== phase.id ||
      !pr ||
      pr.state !== 'merged' ||
      pr.baseRefBinding ||
      pr.headSha !== delivery.headSha ||
      delivery.watch ||
      delivery.mergedSource
    )
      return yield* fail('invalid-pr-receipt', 'A first merged PR receipt names only the exact merged PR head.');
    const source = yield* selectNativeFirstMergedSource(repo, runtime, phase.id, pr.url, delivery.headSha);
    if (delivery.validatedTree !== source.tree)
      return yield* fail('pr-source-mismatch', 'The receipt tree must be the reviewed tree of the merged PR head.');
    const observed = yield* verifyNativeCyclePrDelivery(repo, delivery, {
      allowMerged: true,
      requireEvidence: true,
      expectedMerge: {headSha: delivery.headSha, tree: source.tree},
    });
    // Ancestry is not proof here: the provider must report exactly the reviewed head.
    if (observed.identity.state !== 'merged' || observed.identity.headSha !== delivery.headSha || observed.retargeted)
      return yield* fail(
        'pr-source-mismatch',
        'The provider must report this PR merged at exactly the receipt head, into the same repository and base.',
      );
    const mergeCommit = observed.mergeCommit;
    if (!mergeCommit || !gitObjectId.test(mergeCommit))
      return yield* fail('pr-source-mismatch', 'GitHub did not return the exact merge commit.');
    const bound = yield* bindNativeCycleDeliveryBase(repo, phase.baseBranch, delivery);
    return {
      delivery: {...bound, mergedSource: {headSha: delivery.headSha, mergeCommit}},
      head: source.head,
      tree: source.tree,
      validation: source.validation,
    };
  },
);
