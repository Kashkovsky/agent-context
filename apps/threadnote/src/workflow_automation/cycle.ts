import {hasMergedWatchProofMarker} from './task_watched_merge_proof.js';
import {pipe as EffectArrayPipe} from 'effect';
import {isJsonObject} from '@threadnote/platform/json';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Effect, FileSystem, Path, Predicate, Schema} from 'effect';
import {runCommandEffect} from '@threadnote/platform/command';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {
  decodeNativeCyclePlan,
  decodeNativeCycleState,
  initializeNativeCycle,
  nextNativeCycle,
  nativeCycleParentsReady,
  nativeCycleEffectiveParents,
  checkNativeCycleScope,
  validateNativeCyclePhase,
  recordNativeCycleDelivery,
  invalidateNativeCycle,
  reconcileNativeCyclePlan,
  type NativeCycleDelivery,
  NativeCycleDeliverySchema,
  type NativeCyclePlan,
  nativeCycleDeliveryPendingMessage,
} from '@threadnote/workflow-automations/cycle';
import {
  NativeCyclePacketOptionsSchema,
  nativeCyclePacket,
  validateNativeCycleFeaturePublication,
} from '@threadnote/workflow-automations/cycle-packet';
import {
  checkNativeCycleReviewInput,
  validateNativeCycleReview,
  NativeCycleRebaseInputSchema,
  nativeCycleRebaseReceiptDigest,
  NativeCycleBaseRequalificationInputSchema,
  NativeCycleOrdinaryMergeInputSchema,
  NativeCycleSameLabelRebasedBaseInputSchema,
  nativeCycleSameLabelRebasedBaseReceiptDigest,
  nativeCycleQualificationEvidenceDigest,
  nativeCycleMergeReceiptDigest,
  nativeCycleBaseRequalificationReceiptDigest,
  nativeCycleUnreviewedRecoveryDigest,
  type NativeCycleSnapshot,
  type NativeCycleSameLabelRebasedBaseInput,
} from '@threadnote/workflow-automations/cycle-review';
import {
  decodeNativeCycleRuntime,
  nativeCyclePhaseReviewUsage,
  nativeCycleReviewContext,
  nativeCycleHasBasePlanTransition,
  nativeCycleSnapshotIsCurrentIteration,
  nativeCycleLatestSnapshot,
  type NativeCycleRuntime,
  nativeCycleRuntimeLimits,
  nativeCycleCoverage,
  nativeCycleCoverageWaiver,
  nativeCycleCoverageAccepts,
  nativeCyclePhaseOwnedPaths,
} from '@threadnote/workflow-automations/cycle-runtime';
import {nativeCycleTextPage} from '@threadnote/workflow-automations/cycle-output';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {inspectWorkflowJournal, withWorkflowLock} from '../workflow_memory/journal.js';
import {
  readNativeWorkflowState,
  writeNativeWorkflowState,
  withNativeWorkflowLock,
  prepareNativeWorkflowStateWrite,
} from './store.js';
import {
  captureNativeCycleSource,
  pinNativeCycleTree,
  pinNativeCycleCommit,
  nativeCycleIsAncestor,
  verifyNativeCycleRebase,
  verifyNativeCycleBaseRequalification,
  makeWorkflowGitAdapter,
  nativeCycleRelativePath,
  resolveNativeCycleBase,
} from './cycle_git.js';
import {nativeWorkflowError} from './memory.js';
import {
  prepareNativeCycleOrdinaryMerge,
  prepareNativeCycleSameLabelRebasedBase,
  withNativeCycleSameLabelQualificationBudget,
  persistNativeCycleOrdinaryMerge,
  hasNativeCycleMergePlanBinding,
} from './cycle_merge.js';
import {
  bindNativeCycleDeliveryBase,
  CurrentNativeCloseoutMerge,
  CurrentNativeMaintenanceProof,
  CurrentNativeTerminalDeliveryWatch,
  nativeCommitDescends,
  nativeMaintenanceProofError,
  requireNativeCloseoutSource,
  verifyNativeCloseoutMerge,
  verifyNativeCyclePrDeliveryIdentity,
  verifyNativeHistoricalDeliveryBase,
} from './cycle_delivery.js';
import {verifyNativeCycleSnapshotEvidence, verifyNativeCycleUnreviewedRebase} from './cycle_recovery.js';
import {nativeLegacyPathOnlyPhases, type NativeAuthoringCall} from './authoring_artifacts.js';
import {decodeNativeAuthoringDocument, type NativeAuthoringDocument} from '@threadnote/workflow-automations/authoring';
import {readNativeCycleIncoming, recordNativeCycleTreeSnapshot} from './cycle_tree_snapshot.js';
import {currentNativeCycleSnapshot as currentSnapshot} from './cycle_current_source.js';
import {recordNativeCycleWaiver} from './cycle_waiver.js';
import {decideGate, nativeWorkflowPolicyOf, nativeRefusal, nativeNext} from '@threadnote/workflow-automations/gates';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
export const nativeCycleRequestSchema = Schema.Struct({
  protocolVersion: Schema.Literals([1, 2, 3]),
  executorVersion: Schema.Literal(1),
  action: Schema.Literal('cycle'),
  command: Schema.Literals([
    'init',
    'begin-phase',
    'inspect',
    'next',
    'reconcile',
    'snapshot',
    'check',
    'detail',
    'validate-review',
    'packet',
    'ready',
    'invalidate',
    'record-delivery',
    'publication-ready',
    'learning-packet',
    'closeout-packet',
    'extend-reviews',
    'resume-phase',
    'schema',
    'validate-plan',
    'check-phase',
    'waive',
  ]),
  runId: id,
  generation: text,
  expectedRevision: Schema.optionalKey(digest),
  phaseId: Schema.optionalKey(id),
  snapshotId: Schema.optionalKey(id),
  previous: Schema.optionalKey(id),
  supersedeUnreviewed: Schema.optionalKey(Schema.Boolean),
  treeBound: Schema.optionalKey(Schema.Boolean),
  recoverUnreviewedRebase: Schema.optionalKey(Schema.Boolean),
  acceptedHead: Schema.optionalKey(text),
  rebase: Schema.optionalKey(NativeCycleRebaseInputSchema),
  baseRequalification: Schema.optionalKey(NativeCycleBaseRequalificationInputSchema),
  sameLabelRebasedBaseIntegrationV1: Schema.optionalKey(NativeCycleSameLabelRebasedBaseInputSchema),
  ordinaryMergeQualificationV1: Schema.optionalKey(NativeCycleOrdinaryMergeInputSchema),
  base: Schema.optionalKey(text),
  plan: Schema.optionalKey(Schema.Unknown),
  reason: Schema.optionalKey(text),
  userAuthority: Schema.optionalKey(text),
  reviewExpansionReason: Schema.optionalKey(text),
  reviewExpansionDigest: Schema.optionalKey(digest),
  reviewLimit: Schema.optionalKey(Schema.Finite.check(Schema.isInt(), Schema.isBetween({minimum: 5, maximum: 256}))),
  report: Schema.optionalKey(Schema.Unknown),
  attemptId: Schema.optionalKey(id),
  validation: Schema.optionalKey(Schema.Unknown),
  reviewSkipped: Schema.optionalKey(text),
  gate: Schema.optionalKey(text),
  delivery: Schema.optionalKey(Schema.Unknown),
  publication: Schema.optionalKey(Schema.Unknown),
  packet: Schema.optionalKey(Schema.Unknown),
  detailKind: Schema.optionalKey(
    Schema.Literals(['patch', 'manifest', 'review', 'attempt', 'phase', 'overview', 'plan']),
  ),
  offsetBytes: Schema.optionalKey(Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  sourceDigest: Schema.optionalKey(digest),
  maxBytes: Schema.optionalKey(Schema.Finite.check(Schema.isInt(), Schema.isBetween({minimum: 1024, maximum: 66_048}))),
});
const nativeCycleReadOnlyCommands = new Set([
  'inspect',
  'next',
  'check',
  'check-phase',
  'detail',
  'packet',
  'publication-ready',
  'learning-packet',
  'closeout-packet',
  'schema',
  'validate-plan',
]);
export const nativeCycleRequiresRevision = (command: string) => !nativeCycleReadOnlyCommands.has(command);
export const nativeCycleDetailMinimumBytes = 8192;

/** Bounded semantic help, not a replacement for decoding or runtime admission. */
export const nativeCycleSemanticPrerequisites = (command: string) => ({
  ...(nativeCycleRequiresRevision(command)
    ? {expectedRevision: 'Use the exact revision returned by cycle inspect, including before cycle init.'}
    : {}),
  ...(command === 'snapshot'
    ? {
        phaseId: 'A phase from this plan.',
        snapshotId: 'A fresh immutable identifier.',
        rebase:
          'Only before this phase has any snapshot: exact preRebaseHead must be its original baseline HEAD; ontoHead and rebasedHead must match the reviewed declared base ancestry. Requires acceptedHead, reason and explicit userAuthority. Existing baseline, scope checks and review budget remain unchanged.',
        sameLabelRebasedBaseIntegrationV1:
          'Use protocolVersion3 only, with previous, acceptedHead, reason and explicit userAuthority for same-label upstream rebase integration in this existing run. Retrieve expectedPriorEntryDigest/expectedPriorReviewDigest from detailKind=manifest sameLabelRebasedBaseCAS metadata on a reviewed predecessor (protocol1; page using nextOffsetBytes/sourceDigest); then supply exact current base/head/plan, sameBaseBranch and every current-base path owner. Requires clean committed source and ancestry from both predecessor HEAD and rewritten base; manifest3 forces a full independent current-base review and exposes complete prior-snapshot reconciliation. Original history, baseline and review budget remain binding; old readers reject manifest3.',
        recoverUnreviewedRebase:
          'With explicit supersedeUnreviewed, preserve the latest unreviewed predecessor after a clean authorized rebase. Supply exact previous and acceptedHead, reason and userAuthority; unchanged trees are eligible, full new review and validation remain required.',
        supersedeUnreviewed:
          'Only for a changed source tree whose latest predecessor is still unreviewed: provide its exact previous snapshotId and a concrete reason. The predecessor and all attempts remain retained; the new snapshot requires a complete full review. Reviewed predecessors cannot use this recovery path.',
        ordinaryMergeQualificationV1:
          'Use protocolVersion2 only for an ordinary-merge snapshot, with previous, exact acceptedHead, reason, userAuthority, exact current planDocumentHash and complete explicit phaseOwnedPaths. Requires clean committed source, an ancestry-preserving advanced base and full current-base phase review. Produces manifest version2; legacy readers must reject it. Historical base identity comes from the retained predecessor, including a same-label moved base.',
        baseRequalification:
          'After a reconciled base-branch change: previous names a reviewed snapshot; fromBaseBranch matches an earlier retained plan; verify its captured exact base object and retention evidence even if the label moved or disappeared (unavailable legacy objects are refused); preRebaseHead is the predecessor HEAD, ontoHead the current declared base and rebasedHead the exact acceptedHead. Requires reason and explicit userAuthority. Preserves history/budget and requires a fresh full review carrying prior findings.',
      }
    : {}),
  ...(command === 'record-delivery'
    ? {
        delivery:
          'Supply truthful physical PR metadata. A mismatched comparison ref needs a standard same-repository remote-tracking mapping; baseRefBinding is generated by the runtime. Exact stored merged receipts replay offline.',
      }
    : {}),
  ...(command === 'validate-review'
    ? {
        snapshotId: 'An existing current immutable snapshot.',
        attemptId:
          'An immutable review attempt identifier; retain rejected attempts and use a new ID for a changed report.',
        report: 'A complete cycle-review payload; retrieve its semantic prerequisites with topic cycle-review.',
      }
    : {}),
  ...(command === 'reconcile'
    ? {userAuthority: 'Required when admitting an approved revision of the same linked specification.'}
    : {}),
  ...(command === 'detail' || command === 'schema' ? {minimumMaxBytes: nativeCycleDetailMinimumBytes} : {}),
});
const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const from = <A>(f: () => A) => Effect.try({try: f, catch: nativeWorkflowError});
const required = <A>(value: A | undefined, name: string): A => {
  if (value === undefined) throw fail('invalid-request', 'Provide ' + name + '.');
  return value;
};
const git = (repo: string, args: readonly string[], maximum = 1_000_000) =>
  runCommandEffect('git', ['--no-optional-locks', '-C', repo, ...args], {
    timeoutMs: 30_000,
    maxOutputBytes: maximum,
  }).pipe(Effect.map(result => result.stdout));

/** Native cycle state is an owned extension of the run's CAS journal, never a caller-selected file. */
const runNativeCycleRequest = <R>(
  config: RuntimeConfig,
  input: unknown,
  call: NativeAuthoringCall<R>,
  authoring: NativeAuthoringCall<R>,
  resolveSameLabel?: NativeCycleServerSameLabelResolver,
) =>
  Effect.gen(function* () {
    let request = yield* Schema.decodeUnknownEffect(nativeCycleRequestSchema, {onExcessProperty: 'error'})(input).pipe(
      Effect.mapError(() => fail('invalid-request', 'Provide a closed native cycle request.')),
    );
    if (request.command !== 'packet' && request.maxBytes !== undefined && request.maxBytes > 65_536)
      return yield* fail('invalid-request', 'Only packet responses may reserve an additional 512 envelope bytes.');
    if (
      (request.protocolVersion === 3) !== !!request.sameLabelRebasedBaseIntegrationV1 ||
      (request.sameLabelRebasedBaseIntegrationV1 &&
        (request.command !== 'snapshot' ||
          request.rebase ||
          request.baseRequalification ||
          request.ordinaryMergeQualificationV1 ||
          request.supersedeUnreviewed))
    )
      return yield* fail('invalid-request', 'Protocol3 requires only a sameLabelRebasedBaseIntegrationV1 snapshot.');
    if (
      (request.protocolVersion === 2) !== !!request.ordinaryMergeQualificationV1 ||
      (request.ordinaryMergeQualificationV1 &&
        (request.command !== 'snapshot' || request.baseRequalification || request.rebase))
    )
      return yield* fail(
        'invalid-request',
        'Protocol2 is reserved for a snapshot with only ordinaryMergeQualificationV1.',
      );
    if (
      request.rebase &&
      (request.command !== 'snapshot' || request.baseRequalification || request.recoverUnreviewedRebase)
    )
      return yield* fail(
        'invalid-request',
        'Initial rebase evidence belongs only to a snapshot without another qualification.',
      );
    if (
      request.recoverUnreviewedRebase &&
      (request.command !== 'snapshot' ||
        !request.supersedeUnreviewed ||
        request.rebase ||
        request.baseRequalification ||
        request.ordinaryMergeQualificationV1 ||
        request.sameLabelRebasedBaseIntegrationV1)
    )
      return yield* fail('invalid-rebase-recovery', 'Rebase recovery requires explicit unreviewed supersession.');
    if (request.baseRequalification && request.command !== 'snapshot')
      return yield* fail('invalid-request', 'Base requalification belongs only to a snapshot request.');
    if (request.supersedeUnreviewed && request.command !== 'snapshot')
      return yield* fail('invalid-request', 'Unreviewed supersession belongs only to a snapshot request.');
    if (request.command === 'schema') {
      const budget = request.maxBytes ?? 16_384;
      if (budget < nativeCycleDetailMinimumBytes)
        return {available: false, reason: 'detail-budget-too-small', minimumBytes: nativeCycleDetailMinimumBytes};
      return yield* from(() => ({
        status: 'ok',
        schemaPage: nativeCycleTextPage(stableJson(Schema.toJsonSchemaDocument(nativeCycleRequestSchema)), {
          maxBytes: Math.floor((budget - 1024) / 6),
          offsetBytes: request.offsetBytes,
          sourceDigest: request.sourceDigest,
        }),
      }));
    }
    const base = (action: string) => ({
      protocolVersion: 1,
      executorVersion: 1,
      action,
      runId: request.runId,
      generation: request.generation,
    });
    yield* call(base('inspect'));
    let verifiedPlan: ReturnType<typeof decodeNativeCyclePlan> | undefined;
    let reconciledDocument: NativeAuthoringDocument | undefined;
    if (request.command === 'init' || request.command === 'reconcile' || request.command === 'validate-plan') {
      verifiedPlan = yield* from(() => decodeNativeCyclePlan(request.plan));
      const plan = verifiedPlan;
      const observed = yield* authoring({
        protocolVersion: 1,
        executorVersion: 1,
        action: 'authoring',
        command: 'export-dev-cycle',
        runId: plan.source.binding.runId,
        generation: plan.source.binding.generation,
        uri: plan.source.root.uri,
        delivery: plan.delivery,
        bindings: EffectRecord.fromEntries(
          EffectArray.map(plan.phases, phase => [phase.id, {branch: phase.branch, baseBranch: phase.baseBranch}]),
        ),
      });
      const observedAuthoring = isJsonObject(observed) ? observed.authoring : undefined;
      if (stableJson(observedAuthoring) !== stableJson(plan))
        return yield* fail('plan-drift', 'The plan differs from its verified ready native authoring export.');
      if (request.command === 'validate-plan')
        return {status: 'ok', valid: true, source: plan.source, phaseCount: plan.phases.length};
      // Only the plan document shows whether a first standard export changed a strict phase in its paths alone.
      if (request.command === 'reconcile' && EffectArray.some(plan.phases, p => p.intentDefinitionHash !== undefined)) {
        const loaded = yield* authoring({
          protocolVersion: 1,
          executorVersion: 1,
          action: 'authoring',
          command: 'load',
          runId: plan.source.binding.runId,
          generation: plan.source.binding.generation,
          uri: plan.source.root.uri,
          detail: 'document',
        });
        const loadedAuthoring = isJsonObject(loaded) ? loaded.authoring : undefined;
        reconciledDocument = yield* from(() =>
          decodeNativeAuthoringDocument(isJsonObject(loadedAuthoring) ? loadedAuthoring.document : undefined),
        );
      }
    }
    const livePlanCommands = [
      'next',
      'begin-phase',
      'packet',
      'snapshot',
      'check-phase',
      'validate-review',
      'ready',
      'publication-ready',
      'record-delivery',
      'resume-phase',
      'closeout-packet',
    ];
    let checkedPlanSource: string | undefined;
    if (livePlanCommands.includes(request.command)) {
      const current = yield* readNativeWorkflowState(config, request.runId);
      const plan = current?.state.cycle?.state.plan;
      if (plan) {
        const read = yield* call({
          protocolVersion: 1,
          executorVersion: 1,
          action: 'read',
          runId: plan.source.binding.runId,
          generation: plan.source.binding.generation,
          uri: plan.source.root.uri,
        });
        const artifactValue = isJsonObject(read) ? read.artifact : undefined;
        const artifact = isJsonObject(artifactValue) ? artifactValue : undefined;
        if (
          !artifact ||
          artifact.memoryId !== plan.source.root.memoryId ||
          artifact.revision !== plan.source.root.revision
        )
          return yield* fail(
            'plan-drift',
            'The approved plan root changed. Reconcile its current verified export before further delivery.',
          );
        checkedPlanSource = stableJson(plan.source);
      }
    }
    return yield* withNativeWorkflowLock(
      config,
      request.runId,
      false,
      Effect.gen(function* () {
        const stored = yield* readNativeWorkflowState(config, request.runId);
        if (!stored || stored.state.generation !== request.generation)
          return yield* fail('binding-drift', 'Resume the original native run and generation.');
        const journal = yield* withWorkflowLock(
          config,
          stored.state.bindingId,
          inspectWorkflowJournal(config, stored.state.bindingId),
        );
        const repo = journal.state.binding.repo;
        let runtime = stored.state.cycle;
        if (checkedPlanSource && checkedPlanSource !== stableJson(runtime?.state.plan.source))
          return yield* fail('state-conflict', 'The cycle plan changed during source-pin verification.');
        const mutation = nativeCycleRequiresRevision(request.command);
        if (
          mutation &&
          (stored.state.authoringSave ||
            EffectArray.some(stored.state.operations, operation => operation.status === 'prepared'))
        )
          return yield* fail(
            'pending-operation',
            'Recover the original memory or authoring operation before changing cycle state.',
          );
        if (mutation && request.expectedRevision !== stored.revision)
          return yield* fail(
            'state-conflict',
            'Read this run and provide its exact state revision before a cycle mutation.',
          );
        const save = (value: NativeCycleRuntime, beforeCommit?: Effect.Effect<void, WorkflowAutomationError>) =>
          Effect.gen(function* () {
            if (stableJson(value) === stableJson(stored.state.cycle)) return stored.revision;
            const full =
              value.snapshots.length > nativeCycleRuntimeLimits.snapshots
                ? {code: 'snapshot-capacity', limit: nativeCycleRuntimeLimits.snapshots}
                : (value.waivers?.length ?? 0) > nativeCycleRuntimeLimits.waivers
                  ? {code: 'waiver-capacity', limit: nativeCycleRuntimeLimits.waivers}
                  : undefined;
            if (full)
              return yield* nativeRefusal(
                full.code,
                'This run already retains its maximum history; deliver the reviewed work and continue in a new task.',
                {detail: {limit: full.limit}, next: nativeNext.view({runId: request.runId, callerCwd: repo})},
              );
            const canonical = yield* from(() => decodeNativeCycleRuntime(JSON.parse(stableJson(value))));
            return (yield* writeNativeWorkflowState(
              config,
              {...stored.state, cycle: canonical},
              stored.revision,
              beforeCommit,
            )).revision;
          });
        const pinBaseline = (phaseId: string) =>
          Effect.gen(function* () {
            const selected = EffectOption.getOrUndefined(
              EffectArray.findFirst((runtime?.state.plan ?? verifiedPlan!).phases, phase => phase.id === phaseId),
            )!;
            if (Effect2.pipe(yield* git(repo, ['branch', '--show-current']), EffectString.trim) !== selected.branch)
              return yield* fail('branch-drift', 'Begin from the declared phase branch before changing source.');
            const captured = yield* captureNativeCycleSource(repo, 'HEAD');
            return {
              repo,
              head: captured.head,
              tree: captured.tree,
              preservedFiles: EffectRecord.keys(captured.files),
              pinnedRef: yield* pinNativeCycleTree(repo, stored.state.bindingId, phaseId, captured.tree, 'baseline'),
            };
          });
        if (request.command === 'init') {
          if (runtime) {
            if (stableJson(runtime.state.plan) !== stableJson(verifiedPlan))
              return yield* fail('cycle-conflict', 'This native cycle already belongs to another plan.');
          } else
            runtime = {
              state: initializeNativeCycle(verifiedPlan!),
              plans: [verifiedPlan!],
              baselines: {},
              reviewLimits: {},
              reviewExpansions: [],
              snapshots: [],
              reviews: [],
              attempts: [],
            };
          const next = nextNativeCycle(runtime.state);
          if (next.action === 'implement' && next.phaseId && !runtime.baselines[next.phaseId])
            runtime = {...runtime, baselines: {...runtime.baselines, [next.phaseId]: yield* pinBaseline(next.phaseId)}};
          return {status: 'ok', revision: yield* save(runtime), next};
        }
        if (!runtime && request.command === 'inspect')
          return {status: 'ok', revision: stored.revision, initialized: false};
        if (!runtime) return yield* fail('cycle-not-found', 'Initialize this run from a verified native plan export.');
        const state = runtime.state;
        const phaseId = request.phaseId;
        const phase = EffectOption.getOrUndefined(
          EffectArray.findFirst(state.plan.phases, item => item.id === phaseId),
        );
        const getPhase = () => required(phase, 'a phaseId from this native plan');
        const getSnapshot = () =>
          required(
            EffectOption.getOrUndefined(
              EffectArray.findFirst(runtime.snapshots, item => item.snapshot.snapshotId === request.snapshotId),
            ),
            'an existing snapshotId',
          );
        const compact = () => ({
          status: 'ok',
          revision: stored.revision,
          next: nextNativeCycle(state),
          featureId: state.plan.featureId,
          phases: EffectArray.map(state.plan.phases, item => ({
            id: item.id,
            status: state.phases[item.id].status,
            phaseHash: state.phases[item.id].phaseHash,
            ...(state.phases[item.id].reason ? {reason: state.phases[item.id].reason} : {}),
          })),
        });
        if (request.command === 'inspect' || request.command === 'next') return compact();
        if (request.command === 'begin-phase') {
          const selected = yield* from(getPhase);
          const next = nextNativeCycle(state);
          if (next.action !== 'implement' || next.phaseId !== selected.id)
            return yield* fail(
              'phase-not-eligible',
              'Finish the returned delivery or reconciliation before starting this phase.',
            );
          const baseline = runtime.baselines[selected.id] ?? (yield* pinBaseline(selected.id));
          return {
            status: 'ok',
            revision: yield* save({...runtime, baselines: {...runtime.baselines, [selected.id]: baseline}}),
            baseline,
          };
        }
        if (request.command === 'extend-reviews') {
          const selected = yield* from(getPhase);
          const limit = yield* from(() => required(request.reviewLimit, 'the newly authorized review limit'));
          yield* from(() => required(request.userAuthority, 'the explicit human authority for expanding reviews'));
          if (request.reviewExpansionReason && !Effect2.pipe(request.reviewExpansionReason, EffectString.trim))
            return yield* fail('review-budget', 'Record a concrete reason for this review-budget expansion.');
          if (
            request.reviewExpansionDigest &&
            EffectArray.some(runtime.reviewExpansions, item => item.requestDigest === request.reviewExpansionDigest)
          )
            return yield* fail('review-budget-conflict', 'This review-budget request identity was already recorded.');
          if (limit <= (runtime.reviewLimits[selected.id] ?? 5))
            return yield* fail('review-budget', 'Expansion must increase the existing continuous review budget.');
          return {
            status: 'ok',
            revision: yield* save({
              ...runtime,
              reviewLimits: {...runtime.reviewLimits, [selected.id]: limit},
              reviewExpansions: [
                ...runtime.reviewExpansions,
                {
                  phaseId: selected.id,
                  from: runtime.reviewLimits[selected.id] ?? 5,
                  to: limit,
                  authority: request.userAuthority!,
                  ...(request.reviewExpansionReason ? {reason: request.reviewExpansionReason} : {}),
                  ...(request.reviewExpansionDigest ? {requestDigest: request.reviewExpansionDigest} : {}),
                },
              ],
            }),
            phaseId: selected.id,
            reviewLimit: limit,
            authority: request.userAuthority,
          };
        }
        if (request.command === 'reconcile') {
          const reconciled = yield* from(() =>
            reconcileNativeCyclePlan(
              state,
              verifiedPlan!,
              required(request.reason, 'a concrete reconciliation reason'),
              request.userAuthority,
              nativeWorkflowPolicyOf(stored.state),
              reconciledDocument ? nativeLegacyPathOnlyPhases(reconciledDocument, state.plan, verifiedPlan!) : [],
            ),
          );
          return {
            status: 'ok',
            revision: yield* save({
              ...runtime,
              state: reconciled.state,
              plans:
                stableJson(state.plan) === stableJson(verifiedPlan) ? runtime.plans : [...runtime.plans, verifiedPlan!],
            }),
            affected: reconciled.affected,
            next: nextNativeCycle(reconciled.state),
          };
        }
        if (request.command === 'resume-phase') {
          const selected = yield* from(getPhase);
          const prior = state.phases[selected.id];
          const reason = yield* from(() => required(request.reason, 'the completed reconciliation evidence'));
          if (!['stale', 'blocked'].includes(prior.status) || !nativeCycleParentsReady(state, selected.id))
            return yield* fail('dependency-stale', 'Resume only the reconciled phase after its parent acceptance.');
          const pending = nextNativeCycle(state);
          if (pending.action === 'deliver')
            return yield* fail(
              'delivery-pending',
              nativeCycleDeliveryPendingMessage(pending.phaseId, `resuming phase ${selected.id}`),
            );
          const updated = {
            ...state,
            phases: {...state.phases, [selected.id]: {...prior, status: 'pending' as const, reason}},
          };
          return {status: 'ok', revision: yield* save({...runtime, state: updated}), next: nextNativeCycle(updated)};
        }
        if (request.command === 'invalidate') {
          const selected = yield* from(getPhase);
          const updated = yield* from(() =>
            invalidateNativeCycle(state, selected.id, required(request.reason, 'the observed failure or source drift')),
          );
          const invalidatedThroughSnapshot = {...(runtime.invalidatedThroughSnapshot ?? {})};
          const affected = new Set([selected.id]);
          for (let pass = 0; pass < state.plan.phases.length; pass++)
            for (const phase of state.plan.phases)
              if (EffectArray.some(nativeCycleEffectiveParents(state.plan, phase.id), parent => affected.has(parent)))
                affected.add(phase.id);
          for (const phaseId of affected) {
            const latest = EffectArray.filter(runtime.snapshots, item => item.snapshot.phaseId === phaseId).at(-1);
            if (latest) invalidatedThroughSnapshot[phaseId] = latest.snapshot.snapshotId;
          }
          const marked = {
            ...runtime,
            state: updated,
            ...(EffectRecord.keys(invalidatedThroughSnapshot).length > 0 ? {invalidatedThroughSnapshot} : {}),
          };
          return {status: 'ok', revision: yield* save(marked), next: nextNativeCycle(updated)};
        }
        if (request.command === 'waive')
          return yield* recordNativeCycleWaiver({
            repo,
            request,
            runtime,
            revision: stored.revision,
            phase: yield* from(getPhase),
            snapshot: (yield* from(getSnapshot)).snapshot,
            save,
          });
        if (request.command === 'snapshot' && request.treeBound) {
          if (nativeWorkflowPolicyOf(stored.state) !== 'standard')
            return yield* fail('invalid-request', 'Tree-bound snapshots belong to standard-profile runs.');
          return yield* recordNativeCycleTreeSnapshot({
            repo,
            bindingId: stored.state.bindingId,
            runId: request.runId,
            revision: stored.revision,
            runtime,
            phase: yield* from(getPhase),
            reason: request.reason,
            pinBaseline,
            save,
          });
        }
        if (request.command === 'snapshot') {
          const selected = yield* from(getPhase);
          const next = nextNativeCycle(state);
          if (next.action === 'deliver' && next.phaseId !== selected.id)
            return yield* fail(
              'delivery-pending',
              nativeCycleDeliveryPendingMessage(next.phaseId, `implementing phase ${selected.id}`),
            );
          if (!nativeCycleParentsReady(state, selected.id))
            return yield* fail('dependency-stale', 'Reconcile the affected parent acceptance first.');
          if (state.phases[selected.id].status === 'merged')
            return yield* fail('phase-complete', 'Merged phase history is immutable.');
          const snapshotId = yield* from(() => required(request.snapshotId, 'a fresh immutable snapshotId'));
          const existing = EffectOption.getOrUndefined(
            EffectArray.findFirst(runtime.snapshots, item => item.snapshot.snapshotId === snapshotId),
          );
          if (existing) {
            if (
              existing.snapshot.phaseId !== selected.id ||
              existing.snapshot.phaseHash !== state.phases[selected.id].phaseHash
            )
              return yield* fail('snapshot-conflict', 'This snapshot ID belongs to another phase contract.');
            const receipt = existing.snapshot.rebase;
            if (
              (request.rebase && !receipt) ||
              (receipt &&
                (!request.rebase ||
                  receipt.reason !== request.reason ||
                  receipt.authority !== request.userAuthority ||
                  stableJson(request.rebase) !==
                    stableJson({
                      preRebaseHead: receipt.preRebaseHead,
                      ontoHead: receipt.ontoHead,
                      rebasedHead: receipt.rebasedHead,
                    })))
            )
              return yield* fail(
                'snapshot-conflict',
                'Keep the immutable rebase witness, reason and authority for this snapshot ID.',
              );
            const merge = existing.snapshot.ordinaryMergeQualificationV1;
            if (
              !!merge !== !!request.ordinaryMergeQualificationV1 ||
              (merge &&
                (merge.reason !== request.reason ||
                  merge.authority !== request.userAuthority ||
                  existing.snapshot.acceptedHead !== request.acceptedHead ||
                  (existing.snapshot.previous ?? existing.snapshot.supersedes) !== request.previous ||
                  stableJson(request.ordinaryMergeQualificationV1) !==
                    stableJson({
                      priorHead: merge.priorHead,
                      currentBaseHead: merge.currentBaseHead,
                      currentHead: merge.currentHead,
                      fromBaseBranch: merge.fromBaseBranch,
                      planDocumentHash: merge.planDocumentHash,
                      phaseOwnedPaths: merge.phaseOwnedPaths,
                    })))
            )
              return yield* fail(
                'snapshot-conflict',
                'Keep the immutable ordinary merge witness, predecessor, reason and authority.',
              );
            const rewritten = existing.snapshot.sameLabelRebasedBaseIntegrationV1;
            if (
              !!rewritten !== !!request.sameLabelRebasedBaseIntegrationV1 ||
              (rewritten &&
                (rewritten.reason !== request.reason ||
                  rewritten.authority !== request.userAuthority ||
                  existing.snapshot.acceptedHead !== request.acceptedHead ||
                  (existing.snapshot.previous ?? existing.snapshot.supersedes) !== request.previous ||
                  stableJson(request.sameLabelRebasedBaseIntegrationV1) !==
                    stableJson({
                      priorSnapshotId: rewritten.priorSnapshotId,
                      expectedPriorEntryDigest: rewritten.expectedPriorEntryDigest,
                      expectedPriorReviewDigest: rewritten.expectedPriorReviewDigest,
                      currentBaseHead: rewritten.currentBaseHead,
                      currentHead: rewritten.currentHead,
                      sameBaseBranch: rewritten.sameBaseBranch,
                      authorityKind: rewritten.authorityKind,
                      planDocumentHash: rewritten.planDocumentHash,
                      phaseOwnedPaths: rewritten.phaseOwnedPaths,
                    })))
            )
              return yield* fail(
                'snapshot-conflict',
                'Keep the immutable same-label witness, predecessor, reason and authority.',
              );
            const qualification = existing.snapshot.baseRequalification;
            if (
              (request.baseRequalification && !qualification) ||
              (qualification &&
                (!request.baseRequalification ||
                  qualification.reason !== request.reason ||
                  qualification.authority !== request.userAuthority ||
                  existing.snapshot.acceptedHead !== request.acceptedHead ||
                  (existing.snapshot.previous ?? existing.snapshot.supersedes) !== request.previous ||
                  stableJson(request.baseRequalification) !==
                    stableJson({
                      preRebaseHead: qualification.preRebaseHead,
                      ontoHead: qualification.ontoHead,
                      rebasedHead: qualification.rebasedHead,
                      fromBaseBranch: qualification.fromBaseBranch,
                    })))
            )
              return yield* fail(
                'snapshot-conflict',
                'Keep the immutable base-requalification witness, predecessor, reason and authority.',
              );
            if (
              ((request.supersedeUnreviewed || existing.snapshot.unreviewedSupersession !== undefined) &&
                request.supersedeUnreviewed !== (existing.snapshot.unreviewedSupersession !== undefined)) ||
              (request.supersedeUnreviewed &&
                (existing.snapshot.supersedes !== request.previous ||
                  existing.snapshot.unreviewedSupersession?.reason !== request.reason ||
                  !!existing.snapshot.unreviewedSupersession?.rebaseRecovery !== !!request.recoverUnreviewedRebase ||
                  (request.recoverUnreviewedRebase &&
                    existing.snapshot.unreviewedSupersession?.rebaseRecovery?.authority !== request.userAuthority)))
            )
              return yield* fail('snapshot-conflict', 'Replay the exact unreviewed-supersession intent.');
            yield* currentSnapshot(repo, existing.snapshot, request.acceptedHead, selected, true);
            return {status: 'ok', revision: stored.revision, snapshot: existing};
          }
          const prior = request.previous
            ? EffectOption.getOrUndefined(
                EffectArray.findFirst(runtime.snapshots, item => item.snapshot.snapshotId === request.previous),
              )?.snapshot
            : undefined;
          const phaseSnapshots = EffectArray.filter(runtime.snapshots, item => item.snapshot.phaseId === selected.id);
          if (request.rebase && phaseSnapshots.length)
            return yield* fail(
              'rebase-review-history',
              'Rewritten history is supported only before this phase has any snapshot; preserve its existing review history.',
            );
          const last = phaseSnapshots.at(-1)?.snapshot;
          const reviewed = new Set(EffectArray.map(runtime.reviews, item => item.snapshotId));
          if (
            request.supersedeUnreviewed &&
            (!prior ||
              !last ||
              prior.snapshotId !== last.snapshotId ||
              reviewed.has(prior.snapshotId) ||
              state.phases[selected.id].status !== 'pending' ||
              !EffectString.trim(request.reason ?? '') ||
              request.baseRequalification !== undefined ||
              request.ordinaryMergeQualificationV1 !== undefined ||
              request.sameLabelRebasedBaseIntegrationV1 !== undefined)
          )
            return yield* fail(
              'review-history',
              'Explicitly supersede only the latest unreviewed snapshot of a pending phase.',
            );
          if (last && prior?.snapshotId !== last.snapshotId) {
            const priorIndex = EffectOption.getOrElse(
              EffectArray.findFirstIndex(phaseSnapshots, item => item.snapshot.snapshotId === prior?.snapshotId),
              () => -1,
            );
            if (
              !prior ||
              priorIndex < 0 ||
              !reviewed.has(prior.snapshotId) ||
              prior.phaseHash === state.phases[selected.id].phaseHash ||
              last.phaseHash === state.phases[selected.id].phaseHash ||
              EffectArray.some(phaseSnapshots.slice(priorIndex + 1), item => reviewed.has(item.snapshot.snapshotId))
            )
              return yield* fail('review-history', 'Continue from this phase’s latest immutable snapshot.');
            if (!EffectString.trim(request.reason ?? ''))
              return yield* fail(
                'review-history',
                'Explain the material amendment before superseding unreviewed snapshots.',
              );
          } else if (!last && request.previous)
            return yield* fail('review-history', 'Continue from this phase’s latest immutable snapshot.');
          if (prior && !reviewed.has(prior.snapshotId) && !request.supersedeUnreviewed)
            return yield* fail('review-pending', 'Record the previous review before the next source iteration.');
          const baseline = runtime.baselines[selected.id];
          if (!baseline) return yield* fail('baseline-required', 'Run begin-phase before implementation.');
          const captured = yield* captureNativeCycleSource(repo, baseline.tree);
          if (resolveSameLabel) request = {...request, acceptedHead: captured.head};
          if (
            request.supersedeUnreviewed &&
            !request.recoverUnreviewedRebase &&
            prior?.tree === captured.tree &&
            prior.phaseHash === state.phases[selected.id].phaseHash
          )
            return yield* fail(
              'review-history',
              'The superseding source tree must differ from the unreviewed snapshot.',
            );
          if (
            request.base &&
            Effect2.pipe(yield* git(repo, ['rev-parse', request.base + '^{tree}']), EffectString.trim) !== baseline.tree
          )
            return yield* fail('review-history', 'Keep the phase’s original review baseline.');
          const priorHead = prior?.head ?? baseline.head;
          if (captured.head !== priorHead) {
            if (request.acceptedHead !== captured.head || !EffectString.trim(request.reason ?? ''))
              return yield* fail('head-drift', 'Record the exact changed HEAD and its reconciliation evidence.');
            if (
              !request.rebase &&
              !request.baseRequalification &&
              !request.recoverUnreviewedRebase &&
              !(yield* nativeCycleIsAncestor(repo, priorHead, captured.head))
            )
              return yield* fail(
                'head-drift',
                'A non-descendant HEAD requires an approved initial rebase or base-requalification witness; preserve the original baseline and review history.',
              );
          }
          if (
            request.ordinaryMergeQualificationV1 &&
            (!prior ||
              prior.phaseId !== selected.id ||
              request.acceptedHead !== captured.head ||
              !hasNativeCycleMergePlanBinding(
                runtime.plans,
                prior,
                request.ordinaryMergeQualificationV1.fromBaseBranch,
              ))
          )
            return yield* fail(
              'invalid-ordinary-merge',
              'Retain the exact reviewed predecessor and historical plan binding.',
            );
          const merge = request.ordinaryMergeQualificationV1
            ? yield* prepareNativeCycleOrdinaryMerge(
                repo,
                state.plan,
                selected,
                baseline,
                prior!,
                captured,
                request.ordinaryMergeQualificationV1,
                {
                  bindingId: stored.state.bindingId,
                  snapshotId,
                  expectedRevision: stored.revision,
                  reason: request.reason ?? '',
                  authority: request.userAuthority ?? '',
                },
              )
            : undefined;
          const rebaseRecovery = request.recoverUnreviewedRebase
            ? yield* verifyNativeCycleUnreviewedRebase(repo, prior!, runtime, selected, request.userAuthority ?? '')
            : undefined;
          const binding = journal.state.binding;
          if (
            (request.sameLabelRebasedBaseIntegrationV1 || resolveSameLabel) &&
            (!prior ||
              prior.phaseId !== selected.id ||
              request.acceptedHead !== captured.head ||
              binding.bindingId !== stored.state.bindingId ||
              binding.workflowRunId !== 'native-v1-' + request.runId ||
              stored.state.runId !== request.runId ||
              state.plan.source.binding.runId !== request.runId ||
              state.plan.source.binding.generation !== request.generation ||
              binding.generation !== request.generation ||
              state.plan.source.binding.bindingId !== binding.bindingId ||
              state.plan.project !== binding.project ||
              state.plan.featureId !== binding.featureId ||
              state.plan.source.binding.profile !== binding.profile)
          )
            return yield* fail(
              'binding-drift',
              'Retain the original run, generation, project, plan and bound worktree.',
            );
          const rewritten =
            request.sameLabelRebasedBaseIntegrationV1 || resolveSameLabel
              ? yield* prepareNativeCycleSameLabelRebasedBase(
                  repo,
                  state.plan,
                  selected,
                  runtime,
                  prior!,
                  captured,
                  resolveSameLabel
                    ? source => resolveSameLabel({runtime, plan: state.plan, phase: selected, prior: prior!, ...source})
                    : request.sameLabelRebasedBaseIntegrationV1!,
                  {
                    bindingId: stored.state.bindingId,
                    snapshotId,
                    expectedRevision: stored.revision,
                    reason: request.reason ?? '',
                    authority: request.userAuthority ?? '',
                  },
                )
              : undefined;
          if (resolveSameLabel && rewritten) {
            request = yield* Schema.decodeEffect(nativeCycleRequestSchema, {onExcessProperty: 'error'})({
              ...request,
              protocolVersion: 3,
              sameLabelRebasedBaseIntegrationV1: rewritten.input,
            }).pipe(Effect.mapError(() => fail('invalid-request', 'Resolve a closed protocol3 snapshot request.')));
          }
          const scope =
            rewritten ??
            merge ??
            (yield* readNativeCycleIncoming(
              repo,
              selected,
              captured,
              baseline,
              yield* resolveNativeCycleBase(repo, selected.baseBranch),
            ));
          let rebase: Omit<NonNullable<NativeCycleSnapshot['rebase']>, 'receiptDigest'> | undefined;
          if (request.rebase) {
            const reason = yield* from(() => required(request.reason, 'the exact rebase reconciliation reason'));
            const authority = yield* from(() => required(request.userAuthority, 'the explicit human rebase authority'));
            if (!EffectString.trim(reason) || !EffectString.trim(authority) || request.acceptedHead !== captured.head)
              return yield* fail(
                'invalid-rebase',
                'Initial rebase admission requires the exact current HEAD, a reason and explicit human authority.',
              );
            yield* verifyNativeCycleRebase(repo, baseline.head, captured.head, scope.declaredBaseHead, request.rebase);
            rebase = {
              ...request.rebase,
              reason,
              authority,
              beforeRef: yield* pinNativeCycleCommit(
                repo,
                stored.state.bindingId,
                snapshotId,
                request.rebase.preRebaseHead,
                'rebase-before',
              ),
              afterRef: yield* pinNativeCycleCommit(
                repo,
                stored.state.bindingId,
                snapshotId,
                captured.head,
                'rebase-after',
              ),
            };
          }
          let baseRequalification:
            Omit<NonNullable<NativeCycleSnapshot['baseRequalification']>, 'receiptDigest'> | undefined;
          if (request.baseRequalification) {
            const witness = request.baseRequalification;
            const reason = request.reason ?? '';
            const authority = request.userAuthority ?? '';
            if (
              !prior ||
              prior.phaseId !== selected.id ||
              !EffectString.trim(reason) ||
              !EffectString.trim(authority) ||
              request.acceptedHead !== captured.head ||
              prior.declaredBaseHead === scope.declaredBaseHead ||
              !nativeCycleHasBasePlanTransition(
                runtime.plans,
                prior,
                state.phases[selected.id].phaseHash,
                witness.fromBaseBranch,
                selected.baseBranch,
              )
            )
              return yield* fail(
                'invalid-base-requalification',
                'Record a reviewed predecessor, reconciled base-branch change, exact HEAD, reason and explicit human authority.',
              );
            yield* verifyNativeCycleSnapshotEvidence(repo, prior);
            yield* verifyNativeCycleBaseRequalification(
              repo,
              prior.head,
              captured.head,
              scope.declaredBaseHead,
              witness,
            );
            baseRequalification = {
              ...witness,
              toBaseBranch: selected.baseBranch,
              priorDeclaredBaseHead: prior.declaredBaseHead,
              reason,
              authority,
              beforeRef: yield* pinNativeCycleCommit(
                repo,
                stored.state.bindingId,
                snapshotId,
                prior.head,
                'requalification-before',
              ),
              afterRef: yield* pinNativeCycleCommit(
                repo,
                stored.state.bindingId,
                snapshotId,
                captured.head,
                'requalification-after',
              ),
              priorBaseRef: yield* pinNativeCycleCommit(
                repo,
                stored.state.bindingId,
                snapshotId,
                prior.declaredBaseHead,
                'requalification-base',
              ),
            };
          }
          const materialRestart = prior && prior.phaseHash !== state.phases[selected.id].phaseHash;
          const sourceSnapshot: NativeCycleSnapshot = {
            format: 'threadnote-native-cycle-snapshot',
            version: rewritten ? 3 : merge ? 2 : 1,
            snapshotId,
            phaseId: selected.id,
            phaseHash: state.phases[selected.id].phaseHash,
            repo,
            head: captured.head,
            baseTree: captured.baseTree,
            tree: captured.tree,
            files: scope.files,
            scopeBase: scope.scopeBase,
            declaredBaseHead: scope.declaredBaseHead,
            scopeFiles: scope.scopeFiles,
            comparisonEvidence: {
              version: 1,
              baseBranch: selected.baseBranch,
              ...(scope.comparisonRef ? {comparisonRef: scope.comparisonRef} : {}),
              baseTree:
                rewritten?.proof.currentBaseTree ??
                EffectString.trim(yield* git(repo, ['rev-parse', scope.declaredBaseHead + '^{tree}'])),
              // Qualified merges retain these exact objects inside their fenced ref/state transaction.
              sourceRef:
                rewritten?.proof.currentHeadRef ??
                merge?.proof.currentHeadRef ??
                (yield* pinNativeCycleCommit(repo, stored.state.bindingId, snapshotId, captured.head, 'snapshot-head')),
              baseRef:
                rewritten?.proof.currentBaseRef ??
                merge?.proof.currentBaseRef ??
                (yield* pinNativeCycleCommit(
                  repo,
                  stored.state.bindingId,
                  snapshotId,
                  scope.declaredBaseHead,
                  'snapshot-base',
                )),
            },
            ...(prior
              ? request.supersedeUnreviewed
                ? {
                    supersedes: prior.snapshotId,
                    unreviewedSupersession: {reason: request.reason!, ...(rebaseRecovery ? {rebaseRecovery} : {})},
                  }
                : materialRestart
                  ? {supersedes: prior.snapshotId}
                  : {previous: prior.snapshotId, previousTree: prior.tree}
              : {}),
            ...(request.acceptedHead ? {acceptedHead: request.acceptedHead} : {}),
            pinnedRef:
              rewritten?.pinnedRef ??
              merge?.pinnedRef ??
              (yield* pinNativeCycleTree(repo, stored.state.bindingId, snapshotId, captured.tree)),
          };
          const recoverySnapshot = rebaseRecovery
            ? {
                ...sourceSnapshot,
                unreviewedSupersession: {
                  ...sourceSnapshot.unreviewedSupersession!,
                  rebaseRecovery: {
                    ...rebaseRecovery,
                    receiptDigest: nativeCycleUnreviewedRecoveryDigest(sourceSnapshot),
                  },
                },
              }
            : sourceSnapshot;
          if (rebase || baseRequalification || rebaseRecovery) {
            const closing = yield* captureNativeCycleSource(repo, baseline.tree);
            const declared = (yield* resolveNativeCycleBase(repo, selected.baseBranch)).commit;
            const branch = EffectString.trim(yield* git(repo, ['branch', '--show-current']));
            if (
              closing.head !== captured.head ||
              closing.tree !== captured.tree ||
              declared !== scope.declaredBaseHead ||
              branch !== selected.branch
            )
              return yield* fail(
                'source-drift',
                'Source, phase branch or declared bases changed during rebase admission or base requalification.',
              );
          }
          const snapshot: NativeCycleSnapshot = rewritten
            ? {
                ...sourceSnapshot,
                sameLabelRebasedBaseIntegrationV1: {
                  ...rewritten.proof,
                  receiptDigest: nativeCycleSameLabelRebasedBaseReceiptDigest(sourceSnapshot, rewritten.proof),
                },
              }
            : merge
              ? {
                  ...sourceSnapshot,
                  ordinaryMergeQualificationV1: {
                    ...merge.proof,
                    receiptDigest: nativeCycleMergeReceiptDigest(sourceSnapshot, merge.proof),
                  },
                }
              : baseRequalification
                ? {
                    ...sourceSnapshot,
                    baseRequalification: {
                      ...baseRequalification,
                      receiptDigest: nativeCycleBaseRequalificationReceiptDigest(sourceSnapshot, baseRequalification),
                    },
                  }
                : rebase
                  ? {
                      ...sourceSnapshot,
                      rebase: {...rebase, receiptDigest: nativeCycleRebaseReceiptDigest(sourceSnapshot, rebase)},
                    }
                  : recoverySnapshot;
          const updated: NativeCycleRuntime = {
            ...runtime,
            // A new base witness cannot inherit readiness merely because committed HEAD/tree are unchanged.
            ...(rewritten && state.phases[selected.id].validation
              ? {
                  state: yield* from(() =>
                    decodeNativeCycleState(
                      JSON.parse(
                        stableJson(
                          invalidateNativeCycle(
                            state,
                            selected.id,
                            'Same-label base qualification requires a fresh full review and current-source validation.',
                          ),
                        ),
                      ),
                    ),
                  ),
                }
              : {}),
            snapshots: [...runtime.snapshots, {snapshot, incoming: scope.incoming}],
            ...(baseRequalification
              ? {
                  state: {
                    ...state,
                    phases: {
                      ...state.phases,
                      [selected.id]: {
                        ...state.phases[selected.id],
                        status: 'active' as const,
                        phaseHash: snapshot.phaseHash,
                        head: snapshot.head,
                        tree: snapshot.tree,
                        validation: undefined,
                        delivery: undefined,
                        reason: undefined,
                      },
                    },
                  },
                }
              : {}),
          };
          if (merge || rewritten) {
            // Validate everything before touching Git refs; the final fence is the last source read before persistence.
            const prepared = yield* prepareNativeWorkflowStateWrite({...stored.state, cycle: updated});
            const saved = yield* persistNativeCycleOrdinaryMerge(
              config,
              repo,
              snapshot,
              prior!,
              baseline,
              selected,
              prepared,
              stored.revision,
            );
            return {status: 'ok', revision: saved.revision, snapshot: {snapshot, incoming: scope.incoming}};
          }
          return {status: 'ok', revision: yield* save(updated), snapshot: {snapshot, incoming: scope.incoming}};
        }
        if (request.command === 'check' || request.command === 'check-phase') {
          const entry = yield* from(getSnapshot);
          yield* currentSnapshot(
            repo,
            entry.snapshot,
            request.acceptedHead,
            request.command === 'check-phase'
              ? EffectOption.getOrUndefined(
                  EffectArray.findFirst(state.plan.phases, item => item.id === entry.snapshot.phaseId),
                )
              : undefined,
          );
          if (
            request.command === 'check-phase' &&
            (entry.snapshot.phaseHash !== state.phases[entry.snapshot.phaseId].phaseHash ||
              (request.phaseId && request.phaseId !== entry.snapshot.phaseId))
          )
            return yield* fail('review-stale', 'Snapshot is not current for the selected material phase.');
          return {status: 'unchanged', revision: stored.revision, tree: entry.snapshot.tree};
        }
        if (request.command === 'detail') {
          const budget = request.maxBytes ?? 16_384;
          if (budget < nativeCycleDetailMinimumBytes)
            return {available: false, reason: 'detail-budget-too-small', minimumBytes: nativeCycleDetailMinimumBytes};
          const kind = request.detailKind ?? 'patch';
          let body: string;
          let snapshot: NativeCycleSnapshot | undefined;
          let sameLabelRebasedBaseCAS:
            {priorSnapshotId: string; expectedPriorEntryDigest: string; expectedPriorReviewDigest: string} | undefined;
          if (kind === 'overview') body = stableJson(compact());
          else if (kind === 'plan') body = stableJson(state.plan);
          else if (kind === 'phase') {
            const selected = yield* from(getPhase);
            const ids = EffectArray.map(
              EffectArray.filter(runtime.snapshots, item => item.snapshot.phaseId === selected.id),
              item => item.snapshot.snapshotId,
            );
            body = stableJson({
              phase: selected,
              proof: state.phases[selected.id],
              snapshots: ids,
              attempts: EffectArray.map(
                EffectArrayPipe(runtime.attempts, __effectArrayValues =>
                  EffectArray.filter(
                    __effectArrayValues,
                    (item, __effectArrayIndex) =>
                      __effectArrayIndex in __effectArrayValues && ids.includes(item.snapshotId),
                  ),
                ),
                item => ({id: item.id, snapshotId: item.snapshotId, status: item.status}),
              ),
            });
          } else if (kind === 'attempt')
            body = yield* from(
              () =>
                required(
                  EffectOption.getOrUndefined(
                    EffectArray.findFirst(runtime.attempts, item => item.id === request.attemptId),
                  ),
                  'an existing attemptId',
                ).report,
            );
          else {
            const entry = yield* from(getSnapshot);
            snapshot = entry.snapshot;
            yield* verifyNativeCycleSnapshotEvidence(repo, snapshot);
            if (kind === 'manifest') {
              body = stableJson(entry);
              const review = EffectOption.getOrUndefined(
                EffectArray.findFirst(runtime.reviews, item => item.snapshotId === snapshot!.snapshotId),
              );
              if (review)
                sameLabelRebasedBaseCAS = {
                  priorSnapshotId: snapshot.snapshotId,
                  expectedPriorEntryDigest: nativeCycleQualificationEvidenceDigest('predecessor-entry', entry),
                  expectedPriorReviewDigest: nativeCycleQualificationEvidenceDigest('predecessor-review', review),
                };
            } else if (kind === 'review')
              body = stableJson(
                yield* from(
                  () =>
                    required(
                      EffectOption.getOrUndefined(
                        EffectArray.findFirst(runtime.reviews, item => item.snapshotId === snapshot!.snapshotId),
                      ),
                      'the completed review',
                    ).report,
                ),
              );
            else
              body = yield* git(
                repo,
                [
                  'diff',
                  '--no-ext-diff',
                  '--no-textconv',
                  '--binary',
                  snapshot.baseRequalification ||
                  snapshot.ordinaryMergeQualificationV1 ||
                  snapshot.sameLabelRebasedBaseIntegrationV1 ||
                  snapshot.invalidTailMergeQualificationV1 ||
                  snapshot.unreviewedSupersession?.rebaseRecovery
                    ? snapshot.scopeBase
                    : (snapshot.previousTree ?? snapshot.baseTree),
                  snapshot.tree,
                  '--',
                  ...(snapshot.sameLabelRebasedBaseIntegrationV1
                    ? EffectArray.map(snapshot.scopeFiles, path => `:(literal)${path}`)
                    : (snapshot.ordinaryMergeQualificationV1 ?? snapshot.invalidTailMergeQualificationV1)
                      ? EffectArray.map(
                          EffectOption.getOrUndefined(
                            EffectArray.findFirst(
                              (snapshot.ordinaryMergeQualificationV1 ?? snapshot.invalidTailMergeQualificationV1)!
                                .phaseOwnedPaths,
                              owner => owner.phaseId === snapshot!.phaseId,
                            ),
                          )?.paths ?? [],
                          path => `:(literal)${path}`,
                        )
                      : []),
                ],
                4_000_000,
              );
            if (kind === 'patch' && snapshot.sameLabelRebasedBaseIntegrationV1) {
              body +=
                '\nPrior immutable snapshot reconciliation\n' +
                (yield* git(
                  repo,
                  [
                    'diff',
                    '--no-ext-diff',
                    '--no-textconv',
                    '--binary',
                    snapshot.sameLabelRebasedBaseIntegrationV1.priorTree,
                    snapshot.tree,
                    '--',
                  ],
                  4_000_000,
                ));
            }
            const previousScope = snapshot.previous
              ? EffectOption.getOrUndefined(
                  EffectArray.findFirst(runtime.snapshots, item => item.snapshot.snapshotId === snapshot!.previous),
                )?.snapshot.scopeBase
              : snapshot.baseTree;
            if (
              kind === 'patch' &&
              !snapshot.baseRequalification &&
              !snapshot.unreviewedSupersession?.rebaseRecovery &&
              !snapshot.ordinaryMergeQualificationV1 &&
              !snapshot.sameLabelRebasedBaseIntegrationV1 &&
              !snapshot.invalidTailMergeQualificationV1 &&
              snapshot.scopeBase !== previousScope
            )
              body +=
                '\nDeclared-base scope delta\n' +
                (yield* git(
                  repo,
                  ['diff', '--no-ext-diff', '--no-textconv', '--binary', snapshot.scopeBase, snapshot.tree, '--'],
                  4_000_000,
                ));
          }
          return yield* from(() => ({
            available: true,
            detailKind: kind,
            ...(snapshot ? {snapshotId: snapshot.snapshotId} : {}),
            ...(sameLabelRebasedBaseCAS ? {sameLabelRebasedBaseCAS} : {}),
            page: nativeCycleTextPage(body, {
              maxBytes: Math.floor((budget - 1024) / 6),
              offsetBytes: request.offsetBytes,
              sourceDigest: request.sourceDigest,
            }),
          }));
        }
        if (request.command === 'validate-review') {
          const {snapshot} = yield* from(getSnapshot);
          if (snapshot.phaseHash !== state.phases[snapshot.phaseId].phaseHash)
            return yield* fail('review-stale', 'The material phase contract changed since this snapshot.');
          // A review is about the immutable snapshot, whose tree is pinned, so recording it must not depend on where
          // HEAD or the checked-out branch is now. Validation and delivery still compare the live source.
          yield* verifyNativeCycleSnapshotEvidence(repo, snapshot);
          const attemptId = yield* from(() => required(request.attemptId, 'an immutable review attemptId'));
          const raw = stableJson(request.report ?? null);
          if (new TextEncoder().encode(raw).byteLength > 65_536)
            return yield* fail(
              'review-capacity',
              'Split review evidence into a bounded complete report before admission.',
            );
          // A malformed report, or one that drops an earlier blocking finding, is refused before it becomes an attempt.
          const ledger = snapshot.version === 4 ? nativeCycleReviewContext(runtime, snapshot) : {};
          yield* from(() =>
            checkNativeCycleReviewInput(snapshot, request.report, (ledger.findingBasis ?? ledger.previous)?.review),
          ).pipe(Effect.mapError(error => fail('review-input-invalid', error.message)));
          const hash = sha256HexSync(raw);
          const repeated = EffectOption.getOrUndefined(
            EffectArray.findFirst(runtime.attempts, item => item.id === attemptId),
          );
          if (repeated) {
            if (repeated.digest !== hash || repeated.snapshotId !== snapshot.snapshotId)
              return yield* fail('review-conflict', 'Review attempt identity already belongs to other evidence.');
            return {
              status: repeated.status === 'accepted' ? 'ok' : 'error',
              code: repeated.status === 'invalid' ? 'invalid-cycle-review' : undefined,
              revision: stored.revision,
              attempt: repeated,
            };
          }
          // Only the phase's newest snapshot is reviewed, whichever entry point calls.
          if (nativeCycleLatestSnapshot(runtime, snapshot.phaseId, snapshot.phaseHash)?.snapshot !== snapshot)
            return yield* fail('review-superseded', 'A newer snapshot of this phase exists; review the latest one.');
          if (nativeCyclePhaseReviewUsage(runtime, snapshot.phaseId).exhausted)
            return yield* fail(
              'review-budget',
              'The continuous phase review limit is reached. Record explicit human expansion before another review.',
            );
          if (
            EffectArray.filter(
              runtime.attempts,
              item => item.snapshotId === snapshot.snapshotId && item.status === 'invalid',
            ).length >= 2 &&
            !EffectString.trim(request.userAuthority ?? '')
          )
            return yield* fail(
              'review-failed',
              'The malformed review and its targeted recovery both failed; retain the reports and resolve the review failure.',
            );
          const verdict = yield* from(() => {
            try {
              const basis = nativeCycleReviewContext(runtime, snapshot);
              return {
                accepted: true as const,
                value: validateNativeCycleReview(snapshot, request.report, basis.previous, basis.findingBasis),
              };
            } catch (error) {
              return {accepted: false as const, message: nativeWorkflowError(error).message};
            }
          });
          const attempt = {
            id: attemptId,
            snapshotId: snapshot.snapshotId,
            digest: hash,
            status: verdict.accepted ? ('accepted' as const) : ('invalid' as const),
            message: verdict.accepted ? 'Complete source-bound review.' : verdict.message,
            report: raw,
            ...(request.userAuthority ? {authority: request.userAuthority} : {}),
          };
          if (verdict.accepted && EffectArray.some(runtime.reviews, item => item.snapshotId === snapshot.snapshotId))
            return yield* fail(
              'review-conflict',
              'A completed review is immutable; create a new source iteration for changed findings.',
            );
          const updated = {
            ...runtime,
            attempts: [...runtime.attempts, attempt],
            reviews: verdict.accepted
              ? [...runtime.reviews, {snapshotId: snapshot.snapshotId, report: verdict.value.review}]
              : runtime.reviews,
          };
          const revision = yield* save(updated);
          return verdict.accepted
            ? {status: 'ok', revision, summary: verdict.value.summary}
            : {status: 'error', code: 'invalid-cycle-review', message: verdict.message, revision, attemptId};
        }
        if (request.command === 'packet') {
          const selected = yield* from(getPhase);
          if (!runtime.baselines[selected.id])
            return yield* fail('baseline-required', 'Run begin-phase before dispatching implementation.');
          const next = nextNativeCycle(state);
          if (next.action !== 'implement' || next.phaseId !== selected.id)
            return yield* fail('phase-not-eligible', 'Follow the current native next decision before dispatch.');
          const options = yield* Schema.decodeUnknownEffect(NativeCyclePacketOptionsSchema, {
            onExcessProperty: 'error',
          })(request.packet).pipe(
            Effect.mapError(() =>
              fail('invalid-cycle-packet', 'Provide bounded source anchors, ownership, checks and capacity evidence.'),
            ),
          );
          // Capture writes the whole working tree, so a packet is dispatched only from committed, clean source.
          const captured = yield* captureNativeCycleSource(repo, 'HEAD');
          if (captured.tree !== captured.baseTree)
            return yield* fail(
              'working-tree-dirty',
              'Commit or discard working-tree changes before preparing the packet.',
            );
          // A caller that binds its reference to a head gets a packet of that exact head.
          if (request.acceptedHead !== undefined && captured.head !== request.acceptedHead)
            return yield* fail('source-drift', 'Source changed while preparing the implementation packet.');
          const adapter = yield* makeWorkflowGitAdapter();
          const source = yield* adapter.inspect(repo, [
            ...new Set(EffectArray.map(options.anchors, anchor => anchor.path)),
          ]);
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          for (const anchor of options.anchors) {
            if (
              !nativeCycleRelativePath(anchor.path) ||
              source.files[anchor.path] !== anchor.sha256 ||
              !Effect2.pipe(
                yield* fs.readFileString(path.join(repo, anchor.path)),
                EffectString.includes(anchor.pattern),
              )
            )
              return yield* fail('anchor-drift', 'Packet anchor bytes or literal symbol changed.');
          }
          const ownershipOutside = EffectArray.filter(
            options.ownership,
            path => !checkNativeCycleScope(selected, [path]),
          );
          const ownershipDecision = decideGate(
            nativeWorkflowPolicyOf(stored.state),
            'scope.out-of-plan',
            ownershipOutside.length > 0 ? {files: ownershipOutside} : undefined,
            undefined,
            nativeNext.view({runId: request.runId, callerCwd: repo}),
          );
          if (ownershipDecision._tag === 'refuse')
            return yield* nativeRefusal(
              'phase-scope',
              'Worker ownership exceeds the approved phase scope.',
              ownershipDecision,
            );
          const after = yield* captureNativeCycleSource(repo, 'HEAD');
          if (after.head !== captured.head || after.tree !== captured.tree)
            return yield* fail('source-drift', 'Source changed while preparing the implementation packet.');
          return yield* from(() => nativeCyclePacket(state, selected.id, options));
        }
        if (request.command === 'ready') {
          const selected = yield* from(getPhase);
          if (!nativeCycleParentsReady(state, selected.id))
            return yield* fail('dependency-stale', 'Reconcile and deliver every effective ancestor before acceptance.');
          const entry = yield* from(getSnapshot);
          if (
            entry.snapshot.phaseId !== selected.id ||
            entry.snapshot.phaseHash !== state.phases[selected.id].phaseHash
          )
            return yield* fail('review-stale', 'Snapshot belongs to another material phase contract.');
          if (!nativeCycleSnapshotIsCurrentIteration(runtime, selected.id, entry.snapshot.snapshotId))
            return yield* fail('review-stale', 'Record a fresh snapshot and review after phase invalidation.');
          // The phase's latest snapshot decides coverage, as on the task card and at publication.
          const latest = nativeCycleLatestSnapshot(runtime, selected.id, entry.snapshot.phaseHash) ?? entry;
          if (latest.snapshot.tree !== entry.snapshot.tree)
            return yield* fail('review-stale', 'Validate the latest snapshot of this phase.');
          const current = yield* currentSnapshot(repo, entry.snapshot, request.acceptedHead, selected);
          const coverage = nativeCycleCoverage(runtime, latest.snapshot);
          const policy = nativeWorkflowPolicyOf(stored.state);
          const reviewDecision = decideGate(
            policy,
            'review.required',
            coverage._tag === 'pending' ? {} : undefined,
            coverage._tag === 'waived' ? coverage.waiver : undefined,
            nativeNext.waive({runId: request.runId, callerCwd: repo}, 'review.required'),
          );
          if (reviewDecision._tag === 'refuse')
            return yield* nativeRefusal(
              'review-pending',
              'A complete immutable source review is required before acceptance.',
              reviewDecision,
            );
          if (coverage._tag === 'reviewed')
            yield* from(() => {
              const basis = nativeCycleReviewContext(runtime, coverage.snapshot);
              return validateNativeCycleReview(coverage.snapshot, coverage.review, basis.previous, basis.findingBasis);
            });
          const blockingDecision = decideGate(
            policy,
            'review.blocking',
            coverage._tag === 'reviewed' && coverage.blocked ? {} : undefined,
            coverage._tag === 'reviewed' ? coverage.blockingWaiver : undefined,
            nativeNext.waive({runId: request.runId, callerCwd: repo}, 'review.blocking'),
          );
          if (blockingDecision._tag === 'refuse')
            return yield* nativeRefusal(
              'review-blocked',
              'Resolve the recorded blockers before accepting this phase.',
              blockingDecision,
            );
          if (state.plan.delivery !== 'local' && EffectArray.some(entry.incoming, item => item.source === 'preserved'))
            return yield* fail(
              'preserved-work-publication',
              `Unowned files existed before the baseline: ${EffectArray.map(entry.incoming, i => i.path)}. Declare them in the phase paths, or deliver from a clean checkout of the phase branch.`,
            );
          const changed = nativeCyclePhaseOwnedPaths(entry);
          const outOfPlan = EffectArray.filter(changed, file => !checkNativeCycleScope(selected, [file]));
          const scopeDecision = decideGate(
            nativeWorkflowPolicyOf(stored.state),
            'scope.out-of-plan',
            entry.snapshot.version === 4 && outOfPlan.length > 0 ? {files: outOfPlan} : undefined,
            undefined,
            nativeNext.view({runId: request.runId, callerCwd: repo}),
          );
          if (scopeDecision._tag === 'refuse')
            return yield* nativeRefusal('phase-scope', 'Changed paths exceed allowed scope.', scopeDecision);
          const updated = yield* from(() =>
            validateNativeCyclePhase(
              state,
              selected.id,
              {
                ...current,
                reviewTree: coverage._tag === 'reviewed' ? coverage.snapshot.tree : undefined,
                waiverId: nativeCycleCoverageWaiver(coverage)?.id,
                files: changed,
              },
              request.validation,
              nativeWorkflowPolicyOf(stored.state),
            ),
          );
          return {
            status: 'ok',
            revision: yield* save({...runtime, state: updated}),
            next: nextNativeCycle(updated),
            ...(scopeDecision._tag === 'warn' ? {warnings: [scopeDecision]} : {}),
          };
        }
        if (request.command === 'publication-ready' || request.command === 'record-delivery') {
          const selected = yield* from(getPhase);
          const proof = state.phases[selected.id];
          const closeoutMerge = request.command === 'record-delivery' && (yield* CurrentNativeCloseoutMerge);
          if (
            request.command === 'record-delivery' &&
            !closeoutMerge &&
            proof.delivery &&
            stableJson(request.delivery) === stableJson(proof.delivery)
          )
            return {status: 'ok', revision: stored.revision, next: nextNativeCycle(state)};
          if (
            request.command === 'record-delivery' &&
            !closeoutMerge &&
            Predicate.isObject(request.delivery) &&
            request.delivery.mergedSource !== undefined
          )
            return yield* fail('invalid-pr-receipt', 'Only native closeout can record provider merge proof.');
          if (request.command === 'record-delivery' && proof.status === 'merged' && !closeoutMerge) {
            const replay = yield* from(() => recordNativeCycleDelivery(state, selected.id, request.delivery));
            return {status: 'ok', revision: stored.revision, next: nextNativeCycle(replay)};
          }
          if (!nativeCycleParentsReady(state, selected.id))
            return yield* fail('dependency-stale', 'Reconcile and deliver effective parents before publication.');
          const pending = nextNativeCycle(state);
          if (pending.action === 'deliver' && pending.phaseId !== selected.id)
            return yield* fail(
              'delivery-pending',
              nativeCycleDeliveryPendingMessage(pending.phaseId, `delivering phase ${selected.id}`),
            );
          if (!proof.validation || !proof.tree || !proof.head)
            return yield* fail('not-ready', 'Current phase validation is required.');

          const priorDelivery = proof.delivery;
          if (closeoutMerge && (!priorDelivery?.pr || stableJson(priorDelivery) !== stableJson(request.delivery)))
            return yield* fail('delivery-conflict', 'Closeout requires the exact canonical PR delivery receipt.');
          const verifiedMerge =
            closeoutMerge && priorDelivery ? yield* verifyNativeCloseoutMerge(repo, state, priorDelivery) : undefined;
          const historicalMergeCandidate =
            request.command === 'record-delivery' &&
            proof.status === 'published' &&
            priorDelivery?.delivery === 'pr' &&
            priorDelivery.pr?.state === 'open';
          let currentHead: string;
          let currentTree: string;
          let historicalMergedHead: string | undefined;
          let incomingDelivery: NativeCycleDelivery | undefined;
          if (verifiedMerge && priorDelivery?.pr) {
            const merge = verifiedMerge.source;
            const source = yield* captureNativeCycleSource(repo, 'HEAD');
            if (source.tree !== source.baseTree)
              return yield* fail('closeout-source-drift', 'Use a clean checkout to verify merged PR source.');
            yield* requireNativeCloseoutSource(state, selected.id, merge, source);
            currentHead = proof.head;
            currentTree = proof.tree;
            historicalMergedHead = verifiedMerge.source.headSha;
            incomingDelivery = {
              ...priorDelivery,
              pr: {...priorDelivery.pr, state: 'merged'},
              mergedSource: verifiedMerge.source,
            };
          } else if (historicalMergeCandidate) {
            if (priorDelivery?.delivery !== 'pr' || priorDelivery.pr?.state !== 'open' || !priorDelivery.pr)
              return yield* fail(
                'delivery-conflict',
                'Historical PR completion needs its prior canonical open receipt.',
              );
            incomingDelivery = yield* Schema.decodeUnknownEffect(NativeCycleDeliverySchema, {
              onExcessProperty: 'error',
            })(request.delivery).pipe(
              Effect.mapError(() => fail('invalid-cycle', 'Invalid historical PR completion receipt.')),
            );
            const priorPr = priorDelivery.pr;
            const incomingPr = incomingDelivery.pr;
            if (!incomingPr || incomingDelivery.delivery !== 'pr' || incomingPr.state !== 'merged')
              return yield* fail('delivery-conflict', 'A published PR can only advance with its exact merged receipt.');
            const priorIdentity = {
              ...priorDelivery,
              pr: {...priorPr, state: 'open' as const},
              watch: undefined,
            };
            const incomingIdentity = {
              ...incomingDelivery,
              pr: {...incomingPr, state: 'open' as const},
              watch: undefined,
            };
            if (
              stableJson(priorIdentity) !== stableJson(incomingIdentity) ||
              priorDelivery.watch?.state !== 'active' ||
              incomingDelivery.watch?.state !== 'terminal' ||
              priorDelivery.watch.prUrl !== priorPr.url ||
              priorDelivery.watch.headSha !== proof.head ||
              incomingDelivery.watch.prUrl !== priorPr.url ||
              incomingDelivery.watch.consumerId !== priorDelivery.watch.consumerId ||
              incomingDelivery.watch.stateDir !== priorDelivery.watch.stateDir ||
              incomingDelivery.watch.consumerKind !== priorDelivery.watch.consumerKind
            )
              return yield* fail(
                'delivery-conflict',
                'Historical PR completion must preserve the exact published source, authority, and watch consumer.',
              );
            historicalMergedHead = incomingDelivery.watch.headSha;
            currentHead = proof.head;
            currentTree = proof.tree;
          } else {
            const source = nativeCycleLatestSnapshot(runtime, selected.id, proof.phaseHash);
            if (
              !source ||
              source.snapshot.tree !== proof.tree ||
              !nativeCycleCoverageAccepts(nativeCycleCoverage(runtime, source.snapshot))
            )
              return yield* fail(
                'review-pending',
                'Retain the current reviewed validation snapshot before publication.',
              );
            const liveHead = EffectString.trim(yield* git(repo, ['rev-parse', 'HEAD']));
            const current = yield* currentSnapshot(repo, source.snapshot, liveHead, selected);
            if (current.tree !== proof.tree) return yield* fail('source-drift', 'Publish the exact validated tree.');
            if (Effect2.pipe(yield* git(repo, ['rev-parse', 'HEAD^{tree}']), EffectString.trim) !== proof.tree)
              return yield* nativeRefusal('source-drift', 'Commit the exact validated tree, then deliver it.', {
                next: nativeNext.deliver({runId: request.runId, callerCwd: repo}, state.plan.delivery),
              });
            if (Effect2.pipe(yield* git(repo, ['branch', '--show-current']), EffectString.trim) !== selected.branch)
              return yield* fail('branch-drift', 'Publish from the declared phase branch.');
            if (
              EffectArray.some(
                runtime.snapshots,
                entry => entry.snapshot.phaseId === selected.id && !!entry.snapshot.sameLabelRebasedBaseIntegrationV1,
              )
            ) {
              const latest = EffectOption.getOrUndefined(
                EffectArray.findLast(runtime.snapshots, entry => entry.snapshot.phaseId === selected.id),
              );
              if (
                !latest ||
                latest.snapshot.phaseHash !== proof.phaseHash ||
                latest.snapshot.tree !== proof.tree ||
                !EffectArray.some(runtime.reviews, review => review.snapshotId === latest.snapshot.snapshotId) ||
                (latest.snapshot.sameLabelRebasedBaseIntegrationV1 && proof.head !== latest.snapshot.head)
              )
                return yield* fail('not-ready', 'Qualify and validate the current source review before publication.');
              const latestReview = EffectOption.getOrUndefined(
                EffectArray.findFirst(runtime.reviews, review => review.snapshotId === latest.snapshot.snapshotId),
              )!;
              if (
                EffectArray.some(
                  latestReview.report.findings,
                  finding =>
                    ['critical', 'important'].includes(finding.severity) && ['new', 'carried'].includes(finding.state),
                )
              )
                return yield* fail('review-blocked', 'Resolve the current source blockers before publication.');
              yield* currentSnapshot(repo, latest.snapshot, current.head, selected);
            }
            currentHead = current.head;
            currentTree = current.tree;
          }
          // A receipt's own publication is policy evidence too, so it is checked like the supplied one.
          const receiptPublication =
            request.command === 'record-delivery' && Predicate.isObject(request.delivery)
              ? request.delivery.publication
              : undefined;
          if (
            receiptPublication !== undefined &&
            request.publication !== undefined &&
            stableJson(receiptPublication) !== stableJson(request.publication)
          )
            return yield* fail('delivery-conflict', 'The receipt publication differs from the supplied publication.');
          const publication = request.publication ?? receiptPublication;
          if (state.plan.delivery === 'pr' && publication !== undefined)
            yield* from(() =>
              validateNativeCycleFeaturePublication(publication, {
                currentHead,
                team: stored.state.team ?? 'default',
              }),
            );
          if (request.command === 'publication-ready')
            return {status: 'ok', revision: stored.revision, head: currentHead, tree: currentTree};
          // A clean normal commit advances HEAD while retaining the reviewed tree.
          const accepted = {
            ...state,
            phases: {
              ...state.phases,
              [selected.id]: {...proof, head: currentHead, validation: {...proof.validation, head: currentHead}},
            },
          };
          let delivery: NativeCycleDelivery;
          if (historicalMergeCandidate || verifiedMerge) {
            if (!incomingDelivery)
              return yield* fail('delivery-conflict', 'The historical PR completion receipt was not verified.');
            delivery = incomingDelivery;
          } else {
            delivery = yield* bindNativeCycleDeliveryBase(repo, selected.baseBranch, request.delivery);
          }
          const terminalWatch = yield* CurrentNativeTerminalDeliveryWatch;
          const maintenance = yield* CurrentNativeMaintenanceProof;
          const evidence = delivery.watch?.evidence ?? '';
          const hasMaintenanceMarker = EffectString.includes(';maintenance-proof:')(evidence);
          const hasMergeProof = hasMergedWatchProofMarker(evidence);
          if (
            hasMergeProof &&
            (!terminalWatch || delivery.pr?.state !== 'merged' || delivery.watch?.state !== 'terminal')
          )
            return yield* fail('invalid-watch-receipt', 'Exact merge proof requires the guarded terminal watch route.');
          if (
            (hasMaintenanceMarker || maintenance) &&
            (!historicalMergeCandidate ||
              !terminalWatch ||
              !maintenance ||
              !EffectString.includes(maintenance.marker)(evidence))
          )
            return yield* nativeMaintenanceProofError(
              'Terminal maintenance evidence requires the verified workflow task route.',
            );
          let retargeted = verifiedMerge?.retargeted ?? false;
          if (delivery.delivery === 'pr' && !verifiedMerge) {
            const identity = yield* verifyNativeCyclePrDeliveryIdentity(repo, delivery, {
              requireEvidence: priorDelivery === undefined,
              allowMerged: delivery.pr?.state === 'merged',
              ...(historicalMergeCandidate && terminalWatch ? {historicalState: state, maintenance} : {}),
            });
            retargeted = identity.baseBranch !== delivery.pr?.baseBranch;
          }
          if (historicalMergeCandidate || verifiedMerge)
            yield* verifyNativeHistoricalDeliveryBase(repo, selected.baseBranch, delivery, retargeted);
          if (historicalMergedHead !== undefined) {
            // After the merge, the local branch can stand at any commit from the reviewed head to the merged head.
            const branchHead = Effect2.pipe(
              yield* git(repo, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${selected.branch}^{commit}`]),
              EffectString.trim,
            );
            if (
              !(yield* nativeCommitDescends(repo, currentHead, branchHead)) ||
              !(yield* nativeCommitDescends(repo, branchHead, historicalMergedHead))
            )
              return yield* fail(
                'source-drift',
                `Branch ${selected.branch} is at ${branchHead}, outside the reviewed range from ${currentHead} to the merged PR head ${historicalMergedHead}. Point the branch at a commit in that range, then retry.`,
              );
          } else if (delivery.delivery === 'pr' || delivery.pr?.baseRefBinding) {
            const source = nativeCycleLatestSnapshot(runtime, selected.id, proof.phaseHash);
            if (!source) return yield* fail('review-pending', 'The current reviewed source is unavailable.');
            const after = yield* currentSnapshot(repo, source.snapshot, currentHead, selected);
            if (
              after.head !== currentHead ||
              after.tree !== currentTree ||
              Effect2.pipe(yield* git(repo, ['branch', '--show-current']), EffectString.trim) !== selected.branch
            )
              return yield* fail('source-drift', 'Source changed during delivery base verification.');
          }
          const updated = yield* from(() => recordNativeCycleDelivery(accepted, selected.id, delivery));
          const beforeCommit = historicalMergeCandidate || hasMergeProof ? terminalWatch?.(delivery) : undefined;
          return {
            status: 'ok',
            revision: yield* save({...runtime, state: updated}, beforeCommit),
            next: nextNativeCycle(updated),
          };
        }
        if (request.command === 'learning-packet') {
          const selected = yield* from(getPhase);
          const proof = state.phases[selected.id];
          return {
            phaseId: selected.id,
            phaseHash: proof.phaseHash,
            status: proof.status,
            acceptance: proof.validation?.acceptance,
            attempts: EffectArray.map(
              EffectArray.filter(
                runtime.attempts,
                item =>
                  EffectOption.getOrUndefined(
                    EffectArray.findFirst(runtime.snapshots, entry => entry.snapshot.snapshotId === item.snapshotId),
                  )?.snapshot.phaseId === selected.id,
              ),
              ({id, status, message}) => ({id, status, message}),
            ),
            next: nextNativeCycle(state),
          };
        }
        if (request.command === 'closeout-packet') {
          if (nextNativeCycle(state).action !== 'complete')
            return yield* fail('plan-incomplete', 'Finish every current acceptance and delivery before closeout.');
          return {
            format: 'threadnote-native-cycle-closeout',
            version: 1,
            source: state.plan.source,
            completion: state.plan.completion,
            spec: state.plan.spec,
            phases: EffectArray.map(state.plan.phases, phase => ({
              id: phase.id,
              phaseHash: state.phases[phase.id].phaseHash,
              validation: state.phases[phase.id].validation,
              delivery: state.phases[phase.id].delivery,
            })),
          };
        }
        return yield* fail('invalid-request', 'Unsupported native cycle operation.');
      }),
    );
  });

/** Protocol3 opts into the bounded reader; legacy commands keep their existing admission semantics. */
export const runNativeCycle = <R>(
  config: RuntimeConfig,
  input: unknown,
  call: NativeAuthoringCall<R>,
  authoring: NativeAuthoringCall<R>,
) => {
  const operation = runNativeCycleRequest(config, input, call, authoring);
  return isJsonObject(input) && input.protocolVersion === 3
    ? withNativeCycleSameLabelQualificationBudget(operation)
    : operation;
};

export type NativeCycleServerSameLabelResolver = (source: {
  readonly runtime: NativeCycleRuntime;
  readonly plan: NativeCyclePlan;
  readonly phase: NativeCyclePlan['phases'][number];
  readonly prior: NativeCycleSnapshot;
  readonly currentBaseHead: string;
  readonly currentHead: string;
  readonly changedPaths: readonly string[];
}) => NativeCycleSameLabelRebasedBaseInput;

/** Server-only resolver runs under the existing native lock after the single current-base inventory capture. */
export const runNativeCycleServerSameLabel = <R>(
  config: RuntimeConfig,
  identity: {
    readonly runId: string;
    readonly generation: string;
    readonly expectedRevision: string;
    readonly phaseId: string;
    readonly snapshotId: string;
    readonly previous: string;
    readonly reason: string;
    readonly userAuthority: string;
  },
  resolve: NativeCycleServerSameLabelResolver,
  call: NativeAuthoringCall<R>,
  authoring: NativeAuthoringCall<R>,
) =>
  withNativeCycleSameLabelQualificationBudget(
    runNativeCycleRequest(
      config,
      {
        protocolVersion: 1,
        executorVersion: 1,
        action: 'cycle',
        command: 'snapshot',
        ...identity,
      },
      call,
      authoring,
      resolve,
    ),
  );
