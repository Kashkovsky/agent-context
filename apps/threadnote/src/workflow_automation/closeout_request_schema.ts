import {Effect, Schema} from 'effect';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {NativeCloseoutProposalSchema} from '@threadnote/workflow-automations/closeout';
import type {NativeCycleState} from '@threadnote/workflow-automations/cycle';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {decodeJournal} from './closeout_journal.js';
import {readNativeCloseoutJournal} from './closeout_store.js';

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
