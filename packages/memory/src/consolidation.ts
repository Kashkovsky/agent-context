import {Array as EffectArray, Option as EffectOption} from 'effect';
import {isReadonlyArray} from '@threadnote/platform/readonly-array';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {Schema} from 'effect';
import {parseResourceId} from '@threadnote/store/resource-id';
import {
  assertMemoryDocumentSchemaWritable,
  declaresReviewedSupportHeader,
  MAX_MEMORY_RELATIONS,
  parseMemoryDocument,
  type MemoryRelation,
} from './document.js';
import {
  assertMemoryCodeCitation,
  formatMemoryCodeCitationLines,
  MAX_MEMORY_CODE_CITATIONS,
  type MemoryCodeCitationV1,
} from './code/citation.js';
import type {MemoryKind, MemoryStatus} from './types.js';
import type {TopicMaintenanceManifestV2, TopicMaintenanceCodeManifestV3} from './topic-maintenance.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

export interface ConsolidationSource {
  readonly uri: string;
  readonly revision: string;
  readonly memoryId?: string;
  readonly fragments: readonly string[];
  readonly codeCitations: readonly MemoryCodeCitationV1[];
  readonly relations: readonly MemoryRelation[];
}

/** A private corpus receipt stores reviewed evidence outside the canonical memory. */
export interface CorpusProvenanceReferenceV1 {
  readonly version: 1;
  readonly bodyHash: string;
  readonly receiptHash: string;
  readonly privateCitations?: true;
}

export const CorpusProvenanceReference = Schema.Struct({
  version: Schema.Literal(1),
  bodyHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  receiptHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  privateCitations: Schema.optionalKey(Schema.Literal(true)),
});

export function corpusProvenanceBodyHash(body: string, archived = false): string {
  const prefix = 'Archived original Threadnote memory.\n\n';
  const canonical = Effect.pipe(body, EffectString.replace(/\r\n?/gu, '\n'), EffectString.trim);
  return sha256HexSync(
    archived && EffectString.startsWith(prefix)(canonical) ? EffectString.slice(prefix.length)(canonical) : canonical,
  );
}

export function readCorpusProvenanceReference(
  value: unknown,
  body: string,
  archived = false,
): CorpusProvenanceReferenceV1 {
  const reference = Schema.decodeUnknownSync(CorpusProvenanceReference, {onExcessProperty: 'error'})(value);
  if (reference.bodyHash !== corpusProvenanceBodyHash(body, archived))
    throw new Error('Corpus provenance does not match the memory body.');
  return reference;
}
export interface ConsolidationSupport {
  readonly sourceUri: string;
  readonly fragment: number;
  readonly citationIds: readonly string[];
  readonly relationIndexes: readonly number[];
}
export interface ConsolidationReview {
  /** Exact final paragraph text: editing any paragraph requires a fresh review. */
  readonly section: string;
  readonly disposition: 'direct' | 'contextual' | 'unsupported' | 'unresolved';
  readonly supports: readonly ConsolidationSupport[];
}
export interface ConsolidationTarget {
  readonly kind: MemoryKind;
  readonly status: MemoryStatus;
  readonly project: string;
  readonly topic: string;
  readonly sourceAgentClient: string;
}
export interface ConsolidationOptions {
  readonly operationId: string;
  readonly cleanup: 'archive' | 'forget' | 'keep';
  readonly cleanupShared: boolean;
  readonly target: ConsolidationTarget;
}
export interface ConsolidationProvenance extends ConsolidationOptions {
  readonly version: 1;
  readonly bodyHash: string;
  readonly requestHash: string;
  readonly sources: readonly ConsolidationSource[];
  readonly reviews: readonly ConsolidationReview[];
}

export interface ConsolidationProvenanceV2 {
  readonly version: 2;
  readonly origin: ConsolidationProvenance;
  readonly originBody: string;
  readonly bodyHash: string;
  readonly requestHash: string;
  readonly acceptance: {
    readonly reviewId: string;
    readonly targetBeforeHash: string;
    readonly packetDigest: string;
    readonly observationRevision: string;
    readonly paragraphs: readonly {
      readonly ordinal: number;
      readonly originOrdinal: number;
      readonly hash: string;
      readonly evidence: 'origin' | 'reviewed-current';
      readonly citationIds: readonly string[];
    }[];
  };
}

export type ConsolidationReceipt = ConsolidationProvenance | ConsolidationProvenanceV2;

export const MAX_CONSOLIDATION_SOURCES = 16;
export const MAX_CONSOLIDATION_BYTES = 60 * 1024;
export const MAX_CONSOLIDATION_V2_BYTES = 128 * 1024;
const digest = /^[a-f0-9]{64}$/;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
function fail(message: string): never {
  throw new Error(`Consolidation review: ${message}`);
}
const strict = {onExcessProperty: 'error'} as const;
const CitationSchema = Schema.declare<MemoryCodeCitationV1>((value): value is MemoryCodeCitationV1 => {
  try {
    assertMemoryCodeCitation(value);
    return true;
  } catch {
    return false;
  }
});
const SourceSchema = Schema.Struct({
  uri: Schema.String,
  revision: Schema.String.check(Schema.isPattern(digest)),
  memoryId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  fragments: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  codeCitations: Schema.Array(CitationSchema).check(Schema.isMaxLength(8)),
  relations: Schema.Array(
    Schema.Struct({
      type: Schema.Literals(['depends_on', 'evidence_for', 'references', 'related_to', 'supersedes']),
      uri: Schema.String,
    }),
  ).check(Schema.isMaxLength(16)),
});
const ReviewSchema = Schema.Struct({
  section: Schema.String,
  disposition: Schema.Literals(['direct', 'contextual', 'unsupported', 'unresolved']),
  supports: Schema.Array(
    Schema.Struct({
      sourceUri: Schema.String,
      fragment: Schema.Int,
      citationIds: Schema.Array(Schema.String).check(Schema.isMaxLength(8)),
      relationIndexes: Schema.Array(Schema.Int).check(Schema.isMaxLength(16)),
    }),
  ).check(Schema.isMaxLength(16)),
});
export const ConsolidationTargetSchema = Schema.Struct({
  kind: Schema.Literals(['durable', 'handoff', 'incident', 'preference', 'smoke']),
  status: Schema.Literals(['active', 'archived', 'expired', 'superseded']),
  project: Schema.String,
  topic: Schema.String,
  sourceAgentClient: Schema.String,
});
const ProvenanceSchema = Schema.Struct({
  version: Schema.Literal(1),
  bodyHash: Schema.String,
  requestHash: Schema.String,
  operationId: Schema.String,
  cleanup: Schema.Literals(['archive', 'forget', 'keep']),
  cleanupShared: Schema.Boolean,
  target: ConsolidationTargetSchema,
  sources: Schema.Array(SourceSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  reviews: Schema.Array(ReviewSchema).check(Schema.isMaxLength(64)),
});
const ProvenanceV2Schema = Schema.Struct({
  version: Schema.Literal(2),
  origin: ProvenanceSchema,
  originBody: Schema.String,
  bodyHash: Schema.String,
  requestHash: Schema.String,
  acceptance: Schema.Struct({
    reviewId: Schema.String,
    targetBeforeHash: Schema.String,
    packetDigest: Schema.String,
    observationRevision: Schema.String,
    paragraphs: Schema.Array(
      Schema.Struct({
        ordinal: Schema.Int,
        originOrdinal: Schema.Int,
        hash: Schema.String,
        evidence: Schema.Literals(['origin', 'reviewed-current']),
        citationIds: Schema.Array(Schema.String).check(Schema.isMaxLength(8)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  }),
});

export function isConsolidationReceiptShape(value: unknown): value is ConsolidationReceipt {
  return Schema.is(ProvenanceSchema)(value) || Schema.is(ProvenanceV2Schema)(value);
}
/** Blank-line-delimited paragraphs, including Markdown headings and code blocks, are reviewed verbatim. */
export function consolidationSections(body: string): readonly string[] {
  const sections = EffectArray.filter(
    EffectArray.map(Effect.pipe(body, EffectString.trim, EffectString.split(/\n[\t ]*\n/)), section =>
      Effect.pipe(section, EffectString.trim),
    ),
    Boolean,
  );
  if (!sections.length || sections.length > 64 || bytes(body) > 32 * 1024)
    fail('draft must contain 1–64 paragraphs within 32 KiB.');
  return sections;
}

export function consolidationRevision(content: string): string {
  return sha256HexSync(content);
}

export function captureConsolidationSource(source: {
  readonly uri: string;
  readonly content: string;
}): ConsolidationSource {
  // Legacy capture cannot carry active, initial, or legacy reviewed-support provenance.
  if (declaresReviewedSupportHeader(source.content))
    fail(
      `source ${source.uri} has reviewed support that consolidation cannot preserve yet; use maintenance review/manual-preview instead.`,
    );
  assertMemoryDocumentSchemaWritable(source.content);
  const record = parseMemoryDocument(source.uri, source.content);
  if (!record || record.metadata.citationErrors?.length) fail(`source ${source.uri} has invalid evidence metadata.`);
  if (
    record.metadata.obsidianEvidence ||
    record.metadata.obsidianEvidenceError ||
    record.metadata.sourceEvidence ||
    record.metadata.sourceEvidenceError
  ) {
    fail(`source ${source.uri} has private evidence that consolidation cannot preserve yet.`);
  }
  const relationHeaders = EffectArray.filter(
    Effect.pipe(
      source.content
        // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native split limit truncates results; Effect String split has no limit parameter.
        .split(/\r?\n\r?\n/, 1)[0],
      EffectString.split(/\r?\n/),
    ),
    __effectArrayValue => !!(line => /^\s*relation\s*:/u.test(line))(__effectArrayValue),
  );
  if (relationHeaders.length !== (record.metadata.relations?.length ?? 0))
    fail(`source ${source.uri} has invalid relation metadata.`);
  const captured = {
    uri: record.uri,
    revision: consolidationRevision(source.content),
    ...(record.metadata.memoryId ? {memoryId: record.metadata.memoryId} : {}),
    fragments: consolidationSections(record.body),
    codeCitations: record.metadata.codeCitations ?? [],
    relations: record.metadata.relations ?? [],
  };
  validateSources([captured]);
  return captured;
}

export function reviewConsolidation(
  body: string,
  sources: readonly ConsolidationSource[],
  input: unknown,
  options: ConsolidationOptions,
) {
  const sections = consolidationSections(body);
  validateSources(sources);
  validateOptions(options);
  let reviews: readonly ConsolidationReview[];
  try {
    reviews = Schema.decodeUnknownSync(Schema.Array(ReviewSchema), strict)(input);
  } catch {
    return fail('invalid paragraph support decisions or evidence selectors.');
  }
  if (reviews.length !== sections.length) fail('every final paragraph needs an explicit evidence review.');
  const citations = new Map<string, MemoryCodeCitationV1>();
  const relations = new Map<string, MemoryRelation>();
  EffectArray.forEach(reviews, (review, index) => {
    if (
      !review ||
      review.section !== sections[index] ||
      !['direct', 'contextual', 'unsupported'].includes(review.disposition) ||
      !EffectArray.isArray(review.supports) ||
      review.supports.length > 16
    )
      fail(`paragraph ${index + 1} has missing or stale review bindings.`);
    if (review.disposition === 'unsupported' ? review.supports.length !== 0 : review.supports.length === 0)
      fail(`paragraph ${index + 1} needs applicable support or an explicit unsupported decision.`);
    for (const support of review.supports) {
      const source = EffectOption.getOrUndefined(
        EffectArray.findFirst(sources, source => source.uri === support.sourceUri),
      );
      if (
        !source ||
        !Number.isSafeInteger(support.fragment) ||
        support.fragment < 0 ||
        support.fragment >= source.fragments.length ||
        !EffectArray.isArray(support.citationIds) ||
        support.citationIds.length > 8 ||
        !EffectArray.isArray(support.relationIndexes) ||
        support.relationIndexes.length > 16
      )
        fail(`paragraph ${index + 1} selects invalid source evidence.`);
      for (const id of support.citationIds) {
        const citation = EffectOption.getOrUndefined(
          EffectArray.findFirst(source.codeCitations, citation => citation.id === id),
        );
        if (!citation) fail(`paragraph ${index + 1} selects unknown citation ${id}.`);
        if (review.disposition === 'direct') {
          const previous = citations.get(id);
          if (previous && JSON.stringify(previous) !== JSON.stringify(citation))
            fail(`conflicting captured provenance for citation ${id}; review the source anchors.`);
          citations.set(id, citation);
        }
      }
      for (const ordinal of support.relationIndexes) {
        const relation = source.relations[ordinal];
        if (!Number.isSafeInteger(ordinal) || ordinal < 0 || !relation)
          fail(`paragraph ${index + 1} selects unknown relation.`);
        if (review.disposition === 'direct') relations.set(`${relation.type} ${relation.uri}`, relation);
      }
    }
  });
  if (citations.size > MAX_MEMORY_CODE_CITATIONS)
    fail(
      `${citations.size} selected citations exceed the limit of ${MAX_MEMORY_CODE_CITATIONS}; deselect evidence or split the draft. Selected: ${EffectArray.join(
        EffectArray.map([...citations.values()], c => c.path),
        ', ',
      )}`,
    );
  if (relations.size > MAX_MEMORY_RELATIONS)
    fail(
      `${relations.size} selected relations exceed the limit of ${MAX_MEMORY_RELATIONS}; deselect evidence or split the draft.`,
    );
  const payload = {
    version: 1 as const,
    ...options,
    bodyHash: consolidationRevision(Effect.pipe(body, EffectString.trim)),
    sources,
    reviews,
  };
  const provenance: ConsolidationProvenance = {...payload, requestHash: sha256HexSync(JSON.stringify(payload))};
  if (bytes(JSON.stringify(provenance)) > MAX_CONSOLIDATION_BYTES)
    fail('captured provenance exceeds 60 KiB; use fewer sources or split the draft.');
  return {
    codeCitations: [...citations.values()].sort((a, b) => Effect.pipe(a.id, EffectString.localeCompare(b.id))),
    relations: [...relations.values()].sort((a, b) =>
      Effect.pipe(`${a.type} ${a.uri}`, EffectString.localeCompare(`${b.type} ${b.uri}`)),
    ),
    provenance,
  };
}

function validateOptions(options: ConsolidationOptions): void {
  if (
    !options ||
    typeof options.operationId !== 'string' ||
    !/^[a-zA-Z0-9-]{1,80}$/.test(options.operationId) ||
    !['archive', 'forget', 'keep'].includes(options.cleanup) ||
    typeof options.cleanupShared !== 'boolean'
  )
    fail('invalid operation receipt.');
  const t = options.target;
  Schema.decodeSync(ConsolidationTargetSchema, strict)(t);
  if (EffectArray.some([t.project, t.topic, t.sourceAgentClient], value => bytes(value) > 512))
    fail('invalid target receipt.');
}

function validateSources(sources: readonly ConsolidationSource[]): void {
  Schema.decodeSync(Schema.Array(SourceSchema), strict)(sources);
  if (
    !isReadonlyArray(sources) ||
    sources.length < 1 ||
    sources.length > MAX_CONSOLIDATION_SOURCES ||
    new Set(EffectArray.map(sources, s => s.uri)).size !== sources.length
  )
    fail('select 1–16 distinct source revisions.');
  for (const source of sources) {
    if (
      !source ||
      typeof source.uri !== 'string' ||
      parseResourceId(source.uri).canonicalUri !== source.uri ||
      !digest.test(source.revision) ||
      !EffectArray.isArray(source.fragments) ||
      source.fragments.length < 1 ||
      source.fragments.length > 64 ||
      EffectArray.some(
        source.fragments,
        (fragment: unknown) =>
          typeof fragment !== 'string' || !Effect.pipe(fragment, EffectString.trim) || bytes(fragment) > 32 * 1024,
      ) ||
      !EffectArray.isArray(source.codeCitations) ||
      !EffectArray.isArray(source.relations) ||
      source.relations.length > 16
    )
      fail('invalid captured source revision.');
    formatMemoryCodeCitationLines(source.codeCitations);
    for (const relation of source.relations)
      if (
        !relation ||
        !['depends_on', 'evidence_for', 'references', 'related_to', 'supersedes'].includes(relation.type) ||
        typeof relation.uri !== 'string' ||
        parseResourceId(relation.uri).canonicalUri !== relation.uri
      )
        fail('invalid captured relation.');
  }
}

/** Derivation is separate from active evidence, but its binding must still describe the stored body. */
export function validateConsolidationProvenance(
  value: unknown,
  body: string,
  archived = false,
): ReturnType<typeof reviewConsolidation> {
  const provenance = Schema.decodeUnknownSync(ProvenanceSchema, strict)(value);
  let effectiveBody = body;
  // Lifecycle archives can themselves be archived; their fixed wrapper adds no reviewed claim.
  while (
    archived &&
    provenance.bodyHash !== consolidationRevision(Effect.pipe(effectiveBody, EffectString.trim)) &&
    Effect.pipe(effectiveBody, EffectString.startsWith('Archived original Threadnote memory.\n\n'))
  ) {
    effectiveBody = Effect.pipe(effectiveBody, EffectString.slice('Archived original Threadnote memory.\n\n'.length));
  }
  if (
    !provenance ||
    provenance.version !== 1 ||
    !digest.test(provenance.bodyHash) ||
    !digest.test(provenance.requestHash) ||
    provenance.bodyHash !== consolidationRevision(Effect.pipe(effectiveBody, EffectString.trim))
  )
    fail('persisted derivation is malformed or bound to a different body; review the edited draft.');
  const result = reviewConsolidation(effectiveBody, provenance.sources, provenance.reviews, {
    operationId: provenance.operationId,
    cleanup: provenance.cleanup,
    cleanupShared: provenance.cleanupShared,
    target: provenance.target,
  });
  if (result.provenance.requestHash !== provenance.requestHash)
    fail('persisted receipt differs from reviewed provenance.');
  return result;
}

/** Preserve the original note derivation while binding one replaceable reviewed code-support layer. */
export function buildConsolidationProvenanceV2(
  previous: ConsolidationReceipt,
  previousBody: string,
  body: string,
  manifest: TopicMaintenanceManifestV2 | TopicMaintenanceCodeManifestV3,
  acceptance: Omit<ConsolidationProvenanceV2['acceptance'], 'paragraphs'>,
): ConsolidationProvenanceV2 {
  const origin = previous.version === 1 ? previous : previous.origin;
  const originBody = previous.version === 1 ? previousBody : previous.originBody;
  validateConsolidationProvenance(origin, originBody);
  if (previous.version === 2) validateConsolidationProvenanceV2(previous, previousBody);
  const sections = consolidationSections(body);
  const originalSections = consolidationSections(originBody);
  if (sections.length !== originalSections.length || manifest.paragraphs.length !== sections.length)
    fail('maintenance must preserve the original paragraph geometry.');
  const paragraphs = EffectArray.map(sections, (section, ordinal) => {
    const review = origin.reviews[ordinal];
    const citationIds = manifest.paragraphs[ordinal].citationIds;
    const oldIds = [...new Set(EffectArray.flatMap(review.supports, support => support.citationIds))].sort();
    const evidence =
      section === review.section && JSON.stringify([...citationIds].sort()) === JSON.stringify(oldIds)
        ? ('origin' as const)
        : ('reviewed-current' as const);
    return {
      ordinal,
      originOrdinal: ordinal,
      hash: consolidationRevision(section),
      evidence,
      citationIds,
    };
  });
  const payload = {
    version: 2 as const,
    origin,
    originBody,
    bodyHash: consolidationRevision(Effect.pipe(body, EffectString.trim)),
    acceptance: {...acceptance, paragraphs},
  };
  const receipt: ConsolidationProvenanceV2 = {...payload, requestHash: sha256HexSync(JSON.stringify(payload))};
  validateConsolidationProvenanceV2(receipt, body);
  return receipt;
}

export function validateConsolidationProvenanceV2(value: unknown, body: string): ConsolidationProvenanceV2 {
  const receipt = Schema.decodeUnknownSync(ProvenanceV2Schema, strict)(value);
  // Keep the original ordering used by the reviewed provenance digest.
  if (!Schema.is(ProvenanceV2Schema)(value)) fail('maintenance provenance has an invalid shape.');
  const stored = value;
  if (bytes(JSON.stringify(receipt)) > MAX_CONSOLIDATION_V2_BYTES)
    fail('maintenance provenance exceeds the 128 KiB limit.');
  if (bytes(receipt.originBody) > 32 * 1024 || receipt.originBody.length === 0)
    fail('maintenance origin body is missing or oversized.');
  validateConsolidationProvenance(receipt.origin, receipt.originBody);
  const sections = consolidationSections(body);
  if (
    sections.length !== consolidationSections(receipt.originBody).length ||
    receipt.bodyHash !== consolidationRevision(Effect.pipe(body, EffectString.trim)) ||
    !digest.test(receipt.bodyHash) ||
    !digest.test(receipt.requestHash) ||
    !digest.test(receipt.acceptance.targetBeforeHash) ||
    !digest.test(receipt.acceptance.packetDigest) ||
    !digest.test(receipt.acceptance.observationRevision) ||
    !/^review-[a-z0-9-]{1,80}$/u.test(receipt.acceptance.reviewId) ||
    receipt.acceptance.paragraphs.length !== sections.length
  )
    fail('maintenance derivation is stale or malformed.');
  for (const [ordinal, paragraph] of receipt.acceptance.paragraphs.entries()) {
    const originReview = receipt.origin.reviews[ordinal];
    const oldIds = [...new Set(EffectArray.flatMap(originReview.supports, support => support.citationIds))].sort();
    if (
      paragraph.ordinal !== ordinal ||
      paragraph.originOrdinal !== ordinal ||
      paragraph.hash !== consolidationRevision(sections[ordinal]) ||
      new Set(paragraph.citationIds).size !== paragraph.citationIds.length ||
      EffectArray.some(paragraph.citationIds, id => !/^tncc_[a-f0-9]{40}$/u.test(id)) ||
      (paragraph.evidence === 'origin' &&
        (sections[ordinal] !== originReview.section ||
          JSON.stringify([...paragraph.citationIds].sort()) !== JSON.stringify(oldIds))) ||
      (paragraph.evidence === 'reviewed-current' && paragraph.citationIds.length === 0)
    )
      fail(`maintenance paragraph ${ordinal + 1} has invalid origin or current support.`);
  }
  const payload = {
    version: stored.version,
    origin: stored.origin,
    originBody: stored.originBody,
    bodyHash: stored.bodyHash,
    acceptance: stored.acceptance,
  };
  if (receipt.requestHash !== sha256HexSync(JSON.stringify(payload)))
    fail('maintenance receipt differs from reviewed provenance.');
  return stored;
}

export function validateConsolidationV2ActiveEvidence(
  receipt: ConsolidationProvenanceV2,
  manifest: TopicMaintenanceManifestV2 | TopicMaintenanceCodeManifestV3,
  citations: readonly MemoryCodeCitationV1[],
  relations: readonly MemoryRelation[],
): void {
  const origin = validateConsolidationProvenance(receipt.origin, receipt.originBody);
  if (JSON.stringify(relations) !== JSON.stringify(origin.relations))
    fail('maintenance changed original reviewed relations.');
  if (manifest.paragraphs.length !== receipt.acceptance.paragraphs.length)
    fail('maintenance manifest and derivation paragraph counts differ.');
  for (const [ordinal, paragraph] of receipt.acceptance.paragraphs.entries())
    if (JSON.stringify(paragraph.citationIds) !== JSON.stringify(manifest.paragraphs[ordinal].citationIds))
      fail(`maintenance paragraph ${ordinal + 1} cites different reviewed support.`);
  const required = new Set([
    ...EffectArray.map(origin.codeCitations, citation => citation.id),
    ...manifest.originCitationIds,
    ...EffectArray.flatMap(manifest.paragraphs, paragraph => paragraph.citationIds),
    ...EffectArray.map(manifest.additionalDependencies, dependency => dependency.citationId),
    ...EffectArray.map(manifest.acceptedSources, source => source.acceptedCitationId),
  ]);
  const actual = new Map(EffectArray.map(citations, citation => [citation.id, citation]));
  if (required.size !== citations.length || required.size > MAX_MEMORY_CODE_CITATIONS)
    fail('maintenance active citation union exceeds eight or differs from reviewed support.');
  for (const id of required) if (!actual.has(id)) fail('maintenance omitted a reviewed citation.');
  for (const original of origin.codeCitations)
    if (JSON.stringify(actual.get(original.id)) !== JSON.stringify(original))
      fail('maintenance changed immutable original code evidence.');
}
