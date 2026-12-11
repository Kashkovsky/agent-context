import {Effect, FileSystem, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {runCommandEffect} from '@threadnote/platform/command';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {NativeCloseoutProposalSchema} from '@threadnote/workflow-automations/closeout';
import type {NativeCycleState} from '@threadnote/workflow-automations/cycle';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {decodeJournal} from './closeout_journal.js';
import {readNativeCloseoutJournal} from './closeout_store.js';
import {nativeCommitDescends} from './cycle_delivery.js';
import {captureNativeCycleSource} from './cycle_git.js';

export {decodeJournal, type Journal} from './closeout_journal.js';

const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const nativeCloseoutRequestSchema = Schema.Struct({
  protocolVersion: Schema.Literal(1),
  executorVersion: Schema.Literal(1),
  action: Schema.Literal('closeout'),
  command: Schema.Literals([
    'schema',
    'validation-input',
    'prepare',
    'inspect',
    'recover',
    'finish',
    'publication-preview',
    'publication-approve',
  ]),
  runId: id,
  generation: text,
  proposal: Schema.optionalKey(NativeCloseoutProposalSchema),
  expectedRevision: Schema.optionalKey(Schema.NullOr(digest)),
  approvalDigest: Schema.optionalKey(digest),
  decision: Schema.optionalKey(Schema.Literals(['approve', 'defer', 'reject'])),
  approvalEvidence: Schema.optionalKey(text),
});
const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const hash = (value: unknown) => sha256HexSync(stableJson(value));
/** Read the exact admitted transaction without mutating its journal. */
export const readNativeCloseoutJobBasis = Effect.fn('workflowAutomation.closeoutJobBasis')(function* (
  config: RuntimeConfig,
  runId: string,
  generation: string,
) {
  const saved = yield* readNativeCloseoutJournal(config, runId, decodeJournal);
  if (
    !saved ||
    saved.state.generation !== generation ||
    saved.state.status === 'superseded' ||
    saved.state.status === 'admitting'
  )
    return yield* fail('closeout-not-prepared', 'Prepare this exact closeout transaction before submitting finish.');
  return {
    bindingId: saved.state.bindingId,
    transactionId: saved.state.transactionId,
    admissionEpoch: saved.state.admissionEpoch,
    source: saved.state.source,
    codeRefs: saved.state.proposal.architecture.codeRefs,
  };
});

/** Stable for one admission, including the interval after a fence and before readmission. */
export const readNativeCloseoutJobEpoch = Effect.fn('workflowAutomation.closeoutJobEpoch')(function* (
  config: RuntimeConfig,
  runId: string,
  generation: string,
  command: 'prepare' | 'finish',
) {
  const saved = yield* readNativeCloseoutJournal(config, runId, decodeJournal);
  if (saved && saved.state.generation !== generation)
    return yield* fail('job-closeout-drift', 'The closeout generation changed.');
  if (command === 'finish') {
    if (!saved || saved.state.status === 'superseded' || saved.state.status === 'admitting')
      return yield* fail('closeout-not-prepared', 'Prepare the active closeout admission first.');
    return saved.state.admissionEpoch;
  }
  return saved?.state.status === 'superseded'
    ? hash({supersededRevision: saved.revision})
    : saved?.state.admissionEpoch;
});

/**
 * The delivered head of a merged PR cycle. Closeout pins this commit, so the checkout can move on after the merge.
 * It is the merged receipt's verified head, which the merged-source check accepts as closeout source.
 */
export const nativeCloseoutPinnedHead = (cycle: NativeCycleState): string | undefined => {
  if (cycle.plan.delivery !== 'pr') return undefined;
  const receipt = cycle.phases[cycle.plan.phases.at(-1)?.id ?? '']?.delivery;
  return receipt?.pr?.state === 'merged' ? (receipt.mergedSource?.headSha ?? receipt.headSha) : undefined;
};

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
      message: `Closeout source commit ${commit} is not in ${root}. Run git -C ${root} fetch origin ${commit}, then retry.`,
    });
  return {repo: root, head: commit, tree};
});

/**
 * Selects the closeout source. After a merged PR the source is anchored to a commit: the clean live HEAD when it is or
 * descends from the delivered head, otherwise the delivered commit itself. Other deliveries use the live checkout.
 */
export const captureNativeCloseoutSource = Effect.fn('workflowAutomation.closeout.captureSource')(function* (
  repo: string,
  pinned: string | undefined,
) {
  if (!pinned) {
    const captured = yield* captureNativeCycleSource(repo, 'HEAD');
    return {
      repo: captured.repo,
      head: captured.head,
      tree: captured.tree,
      pinned: false,
      clean: captured.tree === captured.baseTree,
    };
  }
  const live = yield* Effect.result(captureNativeCycleSource(repo, 'HEAD'));
  if (
    live._tag === 'Success' &&
    live.success.tree === live.success.baseTree &&
    (yield* nativeCommitDescends(live.success.repo, pinned, live.success.head).pipe(Effect.orElseSucceed(() => false)))
  )
    return {repo: live.success.repo, head: live.success.head, tree: live.success.tree, pinned: true, clean: true};
  return {...(yield* captureNativeCloseoutCommit(repo, pinned)), pinned: true, clean: true};
});

/** Observes an admitted closeout source again: its anchored commit after a merged PR, otherwise the live checkout. */
export const observeNativeCloseoutSource = (
  cycle: NativeCycleState,
  source: {readonly repo: string; readonly head: string},
) =>
  nativeCloseoutPinnedHead(cycle)
    ? captureNativeCloseoutCommit(source.repo, source.head)
    : captureNativeCycleSource(source.repo, 'HEAD');
