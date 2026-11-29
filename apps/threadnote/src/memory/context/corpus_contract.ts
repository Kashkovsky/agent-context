import {Array as EffectArray, Schema, String as EffectString} from 'effect';

export const CORPUS_MAX_PACKET_BYTES = 16 * 1024;
export const CORPUS_MAX_OUTPUT_TOKENS = 2_048;
export const CORPUS_MAX_SECTION_BYTES = 16 * 1024;
export const CORPUS_MAX_DECISIONS_FILE_BYTES = 512 * 1024;
export const CORPUS_LEGACY_ARCHIVE_HOLD =
  'The legacy archive has live sources and no preservation proof. This run cannot accept new proof. Keep the journal and live sources. Use a fresh authorized run after you verify the active preservation memory.';

function boundedText(bytes: number) {
  return Schema.String.check(
    Schema.makeFilter(text => EffectString.trim(text).length > 0 && new TextEncoder().encode(text).byteLength <= bytes),
  );
}

const Support = Schema.Array(boundedText(128)).check(Schema.isMaxLength(32));
const CorpusSection = Schema.Struct({
  selector: boundedText(256),
  markdown: boundedText(CORPUS_MAX_SECTION_BYTES),
  support: Support,
});

const DecisionAction = Schema.Literals([
  'keep',
  'defer',
  'archive',
  'move',
  'rewrite',
  'consolidate',
  'propose-publication',
  'repair',
]);
const SectionEdits = Schema.Array(CorpusSection).check(Schema.isMaxLength(64));
const workerEvidence = {
  support: Support,
  rationale: boundedText(2_048),
};

export const CorpusWorkerDecisionSchema = Schema.Struct({
  action: DecisionAction,
  ...workerEvidence,
  sectionEdits: Schema.optionalKey(SectionEdits),
});

/** The local grammar requires every declared property. Declare edits only on the edit variant. */
export function corpusWorkerGrammar(actions: readonly CorpusDecision['action'][], evidenceIds: readonly string[]) {
  const needsEdits = (action: CorpusDecision['action']) => action === 'consolidate' || action === 'rewrite';
  const simple = EffectArray.filter(actions, action => !needsEdits(action));
  const edits = EffectArray.filter(actions, action => needsEdits(action) || action === 'propose-publication');
  const support = {type: 'array', maxItems: 32, items: {type: 'string', enum: evidenceIds}};
  const sectionEdits = {
    type: 'array',
    minItems: 1,
    maxItems: 64,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['selector', 'markdown', 'support'],
      properties: {selector: {type: 'string'}, markdown: {type: 'string'}, support},
    },
  };
  const shape = (allowed: readonly CorpusDecision['action'][], withEdits: boolean) => ({
    type: 'object',
    additionalProperties: false,
    required: ['action', 'support', 'rationale', ...(withEdits ? ['sectionEdits'] : [])],
    properties: {
      action: {type: 'string', enum: allowed},
      support,
      rationale: {type: 'string'},
      ...(withEdits ? {sectionEdits} : {}),
    },
  });
  const variants = [];
  if (simple.length > 0) variants.push(shape(simple, false));
  if (edits.length > 0) variants.push(shape(edits, true));
  return {oneOf: variants};
}

export const CorpusDecisionSchema = Schema.Struct({
  caseId: boundedText(128),
  evidenceRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  ...CorpusWorkerDecisionSchema.fields,
  targetUri: Schema.optionalKey(boundedText(4_096)),
  destination: Schema.optionalKey(boundedText(256)),
  sizeException: Schema.optionalKey(boundedText(2_048)),
  preservation: Schema.optionalKey(
    Schema.Struct({
      uri: boundedText(4_096),
      revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      query: boundedText(1_024),
    }),
  ),
});

export type CorpusDecision = typeof CorpusDecisionSchema.Type;
export type CorpusPreservation = NonNullable<CorpusDecision['preservation']>;
export type CorpusSectionEdit = typeof CorpusSection.Type;

export function corpusRequiresPreservation(category: string | undefined): boolean {
  return category === 'completed-workflow-scaffolding' || category === 'completed-handoff';
}

export interface CorpusEvidence {
  readonly id: string;
  readonly uri: string;
  readonly revision: string;
  readonly selector?: string;
  readonly content: string;
  readonly fromByte?: number;
  readonly kind?: 'code';
  readonly sourcePath?: string;
}

export function decodeCorpusDecision(input: unknown): CorpusDecision {
  return Schema.decodeUnknownSync(CorpusDecisionSchema, {onExcessProperty: 'error'})(input);
}

export function isCorpusDecision(input: unknown): input is CorpusDecision {
  try {
    decodeCorpusDecision(input);
    return true;
  } catch {
    return false;
  }
}
