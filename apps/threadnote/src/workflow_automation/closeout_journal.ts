import {Array as EffectArray} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {Schema} from 'effect';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {NativeAuthoringDocumentSchema} from '@threadnote/workflow-automations/authoring';
import {NativeCycleStateSchema} from '@threadnote/workflow-automations/cycle';
import {NativeCycleWaiverSchema, nativeCycleRuntimeLimits} from '@threadnote/workflow-automations/cycle-runtime';
import {nativeCycleSnapshotFileLimit} from '@threadnote/workflow-automations/cycle-review';
import {NativeCloseoutSaveReservationSchema} from '@threadnote/workflow-automations/native';
import {prepareNativeCloseout, NativeCloseoutProposalSchema} from '@threadnote/workflow-automations/closeout';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {decodeBoundedWorkflowJson} from '../workflow_memory/journal_codec.js';

export const nativeCloseoutCodec = 'threadnote-native-closeout-state-gzip-v1';

export async function decodeCloseoutImage<A>(text: string, decode: (value: unknown) => A, signal: AbortSignal) {
  const envelope: unknown = JSON.parse(text);
  return decode(
    envelope !== null && typeof envelope === 'object' && 'format' in envelope && envelope.format === nativeCloseoutCodec
      ? JSON.parse(await decodeBoundedWorkflowJson(text, nativeCloseoutCodec, signal))
      : envelope,
  );
}

const id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const gitObject = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u));
const reference = Schema.Struct({uri: text, memoryId: text, revision: digest});
const changedPaths = Schema.Array(text).check(Schema.isMaxLength(nativeCycleSnapshotFileLimit));
const ownedSchema = Schema.Struct({
  runId: id,
  generation: text,
  bindingId: digest,
  artifactKey: id,
  role: id,
  sourceRunId: id,
  uri: text,
  memoryId: text,
  revision: digest,
  operationId: id,
  destination: text,
});
const journalFields = {
  format: Schema.Literal('threadnote-native-closeout'),
  version: Schema.Literal(1),
  runId: id,
  generation: text,
  bindingId: digest,
  profile: Schema.Literals(['desktop', 'codex-cloud-personal', 'cursor-cloud-personal']),
  transactionId: digest,
  admissionEpoch: Schema.optionalKey(digest),
  cycleRuntimeDigest: Schema.optionalKey(digest),
  source: Schema.Struct({repo: text, head: gitObject, tree: gitObject}),
  cycle: NativeCycleStateSchema,
  plan: NativeAuthoringDocumentSchema,
  spec: Schema.optionalKey(NativeAuthoringDocumentSchema),
  proposal: NativeCloseoutProposalSchema,
  waivers: Schema.optionalKey(
    Schema.Array(NativeCycleWaiverSchema).check(Schema.isMaxLength(nativeCycleRuntimeLimits.waivers)),
  ),
  // The bounded rows that the admission rendered, never the raw snapshot lists.
  actualChanges: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        phaseId: id,
        drift: changedPaths,
        paths: changedPaths,
        more: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: nativeCycleSnapshotFileLimit})),
      }),
    ).check(Schema.isMaxLength(256)),
  ),
  owned: Schema.Array(ownedSchema).check(Schema.isMaxLength(4096)),
  documents: Schema.Array(
    Schema.Struct({
      key: id,
      body: Schema.String.check(Schema.isMaxLength(60000)),
      uri: text,
      relations: Schema.Array(Schema.Struct({type: Schema.Literal('references'), uri: text})).check(
        Schema.isMaxLength(16),
      ),
    }),
  ).check(Schema.isBetweenLength(1, 8192)),
  documentDigest: digest,
  outputs: Schema.Record(id, reference),
  archives: Schema.Record(text, reference),
  approvalDigest: Schema.optionalKey(digest),
  decision: Schema.optionalKey(Schema.Literals(['approve', 'defer', 'reject'])),
  publication: Schema.optionalKey(Schema.Unknown),
  status: Schema.Literals(['prepared', 'archiving', 'complete']),
} as const;
const qualificationSchema = Schema.Struct({
  source: Schema.Struct({repo: text, head: gitObject, tree: gitObject}),
  cycleRuntimeDigest: digest,
  affectedPhaseIds: Schema.Array(id).check(Schema.isBetweenLength(1, 128)),
  acceptedAttemptIds: Schema.Array(id).check(Schema.isMaxLength(512)),
  snapshotIds: Schema.Array(id).check(Schema.isMaxLength(256)),
});
const recoverySchema = Schema.Struct({
  reservation: Schema.optionalKey(NativeCloseoutSaveReservationSchema),
  acceptedAttemptIds: Schema.Array(id).check(Schema.isMaxLength(512)),
  snapshotIds: Schema.Array(id).check(Schema.isMaxLength(256)),
  carriedQualification: Schema.optionalKey(qualificationSchema),
});
const retiredSchema = Schema.Struct({...journalFields, status: Schema.Literal('superseded'), recovery: recoverySchema});
const journalSchema = Schema.Struct({
  ...journalFields,
  status: Schema.Literals(['admitting', 'prepared', 'archiving', 'complete', 'superseded']),
  history: Schema.optionalKey(Schema.Array(retiredSchema).check(Schema.isMaxLength(4))),
  recovery: Schema.optionalKey(recoverySchema),
});
export type Journal = typeof journalSchema.Type;
const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const hash = (value: unknown) => sha256HexSync(stableJson(value));
export const decodeJournal = (input: unknown): Journal => {
  const value = Schema.decodeUnknownSync(journalSchema, {onExcessProperty: 'error'})(input);
  if ((value.status === 'superseded') !== (value.recovery !== undefined))
    throw fail('invalid-closeout-state', 'A superseded admission must retain its exact reservation fence.');
  if (value.status === 'admitting' && (!value.admissionEpoch || !value.history?.length))
    throw fail('invalid-closeout-state', 'Readmission must retain its predecessor before reserving capacity.');
  if (value.status === 'admitting' && !value.cycleRuntimeDigest)
    throw fail('invalid-closeout-state', 'Readmission must retain its exact cycle runtime basis.');
  if (
    new Set([value.transactionId, ...EffectArray.map(value.history ?? [], item => item.transactionId)]).size !==
      1 + (value.history?.length ?? 0) ||
    EffectArray.some(
      value.history ?? [],
      item =>
        item.runId !== value.runId ||
        item.generation !== value.generation ||
        item.bindingId !== value.bindingId ||
        item.profile !== value.profile,
    )
  )
    throw fail('invalid-closeout-state', 'Retained admissions changed identity or reused a transaction.');
  for (const admission of [value, ...(value.history ?? [])]) {
    prepareNativeCloseout(
      admission.cycle,
      admission.plan,
      admission.proposal,
      admission.spec,
      admission.waivers,
      admission.actualChanges,
    );
    if (admission.documentDigest !== hash(admission.documents))
      throw fail('invalid-closeout-state', 'Admitted final document bytes changed.');
    if (
      admission.transactionId !==
        hash({
          runId: admission.runId,
          generation: admission.generation,
          source: admission.source,
          cycle: admission.cycle,
          proposal: admission.proposal,
          ...(admission.admissionEpoch ? {admissionEpoch: admission.admissionEpoch} : {}),
        }) ||
      EffectArray.some(
        admission.owned,
        item => !EffectString.startsWith('authoring-')(item.role) || item.sourceRunId !== item.runId,
      )
    )
      throw fail('invalid-closeout-state', 'Closeout intent or authoring ownership changed.');
    if (
      new Set(EffectArray.map(admission.owned, item => item.uri)).size !== admission.owned.length ||
      EffectArray.some(
        EffectRecord.keys(admission.archives),
        uri => !EffectArray.some(admission.owned, item => item.uri === uri),
      )
    )
      throw fail('invalid-closeout-state', 'Closeout history contains duplicate or unowned archives.');
    if (
      admission.status === 'superseded' &&
      (EffectRecord.keys(admission.outputs).length ||
        EffectRecord.keys(admission.archives).length ||
        admission.approvalDigest ||
        admission.decision ||
        admission.publication ||
        (admission.recovery?.reservation !== undefined &&
          admission.recovery.reservation.transactionId !== admission.transactionId))
    )
      throw fail('invalid-closeout-state', 'A superseded admission must retain a pristine exact reservation.');
    const carried = admission.recovery?.carriedQualification;
    if (
      carried &&
      (!admission.cycleRuntimeDigest ||
        carried.cycleRuntimeDigest !== admission.cycleRuntimeDigest ||
        hash(carried.source) !== hash(admission.source) ||
        new Set(carried.affectedPhaseIds).size !== carried.affectedPhaseIds.length ||
        EffectArray.some(
          carried.affectedPhaseIds,
          phaseId => !EffectArray.some(admission.cycle.plan.phases, phase => phase.id === phaseId),
        ) ||
        !EffectArray.some(
          value.history ?? [],
          predecessor =>
            hash(predecessor.recovery.acceptedAttemptIds) === hash(carried.acceptedAttemptIds) &&
            hash(predecessor.recovery.snapshotIds) === hash(carried.snapshotIds),
        ))
    )
      throw fail('invalid-closeout-state', 'Carried qualification differs from its retained admission basis.');
    if (
      admission.status === 'admitting' &&
      (EffectRecord.keys(admission.outputs).length ||
        EffectRecord.keys(admission.archives).length ||
        admission.approvalDigest ||
        admission.decision ||
        admission.publication)
    )
      throw fail('invalid-closeout-state', 'An uncommitted admission cannot contain lower effects.');
  }
  return value;
};
