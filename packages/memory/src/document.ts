import {Array as EffectArray} from 'effect';
import {
  MAX_REVIEWED_MEMORY_SUPPORT_BYTES,
  REVIEWED_MEMORY_SUPPORT_HEADER,
  validateReviewedMemorySupport,
  type ReviewedMemorySupportV1,
} from './reviewed-support.js';
import type {MemoryKind, MemoryStatus} from './types.js';
import {
  MAX_TOPIC_MAINTENANCE_BYTES,
  validateTopicMaintenanceManifest,
  type TopicMaintenanceManifest,
} from './topic-maintenance.js';
import {
  MAX_CONSOLIDATION_BYTES,
  MAX_CONSOLIDATION_V2_BYTES,
  readCorpusProvenanceReference,
  validateConsolidationProvenance,
  validateConsolidationProvenanceV2,
  validateConsolidationV2ActiveEvidence,
  type ConsolidationReceipt,
  type CorpusProvenanceReferenceV1,
} from './consolidation.js';
import {parseResourceId} from '@threadnote/store/resource-id';
import {
  serializeSourceEvidenceCitation,
  validSourceEvidenceCitation,
  type SourceEvidenceCitationV1,
} from '@threadnote/store/source-evidence-citation';
import {
  assertMemorySchemaWritable,
  formatMemoryCodeCitationLines,
  isMemoryCodeCitationSchemaVersion,
  MEMORY_CODE_CITATION_HEADER,
  MAX_SUPPORTED_MEMORY_SCHEMA_VERSION,
  parseMemoryCodeCitationHeaders,
  type MemoryCodeCitationError,
  type MemoryCodeCitationV1,
} from './code/citation.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import {Option as EffectOption} from 'effect';

export type MemoryAuthority = 'agent_generated' | 'canonical_repo' | 'external' | 'reviewed_shared' | 'user_approved';

export type MemoryTrust = 'approved' | 'inferred' | 'untrusted';

export type MemoryVisibility = 'external' | 'personal' | 'shared';

export interface MemoryObsidianEvidenceV1 {
  readonly version: 1;
  readonly sourceId: string;
  readonly sourceInstanceId: string;
  readonly vaultHash: string;
  readonly accessHash: string;
  readonly noteId: string;
  readonly relativePath: string;
  readonly revisionHash: string;
  readonly sanitizerVersion: string;
  readonly fragmentHash: string;
  readonly fragmentStart: number;
  readonly fragmentEnd: number;
  readonly pinId: string;
  readonly expiresAt: string;
}

const EVIDENCE_HEADER = 'obsidian_evidence';
const SOURCE_EVIDENCE_HEADER = 'source_evidence';
const TOPIC_MAINTENANCE_HEADER = 'topic_maintenance';
const MAX_MEMORY_OBSIDIAN_EVIDENCE_BYTES = 4096;
const HASH_PATTERN = /^[a-f0-9]{64}$/u;
const UUID_PATTERN = /^[a-f0-9-]{36}$/u;

export function validMemoryObsidianEvidence(value: unknown): value is MemoryObsidianEvidenceV1 {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<MemoryObsidianEvidenceV1>;
  return (
    entry.version === 1 &&
    typeof entry.sourceId === 'string' &&
    /^[a-z0-9][a-z0-9._-]{0,127}$/u.test(entry.sourceId) &&
    typeof entry.sourceInstanceId === 'string' &&
    UUID_PATTERN.test(entry.sourceInstanceId) &&
    typeof entry.vaultHash === 'string' &&
    HASH_PATTERN.test(entry.vaultHash) &&
    typeof entry.accessHash === 'string' &&
    HASH_PATTERN.test(entry.accessHash) &&
    typeof entry.noteId === 'string' &&
    UUID_PATTERN.test(entry.noteId) &&
    typeof entry.relativePath === 'string' &&
    entry.relativePath.length > 0 &&
    entry.relativePath.length <= 4096 &&
    !Effect.pipe(entry.relativePath, EffectString.startsWith('/')) &&
    !EffectArray.some(
      Effect.pipe(entry.relativePath, EffectString.split('/')),
      segment => !segment || segment === '.' || segment === '..',
    ) &&
    typeof entry.revisionHash === 'string' &&
    HASH_PATTERN.test(entry.revisionHash) &&
    typeof entry.sanitizerVersion === 'string' &&
    entry.sanitizerVersion === 'scrubber-redact-v1' &&
    typeof entry.fragmentHash === 'string' &&
    HASH_PATTERN.test(entry.fragmentHash) &&
    Number.isSafeInteger(entry.fragmentStart) &&
    entry.fragmentStart! >= 0 &&
    Number.isSafeInteger(entry.fragmentEnd) &&
    entry.fragmentEnd! > entry.fragmentStart! &&
    typeof entry.pinId === 'string' &&
    UUID_PATTERN.test(entry.pinId) &&
    typeof entry.expiresAt === 'string' &&
    Number.isFinite(Date.parse(entry.expiresAt))
  );
}

function serializeMemoryObsidianEvidence(value: unknown): string {
  if (!validMemoryObsidianEvidence(value)) throw new Error('Invalid Obsidian evidence citation metadata.');
  const serialized = JSON.stringify(value);
  if (new TextEncoder().encode(serialized).byteLength > MAX_MEMORY_OBSIDIAN_EVIDENCE_BYTES) {
    throw new Error('Obsidian evidence citation metadata exceeds the 4096-byte limit.');
  }
  return serialized;
}

export const MEMORY_RELATION_TYPES = ['depends_on', 'evidence_for', 'references', 'related_to', 'supersedes'] as const;

export const MAX_MEMORY_RELATIONS = 16;

export type MemoryRelationType = (typeof MEMORY_RELATION_TYPES)[number];

export interface MemoryRelation {
  readonly type: MemoryRelationType;
  readonly uri: string;
}

export interface MemoryMetadata {
  readonly archivedFrom?: string;
  readonly authority?: MemoryAuthority;
  readonly candidateId?: string;
  /** Immutable capture-time code evidence; validation receipts are never persisted here. */
  readonly codeCitations?: readonly MemoryCodeCitationV1[];
  /** Closed parse/bounds errors that force precise freshness to abstain. */
  readonly citationErrors?: readonly MemoryCodeCitationError[];
  /** Reviewed derivation history; active dependencies remain in codeCitations/relations. */
  readonly consolidation?: ConsolidationReceipt;
  readonly consolidationError?: string;
  readonly corpusProvenance?: CorpusProvenanceReferenceV1;
  readonly corpusProvenanceError?: boolean;
  readonly createdAt?: string;
  readonly evidence?: readonly string[];
  /** Private, immutable imported-note evidence identity; historical text lives in a bounded pin. */
  readonly obsidianEvidence?: MemoryObsidianEvidenceV1;
  readonly obsidianEvidenceError?: boolean;
  /** Private immutable external source evidence; supporting text lives in a bounded pin. */
  readonly sourceEvidence?: SourceEvidenceCitationV1;
  readonly sourceEvidenceError?: boolean;
  readonly reviewedSupport?: ReviewedMemorySupportV1;
  readonly reviewedSupportError?: string;
  readonly topicMaintenance?: TopicMaintenanceManifest;
  readonly topicMaintenanceError?: string;
  readonly kind: MemoryKind;
  readonly keywords?: readonly string[];
  readonly lastReviewed?: string;
  readonly memoryId?: string;
  /** Opaque maintainer label; it is never an authorization or organization identity. */
  readonly owner?: string;
  readonly project?: string;
  /** Canonical ISO calendar date (legacy) or instant for maintenance review. */
  readonly reviewAfter?: string;
  readonly references?: readonly string[];
  readonly relations?: readonly MemoryRelation[];
  readonly schemaVersion?: number;
  readonly sourceHash?: string;
  readonly sourceAgentClient: string;
  readonly sourceCommit?: string;
  readonly sourceObservedAt?: string;
  readonly sourceSessionId?: string;
  readonly status: MemoryStatus;
  readonly supersedes?: string;
  readonly timestamp: string;
  readonly topic?: string;
  readonly trust?: MemoryTrust;
  readonly updatedAt?: string;
  readonly validFrom?: string;
  readonly validTo?: string;
  readonly visibility?: MemoryVisibility;
  /** POSIX, repo-relative package/app root; absent means repo-wide. */
  readonly workspaceScope?: string;
}

export interface MemoryRecord {
  readonly body: string;
  readonly content: string;
  readonly headerTitle: 'MEMORY' | 'HANDOFF';
  readonly metadata: MemoryMetadata;
  readonly uri: string;
}

const HEADER_LINE_BREAK = /[\r\n]/;
const AUTHORITY_LEVEL: Readonly<Record<MemoryAuthority, number>> = {
  external: 0,
  agent_generated: 1,
  reviewed_shared: 2,
  user_approved: 3,
  canonical_repo: 4,
};
const TRUST_LEVEL: Readonly<Record<MemoryTrust, number>> = {
  untrusted: 0,
  inferred: 1,
  approved: 2,
};

export function parseMemoryDocument(uri: string, content: string): MemoryRecord | undefined {
  const trimmed = Effect.pipe(content, EffectString.trim);
  if (!trimmed) {
    return undefined;
  }
  const parseable = normalizeMemoryDocumentLineEndings(trimmed);
  const separatorIndex = Effect.pipe(
    parseable,
    EffectString.indexOf('\n\n'),
    Effect.Option.getOrElse(() => -1),
  );
  const header = separatorIndex === -1 ? parseable : Effect.pipe(parseable, EffectString.slice(0, separatorIndex));
  const body =
    separatorIndex === -1
      ? ''
      : Effect.pipe(
          stripLegacyMemoryFieldsTrailer(Effect.pipe(parseable, EffectString.slice(separatorIndex + 2))),
          EffectString.trim,
        );
  const lines = Effect.pipe(header, EffectString.split('\n'));
  const firstLine = Effect.pipe(lines[0], effectOptionalString =>
    effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
  );
  if (firstLine !== 'MEMORY' && firstLine !== 'HANDOFF') {
    return undefined;
  }
  const kind =
    parseMemoryKind(memoryHeaderValueFromLines(lines, 'kind')) ?? (firstLine === 'HANDOFF' ? 'handoff' : undefined);
  if (!kind) {
    return undefined;
  }
  const schemaVersion = parseSchemaVersion(memoryHeaderValueFromLines(lines, 'schema_version'));
  const status = parseMemoryStatus(memoryHeaderValueFromLines(lines, 'status')) ?? 'active';
  const corpusProvenanceLines = EffectArray.filter(lines, line => /^\s*corpus_provenance\s*:/iu.test(line));
  let corpusProvenance: CorpusProvenanceReferenceV1 | undefined;
  if (
    corpusProvenanceLines.length === 1 &&
    schemaVersion === MAX_SUPPORTED_MEMORY_SCHEMA_VERSION &&
    memoryHeaderValueFromLines(lines, 'visibility') === 'personal'
  ) {
    const line = corpusProvenanceLines[0];
    if (EffectString.startsWith('corpus_provenance: ')(line) && line.length <= 256) {
      try {
        corpusProvenance = readCorpusProvenanceReference(
          JSON.parse(EffectString.slice('corpus_provenance: '.length)(line)),
          body,
          status === 'archived',
        );
      } catch {
        corpusProvenance = undefined;
      }
    }
  }
  const codeCitationMetadata = parseMemoryCodeCitationHeaders(
    memoryCodeCitationHeaderValues(lines),
    canonicalCodeCitationSchemaVersion(lines, schemaVersion),
  );
  const evidenceLines = EffectArray.filter(
    lines,
    __effectArrayValue2 => !!(line => /^\s*obsidian_evidence\s*:/u.test(line))(__effectArrayValue2),
  );
  const evidenceValue =
    evidenceLines.length === 1 &&
    Effect.pipe(evidenceLines[0], effectOptionalString =>
      effectOptionalString == null
        ? undefined
        : Effect.pipe(effectOptionalString, EffectString.startsWith(`${EVIDENCE_HEADER}: `)),
    )
      ? Effect.pipe(evidenceLines[0], EffectString.slice(EVIDENCE_HEADER.length + 2))
      : undefined;
  let obsidianEvidence: MemoryObsidianEvidenceV1 | undefined;
  if (
    (schemaVersion === 7 ||
      schemaVersion === 8 ||
      schemaVersion === 9 ||
      schemaVersion === 10 ||
      schemaVersion === MAX_SUPPORTED_MEMORY_SCHEMA_VERSION) &&
    evidenceValue
  ) {
    try {
      const parsed: unknown = JSON.parse(evidenceValue);
      if (validMemoryObsidianEvidence(parsed) && serializeMemoryObsidianEvidence(parsed) === evidenceValue) {
        obsidianEvidence = parsed;
      }
    } catch {
      // Invalid citation metadata remains visible as an error and blocks rewrites/sharing.
    }
  }
  const sourceEvidenceLines = EffectArray.filter(
    lines,
    __effectArrayValue2 => !!(line => /^\s*source_evidence\s*:/u.test(line))(__effectArrayValue2),
  );
  const sourceEvidenceValue =
    sourceEvidenceLines.length === 1 &&
    Effect.pipe(sourceEvidenceLines[0], effectOptionalString =>
      effectOptionalString == null
        ? undefined
        : Effect.pipe(effectOptionalString, EffectString.startsWith(`${SOURCE_EVIDENCE_HEADER}: `)),
    )
      ? Effect.pipe(sourceEvidenceLines[0], EffectString.slice(SOURCE_EVIDENCE_HEADER.length + 2))
      : undefined;
  let sourceEvidence: SourceEvidenceCitationV1 | undefined;
  if (
    (schemaVersion === 8 ||
      schemaVersion === 9 ||
      schemaVersion === 10 ||
      schemaVersion === MAX_SUPPORTED_MEMORY_SCHEMA_VERSION) &&
    sourceEvidenceValue
  ) {
    try {
      const parsed: unknown = JSON.parse(sourceEvidenceValue);
      if (validSourceEvidenceCitation(parsed) && serializeSourceEvidenceCitation(parsed) === sourceEvidenceValue) {
        sourceEvidence = parsed;
      }
    } catch {
      // Invalid evidence remains visible and blocks rewriting and sharing.
    }
  }
  const consolidationLines = EffectArray.filter(
    lines,
    __effectArrayValue2 => !!(line => /^\s*consolidation\s*:/u.test(line))(__effectArrayValue2),
  );
  const consolidationValues = memoryHeaderValues(lines, 'consolidation') ?? [];
  let consolidation: ConsolidationReceipt | undefined;
  let consolidationError: string | undefined;
  if (consolidationLines.length) {
    try {
      if (
        (schemaVersion !== 6 &&
          schemaVersion !== 7 &&
          schemaVersion !== 8 &&
          schemaVersion !== 9 &&
          schemaVersion !== 10 &&
          schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION) ||
        consolidationLines.length !== 1 ||
        !Effect.pipe(consolidationLines[0], EffectString.startsWith('consolidation: ')) ||
        consolidationValues.length !== 1 ||
        new TextEncoder().encode(consolidationValues[0]).byteLength > MAX_CONSOLIDATION_V2_BYTES
      )
        throw new Error('Invalid consolidation schema, duplicate header, or evidence bounds.');
      const parsedConsolidation: unknown = JSON.parse(consolidationValues[0]);
      if (
        typeof parsedConsolidation === 'object' &&
        parsedConsolidation !== null &&
        'version' in parsedConsolidation &&
        parsedConsolidation.version === 2
      ) {
        if (schemaVersion !== 10 && schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION)
          throw new Error('Consolidation V2 requires memory schema version 10.');
        consolidation = validateConsolidationProvenanceV2(parsedConsolidation, body);
      } else {
        if (new TextEncoder().encode(consolidationValues[0]).byteLength > MAX_CONSOLIDATION_BYTES)
          throw new Error('Consolidation provenance exceeds the 60 KiB limit.');
        const evidence = validateConsolidationProvenance(
          parsedConsolidation,
          body,
          memoryHeaderValueFromLines(lines, 'status') === 'archived',
        );
        consolidation = evidence.provenance;
        if (
          JSON.stringify(evidence.codeCitations) !== JSON.stringify(codeCitationMetadata.citations ?? []) ||
          JSON.stringify(evidence.relations) !==
            JSON.stringify(parseMemoryRelations(memoryHeaderValues(lines, 'relation')) ?? [])
        )
          throw new Error('Active evidence differs from the reviewed consolidation.');
      }
    } catch (error) {
      consolidationError = error instanceof Error ? error.message : 'Invalid consolidation evidence.';
      consolidation = undefined;
    }
  }
  const record: MemoryRecord = {
    body,
    content: trimmed,
    headerTitle: firstLine,
    metadata: {
      archivedFrom: canonicalOptionalResourceInput(memoryHeaderValueFromLines(lines, 'archived_from')),
      authority: parseMemoryAuthority(memoryHeaderValueFromLines(lines, 'authority')),
      candidateId: memoryHeaderValueFromLines(lines, 'candidate_id'),
      codeCitations: codeCitationMetadata.citations,
      citationErrors: consolidationError
        ? [...(codeCitationMetadata.errors ?? []), {reason: 'invalid-shape'}]
        : codeCitationMetadata.errors,
      consolidation,
      consolidationError,
      corpusProvenance,
      corpusProvenanceError: corpusProvenanceLines.length > 0 && corpusProvenance === undefined ? true : undefined,
      createdAt: memoryHeaderValueFromLines(lines, 'created_at'),
      evidence: canonicalResourceInputs(memoryHeaderValues(lines, 'evidence')),
      obsidianEvidence,
      obsidianEvidenceError: evidenceLines.length > 0 ? obsidianEvidence === undefined : undefined,
      sourceEvidence,
      sourceEvidenceError: sourceEvidenceLines.length > 0 ? sourceEvidence === undefined : undefined,
      kind,
      keywords: memoryHeaderValues(lines, 'keywords'),
      lastReviewed: memoryHeaderValueFromLines(lines, 'last_reviewed'),
      memoryId: memoryHeaderValueFromLines(lines, 'memory_id'),
      owner: normalizeOptionalMetadata(memoryHeaderValueFromLines(lines, 'owner')),
      project: normalizeOptionalMetadata(
        memoryHeaderValueFromLines(lines, 'project') ?? memoryHeaderValueFromLines(lines, 'repo'),
      ),
      references: canonicalResourceInputs(memoryHeaderValues(lines, 'references')),
      reviewAfter: parseIsoDate(memoryHeaderValueFromLines(lines, 'review_after')),
      relations: parseMemoryRelations(memoryHeaderValues(lines, 'relation')),
      schemaVersion,
      sourceHash: memoryHeaderValueFromLines(lines, 'source_hash'),
      sourceAgentClient: memoryHeaderValueFromLines(lines, 'source_agent_client') ?? 'unknown',
      sourceCommit: memoryHeaderValueFromLines(lines, 'source_commit'),
      sourceObservedAt: memoryHeaderValueFromLines(lines, 'source_observed_at'),
      sourceSessionId: memoryHeaderValueFromLines(lines, 'source_session_id'),
      status,
      supersedes: canonicalOptionalResourceInput(memoryHeaderValueFromLines(lines, 'supersedes')),
      timestamp: memoryHeaderValueFromLines(lines, 'timestamp') ?? new Date(0).toISOString(),
      topic: normalizeOptionalMetadata(memoryHeaderValueFromLines(lines, 'topic')),
      trust: parseMemoryTrust(memoryHeaderValueFromLines(lines, 'trust')),
      updatedAt: memoryHeaderValueFromLines(lines, 'updated_at'),
      validFrom: memoryHeaderValueFromLines(lines, 'valid_from'),
      validTo: memoryHeaderValueFromLines(lines, 'valid_to'),
      visibility: parseMemoryVisibility(memoryHeaderValueFromLines(lines, 'visibility')),
      workspaceScope: normalizeOptionalMetadata(memoryHeaderValueFromLines(lines, 'workspace_scope')),
    },
    uri: canonicalResourceInput(uri),
  };
  const maintenanceLines = EffectArray.filter(
    lines,
    __effectArrayValue2 => !!(line => /^\s*topic_maintenance\s*:/u.test(line))(__effectArrayValue2),
  );
  if (!maintenanceLines.length) return validateParsedReviewedSupport(validateParsedConsolidationV2(record), lines);
  let topicMaintenance: TopicMaintenanceManifest | undefined;
  let topicMaintenanceError: string | undefined;
  try {
    if (
      (schemaVersion !== 9 && schemaVersion !== 10 && schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION) ||
      maintenanceLines.length !== 1 ||
      !Effect.pipe(maintenanceLines[0], EffectString.startsWith(`${TOPIC_MAINTENANCE_HEADER}: `))
    )
      throw new Error('Topic maintenance requires one canonical schema 9 or 10 header.');
    const raw = Effect.pipe(maintenanceLines[0], EffectString.slice(TOPIC_MAINTENANCE_HEADER.length + 2));
    if (new TextEncoder().encode(raw).byteLength > MAX_TOPIC_MAINTENANCE_BYTES)
      throw new Error('Topic maintenance manifest exceeds the 32 KiB limit.');
    const parsed: unknown = JSON.parse(raw);
    if (JSON.stringify(parsed) !== raw) throw new Error('Topic maintenance manifest is not canonical JSON.');
    if (
      schemaVersion === 9 &&
      typeof parsed === 'object' &&
      parsed !== null &&
      'version' in parsed &&
      (parsed.version === 2 || parsed.version === 3)
    )
      throw new Error('Topic maintenance V2/V3 requires memory schema version 10.');
    topicMaintenance = validateTopicMaintenanceManifest(parsed, record);
  } catch (error) {
    topicMaintenanceError = error instanceof Error ? error.message : 'Invalid topic maintenance manifest.';
  }
  return validateParsedReviewedSupport(
    validateParsedConsolidationV2({
      ...record,
      metadata: {
        ...record.metadata,
        citationErrors: topicMaintenanceError
          ? [...(record.metadata.citationErrors ?? []), {reason: 'invalid-shape'}]
          : record.metadata.citationErrors,
        topicMaintenance,
        topicMaintenanceError,
      },
    }),
    lines,
  );
}

function validateParsedReviewedSupport(record: MemoryRecord, lines: readonly string[]): MemoryRecord {
  const declarations = EffectArray.filter(
    lines,
    __effectArrayValue2 => !!(line => /^\s*reviewed_support\s*:/iu.test(line))(__effectArrayValue2),
  );
  if (!declarations.length) return record;
  try {
    if (
      record.metadata.schemaVersion !== 11 ||
      declarations.length !== 1 ||
      !Effect.pipe(declarations[0], EffectString.startsWith(`${REVIEWED_MEMORY_SUPPORT_HEADER}: `))
    )
      throw new Error('Reviewed support requires one canonical schema 11 header.');
    const raw = Effect.pipe(declarations[0], EffectString.slice(REVIEWED_MEMORY_SUPPORT_HEADER.length + 2));
    if (new TextEncoder().encode(raw).byteLength > MAX_REVIEWED_MEMORY_SUPPORT_BYTES)
      throw new Error('Reviewed support exceeds its metadata bound.');
    const value: unknown = JSON.parse(raw);
    if (JSON.stringify(value) !== raw) throw new Error('Reviewed support is not canonical JSON.');
    if (
      record.metadata.topicMaintenance ||
      record.metadata.topicMaintenanceError ||
      record.metadata.consolidation ||
      record.metadata.consolidationError
    )
      throw new Error('Reviewed support must preserve legacy maintenance inside its typed legacy origin.');
    return {
      ...record,
      metadata: {...record.metadata, reviewedSupport: validateReviewedMemorySupport(value, record.body)},
    };
  } catch (error) {
    return {
      ...record,
      metadata: {
        ...record.metadata,
        reviewedSupportError: error instanceof Error ? error.message : 'Invalid reviewed support metadata.',
        citationErrors: [...(record.metadata.citationErrors ?? []), {reason: 'invalid-shape'}],
      },
    };
  }
}

function validateParsedConsolidationV2(record: MemoryRecord): MemoryRecord {
  const receipt = record.metadata.consolidation;
  if (receipt?.version !== 2) return record;
  try {
    const manifest = record.metadata.topicMaintenance;
    if (!manifest || manifest.version === 1 || (manifest.version === 3 && manifest.sourceKind !== 'code'))
      throw new Error('Consolidation V2 requires a valid code V2/V3 manifest.');
    validateConsolidationV2ActiveEvidence(
      receipt,
      manifest,
      record.metadata.codeCitations ?? [],
      record.metadata.relations ?? [],
    );
    return record;
  } catch (error) {
    return {
      ...record,
      metadata: {
        ...record.metadata,
        citationErrors: [...(record.metadata.citationErrors ?? []), {reason: 'invalid-shape'}],
        consolidation: undefined,
        consolidationError: error instanceof Error ? error.message : 'Invalid consolidated topic evidence.',
      },
    };
  }
}

export function formatMemoryDocument(title: 'MEMORY' | 'HANDOFF', metadata: MemoryMetadata, body: string): string {
  assertMemorySchemaWritable(metadata.schemaVersion);
  if (metadata.corpusProvenanceError) throw new Error('Malformed corpus provenance metadata.');
  if (metadata.corpusProvenance) {
    if (metadata.schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION || metadata.visibility !== 'personal')
      throw new Error('Corpus provenance requires a current personal memory.');
    readCorpusProvenanceReference(metadata.corpusProvenance, body, metadata.status === 'archived');
  }
  if (metadata.reviewedSupportError) throw new Error(metadata.reviewedSupportError);
  if (metadata.reviewedSupport) {
    if (metadata.schemaVersion !== 11 || metadata.topicMaintenance || metadata.consolidation)
      throw new Error('Reviewed support requires schema 11 and typed legacy origin.');
    validateReviewedMemorySupport(metadata.reviewedSupport, Effect.pipe(body, EffectString.trim));
  }
  if (metadata.consolidationError) throw new Error(metadata.consolidationError);
  if (metadata.consolidation) {
    if (
      metadata.schemaVersion !== 6 &&
      metadata.schemaVersion !== 7 &&
      metadata.schemaVersion !== 8 &&
      metadata.schemaVersion !== 9 &&
      metadata.schemaVersion !== 10 &&
      metadata.schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION
    )
      throw new Error('Consolidation provenance requires memory schema version 6 through 10.');
    if (metadata.consolidation.version === 2) {
      if (
        (metadata.schemaVersion !== 10 && metadata.schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION) ||
        !metadata.topicMaintenance ||
        metadata.topicMaintenance.version === 1 ||
        (metadata.topicMaintenance.version === 3 && metadata.topicMaintenance.sourceKind !== 'code')
      )
        throw new Error('Consolidation V2 requires schema 10 and a topic maintenance V2 manifest.');
      const receipt = validateConsolidationProvenanceV2(metadata.consolidation, Effect.pipe(body, EffectString.trim));
      validateConsolidationV2ActiveEvidence(
        receipt,
        metadata.topicMaintenance,
        metadata.codeCitations ?? [],
        metadata.relations ?? [],
      );
    } else {
      const reviewed = validateConsolidationProvenance(
        metadata.consolidation,
        Effect.pipe(body, EffectString.trim),
        metadata.status === 'archived',
      );
      if (
        JSON.stringify(reviewed.codeCitations) !== JSON.stringify(metadata.codeCitations ?? []) ||
        JSON.stringify(reviewed.relations) !== JSON.stringify(metadata.relations ?? [])
      )
        throw new Error('Active evidence differs from reviewed consolidation.');
    }
  }
  if (metadata.citationErrors && metadata.citationErrors.length > 0) {
    throw new Error('Cannot format memory metadata with unresolved code-citation errors.');
  }
  if (
    metadata.obsidianEvidenceError ||
    (metadata.obsidianEvidence && !validMemoryObsidianEvidence(metadata.obsidianEvidence))
  ) {
    throw new Error('Invalid Obsidian evidence citation metadata.');
  }
  if (
    metadata.obsidianEvidence &&
    metadata.schemaVersion !== 7 &&
    metadata.schemaVersion !== 8 &&
    metadata.schemaVersion !== 9 &&
    metadata.schemaVersion !== 10 &&
    metadata.schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION
  ) {
    throw new Error('Obsidian evidence requires memory schema version 7 through 10.');
  }
  if (metadata.sourceEvidenceError) throw new Error('Invalid source evidence citation metadata.');
  if (metadata.sourceEvidence) {
    if (
      metadata.schemaVersion !== 8 &&
      metadata.schemaVersion !== 9 &&
      metadata.schemaVersion !== 10 &&
      metadata.schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION
    )
      throw new Error('Source evidence requires memory schema version 8, 9, or 10.');
    serializeSourceEvidenceCitation(metadata.sourceEvidence);
  }
  if (metadata.topicMaintenanceError) throw new Error(metadata.topicMaintenanceError);
  if (metadata.topicMaintenance) {
    if (
      metadata.schemaVersion !== 9 &&
      metadata.schemaVersion !== 10 &&
      metadata.schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION
    )
      throw new Error('Topic maintenance requires memory schema version 9 or 10.');
    if (
      metadata.topicMaintenance.version !== 1 &&
      metadata.schemaVersion !== 10 &&
      metadata.schemaVersion !== MAX_SUPPORTED_MEMORY_SCHEMA_VERSION
    )
      throw new Error('Topic maintenance V2/V3 requires memory schema version 10.');
    validateTopicMaintenanceManifest(metadata.topicMaintenance, {
      uri: 'threadnote://user/formatter/memories/durable/projects/topic/record.md',
      content: '',
      body: Effect.pipe(body, EffectString.trim),
      headerTitle: title,
      metadata,
    });
  }
  if (
    metadata.codeCitations &&
    metadata.codeCitations.length > 0 &&
    !isMemoryCodeCitationSchemaVersion(metadata.schemaVersion)
  ) {
    throw new Error(`Memory code citations require memory schema version ${MAX_SUPPORTED_MEMORY_SCHEMA_VERSION}.`);
  }
  const codeCitationLines = formatMemoryCodeCitationLines(metadata.codeCitations ?? []);
  const header = EffectArray.filter(
    [
      title,
      `kind: ${metadata.kind}`,
      `status: ${metadata.status}`,
      memoryHeaderLine('project', metadata.project),
      memoryHeaderLine('topic', metadata.topic),
      memoryHeaderLine('source_agent_client', metadata.sourceAgentClient),
      memoryHeaderLine('timestamp', metadata.timestamp),
      metadata.schemaVersion !== undefined ? `schema_version: ${metadata.schemaVersion}` : undefined,
      memoryHeaderLine('memory_id', metadata.memoryId),
      memoryHeaderLine('owner', normalizeOptionalMetadata(metadata.owner)),
      memoryHeaderLine('created_at', metadata.createdAt),
      memoryHeaderLine('updated_at', metadata.updatedAt),
      memoryHeaderLine('visibility', metadata.visibility),
      memoryHeaderLine('workspace_scope', metadata.workspaceScope),
      memoryHeaderLine('authority', metadata.authority),
      memoryHeaderLine('trust', metadata.trust),
      memoryHeaderLine('valid_from', metadata.validFrom),
      memoryHeaderLine('valid_to', metadata.validTo),
      memoryHeaderLine('last_reviewed', metadata.lastReviewed),
      reviewAfterHeaderLine(metadata.reviewAfter),
      memoryHeaderLine('source_observed_at', metadata.sourceObservedAt),
      memoryHeaderLine('source_session_id', metadata.sourceSessionId),
      memoryHeaderLine('source_commit', metadata.sourceCommit),
      ...codeCitationLines,
      metadata.obsidianEvidence
        ? `${EVIDENCE_HEADER}: ${serializeMemoryObsidianEvidence(metadata.obsidianEvidence)}`
        : undefined,
      metadata.sourceEvidence
        ? `${SOURCE_EVIDENCE_HEADER}: ${serializeSourceEvidenceCitation(metadata.sourceEvidence)}`
        : undefined,
      metadata.reviewedSupport
        ? `${REVIEWED_MEMORY_SUPPORT_HEADER}: ${JSON.stringify(metadata.reviewedSupport)}`
        : undefined,
      metadata.topicMaintenance
        ? `${TOPIC_MAINTENANCE_HEADER}: ${JSON.stringify(metadata.topicMaintenance)}`
        : undefined,
      metadata.consolidation ? memoryHeaderLine('consolidation', JSON.stringify(metadata.consolidation)) : undefined,
      metadata.corpusProvenance
        ? memoryHeaderLine('corpus_provenance', JSON.stringify(metadata.corpusProvenance))
        : undefined,
      memoryHeaderLine('candidate_id', metadata.candidateId),
      memoryHeaderLine('source_hash', metadata.sourceHash),
      memoryHeaderLine('supersedes', metadata.supersedes),
      memoryHeaderLine('archived_from', metadata.archivedFrom),
      ...EffectArray.map(metadata.references ?? [], reference => memoryHeaderLine('references', reference)),
      ...EffectArray.map(metadata.evidence ?? [], evidence => memoryHeaderLine('evidence', evidence)),
      ...EffectArray.map(metadata.relations ?? [], relation =>
        memoryHeaderLine('relation', `${relation.type} ${relation.uri}`),
      ),
      ...EffectArray.map(metadata.keywords ?? [], keyword => memoryHeaderLine('keywords', keyword)),
    ],
    (line): line is string => line !== undefined,
  );
  return EffectArray.join([...header, '', Effect.pipe(body, EffectString.trim)], '\n');
}

/** Preserve source prose in an archive without duplicating machine-readable headers into recall text. */
export function memoryArchiveBody(sourceBody: string): string {
  return EffectArray.join(['Archived original Threadnote memory.', '', sourceBody], '\n');
}

/**
 * Archiving changes a memory's lifecycle and storage location, not its identity
 * or knowledge edges. Keep the source's stable/semantic metadata while making
 * the archival event and personal destination explicit.
 */
export function memoryArchiveMetadata(
  source: MemoryMetadata,
  options: {
    readonly archivedFrom: string;
    readonly kind?: MemoryKind;
    readonly project?: string;
    readonly sourceAgentClient: string;
    readonly timestamp: string;
    readonly topic?: string;
  },
): MemoryMetadata {
  return {
    ...source,
    archivedFrom: options.archivedFrom,
    citationErrors: undefined,
    createdAt: source.createdAt ?? source.timestamp,
    kind: options.kind ?? source.kind,
    project: options.project ?? source.project,
    sourceAgentClient: options.sourceAgentClient,
    status: 'archived',
    timestamp: options.timestamp,
    topic: options.topic ?? source.topic,
    updatedAt: options.timestamp,
    visibility: 'personal',
  };
}

export function formatMemoryDocumentWithKeywords(content: string, keywords: readonly string[]): string {
  assertMemoryDocumentSchemaWritable(content);
  const canonical = normalizeMemoryDocumentLineEndings(canonicalMemoryDocumentContent(content));
  const separatorIndex = Effect.pipe(
    canonical,
    EffectString.indexOf('\n\n'),
    Effect.Option.getOrElse(() => -1),
  );
  const header = separatorIndex === -1 ? canonical : Effect.pipe(canonical, EffectString.slice(0, separatorIndex));
  if (/^\s*corpus_provenance\s*:/imu.test(header)) {
    const record = parseMemoryDocument('threadnote://memory/corpus-provenance-check', content);
    if (!record?.metadata.corpusProvenance || record.metadata.corpusProvenanceError)
      throw new Error('Malformed corpus provenance metadata.');
  }
  const body = separatorIndex === -1 ? '' : Effect.pipe(canonical, EffectString.slice(separatorIndex + 2));
  const headerLines = EffectArray.filter(
    Effect.pipe(header, EffectString.split('\n')),
    line => !Effect.pipe(line, EffectString.startsWith('keywords:')),
  );
  const keywordLines = EffectArray.flatMap(keywords, keyword => {
    const line = memoryHeaderLine('keywords', keyword);
    return line === undefined ? [] : [line];
  });
  return EffectArray.join([...headerLines, ...keywordLines, '', body], '\n');
}

/**
 * A legacy indexer appended a managed indexing trailer after writes. It is not part
 * of the user-approved memory payload and must not affect content identity.
 */
export function canonicalMemoryDocumentContent(content: string): string {
  return Effect.pipe(stripLegacyMemoryFieldsTrailer(Effect.pipe(content, EffectString.trim)), EffectString.trim);
}

/** Malformed declarations still protect a topic; use the parser's exact header boundary. */
export function declaresReviewedSupportHeader(content: string): boolean {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native split limit truncates results; Effect String split has no limit parameter.
  const header = normalizeMemoryDocumentLineEndings(Effect.pipe(content, EffectString.trim)).split('\n\n', 1)[0] ?? '';
  return /^\s*reviewed_support\s*:/imu.test(header);
}

export function declaresTopicMaintenanceHeader(content: string): boolean {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native split limit truncates results; Effect String split has no limit parameter.
  const header = normalizeMemoryDocumentLineEndings(Effect.pipe(content, EffectString.trim)).split('\n\n', 1)[0] ?? '';
  return /^\s*topic_maintenance\s*:/imu.test(header);
}

function stripLegacyMemoryFieldsTrailer(content: string): string {
  const trimmed = Effect.pipe(content, EffectString.trimEnd);
  if (!Effect.pipe(trimmed, EffectString.endsWith('-->'))) return content;
  const marker = '<!-- MEMORY_FIELDS';
  const markerStart = Effect.pipe(
    trimmed,
    EffectString.lastIndexOf(marker),
    Effect.Option.getOrElse(() => -1),
  );
  if (
    markerStart < 0 ||
    !lineBreakEndsAt(trimmed, markerStart) ||
    !lineBreakStartsAt(trimmed, markerStart + marker.length)
  ) {
    return content;
  }
  const precedingBreak = previousLineBreakStart(trimmed, previousLineBreakStart(trimmed, markerStart));
  const closingStart = trimmed.length - '-->'.length;
  if (precedingBreak < 0 || !lineBreakEndsAt(trimmed, closingStart)) return content;
  return Effect.pipe(trimmed, EffectString.slice(0, precedingBreak));
}

function lineBreakStartsAt(value: string, index: number): boolean {
  return value[index] === '\n' || (value[index] === '\r' && value[index + 1] === '\n');
}

function lineBreakEndsAt(value: string, index: number): boolean {
  return index > 0 && value[index - 1] === '\n';
}

function previousLineBreakStart(value: string, index: number): number {
  if (!lineBreakEndsAt(value, index)) return -1;
  return index > 1 && value[index - 2] === '\r' ? index - 2 : index - 1;
}

/**
 * Rewriters must inspect the raw header rather than trusting parsed metadata:
 * malformed, unsafe, or duplicate versions otherwise collapse to an absent or
 * older version and make unknown fields look writable.
 */
export function assertMemoryDocumentSchemaWritable(content: string): void {
  const canonical = normalizeMemoryDocumentLineEndings(canonicalMemoryDocumentContent(content));
  const separatorIndex = Effect.pipe(
    canonical,
    EffectString.indexOf('\n\n'),
    Effect.Option.getOrElse(() => -1),
  );
  const header = separatorIndex === -1 ? canonical : Effect.pipe(canonical, EffectString.slice(0, separatorIndex));
  if (EffectArray.some(Effect.pipe(header, EffectString.split('\n')), line => /^\s*consolidation\s*:/u.test(line))) {
    const record = parseMemoryDocument('threadnote://memory/consolidation-check', content);
    if (!record?.metadata.consolidation || record.metadata.consolidationError)
      throw new Error(record?.metadata.consolidationError ?? 'Malformed consolidation provenance.');
  }
  const hasObsidianEvidence = EffectArray.some(Effect.pipe(header, EffectString.split('\n')), line =>
    /^\s*obsidian_evidence\s*:/u.test(line),
  );
  const hasSourceEvidence = EffectArray.some(Effect.pipe(header, EffectString.split('\n')), line =>
    /^\s*source_evidence\s*:/u.test(line),
  );
  const hasTopicMaintenance = EffectArray.some(Effect.pipe(header, EffectString.split('\n')), line =>
    /^\s*topic_maintenance\s*:/u.test(line),
  );
  const hasReviewedSupport = EffectArray.some(Effect.pipe(header, EffectString.split('\n')), line =>
    /^\s*reviewed_support\s*:/iu.test(line),
  );
  const schemaLines = EffectArray.filter(
    Effect.pipe(header, EffectString.split('\n')),
    __effectArrayValue2 => !!(line => /^\s*schema_version\s*:/u.test(line))(__effectArrayValue2),
  );
  if (schemaLines.length === 0) {
    if (hasObsidianEvidence) throw new Error('Malformed Obsidian evidence citation metadata.');
    if (hasSourceEvidence) throw new Error('Malformed source evidence citation metadata.');
    if (hasTopicMaintenance) throw new Error('Malformed topic maintenance metadata.');
    if (hasReviewedSupport) throw new Error('Malformed reviewed support metadata.');
    return;
  }
  if (schemaLines.length !== 1) {
    throw new Error('Memory schema_version header must appear exactly once before rewriting.');
  }
  const line = schemaLines[0];
  const rawVersion = Effect.pipe(line, __effectPipeInput => {
    const __effectPipeStage0 = Effect.pipe(
      __effectPipeInput,
      EffectString.slice(
        Effect.pipe(
          line,
          EffectString.indexOf(':'),
          Effect.Option.getOrElse(() => -1),
        ) + 1,
      ),
    );
    const __effectPipeStage1 = Effect.pipe(__effectPipeStage0, EffectString.trim);
    return __effectPipeStage1;
  });
  const schemaVersion = parseSchemaVersion(rawVersion);
  if (schemaVersion === undefined) {
    throw new Error('Memory schema_version header must be a canonical positive safe integer before rewriting.');
  }
  assertMemorySchemaWritable(schemaVersion);
  if (line !== `schema_version: ${schemaVersion}`) {
    throw new Error('Memory schema_version header must be a canonical positive safe integer before rewriting.');
  }
  if (hasObsidianEvidence) {
    const record = parseMemoryDocument('threadnote://memory/evidence-check', content);
    if (!record?.metadata.obsidianEvidence || record.metadata.obsidianEvidenceError) {
      throw new Error('Malformed Obsidian evidence citation metadata.');
    }
  }
  if (hasSourceEvidence) {
    const record = parseMemoryDocument('threadnote://memory/evidence-check', content);
    if (!record?.metadata.sourceEvidence || record.metadata.sourceEvidenceError) {
      throw new Error('Malformed source evidence citation metadata.');
    }
  }
  if (hasReviewedSupport) {
    const record = parseMemoryDocument('threadnote://memory/reviewed-support-check', content);
    if (!record?.metadata.reviewedSupport || record.metadata.reviewedSupportError)
      throw new Error(
        `Malformed reviewed support metadata: ${record?.metadata.reviewedSupportError ?? 'invalid header'}`,
      );
  }
  if (hasTopicMaintenance) {
    const record = parseMemoryDocument(
      'threadnote://user/validator/memories/durable/projects/topic/record.md',
      content,
    );
    if (!record?.metadata.topicMaintenance || record.metadata.topicMaintenanceError)
      throw new Error(
        `Malformed topic maintenance metadata: ${record?.metadata.topicMaintenanceError ?? 'invalid header'}`,
      );
  }
}

export function assertMemoryRecordArchivable(record: Pick<MemoryRecord, 'content' | 'metadata' | 'uri'>): void {
  assertMemoryDocumentSchemaWritable(record.content);
  const citationErrors = record.metadata.citationErrors;
  if (citationErrors && citationErrors.length > 0) {
    const reasons = EffectArray.join([...new Set(EffectArray.map(citationErrors, error => error.reason))].sort(), ', ');
    throw new Error(
      `Cannot archive ${record.uri}: malformed code citation metadata (${reasons}) must be repaired or recaptured first.`,
    );
  }
}

/**
 * Content metadata may lower a source's authority, but it cannot claim an
 * authority above the URI boundary. Personal candidate memories receive their
 * higher ceiling only when the complete reviewed-candidate provenance tuple is
 * present.
 */
export function boundedMemoryAuthority(
  uri: string,
  metadata?: Partial<MemoryMetadata>,
  options: {readonly canonicalResource?: boolean} = {},
): MemoryAuthority {
  const reviewedCandidate = isReviewedCandidateMetadata(metadata);
  const canonicalUri = canonicalResourceInput(uri);
  const fallback: MemoryAuthority = options.canonicalResource
    ? 'canonical_repo'
    : Effect.pipe(canonicalUri, EffectString.startsWith('threadnote://resources/'))
      ? 'external'
      : isSharedMemoryUri(canonicalUri)
        ? 'reviewed_shared'
        : reviewedCandidate
          ? 'user_approved'
          : 'agent_generated';
  const asserted = metadata?.authority;
  return asserted !== undefined && AUTHORITY_LEVEL[asserted] <= AUTHORITY_LEVEL[fallback] ? asserted : fallback;
}

export function boundedMemoryTrust(
  uri: string,
  metadata?: Partial<MemoryMetadata>,
  options: {readonly canonicalResource?: boolean} = {},
): MemoryTrust {
  const reviewedCandidate = isReviewedCandidateMetadata(metadata);
  const canonicalUri = canonicalResourceInput(uri);
  const fallback: MemoryTrust =
    options.canonicalResource || isSharedMemoryUri(canonicalUri) || reviewedCandidate
      ? 'approved'
      : Effect.pipe(canonicalUri, EffectString.startsWith('threadnote://resources/'))
        ? 'untrusted'
        : 'inferred';
  const asserted = metadata?.trust;
  return asserted !== undefined && TRUST_LEVEL[asserted] <= TRUST_LEVEL[fallback] ? asserted : fallback;
}

export function isSharedMemoryUri(uri: string): boolean {
  return /^threadnote:\/\/user\/[^/]+\/memories\/shared\/[^/]+\//.test(canonicalResourceInput(uri));
}

export function isAgentArtifactPath(segments: readonly string[]): boolean {
  return (
    segments[0] === 'agent-artifacts' ||
    (segments[0] === 'shared' && Boolean(segments[1]) && segments[2] === 'agent-artifacts')
  );
}

/** Reserved personal and team bundle storage contains tooling, not memory records. */
export function isAgentArtifactUri(uri: string): boolean {
  try {
    const {namespace, segments} = parseResourceId(uri);
    return namespace === 'user' && segments[1] === 'memories' && isAgentArtifactPath(segments.slice(2));
  } catch {
    return false;
  }
}

function canonicalResourceInput(uri: string): string {
  try {
    return parseResourceId(uri).canonicalUri;
  } catch {
    return uri;
  }
}

export function inferMemoryMetadata(memory: string): Partial<MemoryMetadata> {
  const parseable = normalizeMemoryDocumentLineEndings(memory);
  const header = Effect.pipe(
    parseable,
    EffectString.slice(
      0,
      Math.max(
        0,
        Effect.pipe(
          parseable,
          EffectString.indexOf('\n\n'),
          Effect.Option.getOrElse(() => -1),
        ),
      ) || parseable.length,
    ),
  );
  const lines = Effect.pipe(header, EffectString.split('\n'));
  const parsedRecord = EffectArray.some(lines, line =>
    /^\s*(?:consolidation|obsidian_evidence|source_evidence|topic_maintenance)\s*:/u.test(line),
  )
    ? parseMemoryDocument('threadnote://memory/inferred', memory)
    : undefined;
  const firstLine = Effect.pipe(lines[0], effectOptionalString =>
    effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
  );
  const schemaVersion = parseSchemaVersion(memoryHeaderValueFromLines(lines, 'schema_version'));
  const codeCitationMetadata = parseMemoryCodeCitationHeaders(
    memoryCodeCitationHeaderValues(lines),
    canonicalCodeCitationSchemaVersion(lines, schemaVersion),
  );
  return {
    archivedFrom: canonicalOptionalResourceInput(memoryHeaderValueFromLines(lines, 'archived_from')),
    authority: parseMemoryAuthority(memoryHeaderValueFromLines(lines, 'authority')),
    candidateId: memoryHeaderValueFromLines(lines, 'candidate_id'),
    codeCitations: codeCitationMetadata.citations,
    citationErrors: parsedRecord?.metadata.citationErrors ?? codeCitationMetadata.errors,
    consolidation: parsedRecord?.metadata.consolidation,
    consolidationError: parsedRecord?.metadata.consolidationError,
    createdAt: memoryHeaderValueFromLines(lines, 'created_at'),
    evidence: canonicalResourceInputs(memoryHeaderValues(lines, 'evidence')),
    obsidianEvidence: parsedRecord?.metadata.obsidianEvidence,
    obsidianEvidenceError: parsedRecord?.metadata.obsidianEvidenceError,
    sourceEvidence: parsedRecord?.metadata.sourceEvidence,
    sourceEvidenceError: parsedRecord?.metadata.sourceEvidenceError,
    corpusProvenance: parsedRecord?.metadata.corpusProvenance,
    corpusProvenanceError: parsedRecord?.metadata.corpusProvenanceError,
    topicMaintenance: parsedRecord?.metadata.topicMaintenance,
    topicMaintenanceError: parsedRecord?.metadata.topicMaintenanceError,
    kind:
      parseMemoryKind(memoryHeaderValueFromLines(lines, 'kind')) ?? (firstLine === 'HANDOFF' ? 'handoff' : undefined),
    keywords: memoryHeaderValues(lines, 'keywords'),
    lastReviewed: memoryHeaderValueFromLines(lines, 'last_reviewed'),
    memoryId: memoryHeaderValueFromLines(lines, 'memory_id'),
    owner: normalizeOptionalMetadata(memoryHeaderValueFromLines(lines, 'owner')),
    project: normalizeOptionalMetadata(
      memoryHeaderValueFromLines(lines, 'project') ??
        memoryHeaderValueFromLines(lines, 'repo') ??
        memoryHeaderValueFromLines(lines, 'repo_path'),
    ),
    references: canonicalResourceInputs(memoryHeaderValues(lines, 'references')),
    reviewAfter: parseIsoDate(memoryHeaderValueFromLines(lines, 'review_after')),
    relations: parseMemoryRelations(memoryHeaderValues(lines, 'relation')),
    schemaVersion,
    sourceHash: memoryHeaderValueFromLines(lines, 'source_hash'),
    sourceAgentClient: memoryHeaderValueFromLines(lines, 'source_agent_client'),
    sourceCommit: memoryHeaderValueFromLines(lines, 'source_commit'),
    sourceObservedAt: memoryHeaderValueFromLines(lines, 'source_observed_at'),
    sourceSessionId: memoryHeaderValueFromLines(lines, 'source_session_id'),
    status: parseMemoryStatus(memoryHeaderValueFromLines(lines, 'status')),
    supersedes: canonicalOptionalResourceInput(memoryHeaderValueFromLines(lines, 'supersedes')),
    timestamp: memoryHeaderValueFromLines(lines, 'timestamp'),
    topic: normalizeOptionalMetadata(
      memoryHeaderValueFromLines(lines, 'topic') ?? memoryHeaderValueFromLines(lines, 'task'),
    ),
    trust: parseMemoryTrust(memoryHeaderValueFromLines(lines, 'trust')),
    updatedAt: memoryHeaderValueFromLines(lines, 'updated_at'),
    validFrom: memoryHeaderValueFromLines(lines, 'valid_from'),
    validTo: memoryHeaderValueFromLines(lines, 'valid_to'),
    visibility: parseMemoryVisibility(memoryHeaderValueFromLines(lines, 'visibility')),
    workspaceScope: normalizeOptionalMetadata(memoryHeaderValueFromLines(lines, 'workspace_scope')),
  };
}

function normalizeMemoryDocumentLineEndings(content: string): string {
  return Effect.pipe(content, EffectString.replace(/\r\n?/gu, '\n'));
}

export function memoryHeaderValue(header: string, key: string): string | undefined {
  return memoryHeaderValueFromLines(Effect.pipe(header, EffectString.split('\n')), key);
}

function memoryHeaderValueFromLines(lines: readonly string[], key: string): string | undefined {
  const prefix = `${key}:`;
  return Effect.pipe(
    EffectOption.getOrUndefined(
      EffectArray.findFirst(
        lines,
        __effectArrayValue => !!(line => Effect.pipe(line, EffectString.startsWith(prefix)))(__effectArrayValue),
      ),
    ),
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.slice(prefix.length)),
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
  );
}

function memoryHeaderValues(lines: readonly string[], key: string): readonly string[] | undefined {
  const prefix = `${key}:`;
  const values = EffectArray.filter(
    EffectArray.map(
      EffectArray.filter(
        lines,
        __effectArrayValue2 => !!(line => Effect.pipe(line, EffectString.startsWith(prefix)))(__effectArrayValue2),
      ),
      line => Effect.pipe(line, EffectString.slice(prefix.length), EffectString.trim),
    ),
    value => value.length > 0,
  );
  return values.length > 0 ? values : undefined;
}

/** Preserve citation whitespace so a non-canonical header cannot become authoritative after trimming. */
function memoryCodeCitationHeaderValues(lines: readonly string[]): readonly string[] | undefined {
  const prefix = `${MEMORY_CODE_CITATION_HEADER}:`;
  const values = EffectArray.map(
    EffectArray.filter(
      lines,
      __effectArrayValue2 =>
        !!(line => Effect.pipe(line, EffectString.trimStart, EffectString.startsWith(prefix)))(__effectArrayValue2),
    ),
    line => {
      const trimmedStart = Effect.pipe(line, EffectString.trimStart);
      const suffix = Effect.pipe(trimmedStart, EffectString.slice(prefix.length));
      const value = Effect.pipe(suffix, EffectString.startsWith(' '))
        ? Effect.pipe(suffix, EffectString.slice(1))
        : ` ${suffix}`;
      return line === trimmedStart ? value : ` ${value}`;
    },
  );
  return values.length > 0 ? values : undefined;
}

function canonicalCodeCitationSchemaVersion(
  lines: readonly string[],
  schemaVersion: number | undefined,
): number | undefined {
  if (schemaVersion === undefined) return undefined;
  const schemas = EffectArray.filter(
    lines,
    __effectArrayValue2 =>
      !!(line => Effect.pipe(line, EffectString.startsWith('schema_version:')))(__effectArrayValue2),
  );
  return schemas.length === 1 && schemas[0] === `schema_version: ${schemaVersion}` ? schemaVersion : undefined;
}

function parseMemoryKind(value: string | undefined): MemoryKind | undefined {
  return value === 'durable' ||
    value === 'handoff' ||
    value === 'incident' ||
    value === 'preference' ||
    value === 'smoke'
    ? value
    : undefined;
}

function parseMemoryStatus(value: string | undefined): MemoryStatus | undefined {
  return value === 'active' || value === 'archived' || value === 'expired' || value === 'superseded'
    ? value
    : undefined;
}

function parseMemoryAuthority(value: string | undefined): MemoryAuthority | undefined {
  return value === 'agent_generated' ||
    value === 'canonical_repo' ||
    value === 'external' ||
    value === 'reviewed_shared' ||
    value === 'user_approved'
    ? value
    : undefined;
}

function parseMemoryTrust(value: string | undefined): MemoryTrust | undefined {
  return value === 'approved' || value === 'inferred' || value === 'untrusted' ? value : undefined;
}

function parseMemoryVisibility(value: string | undefined): MemoryVisibility | undefined {
  return value === 'external' || value === 'personal' || value === 'shared' ? value : undefined;
}

function parseMemoryRelations(values: readonly string[] | undefined): readonly MemoryRelation[] | undefined {
  if (!values) {
    return undefined;
  }
  const relations = EffectArray.filter(
    EffectArray.map(values, parseMemoryRelationValue),
    (relation): relation is MemoryRelation => relation !== undefined,
  );
  return relations.length > 0 ? relations : undefined;
}

/** Tolerant legacy decoder; strict authoring validation lives in memory/relations.ts. */
export function parseMemoryRelationValue(value: string): MemoryRelation | undefined {
  const separator = Effect.pipe(
    value,
    EffectString.indexOf(' '),
    Effect.Option.getOrElse(() => -1),
  );
  if (separator <= 0) {
    return undefined;
  }
  const type = Effect.pipe(value, EffectString.slice(0, separator));
  const uri = canonicalOptionalResourceInput(Effect.pipe(value, EffectString.slice(separator + 1), EffectString.trim));
  if (!uri || !Effect.pipe(uri, EffectString.startsWith('threadnote://')) || !isMemoryRelationType(type)) {
    return undefined;
  }
  return {type, uri};
}

function canonicalOptionalResourceInput(uri: string | undefined): string | undefined {
  if (!uri) return undefined;
  try {
    return parseResourceId(uri).canonicalUri;
  } catch {
    return uri;
  }
}

function canonicalResourceInputs(values: readonly string[] | undefined): readonly string[] | undefined {
  return EffectOption.getOrUndefined(
    EffectOption.map(EffectOption.fromNullishOr(values), __effectArrayReceiver =>
      EffectArray.map(__effectArrayReceiver, value => canonicalOptionalResourceInput(value) ?? value),
    ),
  );
}

export function isMemoryRelationType(value: string): value is MemoryRelationType {
  return EffectArray.some(MEMORY_RELATION_TYPES, type => type === value);
}

function parseSchemaVersion(value: string | undefined): number | undefined {
  if (!value || !/^[1-9][0-9]*$/u.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeOptionalMetadata(value: string | undefined): string | undefined {
  const trimmed = Effect.pipe(value, effectOptionalString =>
    effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
  );
  return trimmed ? trimmed : undefined;
}

export function isIsoDateOrCanonicalIsoInstant(value: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    const [year, month, day] = EffectArray.map(Effect.pipe(value, EffectString.split('-')), Number);
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function parseIsoDate(value: string | undefined): string | undefined {
  return value !== undefined && isIsoDateOrCanonicalIsoInstant(value) ? value : undefined;
}

function isReviewedCandidateMetadata(metadata: Partial<MemoryMetadata> | undefined): boolean {
  return (
    metadata?.authority === 'user_approved' &&
    metadata.trust === 'approved' &&
    metadata.candidateId !== undefined &&
    metadata.lastReviewed !== undefined &&
    metadata.sourceObservedAt !== undefined
  );
}

function memoryHeaderLine(key: string, value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (HEADER_LINE_BREAK.test(value)) {
    throw new Error(`Memory metadata ${key} must not contain line breaks.`);
  }
  return `${key}: ${value}`;
}

function reviewAfterHeaderLine(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (parseIsoDate(value) === undefined) {
    throw new Error('Memory metadata review_after must be an ISO date or canonical ISO instant.');
  }
  return memoryHeaderLine('review_after', value);
}
