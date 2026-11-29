import {Schema, String as EffectString} from 'effect';

export const CORPUS_MAX_PACKET_BYTES = 16 * 1024;
export const CORPUS_MAX_OUTPUT_TOKENS = 2_048;
export const CORPUS_MAX_SECTION_BYTES = 16 * 1024;
export const CORPUS_MAX_DECISIONS_FILE_BYTES = 512 * 1024;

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

export const CorpusDecisionSchema = Schema.Struct({
  caseId: boundedText(128),
  evidenceRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  action: Schema.Literals([
    'keep',
    'defer',
    'archive',
    'move',
    'rewrite',
    'consolidate',
    'propose-publication',
    'repair',
  ]),
  support: Support,
  rationale: boundedText(2_048),
  sectionEdits: Schema.optionalKey(Schema.Array(CorpusSection).check(Schema.isMaxLength(64))),
  targetUri: Schema.optionalKey(boundedText(4_096)),
  destination: Schema.optionalKey(boundedText(256)),
  sizeException: Schema.optionalKey(boundedText(2_048)),
});

export type CorpusDecision = typeof CorpusDecisionSchema.Type;
export type CorpusSectionEdit = typeof CorpusSection.Type;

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
