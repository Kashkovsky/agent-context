import {Array as EffectArray, Effect, Option as EffectOption, String as EffectString} from 'effect';
import * as EffectRecord from 'effect/Record';
import {runCommandEffect} from '@threadnote/platform/command';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {
  checkNativeCycleScope,
  nextNativeCycle,
  nativeCycleParentsReady,
  nativeCyclePhaseIntentHash,
  nativeCycleDeliveryPendingMessage,
} from '@threadnote/workflow-automations/cycle';
import type {NativeCycleState} from '@threadnote/workflow-automations/cycle';
import type {NativeCycleSnapshot} from '@threadnote/workflow-automations/cycle-review';
import {
  nativeCycleSnapshotIsCurrentIteration,
  type NativeCycleRuntime,
} from '@threadnote/workflow-automations/cycle-runtime';
import {nativeNext, nativeRefusal} from '@threadnote/workflow-automations/gates';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {
  captureNativeCycleSource,
  pinNativeCycleCommit,
  pinNativeCycleTree,
  readNativeCycleTreeEntries,
  nativeCycleChangeDigest,
  resolveNativeCycleBase,
  type NativeCycleBase,
} from './cycle_git.js';

type Phase = NativeCycleState['plan']['phases'][number];
type Baseline = NativeCycleRuntime['baselines'][string];
type Captured = Effect.Success<ReturnType<typeof captureNativeCycleSource>>;

const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const git = (repo: string, args: readonly string[]) =>
  runCommandEffect('git', ['--no-optional-locks', '-C', repo, ...args], {
    timeoutMs: 30_000,
    maxOutputBytes: 1_000_000,
  }).pipe(Effect.map(result => EffectString.trim(result.stdout)));

/**
 * Partition every changed path against the declared base. Unowned paths that match preserved work or the upstream
 * base are incoming; any other unowned change refuses, or becomes out-of-plan when `outOfPlan` collects it.
 * When out-of-plan is advisory, a preserved addition that is gone again and absent upstream is upstream incoming, so a
 * transient file present when the baseline was pinned does not stay out-of-plan. Exact scope still refuses its removal.
 */
export const readNativeCycleIncoming = Effect.fn('workflowAutomation.cycle.incoming')(function* (
  repo: string,
  phase: Phase,
  captured: Captured,
  baseline: Baseline,
  declared: NativeCycleBase,
  outOfPlan?: string[],
) {
  const {commit: base, comparisonRef, divergedUpstream} = declared;
  const common = yield* git(repo, ['merge-base', base, captured.head]);
  const scope = yield* captureNativeCycleSource(repo, common);
  if (scope.head !== captured.head || scope.tree !== captured.tree)
    return yield* fail('source-drift', 'Source changed during declared-base scope verification.');
  const files = [...new Set([...EffectRecord.keys(captured.files), ...EffectRecord.keys(scope.files)])].sort();
  const paths = EffectArray.filter(files, file => !checkNativeCycleScope(phase, [file]));
  const preservedPaths = new Set(baseline.preservedFiles);
  const preservedList = EffectArray.filter(paths, file => preservedPaths.has(file));
  const preservedEntries = yield* readNativeCycleTreeEntries(repo, baseline.tree, preservedList);
  // Only advisory scope uses the pinned HEAD entries; exact scope keeps every preserved path.
  const pinnedHeadEntries = yield* readNativeCycleTreeEntries(repo, baseline.head, outOfPlan ? preservedList : []);
  const upstreamEntries = yield* readNativeCycleTreeEntries(repo, common, paths);
  const absent = (entry: {readonly mode: string} | undefined) => entry?.mode === '000000';
  const incoming = [];
  for (const file of paths) {
    const actual = captured.entries[file] ?? scope.entries[file];
    // A reverted tracked edit stays visible; only a removed addition returns to the upstream base.
    const transient =
      preservedPaths.has(file) && absent(actual) && absent(pinnedHeadEntries[file]) && absent(upstreamEntries[file]);
    const preserved = preservedPaths.has(file) && !transient;
    const expected = (preserved ? preservedEntries : upstreamEntries)[file];
    if (!actual || expected.blob !== actual.blob || expected.mode !== actual.mode) {
      if (outOfPlan) {
        outOfPlan.push(file);
        continue;
      }
      return yield* fail(
        'phase-scope',
        'Unowned source differs from its original preserved work or declared upstream base: ' + file,
      );
    }
    incoming.push({
      path: file,
      ...expected,
      source: preserved ? ('preserved' as const) : ('upstream' as const),
      tree: preserved ? baseline.tree : scope.baseTree,
      commit: preserved ? baseline.head : common,
    });
  }
  return {
    files,
    incoming,
    scopeBase: scope.baseTree,
    declaredBaseHead: base,
    ...(comparisonRef ? {comparisonRef} : {}),
    ...(divergedUpstream ? {divergedUpstream} : {}),
    scopeFiles: EffectRecord.keys(scope.files).sort(),
  };
});

/**
 * The phase position keeps identities unique when a tree returns to an earlier state; a crash before the write
 * recomputes the same identity and a retry after it replays.
 */
const nativeCycleTreeSnapshotId = (identity: {
  readonly phaseId: string;
  readonly position: number;
  readonly phaseHash: string;
  readonly intentHash: string;
  readonly scopeBase: string;
  readonly tree: string;
}) => `tree-${EffectString.slice(0, 48)(sha256HexSync(stableJson(identity)))}`;

/**
 * Record the current tree, clean or dirty, for the selected phase. The same tree and HEAD under the same intent and
 * declared base replays. A commit of the same tree records a new snapshot of the new HEAD, which the review of that tree
 * still covers. A new snapshot supersedes an unreviewed latest snapshot whatever its contract, and keeps the last reviewed
 * snapshot of the same intent as its review basis.
 */
export const recordNativeCycleTreeSnapshot = Effect.fn('workflowAutomation.cycle.treeSnapshot')(function* <
  E1,
  R1,
  E2,
  R2,
>(input: {
  readonly repo: string;
  readonly bindingId: string;
  readonly runId: string;
  readonly revision: string;
  readonly runtime: NativeCycleRuntime;
  readonly phase: Phase;
  readonly reason: string | undefined;
  readonly pinBaseline: (phaseId: string) => Effect.Effect<Baseline, E1, R1>;
  readonly save: (runtime: NativeCycleRuntime) => Effect.Effect<string, E2, R2>;
}) {
  const {repo, bindingId, runtime, phase} = input;
  const state = runtime.state;
  const next = nextNativeCycle(state);
  const view = nativeNext.view({runId: input.runId, callerCwd: repo});
  if (next.action === 'deliver' && next.phaseId !== phase.id)
    return yield* nativeRefusal(
      'delivery-pending',
      nativeCycleDeliveryPendingMessage(next.phaseId, `the phase ${phase.id} snapshot`),
      {next: view},
    );
  if (!nativeCycleParentsReady(state, phase.id))
    return yield* nativeRefusal('dependency-stale', 'Reconcile the affected parent acceptance first.', {next: view});
  if (state.phases[phase.id].status === 'merged')
    return yield* nativeRefusal('phase-complete', 'Merged phase history is immutable.', {next: view});
  const branch = yield* git(repo, ['branch', '--show-current']);
  if (branch !== phase.branch)
    return yield* nativeRefusal('branch-drift', 'Record source from the declared phase branch ' + phase.branch + '.', {
      next: view,
    });
  const pinned = runtime.baselines[phase.id];
  const declared = yield* resolveNativeCycleBase(repo, phase.baseBranch);
  // A phase without a baseline begins at HEAD when clean, otherwise at its merge-base with the declared base.
  let baseline = pinned;
  if (!baseline && EffectRecord.isEmptyRecord((yield* captureNativeCycleSource(repo, 'HEAD')).files))
    baseline = yield* input.pinBaseline(phase.id);
  if (!baseline) {
    const head = yield* git(repo, ['merge-base', declared.commit, 'HEAD']);
    const tree = yield* git(repo, ['rev-parse', head + '^{tree}']);
    baseline = {
      repo,
      head,
      tree,
      preservedFiles: [],
      pinnedRef: yield* pinNativeCycleTree(repo, bindingId, phase.id, tree, 'baseline'),
    };
  }
  const captured = yield* captureNativeCycleSource(repo, baseline.tree);
  const outOfPlan: string[] = [];
  const scope = yield* readNativeCycleIncoming(repo, phase, captured, baseline, declared, outOfPlan);
  const intentHash = nativeCyclePhaseIntentHash(state.plan, phase.id);
  const phaseSnapshots = EffectArray.filter(runtime.snapshots, entry => entry.snapshot.phaseId === phase.id);
  // A snapshot retired by an invalidation never answers for the next iteration, even for the same tree.
  const latest = EffectOption.getOrUndefined(EffectArray.last(phaseSnapshots));
  const current =
    latest && nativeCycleSnapshotIsCurrentIteration(runtime, phase.id, latest.snapshot.snapshotId) ? latest : undefined;
  const reviewed = new Set(EffectArray.map(runtime.reviews, entry => entry.snapshotId));
  if (
    current?.snapshot.version === 4 &&
    current.snapshot.tree === captured.tree &&
    current.snapshot.head === captured.head &&
    current.snapshot.scopeBase === scope.scopeBase &&
    current.snapshot.declaredBaseHead === scope.declaredBaseHead &&
    current.snapshot.phaseHash === state.phases[phase.id].phaseHash
  )
    return {status: 'ok', revision: input.revision, replayed: true, snapshot: current};
  const superseded = current && !reviewed.has(current.snapshot.snapshotId) ? current.snapshot : undefined;
  const changeDigest = yield* nativeCycleChangeDigest(repo, scope.scopeBase, captured.tree);
  const latestReviewed = EffectOption.getOrUndefined(
    EffectArray.findLast(
      phaseSnapshots,
      entry =>
        reviewed.has(entry.snapshot.snapshotId) &&
        (entry.snapshot.intentHash ?? entry.snapshot.phaseHash) === intentHash,
    ),
  )?.snapshot;
  // After the base moved, any byte change to the phase (a conflicted or extended rebase) restarts with a full review.
  const basis =
    latestReviewed &&
    (latestReviewed.scopeBase === scope.scopeBase ||
      (changeDigest !== undefined && latestReviewed.changeDigest === changeDigest))
      ? latestReviewed
      : undefined;
  const snapshotId = nativeCycleTreeSnapshotId({
    phaseId: phase.id,
    position: phaseSnapshots.length,
    phaseHash: state.phases[phase.id].phaseHash,
    intentHash,
    scopeBase: scope.scopeBase,
    tree: captured.tree,
  });
  const headTree = yield* git(repo, ['rev-parse', 'HEAD^{tree}']);
  const snapshot: NativeCycleSnapshot = {
    format: 'threadnote-native-cycle-snapshot',
    version: 4,
    snapshotId,
    phaseId: phase.id,
    phaseHash: state.phases[phase.id].phaseHash,
    intentHash,
    repo,
    head: captured.head,
    baseTree: captured.baseTree,
    tree: captured.tree,
    dirty: headTree !== captured.tree,
    files: scope.files,
    outOfPlan,
    scopeBase: scope.scopeBase,
    declaredBaseHead: scope.declaredBaseHead,
    scopeFiles: scope.scopeFiles,
    comparisonEvidence: {
      version: 1,
      baseBranch: phase.baseBranch,
      ...(scope.comparisonRef ? {comparisonRef: scope.comparisonRef} : {}),
      ...(scope.divergedUpstream ? {divergedUpstream: scope.divergedUpstream} : {}),
      baseTree: yield* git(repo, ['rev-parse', scope.declaredBaseHead + '^{tree}']),
      sourceRef: yield* pinNativeCycleCommit(repo, bindingId, snapshotId, captured.head, 'snapshot-head'),
      baseRef: yield* pinNativeCycleCommit(repo, bindingId, snapshotId, scope.declaredBaseHead, 'snapshot-base'),
    },
    ...(superseded
      ? {
          supersedes: superseded.snapshotId,
          unreviewedSupersession: {
            reason: EffectString.trim(input.reason ?? '') || 'A newer source tree replaced this unreviewed snapshot.',
          },
        }
      : {}),
    ...(changeDigest === undefined ? {} : {changeDigest}),
    ...(basis ? {reviewBasis: {snapshotId: basis.snapshotId, tree: basis.tree}} : {}),
    // A full review that replaces a reviewed basis (for example after a base merge) still carries its open findings.
    ...(!basis && latestReviewed
      ? {findingBasis: {snapshotId: latestReviewed.snapshotId, tree: latestReviewed.tree}}
      : {}),
    acceptedHead: captured.head,
    pinnedRef: yield* pinNativeCycleTree(repo, bindingId, snapshotId, captured.tree),
  };
  const entry = {snapshot, incoming: scope.incoming};
  const revision = yield* input.save({
    ...runtime,
    baselines: pinned ? runtime.baselines : {...runtime.baselines, [phase.id]: baseline},
    snapshots: [...runtime.snapshots, entry],
  });
  return {status: 'ok', revision, replayed: false, snapshot: entry};
});
