import {checkpointTerminalText} from './terminal_text.js';
import {checkpointLogicalRecordDigest, requireFullCheckpointVerification} from './pack.js';
import {canonicalJson} from './canonical_json.js';
import type {CodeGraphCheckpointImportReceiptInput} from '../store/models.js';
import * as SqliteClient from '@effect/sql-sqlite-bun/SqliteClient';
import {
  codeGraphExtractorSetIdentityFromPackProvenance,
  createCodeGraphContentIdentityAccumulator,
} from '../graph_identity.js';
import type {CodeGraphLanguagePackProvenance} from '../store/models.js';
import type {CodeGraphCheckpointHeaderV1, CodeGraphCheckpointPackProvenanceRecordV1} from './schema.js';
import {
  isLexicalV2Snapshot,
  lexicalV2PageStatement,
  lexicalV2PhysicalCountStatement,
  loadLexicalViewBinding,
  CODE_GRAPH_LEXICAL_LOGICAL_VERSION,
} from '../store/lexical_projection.js';
import {Array as EffectArray} from 'effect';
import {Clock, Effect, FileSystem, Layer, Option, Path, Schema} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {codeGraphCommittedContentHash} from '../content_identity.js';
import {decodeStoredCodeGraphFact} from '../fact/storage.js';
import {decodeCodeGraphInventoryReuseReceipt} from '../inventory/reuse.js';
import {CODE_GRAPH_INVENTORY_ADMISSION_POLICY_VERSION} from '../inventory/policy.js';
import {CODE_GRAPH_LEXICAL_COMPACT_FORMAT_VERSION} from '../store/build/core.js';
import {
  CODE_GRAPH_RESOLUTION_SURFACE_VERSION,
  CODE_GRAPH_REUSABLE_BASE_RECEIPT_VERSION,
  type CodeGraphInventoryReuseReceipt,
} from '../store/models.js';
import {edgeFromRow, snapshotFromRow, symbolFromRow} from '../store/rows.js';
import {type EdgeRow, type SnapshotRow, type SymbolRow} from '../store/internal_models.js';
import {observeCleanRepositoryWorktree, revalidateRepositoryIdentityFence} from '../repository.js';
import {
  CODE_GRAPH_EXTRACTOR_GENERATION,
  CODE_GRAPH_SCHEMA_VERSION,
  type CodeGraphEdge,
  type CodeGraphSnapshot,
  type CodeGraphSymbol,
  type RepositoryIdentity,
} from '../types.js';
import {compareCodeUnits} from '../ordering.js';
import {CODE_GRAPH_FULL_REPOSITORY_SCOPE_KEY} from '../index_scope.js';
import {codeGraphCheckpointFileFactCacheIdentity} from './file_fact_identity.js';
import {
  CODE_GRAPH_CHECKPOINT_ATTRIBUTION_CONTENT_BYTES_MAXIMUM,
  CODE_GRAPH_CHECKPOINT_ATTRIBUTION_FILES_MAXIMUM,
  CODE_GRAPH_CHECKPOINT_ATTRIBUTION_SOURCE_BYTES_MAXIMUM,
  compareCodeGraphCheckpointRecordOrderKeys,
  compareCodeGraphCheckpointRecords,
  emptyCodeGraphCheckpointCounts,
  isSafeCodeGraphCheckpointPath,
  parseCodeGraphCheckpointMetadataV1,
  parseCodeGraphCheckpointRecordV1,
  type CodeGraphCheckpointAbiInputV1,
  type CodeGraphCheckpointCountsV1,
  type CodeGraphCheckpointCoverageV1,
  type CodeGraphCheckpointMetadataV1,
  type CodeGraphCheckpointPortableInventoryV1,
  type CodeGraphCheckpointRecordV1,
  type CodeGraphCheckpointReuseV1,
  type CodeGraphCheckpointSpanV1,
} from './schema.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const CodeGraphCheckpointSpanSchema = Schema.Struct({
  column: Schema.Int,
  endColumn: Schema.Int,
  endLine: Schema.Int,
  line: Schema.Int,
});
const isCodeGraphCheckpointSpan = Schema.is(CodeGraphCheckpointSpanSchema);

export const CODE_GRAPH_CHECKPOINT_PROJECTION_LEASE_MILLISECONDS = 30 * 60_000;
export const CODE_GRAPH_CHECKPOINT_PROJECTION_LEASE_RENEWAL_INTERVAL_MILLISECONDS = 10 * 60_000;
export const CODE_GRAPH_CHECKPOINT_PROJECTION_DEFAULT_PAGE_SIZE = 1_000;
export const CODE_GRAPH_CHECKPOINT_PROJECTION_MAXIMUM_PAGE_SIZE = 1_000;

const FILE_FACT_PAGE_SIZE_MAXIMUM = 8;
const LANGUAGE_PACK_PROVENANCE_MAXIMUM = 1_024;
export const CODE_GRAPH_CHECKPOINT_GIT_PATHSPEC_BYTES_MAXIMUM = 64 * 1_024;
const GIT_TREE_OUTPUT_BYTES_MAXIMUM = 256 * 1_024;

export class CodeGraphCheckpointProjectionError extends Schema.TaggedError<
  CodeGraphCheckpointProjectionError,
  {readonly brand: unique symbol}
>()('CodeGraphCheckpointProjectionError', {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

export interface CodeGraphCheckpointProjectionRequest<E = never, R = never> {
  readonly abi: CodeGraphCheckpointAbiInputV1;
  readonly databasePath: string;
  readonly identity: RepositoryIdentity;
  readonly pageSize?: number;
  readonly snapshotId: string;
  /** Called exactly once, inside the same SQLite read transaction as every record page. */
  readonly writeMetadata: (metadata: CodeGraphCheckpointMetadataV1) => Effect.Effect<void, E, R>;
  /** Receives non-empty pages in canonical checkpoint order. */
  readonly writeRecords: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>;
}

export interface CodeGraphCheckpointProjectionSummary {
  readonly counts: CodeGraphCheckpointCountsV1;
  readonly metadata: CodeGraphCheckpointMetadataV1;
  readonly snapshotId: string;
}

interface ProjectionFenceRow extends SnapshotRow {
  readonly alias_count: number;
  readonly file_set_fingerprint: string;
  readonly generation: number;
  readonly inventory_receipt_json: unknown;
  readonly lexical_format_version: number;
  readonly lexical_posting_count: number;
  readonly lexical_logical_posting_count: number;
  readonly lexical_symbol_count: number;
  readonly lexical_term_count: number;
  readonly lookup_count: number;
  readonly repository_display_name: string;
  readonly repository_object_format: string;
  readonly reexport_count: number;
  readonly reuse_extractor_set: string;
  readonly reuse_format_version: number;
  readonly resolution_surface_version: number;
  readonly workspace_fingerprint: string;
}

interface PackProvenanceRow {
  readonly cache_identity: string;
  readonly derivation_identity: string;
  readonly pack_id: string;
  readonly resolution_domain: string;
  readonly resolution_version: string;
}

interface SnapshotFileRow {
  readonly content_hash: string;
  readonly language: string;
  readonly mode: string;
  readonly path: string;
  readonly raw_content_hash: unknown;
  readonly size: number;
  readonly source: string;
}

interface GitTreeEntry {
  readonly blobId: string;
  readonly mode: string;
  readonly path: string;
  readonly size: number;
}

interface FileFactRow {
  readonly content_hash: string;
  readonly extractor_set: string;
  readonly facts_json: string;
  readonly path: string;
  readonly path_hint: string;
  readonly shard_content_hash: string;
}

interface WorkspaceScopeRow {
  readonly build_system: string;
  readonly diagnostics_json: string;
  readonly id: string;
  readonly name: string;
  readonly provenance: 'declared' | 'inferred';
  readonly root: string;
}

interface WorkspaceComponentRow {
  readonly build_system: string;
  readonly diagnostics_json: string;
  readonly id: string;
  readonly kind: 'module' | 'package' | 'project' | 'target';
  readonly languages_json: string;
  readonly name: string;
  readonly provenance: 'declared' | 'inferred';
  readonly resolution_domain: string;
  readonly root: string;
  readonly source_roots_json: string;
  readonly workspace_id: string;
  readonly workspace_roots_json: string;
}

interface WorkspaceDependencyRow {
  readonly evidence: unknown;
  readonly provenance: 'declared' | 'inferred';
  readonly source_component_id: string;
  readonly target_component_id: string;
}

interface WorkspaceExternalDependencyRow {
  readonly dependency_kind: 'development' | 'optional' | 'peer' | 'runtime';
  readonly ecosystem: 'npm';
  readonly evidence_path: string;
  readonly evidence_span_json: unknown;
  readonly import_alias: string;
  readonly package_name: string;
  readonly source_component_id: string;
  readonly version_constraint: string;
}

interface SymbolLookupRow {
  readonly evidence_edge_id: unknown;
  readonly evidence_path: unknown;
  readonly exported: number;
  readonly lookup_key: string;
  readonly provenance: 'alias' | 'symbol';
  readonly resolution_domain: string;
  readonly symbol_id: string;
}

interface ReexportRow {
  readonly imported_name: string;
  readonly local_name: string;
  readonly source_path: string;
  readonly target_path: string;
}

interface MonikerRow {
  readonly component_id: unknown;
  readonly dependency_kind: unknown;
  readonly evidence_path: string;
  readonly evidence_span_json: string;
  readonly id: string;
  readonly identity: string;
  readonly import_path: unknown;
  readonly kind: string;
  readonly package_name: unknown;
  readonly package_version: unknown;
  readonly qualified_name: unknown;
  readonly resolution_domain: string;
  readonly role: 'export' | 'import';
  readonly scheme: 'package' | 'protobuf';
  readonly symbol_id: unknown;
  readonly version: number;
}

interface LexicalRow {
  readonly symbol_id: string;
  readonly term: string;
  readonly weight: number;
}

/**
 * Streams one self-contained logical checkpoint projection without hydrating a graph in memory.
 *
 * The caller owns transport spooling and final output publication. This function owns the
 * exact-clean Git fences, snapshot lease, one SQLite read transaction, bounded keyset pages,
 * logical-row validation, and canonical record ordering.
 */

export function projectInReadTransaction<E, R>(
  request: CodeGraphCheckpointProjectionRequest<E, R>,
  selected: CodeGraphSnapshot,
  pageSize: number,
) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const openingFence = yield* loadProjectionFence(sql, selected.id);
        const snapshot = yield* attemptProjection('Checkpoint source snapshot is malformed.', () => {
          const parsed = snapshotFromRow(openingFence);
          validateSelectedSnapshot(parsed, request.identity);
          return parsed;
        });
        const inventory = decodeCodeGraphInventoryReuseReceipt(openingFence.inventory_receipt_json);
        if (inventory === undefined) {
          return yield* projectionFailure('The selected snapshot has no valid reusable inventory receipt.');
        }
        const packs = yield* loadPackProvenance(sql, snapshot.id);
        yield* attemptProjection('Checkpoint source fence is invalid.', () =>
          validateFence(openingFence, snapshot, request.identity, request.abi, packs),
        );
        const attributionGitEntries = yield* loadGitTreeEntries(
          request.identity,
          snapshot.commit,
          inventory.attributionFiles,
        );
        const metadata = yield* parseProjectionMetadata(
          request.abi,
          request.identity,
          snapshot,
          openingFence,
          inventory,
          attributionGitEntries,
        );
        yield* request.writeMetadata(metadata);

        const counts = emptyCodeGraphCheckpointCounts();
        let previous: CodeGraphCheckpointRecordV1 | undefined;
        const emit = (records: readonly CodeGraphCheckpointRecordV1[]) =>
          Effect.gen(function* () {
            if (records.length === 0) return;
            const parsed = yield* Effect.try({
              try: () => EffectArray.map(records, parseCodeGraphCheckpointRecordV1),
              catch: cause => projectionError('Checkpoint projection produced an invalid logical record.', cause),
            });
            for (const record of parsed) {
              if (previous !== undefined && compareCodeGraphCheckpointRecords(previous, record) >= 0) {
                return yield* projectionFailure(`Checkpoint projection record order changed at ${record.kind}.`);
              }
              counts[record.kind] += 1;
              previous = record;
            }
            yield* request.writeRecords(parsed);
          });

        const filePathDigest = new Bun.CryptoHasher('sha256');
        const factPathDigest = new Bun.CryptoHasher('sha256');
        yield* streamFiles(sql, request.identity, snapshot, pageSize, filePathDigest, emit);
        yield* streamFileFacts(sql, snapshot, Math.min(pageSize, FILE_FACT_PAGE_SIZE_MAXIMUM), factPathDigest, emit);
        if (counts.file !== counts['file-fact'] || filePathDigest.digest('hex') !== factPathDigest.digest('hex')) {
          return yield* projectionFailure('Checkpoint materialized file-fact coverage is incomplete.');
        }
        yield* streamWorkspaceScopes(sql, snapshot.id, pageSize, emit);
        yield* streamWorkspaceComponents(sql, snapshot.id, pageSize, emit);
        yield* streamWorkspaceDependencies(sql, snapshot.id, pageSize, emit);
        yield* streamWorkspaceExternalDependencies(sql, snapshot.id, pageSize, emit);
        yield* streamSymbols(sql, snapshot.id, pageSize, emit);
        const aliases = yield* streamSymbolLookups(sql, snapshot.id, pageSize, emit);
        yield* streamReexports(sql, snapshot.id, pageSize, emit);
        yield* streamEdges(sql, snapshot.id, pageSize, emit);
        yield* streamMonikers(sql, snapshot.id, pageSize, emit);
        yield* streamLexical(sql, snapshot.id, pageSize, emit);
        yield* emit(
          EffectArray.map(packs, pack => ({
            cacheIdentity: pack.cache_identity,
            derivationIdentity: pack.derivation_identity,
            id: pack.pack_id,
            kind: 'pack-provenance' as const,
            resolutionDomain: pack.resolution_domain,
            resolutionVersion: pack.resolution_version,
          })),
        );

        yield* attemptProjection('Checkpoint projection counts are invalid.', () =>
          validateProjectedCounts(counts, aliases, openingFence, snapshot, packs.length),
        );
        yield* validateLexicalCounts(sql, snapshot.id, openingFence);
        const closingFence = yield* loadProjectionFence(sql, selected.id);
        const fenceChanged = yield* attemptProjection(
          'Checkpoint source fence could not be compared.',
          () => projectionFenceDigest(openingFence) !== projectionFenceDigest(closingFence),
        );
        if (fenceChanged) {
          return yield* projectionFailure('The ready snapshot changed during checkpoint projection.');
        }
        return {
          counts: {...counts},
          metadata,
          snapshotId: snapshot.id,
        } satisfies CodeGraphCheckpointProjectionSummary;
      }),
    );
  });
}

export function normalizePageSize(value: number | undefined): number {
  const pageSize = value ?? CODE_GRAPH_CHECKPOINT_PROJECTION_DEFAULT_PAGE_SIZE;
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > CODE_GRAPH_CHECKPOINT_PROJECTION_MAXIMUM_PAGE_SIZE
  ) {
    throw CodeGraphCheckpointProjectionError.make({
      message: `Checkpoint projection page size must be an integer from 1 to ${CODE_GRAPH_CHECKPOINT_PROJECTION_MAXIMUM_PAGE_SIZE}.`,
    });
  }
  return pageSize;
}

export function validateProjectionIdentity(identity: RepositoryIdentity): void {
  if (identity.remoteIdentity === undefined) {
    throw CodeGraphCheckpointProjectionError.make({
      message: 'Portable checkpoints require a credential-free remote repository identity.',
    });
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(identity.headCommit)) {
    throw CodeGraphCheckpointProjectionError.make({message: 'Checkpoint repository HEAD is not a Git object ID.'});
  }
}

export function validateSelectedSnapshot(snapshot: CodeGraphSnapshot, identity: RepositoryIdentity): void {
  if ((snapshot.scopeId ?? CODE_GRAPH_FULL_REPOSITORY_SCOPE_KEY) !== CODE_GRAPH_FULL_REPOSITORY_SCOPE_KEY) {
    throw CodeGraphCheckpointProjectionError.make({
      message:
        'Checkpoint v1 export supports only the full repository graph; scoped graph transport requires a verified scope receipt.',
    });
  }
  if (
    snapshot.state !== 'ready' ||
    snapshot.dirty ||
    snapshot.baseSnapshotId !== undefined ||
    snapshot.repositoryId !== identity.repositoryId ||
    snapshot.commit !== identity.headCommit
  ) {
    throw CodeGraphCheckpointProjectionError.make({
      message: 'Checkpoint export requires the exact ready CLEAN root snapshot for the current repository HEAD.',
    });
  }
  if (snapshot.graphContentId === undefined) {
    throw CodeGraphCheckpointProjectionError.make({
      message: 'Checkpoint source snapshot has no graph content identity.',
    });
  }
}

export function observeExactCleanRepository(identity: RepositoryIdentity, phase: 'after' | 'before') {
  return Effect.gen(function* () {
    const observed = yield* revalidateRepositoryIdentityFence(identity.repoRoot, identity);
    if (
      observed.repositoryId !== identity.repositoryId ||
      observed.checkoutId !== identity.checkoutId ||
      observed.worktreeId !== identity.worktreeId ||
      observed.headCommit !== identity.headCommit ||
      observed.objectFormat !== identity.objectFormat
    ) {
      return yield* projectionFailure(`Repository identity changed ${phase} checkpoint projection.`);
    }
    if ((yield* observeCleanRepositoryWorktree(observed.repoRoot)) === undefined) {
      return yield* projectionFailure(`Repository worktree was not clean ${phase} checkpoint projection.`);
    }
  });
}

function loadProjectionFence(sql: SqlClient.SqlClient, snapshotId: string) {
  return Effect.gen(function* () {
    const rows = yield* sql.unsafe<ProjectionFenceRow>(
      `SELECT snapshot.*,
              repository.display_name AS repository_display_name,
              repository.object_format AS repository_object_format,
              generation.generation,
              receipt.format_version AS reuse_format_version,
              receipt.resolution_surface_version,
              receipt.extractor_set AS reuse_extractor_set,
              receipt.workspace_fingerprint,
              receipt.file_set_fingerprint,
              receipt.lookup_count,
              receipt.alias_count,
              receipt.reexport_count,
              receipt.inventory_receipt_json,
              lexical.format_version AS lexical_format_version,
              lexical.posting_count AS lexical_posting_count,
              ${isLexicalV2Snapshot(snapshotId) ? 'lexical.logical_posting_count' : 'lexical.posting_count'} AS lexical_logical_posting_count,
              lexical.symbol_count AS lexical_symbol_count,
              lexical.term_count AS lexical_term_count
       FROM snapshots AS snapshot
       JOIN repositories AS repository ON repository.id = snapshot.repository_id
       JOIN snapshot_extractor_generations AS generation ON generation.snapshot_id = snapshot.id
       JOIN snapshot_reuse_receipts AS receipt ON receipt.snapshot_id = snapshot.id
       JOIN ${isLexicalV2Snapshot(snapshotId) ? 'lexical_v2_formats' : 'lexical_storage_formats'} AS lexical ON lexical.snapshot_id = snapshot.id
       WHERE snapshot.id = ?
       LIMIT 2`,
      [snapshotId],
    );
    if (rows.length !== 1) {
      return yield* projectionFailure('The selected snapshot is not a complete reusable checkpoint root.');
    }
    if (isLexicalV2Snapshot(snapshotId)) {
      const binding = yield* loadLexicalViewBinding(sql, snapshotId);
      if (!binding || binding.baseSnapshotId !== (rows[0].base_snapshot_id ?? undefined))
        return yield* projectionFailure('Checkpoint V2 layout binding is invalid.');
    }
    return rows[0];
  });
}

function loadPackProvenance(sql: SqlClient.SqlClient, snapshotId: string) {
  return Effect.gen(function* () {
    const rows = yield* sql.unsafe<PackProvenanceRow>(
      `SELECT pack_id, cache_identity, derivation_identity, resolution_domain, resolution_version
       FROM snapshot_pack_provenance
       WHERE snapshot_id = ?
       ORDER BY pack_id COLLATE BINARY
       LIMIT ?`,
      [snapshotId, LANGUAGE_PACK_PROVENANCE_MAXIMUM + 1],
    );
    if (rows.length > LANGUAGE_PACK_PROVENANCE_MAXIMUM) {
      return yield* projectionFailure('Checkpoint language-pack provenance exceeds the bounded maximum.');
    }
    return rows;
  });
}

function validateFence(
  row: ProjectionFenceRow,
  snapshot: CodeGraphSnapshot,
  identity: RepositoryIdentity,
  abi: CodeGraphCheckpointAbiInputV1,
  packs: readonly PackProvenanceRow[],
): void {
  if (
    row.repository_display_name !== identity.displayName ||
    row.repository_object_format !== identity.objectFormat ||
    row.generation < CODE_GRAPH_EXTRACTOR_GENERATION ||
    row.reuse_format_version !== CODE_GRAPH_REUSABLE_BASE_RECEIPT_VERSION ||
    row.resolution_surface_version !== CODE_GRAPH_RESOLUTION_SURFACE_VERSION ||
    row.reuse_extractor_set !== snapshot.extractorSet ||
    row.lexical_format_version !== (isLexicalV2Snapshot(snapshot.id) ? 2 : CODE_GRAPH_LEXICAL_COMPACT_FORMAT_VERSION) ||
    abi.graphSchemaVersion !== CODE_GRAPH_SCHEMA_VERSION ||
    abi.inventoryPolicyVersion !== CODE_GRAPH_INVENTORY_ADMISSION_POLICY_VERSION ||
    abi.lexicalLogicalFormatVersion !== CODE_GRAPH_LEXICAL_LOGICAL_VERSION
  ) {
    throw CodeGraphCheckpointProjectionError.make({
      message: 'Checkpoint source ABI or reusable snapshot receipt is incompatible.',
    });
  }
  const persistedPacks = EffectArray.map(packs, pack => ({
    cacheIdentity: pack.cache_identity,
    derivationIdentity: pack.derivation_identity,
    id: pack.pack_id,
    resolutionDomain: pack.resolution_domain,
    resolutionVersion: pack.resolution_version,
  }));
  if (JSON.stringify(persistedPacks) !== JSON.stringify(abi.languagePacks)) {
    throw CodeGraphCheckpointProjectionError.make({
      message: 'Checkpoint ABI language-pack provenance does not match the ready snapshot.',
    });
  }
}

function parseProjectionMetadata(
  abi: CodeGraphCheckpointAbiInputV1,
  identity: RepositoryIdentity,
  snapshot: CodeGraphSnapshot,
  fence: ProjectionFenceRow,
  inventory: CodeGraphInventoryReuseReceipt,
  attributionGitEntries: ReadonlyMap<string, GitTreeEntry>,
) {
  return Effect.try({
    try: () =>
      parseCodeGraphCheckpointMetadataV1({
        abi,
        coverage: codeGraphCheckpointCoverage(snapshot.fileCount, inventory),
        repository: {
          caseMode: identity.caseMode,
          displayName: identity.displayName,
          objectFormat: identity.objectFormat,
          repositoryId: identity.repositoryId,
        },
        reuse: portableReuse(fence, inventory, attributionGitEntries, identity.objectFormat),
        source: {
          commit: snapshot.commit,
          extractorSet: snapshot.extractorSet,
          graphContentId: snapshot.graphContentId!,
        },
      }),
    catch: cause => projectionError('Checkpoint metadata could not be projected safely.', cause),
  });
}

export function codeGraphCheckpointCoverage(
  eligibleFiles: number,
  inventory: Pick<CodeGraphInventoryReuseReceipt, 'policyExclusions' | 'skipped'>,
): CodeGraphCheckpointCoverageV1 {
  if (
    !Number.isSafeInteger(eligibleFiles) ||
    eligibleFiles < 0 ||
    inventory.policyExclusions.files > inventory.skipped
  ) {
    throw CodeGraphCheckpointProjectionError.make({message: 'Checkpoint inventory coverage is inconsistent.'});
  }
  const reasons: Array<CodeGraphCheckpointCoverageV1['reasons'][number]> = EffectArray.map(
    EffectArray.filter(inventory.policyExclusions.reasons, reason => reason.files > 0),
    reason => ({bytes: reason.bytes, code: reason.reason, files: reason.files}),
  );
  const residual = inventory.skipped - inventory.policyExclusions.files;
  if (residual > 0) reasons.push({bytes: 0, code: 'inventory-other', files: residual});
  reasons.sort((left, right) => compareCodeUnits(left.code, right.code));
  return {
    eligibleFiles,
    excludedFiles: inventory.skipped,
    reasons,
    state: inventory.skipped === 0 ? 'complete' : 'partial',
  };
}

function portableReuse(
  fence: ProjectionFenceRow,
  inventory: CodeGraphInventoryReuseReceipt,
  attributionGitEntries: ReadonlyMap<string, GitTreeEntry>,
  objectFormat: RepositoryIdentity['objectFormat'],
): CodeGraphCheckpointReuseV1 {
  const portable = portableInventory(inventory, attributionGitEntries, objectFormat);
  const portableBytes = EffectArray.reduce(portable.attributionFiles, {content: 0, source: 0}, (totals, file) => ({
    content: totals.content + file.size,
    source: totals.source + file.blobSize,
  }));
  const inventoryIsPortable =
    portable.attributionFiles.length <= CODE_GRAPH_CHECKPOINT_ATTRIBUTION_FILES_MAXIMUM &&
    portableBytes.content <= CODE_GRAPH_CHECKPOINT_ATTRIBUTION_CONTENT_BYTES_MAXIMUM &&
    portableBytes.source <= CODE_GRAPH_CHECKPOINT_ATTRIBUTION_SOURCE_BYTES_MAXIMUM;
  return {
    fileSetFingerprint: fence.file_set_fingerprint,
    formatVersion: fence.reuse_format_version,
    ...(inventoryIsPortable ? {inventory: portable} : {}),
    resolutionSurfaceVersion: fence.resolution_surface_version,
    workspaceFingerprint: fence.workspace_fingerprint,
  };
}

function portableInventory(
  inventory: CodeGraphInventoryReuseReceipt,
  attributionGitEntries: ReadonlyMap<string, GitTreeEntry>,
  objectFormat: RepositoryIdentity['objectFormat'],
): CodeGraphCheckpointPortableInventoryV1 {
  return {
    attributionFiles: EffectArray.map(inventory.attributionFiles, file => {
      const git = attributionGitEntries.get(file.path);
      if (
        git === undefined ||
        git.blobId !== file.blobId ||
        git.mode !== file.mode ||
        codeGraphCommittedContentHash(objectFormat, git.blobId) !== file.contentHash
      ) {
        throw CodeGraphCheckpointProjectionError.make({
          message: `Checkpoint attribution context does not match exact commit path ${file.path}.`,
        });
      }
      return {
        blobId: file.blobId,
        blobSize: git.size,
        contentHash: file.contentHash,
        language: file.language,
        mode: file.mode,
        path: file.path,
        size: file.size,
        source: 'commit' as const,
      };
    }),
    contract: inventory.contract,
    ...(inventory.diagnostics.length === 0 ? {} : {diagnostics: inventory.diagnostics}),
    includeOpaqueCorpusAssets: inventory.includeOpaqueCorpusAssets,
    policyExclusions: {
      ...inventory.policyExclusions,
      reasons: [...inventory.policyExclusions.reasons].sort((left, right) =>
        compareCodeUnits(left.reason, right.reason),
      ),
    },
    skipped: inventory.skipped,
    version: inventory.version,
    workspace: {
      ...inventory.workspace,
      // Dependency usage only narrows local scope closures. Keep portable checkpoints readable by earlier receivers.
      projects: EffectArray.map(
        [...inventory.workspace.projects].sort((left, right) => compareCodeUnits(left.id, right.id)),
        project => ({
          ...project,
          dependencyDetails: EffectArray.map(project.dependencyDetails, ({usage: _usage, ...detail}) => detail),
        }),
      ),
      workspaces: [...inventory.workspace.workspaces].sort((left, right) => compareCodeUnits(left.id, right.id)),
    },
  };
}

function streamFiles<E, R>(
  sql: SqlClient.SqlClient,
  identity: RepositoryIdentity,
  snapshot: CodeGraphSnapshot,
  pageSize: number,
  pathDigest: Bun.CryptoHasher,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamSingleCursorPages(
    undefined,
    cursor =>
      sql.unsafe<SnapshotFileRow>(
        `SELECT path, content_hash, raw_content_hash, language, mode, size, source
         FROM snapshot_files
         WHERE snapshot_id = ? AND (? IS NULL OR path > ? COLLATE BINARY)
         ORDER BY path COLLATE BINARY
         LIMIT ?`,
        [snapshot.id, cursor ?? null, cursor ?? null, pageSize],
      ),
    row => row.path,
    rows =>
      Effect.gen(function* () {
        const gitEntries = yield* loadGitTreeEntries(identity, snapshot.commit, rows);
        const records = yield* attemptProjection('Checkpoint file metadata is malformed.', () =>
          EffectArray.map(rows, row => {
            const git = gitEntries.get(row.path);
            if (
              git === undefined ||
              row.source !== 'commit' ||
              git.mode !== row.mode ||
              git.size !== Number(row.size) ||
              codeGraphCommittedContentHash(identity.objectFormat, git.blobId) !== row.content_hash
            ) {
              throw CodeGraphCheckpointProjectionError.make({
                message: `Checkpoint file metadata does not match exact commit path ${row.path}.`,
              });
            }
            updatePathDigest(pathDigest, row.path);
            const rawContentHash = optionalText(row.raw_content_hash);
            return {
              blobId: git.blobId,
              contentHash: row.content_hash,
              kind: 'file' as const,
              language: row.language,
              mode: row.mode,
              path: row.path,
              ...(rawContentHash === undefined ? {} : {rawContentHash}),
              size: Number(row.size),
              source: 'commit' as const,
            };
          }),
        );
        yield* emit(records);
      }),
  );
}

function loadGitTreeEntries<T extends {readonly path: string}>(
  identity: RepositoryIdentity,
  commit: string,
  files: readonly T[],
) {
  return Effect.gen(function* () {
    const system = yield* SystemInfo;
    if (EffectArray.some(files, file => !isSafeCodeGraphCheckpointPath(file.path))) {
      return yield* projectionFailure('Checkpoint source contains an unsafe repository path.');
    }
    const entries = new Map<string, GitTreeEntry>();
    const batches = yield* attemptProjection('Checkpoint Git path batching failed.', () =>
      codeGraphCheckpointGitPathBatches(files),
    );
    for (const batch of batches) {
      const result = yield* runBinaryCommandEffect(
        'git',
        [
          '-C',
          identity.repoRoot,
          'ls-tree',
          '-l',
          '-z',
          '--full-tree',
          commit,
          '--',
          ...EffectArray.map(batch, file => file.path),
        ],
        {
          env: {...system.environment(), GIT_LITERAL_PATHSPECS: '1'},
          maxOutputBytes: GIT_TREE_OUTPUT_BYTES_MAXIMUM,
          timeoutMs: 30_000,
        },
      );
      const observed = yield* Effect.try({
        try: () => parseGitTreeEntries(result.stdout, identity.objectFormat),
        catch: cause => projectionError('Exact-commit Git file metadata is malformed.', cause),
      });
      for (const [path, entry] of observed) {
        if (entries.has(path)) return yield* projectionFailure('Exact-commit Git file metadata is duplicated.');
        entries.set(path, entry);
      }
    }
    if (entries.size !== files.length || EffectArray.some(files, file => !entries.has(file.path))) {
      return yield* projectionFailure('Exact-commit Git file metadata is incomplete.');
    }
    return entries;
  });
}

/** Split literal Git pathspec arguments under a reviewed byte ceiling, independently of row-page tuning. */
export function codeGraphCheckpointGitPathBatches<T extends {readonly path: string}>(
  files: readonly T[],
): readonly (readonly T[])[] {
  const encoder = new TextEncoder();
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const file of files) {
    // One byte accounts for argv's terminating NUL. Fixed Git arguments stay
    // outside this budget and leave ample space below the platform ARG_MAX.
    const pathBytes = encoder.encode(file.path).byteLength + 1;
    if (pathBytes > CODE_GRAPH_CHECKPOINT_GIT_PATHSPEC_BYTES_MAXIMUM) {
      throw CodeGraphCheckpointProjectionError.make({message: 'Checkpoint Git path exceeds the pathspec byte budget.'});
    }
    if (batch.length > 0 && bytes > CODE_GRAPH_CHECKPOINT_GIT_PATHSPEC_BYTES_MAXIMUM - pathBytes) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += pathBytes;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export function parseGitTreeEntries(
  output: Uint8Array,
  objectFormat: RepositoryIdentity['objectFormat'],
): ReadonlyMap<string, GitTreeEntry> {
  const text = new TextDecoder('utf-8', {fatal: true}).decode(output);
  if (text.length === 0) return new Map();
  if (!Effect2.pipe(text, EffectString.endsWith('\0')))
    throw CodeGraphCheckpointProjectionError.make({message: 'Git tree output is not NUL terminated.'});
  const entries = new Map<string, GitTreeEntry>();
  const objectIdPattern = objectFormat === 'sha1' ? /^[0-9a-f]{40}$/u : /^[0-9a-f]{64}$/u;
  for (const encoded of Effect2.pipe(text, __effectPipeInput => {
    const __effectPipeStage0 = Effect2.pipe(__effectPipeInput, EffectString.slice(0, -1));
    const __effectPipeStage1 = Effect2.pipe(__effectPipeStage0, EffectString.split('\0'));
    return __effectPipeStage1;
  })) {
    const separator = Effect2.pipe(
      encoded,
      EffectString.indexOf('\t'),
      Effect2.Option.getOrElse(() => -1),
    );
    const metadata = /^(\d{6}) ([a-z]+) ([0-9a-f]+) +(\d+)$/u.exec(
      Effect2.pipe(encoded, EffectString.slice(0, separator)),
    );
    if (separator < 0 || metadata === null) {
      throw CodeGraphCheckpointProjectionError.make({message: 'Git tree entry is malformed.'});
    }
    const [, mode, type, blobId, encodedSize] = metadata;
    const path = Effect2.pipe(encoded, EffectString.slice(separator + 1));
    const size = Number(encodedSize);
    if (
      !/^\d{6}$/u.test(mode) ||
      type !== 'blob' ||
      !objectIdPattern.test(blobId) ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      !isSafeCodeGraphCheckpointPath(path) ||
      entries.has(path)
    ) {
      throw CodeGraphCheckpointProjectionError.make({message: 'Git tree entry is invalid.'});
    }
    entries.set(path, {blobId, mode, path, size});
  }
  return entries;
}

function streamFileFacts<E, R>(
  sql: SqlClient.SqlClient,
  snapshot: CodeGraphSnapshot,
  pageSize: number,
  pathDigest: Bun.CryptoHasher,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamSingleCursorPages(
    undefined,
    cursor =>
      sql.unsafe<FileFactRow>(
        `SELECT file.path, file.content_hash, shard.content_hash AS shard_content_hash,
                shard.path_hint, shard.extractor_set, shard.facts_json
         FROM snapshot_files AS file
         JOIN snapshot_file_shards AS association
           ON association.snapshot_id = file.snapshot_id AND association.path = file.path
         JOIN materialized_file_shards AS shard ON shard.id = association.shard_id
         WHERE file.snapshot_id = ? AND (? IS NULL OR file.path > ? COLLATE BINARY)
         ORDER BY file.path COLLATE BINARY
         LIMIT ?`,
        [snapshot.id, cursor ?? null, cursor ?? null, pageSize],
      ),
    row => row.path,
    rows =>
      Effect.gen(function* () {
        const records = yield* Effect.try({
          try: () =>
            EffectArray.map(rows, row => {
              if (
                row.path_hint !== row.path ||
                row.extractor_set !== snapshot.extractorSet ||
                row.shard_content_hash !== row.content_hash
              ) {
                throw CodeGraphCheckpointProjectionError.make({
                  message: `Materialized checkpoint fact provenance changed for ${row.path}.`,
                });
              }
              const facts = decodeStoredCodeGraphFact(row.facts_json, row.path).facts;
              updatePathDigest(pathDigest, row.path);
              return {
                cacheIdentity: codeGraphCheckpointFileFactCacheIdentity(facts),
                factRole: 'materialized' as const,
                facts,
                kind: 'file-fact' as const,
                path: row.path,
              };
            }),
          catch: cause => projectionError('Materialized checkpoint file facts are invalid.', cause),
        });
        yield* emit(records);
      }),
  );
}

function streamWorkspaceScopes<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamSingleCursorPages(
    undefined,
    cursor =>
      sql.unsafe<WorkspaceScopeRow>(
        `SELECT id, build_system, name, root, provenance, diagnostics_json
         FROM workspace_scopes
         WHERE snapshot_id = ? AND (? IS NULL OR id > ? COLLATE BINARY)
         ORDER BY id COLLATE BINARY
         LIMIT ?`,
        [snapshotId, cursor ?? null, cursor ?? null, pageSize],
      ),
    row => row.id,
    rows =>
      decodeAndEmit(
        rows,
        row => ({
          buildSystem: row.build_system,
          diagnostics: parseStringArray(row.diagnostics_json, 'workspace diagnostics'),
          id: row.id,
          kind: 'workspace-scope',
          name: row.name,
          provenance: row.provenance,
          root: row.root,
        }),
        emit,
        'workspace scopes',
      ),
  );
}

function streamWorkspaceComponents<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamSingleCursorPages(
    undefined,
    cursor =>
      sql.unsafe<WorkspaceComponentRow>(
        `SELECT id, workspace_id, build_system, kind, name, root, resolution_domain,
                languages_json, source_roots_json, workspace_roots_json, provenance, diagnostics_json
         FROM workspace_components
         WHERE snapshot_id = ? AND (? IS NULL OR id > ? COLLATE BINARY)
         ORDER BY id COLLATE BINARY
         LIMIT ?`,
        [snapshotId, cursor ?? null, cursor ?? null, pageSize],
      ),
    row => row.id,
    rows =>
      decodeAndEmit(
        rows,
        row => ({
          buildSystem: row.build_system,
          componentKind: row.kind,
          diagnostics: parseStringArray(row.diagnostics_json, 'component diagnostics'),
          id: row.id,
          kind: 'workspace-component',
          languages: parseStringArray(row.languages_json, 'component languages'),
          name: row.name,
          provenance: row.provenance,
          resolutionDomain: row.resolution_domain,
          root: row.root,
          sourceRoots: parseStringArray(row.source_roots_json, 'component source roots'),
          workspaceId: row.workspace_id,
          workspaceRoots: parseStringArray(row.workspace_roots_json, 'component workspace roots'),
        }),
        emit,
        'workspace components',
      ),
  );
}

function streamWorkspaceDependencies<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamCompositeCursorPages(
    undefined,
    cursor =>
      sql.unsafe<WorkspaceDependencyRow>(
        `SELECT source_component_id, target_component_id, provenance, evidence
         FROM workspace_component_dependencies
         WHERE snapshot_id = ?
           AND (? IS NULL OR (source_component_id, target_component_id, provenance) > (?, ?, ?))
         ORDER BY source_component_id COLLATE BINARY, target_component_id COLLATE BINARY, provenance COLLATE BINARY
         LIMIT ?`,
        [snapshotId, cursor?.[0] ?? null, ...(cursor ?? ['', '', '']), pageSize],
      ),
    row => [row.source_component_id, row.target_component_id, row.provenance],
    rows =>
      emit(
        EffectArray.map(rows, row => {
          const evidence = optionalText(row.evidence);
          return {
            ...(evidence === undefined ? {} : {evidence}),
            kind: 'workspace-dependency' as const,
            provenance: row.provenance,
            sourceComponentId: row.source_component_id,
            targetComponentId: row.target_component_id,
          };
        }),
      ),
  );
}

function streamWorkspaceExternalDependencies<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamCompositeCursorPages(
    undefined,
    cursor =>
      sql.unsafe<WorkspaceExternalDependencyRow>(
        `SELECT source_component_id, ecosystem, package_name, import_alias, dependency_kind,
                version_constraint, evidence_path, evidence_span_json
         FROM workspace_external_dependencies
         WHERE snapshot_id = ?
           AND (? IS NULL OR (
             source_component_id, ecosystem, package_name, import_alias,
             dependency_kind, version_constraint, evidence_path
           ) > (?, ?, ?, ?, ?, ?, ?))
         ORDER BY source_component_id COLLATE BINARY, ecosystem COLLATE BINARY, package_name COLLATE BINARY,
                  import_alias COLLATE BINARY, dependency_kind COLLATE BINARY,
                  version_constraint COLLATE BINARY, evidence_path COLLATE BINARY
         LIMIT ?`,
        [snapshotId, cursor?.[0] ?? null, ...(cursor ?? ['', '', '', '', '', '', '']), pageSize],
      ),
    row => [
      row.source_component_id,
      row.ecosystem,
      row.package_name,
      row.import_alias,
      row.dependency_kind,
      row.version_constraint,
      row.evidence_path,
    ],
    rows =>
      decodeAndEmit(
        rows,
        row => {
          const evidenceSpan = parseOptionalSpan(row.evidence_span_json, 'external dependency evidence span');
          return {
            dependencyKind: row.dependency_kind,
            ecosystem: row.ecosystem,
            evidencePath: row.evidence_path,
            ...(evidenceSpan === undefined ? {} : {evidenceSpan}),
            importAlias: row.import_alias,
            kind: 'workspace-external-dependency',
            packageName: row.package_name,
            sourceComponentId: row.source_component_id,
            versionConstraint: row.version_constraint,
          };
        },
        emit,
        'workspace external dependencies',
      ),
  );
}

function streamSymbols<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamSingleCursorPages(
    undefined,
    cursor =>
      sql.unsafe<SymbolRow>(
        `SELECT id, content_hash, kind, name, qualified_name, path, language, arity,
                lookup_keys_json, resolution_domain, resolution_scope_id, package_name,
                exported, signature, documentation, span_json
         FROM symbols
         WHERE snapshot_id = ?
           ${cursor === undefined ? '' : 'AND id > ? COLLATE BINARY'}
         ORDER BY id COLLATE BINARY
         LIMIT ?`,
        cursor === undefined ? [snapshotId, pageSize] : [snapshotId, cursor, pageSize],
      ),
    row => row.id,
    rows => decodeAndEmit(rows, row => symbolRecord(symbolFromRow(row)), emit, 'symbols'),
  );
}

function symbolRecord(symbol: CodeGraphSymbol): CodeGraphCheckpointRecordV1 {
  return {
    ...(symbol.arity === undefined ? {} : {arity: symbol.arity}),
    contentHash: symbol.contentHash,
    ...(symbol.documentation === undefined ? {} : {documentation: symbol.documentation}),
    exported: symbol.exported,
    id: symbol.id,
    kind: 'symbol',
    language: symbol.language,
    ...(symbol.lookupKeys === undefined ? {} : {lookupKeys: symbol.lookupKeys}),
    name: symbol.name,
    ...(symbol.packageName === undefined ? {} : {packageName: symbol.packageName}),
    path: symbol.path,
    qualifiedName: symbol.qualifiedName,
    ...(symbol.resolutionDomain === undefined ? {} : {resolutionDomain: symbol.resolutionDomain}),
    ...(symbol.resolutionScopeId === undefined ? {} : {resolutionScopeId: symbol.resolutionScopeId}),
    ...(symbol.signature === undefined ? {} : {signature: symbol.signature}),
    span: symbol.span,
    symbolKind: symbol.kind,
  };
}

function streamSymbolLookups<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return Effect.gen(function* () {
    let aliases = 0;
    yield* streamCompositeCursorPages(
      undefined,
      cursor =>
        sql.unsafe<SymbolLookupRow>(
          `SELECT lookup_key, symbol_id, resolution_domain, exported, provenance,
                  evidence_edge_id, evidence_path
           FROM snapshot_symbol_lookup
           WHERE snapshot_id = ?
             ${cursor === undefined ? '' : 'AND (lookup_key, symbol_id) > (?, ?)'}
           ORDER BY lookup_key COLLATE BINARY, symbol_id COLLATE BINARY
           LIMIT ?`,
          cursor === undefined ? [snapshotId, pageSize] : [snapshotId, ...cursor, pageSize],
        ),
      row => [row.lookup_key, row.symbol_id],
      rows =>
        Effect.gen(function* () {
          aliases += EffectArray.filter(rows, row => row.provenance === 'alias').length;
          yield* emit(
            EffectArray.map(rows, row => {
              const evidenceEdgeId = optionalText(row.evidence_edge_id);
              const evidencePath = optionalText(row.evidence_path);
              return {
                ...(evidenceEdgeId === undefined ? {} : {evidenceEdgeId}),
                ...(evidencePath === undefined ? {} : {evidencePath}),
                exported: row.exported === 1,
                kind: 'symbol-lookup' as const,
                lookupKey: row.lookup_key,
                provenance: row.provenance,
                resolutionDomain: row.resolution_domain,
                symbolId: row.symbol_id,
              };
            }),
          );
        }),
    );
    return aliases;
  });
}

function streamReexports<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamCompositeCursorPages(
    undefined,
    cursor =>
      sql.unsafe<ReexportRow>(
        `SELECT source_path, local_name, target_path, imported_name
         FROM snapshot_reexport_provenance
         WHERE snapshot_id = ?
           AND (? IS NULL OR (source_path, local_name, target_path, imported_name) > (?, ?, ?, ?))
         ORDER BY source_path COLLATE BINARY, local_name COLLATE BINARY,
                  target_path COLLATE BINARY, imported_name COLLATE BINARY
         LIMIT ?`,
        [snapshotId, cursor?.[0] ?? null, ...(cursor ?? ['', '', '', '']), pageSize],
      ),
    row => [row.source_path, row.local_name, row.target_path, row.imported_name],
    rows =>
      emit(
        EffectArray.map(rows, row => ({
          importedName: row.imported_name,
          kind: 'reexport' as const,
          localName: row.local_name,
          sourcePath: row.source_path,
          targetPath: row.target_path,
        })),
      ),
  );
}

function streamEdges<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamSingleCursorPages(
    undefined,
    cursor =>
      sql.unsafe<EdgeRow>(
        `SELECT id, source_id, source_name, relation, target_id, target_name,
                provenance, confidence, evidence_path, evidence_span_json
         FROM edges
         WHERE snapshot_id = ?
           ${cursor === undefined ? '' : 'AND id > ? COLLATE BINARY'}
         ORDER BY id COLLATE BINARY
         LIMIT ?`,
        cursor === undefined ? [snapshotId, pageSize] : [snapshotId, cursor, pageSize],
      ),
    row => row.id,
    rows => decodeAndEmit(rows, row => edgeRecord(edgeFromRow(row)), emit, 'edges'),
  );
}

function edgeRecord(edge: CodeGraphEdge): CodeGraphCheckpointRecordV1 {
  return {
    confidence: edge.confidence,
    evidencePath: edge.evidencePath,
    evidenceSpan: edge.evidenceSpan,
    id: edge.id,
    kind: 'edge',
    provenance: edge.provenance,
    relation: edge.relation,
    ...(edge.sourceId === undefined ? {} : {sourceId: edge.sourceId}),
    sourceName: edge.sourceName,
    ...(edge.targetId === undefined ? {} : {targetId: edge.targetId}),
    targetName: edge.targetName,
  };
}

function streamMonikers<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamSingleCursorPages(
    undefined,
    cursor =>
      sql.unsafe<MonikerRow>(
        `SELECT moniker.id, moniker.version, moniker.scheme, moniker.role, moniker.kind,
                moniker.resolution_domain, moniker.identity, moniker.package_name,
                moniker.package_version, moniker.import_path, moniker.qualified_name,
                moniker.component_id, moniker.symbol_id, moniker.dependency_kind,
                moniker.evidence_path, moniker.evidence_span_json
         FROM code_graph_monikers AS moniker
         LEFT JOIN snapshot_files AS evidence
           ON evidence.snapshot_id = moniker.snapshot_id AND evidence.path = moniker.evidence_path
         LEFT JOIN workspace_components AS component
           ON component.snapshot_id = moniker.snapshot_id AND component.id = moniker.component_id
         LEFT JOIN symbols AS symbol
           ON symbol.snapshot_id = moniker.snapshot_id AND symbol.id = moniker.symbol_id
         WHERE moniker.snapshot_id = ?
           AND evidence.path IS NOT NULL
           AND (moniker.component_id IS NULL OR component.id IS NOT NULL)
           AND (moniker.symbol_id IS NULL OR symbol.id IS NOT NULL)
           AND (? IS NULL OR moniker.id > ? COLLATE BINARY)
         ORDER BY moniker.id COLLATE BINARY
         LIMIT ?`,
        [snapshotId, cursor ?? null, cursor ?? null, pageSize],
      ),
    row => row.id,
    rows =>
      decodeAndEmit(
        rows,
        row => ({
          ...optionalFields({
            componentId: row.component_id,
            dependencyKind: row.dependency_kind,
            importPath: row.import_path,
            packageName: row.package_name,
            packageVersion: row.package_version,
            qualifiedName: row.qualified_name,
            symbolId: row.symbol_id,
          }),
          evidencePath: row.evidence_path,
          evidenceSpan: parseRequiredSpan(row.evidence_span_json, 'moniker evidence span'),
          id: row.id,
          identity: row.identity,
          kind: 'moniker',
          monikerKind: row.kind,
          resolutionDomain: row.resolution_domain,
          role: row.role,
          scheme: row.scheme,
          version: Number(row.version),
        }),
        emit,
        'monikers',
      ),
  );
}

function streamLexical<E, R>(
  sql: SqlClient.SqlClient,
  snapshotId: string,
  pageSize: number,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
) {
  return streamCompositeCursorPages(
    undefined,
    cursor => {
      if (isLexicalV2Snapshot(snapshotId)) {
        const statement = lexicalV2PageStatement(snapshotId, cursor ? [cursor[0], cursor[1]] : undefined, pageSize);
        return sql.unsafe<LexicalRow>(statement.text, statement.parameters);
      }
      return sql.unsafe<LexicalRow>(
        `SELECT term.term, symbol.symbol_id, posting.weight
         FROM lexical_compact_snapshots AS compact
         CROSS JOIN lexical_compact_terms AS term ON term.snapshot_key = compact.snapshot_key
         CROSS JOIN lexical_compact_postings AS posting
           ON posting.snapshot_key = compact.snapshot_key AND posting.term_key = term.term_key
         CROSS JOIN lexical_compact_symbols AS symbol
           ON symbol.snapshot_key = compact.snapshot_key AND symbol.symbol_key = posting.symbol_key
         WHERE compact.snapshot_id = ?
           ${cursor === undefined ? '' : 'AND term.term >= ? AND (term.term, symbol.symbol_id) > (?, ?)'}
         ORDER BY term.term COLLATE BINARY, symbol.symbol_id COLLATE BINARY
         LIMIT ?`,
        cursor === undefined ? [snapshotId, pageSize] : [snapshotId, cursor[0], ...cursor, pageSize],
      );
    },
    row => [row.term, row.symbol_id],
    rows =>
      emit(
        EffectArray.map(rows, row => ({
          kind: 'lexical' as const,
          symbolId: row.symbol_id,
          term: row.term,
          weight: Number(row.weight),
        })),
      ),
  );
}

function streamSingleCursorPages<Row, LoadE, LoadR, AcceptE, AcceptR>(
  initialCursor: string | undefined,
  load: (cursor: string | undefined) => Effect.Effect<readonly Row[], LoadE, LoadR>,
  cursorOf: (row: Row) => string,
  accept: (rows: readonly Row[]) => Effect.Effect<void, AcceptE, AcceptR>,
) {
  return Effect.gen(function* () {
    let cursor = initialCursor;
    for (;;) {
      const rows = yield* load(cursor);
      if (rows.length === 0) return;
      yield* accept(rows);
      const next = cursorOf(rows.at(-1)!);
      if (cursor !== undefined && compareCheckpointTuples([next], [cursor]) <= 0) {
        return yield* projectionFailure('Checkpoint keyset cursor did not advance.');
      }
      cursor = next;
    }
  });
}

function streamCompositeCursorPages<Row, Cursor extends readonly string[], LoadE, LoadR, AcceptE, AcceptR>(
  initialCursor: Cursor | undefined,
  load: (cursor: Cursor | undefined) => Effect.Effect<readonly Row[], LoadE, LoadR>,
  cursorOf: (row: Row) => Cursor,
  accept: (rows: readonly Row[]) => Effect.Effect<void, AcceptE, AcceptR>,
) {
  return Effect.gen(function* () {
    let cursor = initialCursor;
    for (;;) {
      const rows = yield* load(cursor);
      if (rows.length === 0) return;
      yield* accept(rows);
      const next = cursorOf(rows.at(-1)!);
      if (cursor !== undefined && compareCheckpointTuples(next, cursor) <= 0) {
        return yield* projectionFailure('Checkpoint composite keyset cursor did not advance.');
      }
      cursor = next;
    }
  });
}

function compareCheckpointTuples(left: readonly string[], right: readonly string[]): number {
  return compareCodeGraphCheckpointRecordOrderKeys({identity: left, kind: 'file'}, {identity: right, kind: 'file'});
}

function decodeAndEmit<Row, E, R>(
  rows: readonly Row[],
  map: (row: Row) => CodeGraphCheckpointRecordV1,
  emit: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, E, R>,
  label: string,
) {
  return Effect.try({
    try: () => EffectArray.map(rows, map),
    catch: cause => projectionError(`Checkpoint ${label} are malformed.`, cause),
  }).pipe(Effect.flatMap(emit));
}

function validateProjectedCounts(
  counts: CodeGraphCheckpointCountsV1,
  aliases: number,
  fence: ProjectionFenceRow,
  snapshot: CodeGraphSnapshot,
  packCount: number,
): void {
  if (
    counts.file !== snapshot.fileCount ||
    counts.symbol !== snapshot.symbolCount ||
    counts.edge !== snapshot.edgeCount ||
    counts['symbol-lookup'] !== Number(fence.lookup_count) ||
    aliases !== Number(fence.alias_count) ||
    counts.reexport !== Number(fence.reexport_count) ||
    counts.lexical !== Number(fence.lexical_logical_posting_count) ||
    counts['pack-provenance'] !== packCount
  ) {
    throw CodeGraphCheckpointProjectionError.make({
      message: 'Checkpoint logical surface counts do not match ready receipts.',
    });
  }
}

function validateLexicalCounts(sql: SqlClient.SqlClient, snapshotId: string, fence: ProjectionFenceRow) {
  return Effect.gen(function* () {
    if (isLexicalV2Snapshot(snapshotId)) {
      const statement = lexicalV2PhysicalCountStatement(snapshotId);
      const rows = yield* sql.unsafe<Record<string, number>>(statement.text, statement.parameters);
      const row = rows[0];
      const total = row
        ? row.owner_count +
          row.shared_count +
          row.symbol_count +
          row.scope_count +
          row.term_count +
          row.format_count +
          row.view_count +
          1
        : -1;
      if (
        !row ||
        row.obsolete_count !== 0 ||
        row.format_count !== 1 ||
        row.view_count !== 1 ||
        total !== Number(fence.lexical_posting_count) ||
        row.symbol_count !== Number(fence.lexical_symbol_count) ||
        row.term_count !== Number(fence.lexical_term_count)
      ) {
        return yield* projectionFailure('Checkpoint V2 physical categories differ from their immutable receipt.');
      }
      return;
    }
    const rows = yield* sql.unsafe<{
      readonly posting_count: number;
      readonly symbol_count: number;
      readonly term_count: number;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM lexical_compact_postings AS posting
          WHERE posting.snapshot_key = compact.snapshot_key) AS posting_count,
         (SELECT COUNT(*) FROM lexical_compact_symbols AS symbol
          WHERE symbol.snapshot_key = compact.snapshot_key) AS symbol_count,
         (SELECT COUNT(*) FROM lexical_compact_terms AS term
          WHERE term.snapshot_key = compact.snapshot_key) AS term_count
       FROM lexical_compact_snapshots AS compact
       WHERE compact.snapshot_id = ?
       LIMIT 2`,
      [snapshotId],
    );
    const row = rows[0];
    if (
      rows.length !== 1 ||
      Number(row?.posting_count) !== Number(fence.lexical_posting_count) ||
      Number(row?.symbol_count) !== Number(fence.lexical_symbol_count) ||
      Number(row?.term_count) !== Number(fence.lexical_term_count)
    ) {
      return yield* projectionFailure('Checkpoint compact lexical receipt is inconsistent.');
    }
  });
}

function projectionFenceDigest(row: ProjectionFenceRow): string {
  return sha256HexSync(
    JSON.stringify({
      aliasCount: row.alias_count,
      baseSnapshotId: row.base_snapshot_id,
      commit: row.commit_id,
      completedAt: row.completed_at,
      dirty: row.dirty,
      edgeCount: row.edge_count,
      extractorSet: row.extractor_set,
      fileCount: row.file_count,
      fileSetFingerprint: row.file_set_fingerprint,
      generation: row.generation,
      graphContentId: row.graph_content_id,
      id: row.id,
      inventory: sha256HexSync(typeof row.inventory_receipt_json === 'string' ? row.inventory_receipt_json : ''),
      lexicalFormat: row.lexical_format_version,
      lexicalPostings: row.lexical_posting_count,
      lexicalSymbols: row.lexical_symbol_count,
      lexicalTerms: row.lexical_term_count,
      lookupCount: row.lookup_count,
      repositoryId: row.repository_id,
      reexportCount: row.reexport_count,
      resolutionSurfaceVersion: row.resolution_surface_version,
      reuseFormatVersion: row.reuse_format_version,
      state: row.state,
      symbolCount: row.symbol_count,
      workspaceFingerprint: row.workspace_fingerprint,
    }),
  );
}

function updatePathDigest(hasher: Bun.CryptoHasher, path: string): void {
  hasher.update(`${new TextEncoder().encode(path).byteLength}:`);
  hasher.update(path);
  hasher.update('\0');
}

function isStringArray(value: unknown): value is readonly string[] {
  return EffectArray.isArray(value) && EffectArray.every(value, (item): item is string => typeof item === 'string');
}

function parseStringArray(value: string, label: string): readonly string[] {
  const parsed: unknown = JSON.parse(value);
  if (!isStringArray(parsed)) {
    throw CodeGraphCheckpointProjectionError.make({message: `Checkpoint ${label} are invalid.`});
  }
  return parsed;
}

function parseOptionalJson(value: unknown, label: string): unknown | undefined {
  const text = optionalText(value);
  return text === undefined ? undefined : parseRequiredJson(text, label);
}

function parseOptionalSpan(value: unknown, label: string): CodeGraphCheckpointSpanV1 | undefined {
  const parsed = parseOptionalJson(value, label);
  if (parsed === undefined) return undefined;
  if (!isCodeGraphCheckpointSpan(parsed))
    throw CodeGraphCheckpointProjectionError.make({message: `Checkpoint ${label} is invalid.`});
  return parsed;
}

function parseRequiredSpan(value: string, label: string): CodeGraphCheckpointSpanV1 {
  const parsed = parseRequiredJson(value, label);
  if (!isCodeGraphCheckpointSpan(parsed))
    throw CodeGraphCheckpointProjectionError.make({message: `Checkpoint ${label} is invalid.`});
  return parsed;
}

function parseRequiredJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch (cause) {
    throw projectionError(`Checkpoint ${label} is invalid.`, cause);
  }
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalFields(values: Readonly<Record<string, unknown>>): Record<string, string> {
  return EffectRecord.fromEntries(
    EffectArray.flatMap(EffectRecord.toEntries(values), ([key, value]) =>
      typeof value === 'string' ? [[key, value]] : [],
    ),
  );
}

function projectionError(message: string, cause: unknown): CodeGraphCheckpointProjectionError {
  return CodeGraphCheckpointProjectionError.make({
    message: cause instanceof Error && cause.message.length > 0 ? `${message} ${cause.message}` : message,
  });
}

export function attemptProjection<A>(message: string, attempt: () => A) {
  return Effect.try({
    try: attempt,
    catch: cause => (Schema.is(CodeGraphCheckpointProjectionError)(cause) ? cause : projectionError(message, cause)),
  });
}

function projectionFailure(message: string): Effect.Effect<never, CodeGraphCheckpointProjectionError> {
  return Effect.fail(CodeGraphCheckpointProjectionError.make({message: message}));
}

const AUTHORITY_INSERT_ROWS = 1_000;
const AUTHORITY_READ_ROWS = 1_000;

export class CodeGraphCheckpointAuthorityError extends Schema.TaggedError<
  CodeGraphCheckpointAuthorityError,
  {readonly brand: unique symbol}
>()('CodeGraphCheckpointAuthorityError', {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

/**
 * Binds source identity, ABI provenance, and logical records before any target
 * graph database is opened. A private SQLite spool preserves the product's
 * UTF-16 inventory ordering without retaining a repository-sized file list.
 */
export function withCodeGraphCheckpointAuthorityVerification<A, E, R>(
  header: CodeGraphCheckpointHeaderV1,
  consume: (
    accept: (records: readonly CodeGraphCheckpointRecordV1[]) => Effect.Effect<void, CodeGraphCheckpointAuthorityError>,
  ) => Effect.Effect<A, E, R>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const expectedPacks = header.abi.input.languagePacks;
      const extractorSet = codeGraphExtractorSetIdentityFromPackProvenance(expectedPacks);
      if (extractorSet !== header.source.extractorSet) {
        return yield* authorityFailure('Checkpoint source extractor identity does not match its ABI language packs.');
      }
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-checkpoint-authority-'});
      const databasePath = path.join(directory, 'authority.sqlite');
      return yield* Layer.build(SqliteClient.layer({disableWAL: true, filename: databasePath})).pipe(
        Effect.flatMap(sqliteContext =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql.unsafe(
              `CREATE TABLE authority_files (
             sort_key TEXT PRIMARY KEY NOT NULL,
             path TEXT UNIQUE NOT NULL,
             content_hash TEXT NOT NULL,
             language TEXT NOT NULL,
             mode TEXT NOT NULL
           ) WITHOUT ROWID`,
            );
            const remainingPacks = new Map(EffectArray.map(expectedPacks, pack => [pack.id, pack] as const));
            const result = yield* sql.withTransaction(
              consume(records =>
                Effect.gen(function* () {
                  const files = EffectArray.filter(records, record => record.kind === 'file');
                  for (let offset = 0; offset < files.length; offset += AUTHORITY_INSERT_ROWS) {
                    const batch = files.slice(offset, offset + AUTHORITY_INSERT_ROWS);
                    const parameters = EffectArray.flatMap(batch, file => [
                      utf16SortKey(file.path),
                      file.path,
                      file.contentHash,
                      file.language,
                      file.mode,
                    ]);
                    const placeholders = EffectArray.join(
                      EffectArray.map(batch, () => '(?, ?, ?, ?, ?)'),
                      ', ',
                    );
                    yield* sql.unsafe(
                      `INSERT INTO authority_files (sort_key, path, content_hash, language, mode) VALUES ${placeholders}`,
                      parameters,
                    );
                  }
                  for (const record of records) {
                    if (record.kind !== 'pack-provenance') continue;
                    const expected = remainingPacks.get(record.id);
                    if (expected === undefined || !samePackProvenance(record, expected)) {
                      return yield* authorityFailure(
                        `Checkpoint pack provenance does not match its ABI declaration: ${checkpointTerminalText(record.id)}`,
                      );
                    }
                    remainingPacks.delete(record.id);
                  }
                }).pipe(Effect.mapError(authorityError)),
              ),
            );
            if (remainingPacks.size > 0) {
              return yield* authorityFailure('Checkpoint records do not cover every ABI language pack.');
            }
            const accumulator = createCodeGraphContentIdentityAccumulator(extractorSet);
            let cursor = '';
            for (;;) {
              const rows = yield* sql.unsafe<{
                readonly content_hash: string;
                readonly language: string;
                readonly mode: string;
                readonly path: string;
                readonly sort_key: string;
              }>(
                `SELECT sort_key, path, content_hash, language, mode
             FROM authority_files
             WHERE sort_key > ?
             ORDER BY sort_key
             LIMIT ?`,
                [cursor, AUTHORITY_READ_ROWS],
              );
              for (const row of rows) {
                accumulator.update({
                  contentHash: row.content_hash,
                  language: row.language,
                  mode: row.mode,
                  path: row.path,
                });
              }
              if (rows.length < AUTHORITY_READ_ROWS) break;
              cursor = rows.at(-1)!.sort_key;
            }
            if (accumulator.digest() !== header.source.graphContentId) {
              return yield* authorityFailure(
                'Checkpoint graph content identity does not match its canonical file inventory.',
              );
            }
            return result;
          }).pipe(Effect.provide(sqliteContext)),
        ),
        Effect.mapError(authorityError),
      );
    }),
  );
}

function samePackProvenance(
  record: CodeGraphCheckpointPackProvenanceRecordV1,
  expected: CodeGraphLanguagePackProvenance,
): boolean {
  return (
    record.cacheIdentity === expected.cacheIdentity &&
    record.derivationIdentity === expected.derivationIdentity &&
    record.id === expected.id &&
    record.resolutionDomain === expected.resolutionDomain &&
    record.resolutionVersion === expected.resolutionVersion
  );
}

function utf16SortKey(value: string): string {
  // Big-endian UTF-16 bytes retain JavaScript code-unit ordering, including lone surrogates.
  return Buffer.from(value, 'utf16le').swap16().toString('hex');
}

function authorityFailure(message: string): Effect.Effect<never, CodeGraphCheckpointAuthorityError> {
  return Effect.fail(CodeGraphCheckpointAuthorityError.make({message: message}));
}

function authorityError(cause: unknown): CodeGraphCheckpointAuthorityError {
  return Schema.is(CodeGraphCheckpointAuthorityError)(cause)
    ? cause
    : CodeGraphCheckpointAuthorityError.make({cause, message: 'Checkpoint authority verification failed.'});
}

interface ImportCompletionBinding {
  readonly snapshotId: string;
  readonly input: CodeGraphCheckpointImportReceiptInput;
  readonly identity: RepositoryIdentity;
  readonly artifactVerification: unknown;
  readonly ownerToken?: string;
  readonly leaseToken?: string;
}
const completionProofs = new WeakMap<
  object,
  {
    readonly transaction: unknown;
    readonly sql: SqlClient.SqlClient;
    readonly snapshotId: string;
    readonly receipt: string;
    readonly completion: string;
  }
>();

/** Actual source-content proof is created and consumed under the publisher's one write transaction. */
export const verifyCheckpointCompletionInPublishingTransaction = Effect.fn('codeGraph.verifyCheckpointCompletion')(
  function* (sql: SqlClient.SqlClient, binding: ImportCompletionBinding) {
    const transaction = yield* Effect.serviceOption(sql.transactionService);
    if (Option.isNone(transaction))
      return yield* authorityFailure('Checkpoint completion requires its publishing transaction.');
    const verified = yield* Effect.try({
      try: () => requireFullCheckpointVerification(binding.artifactVerification),
      catch: authorityError,
    });
    const header = verified.header;
    const input = binding.input;
    if (
      header.packKind === 'delta' ||
      header.repository.repositoryId !== binding.identity.repositoryId ||
      header.repository.objectFormat !== binding.identity.objectFormat ||
      input.source.repositoryId !== header.repository.repositoryId ||
      input.source.commit !== header.source.commit ||
      input.source.graphContentId !== header.source.graphContentId ||
      input.abi.digest !== header.abi.digest ||
      input.logical.digest !== header.logical.digest ||
      input.artifact.digest !== EffectString.slice(7)(verified.descriptor.digest) ||
      input.artifact.size !== verified.descriptor.size ||
      canonicalJson(input.coverage) !== canonicalJson(header.coverage)
    ) {
      return yield* authorityFailure('Checkpoint completion differs from its verified artifact.');
    }
    yield* revalidateRepositoryIdentityFence(binding.identity.repoRoot, binding.identity);
    const rows = yield* sql<SnapshotRow>`SELECT * FROM snapshots WHERE id=${binding.snapshotId} LIMIT 2`;
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row ||
      row.repository_id !== input.source.repositoryId ||
      row.commit_id !== input.source.commit ||
      row.graph_content_id !== input.source.graphContentId ||
      row.extractor_set !== header.source.extractorSet ||
      row.dirty !== 0 ||
      row.base_snapshot_id !== null ||
      row.scope_id !== CODE_GRAPH_FULL_REPOSITORY_SCOPE_KEY ||
      row.state !== (binding.ownerToken === undefined ? 'ready' : 'building')
    ) {
      return yield* authorityFailure('Checkpoint completion source identity changed.');
    }
    const owners = yield* sql<{
      readonly owner_token: string;
    }>`SELECT owner_token FROM snapshot_build_owners WHERE snapshot_id=${binding.snapshotId} LIMIT 2`;
    if (binding.ownerToken !== undefined) {
      if (owners.length !== 1 || owners[0]?.owner_token !== binding.ownerToken)
        return yield* authorityFailure('Checkpoint completion lost its build owner.');
      const plans = yield* sql<{
        readonly expected_counts_json: string;
        readonly expected_batch_count: number;
      }>`SELECT expected_counts_json, expected_batch_count FROM checkpoint_import_builds WHERE snapshot_id=${binding.snapshotId} LIMIT 2`;
      const batches = yield* sql<{
        readonly batch_index: number;
        readonly batch_digest: string;
        readonly record_count: number;
      }>`SELECT batch_index,batch_digest,record_count FROM checkpoint_import_batches WHERE snapshot_id=${binding.snapshotId} ORDER BY batch_index`;
      if (
        plans.length !== 1 ||
        canonicalJson(JSON.parse(plans[0].expected_counts_json)) !== canonicalJson(header.counts) ||
        Number(plans[0].expected_batch_count) !== header.chunks.length ||
        batches.length !== header.chunks.length ||
        EffectArray.some(
          batches,
          (batch, i) =>
            Number(batch.batch_index) !== i ||
            batch.batch_digest !== header.chunks[i]?.digest.digest ||
            Number(batch.record_count) !== header.chunks[i]?.recordCount,
        )
      )
        return yield* authorityFailure('Checkpoint completion staging plan changed.');
    } else {
      const now = yield* Clock.currentTimeMillis;
      const leases = yield* sql<{
        readonly token: string;
      }>`SELECT token FROM snapshot_leases WHERE snapshot_id=${binding.snapshotId} AND token=${binding.leaseToken ?? ''} AND expires_at>${now} LIMIT 2`;
      if (owners.length !== 0 || leases.length !== 1)
        return yield* authorityFailure('Checkpoint completion has no live historical source lease.');
    }
    const snapshot = snapshotFromRow(row);
    const digest = checkpointLogicalRecordDigest(header);
    const counts = emptyCodeGraphCheckpointCounts();
    let previous: CodeGraphCheckpointRecordV1 | undefined;
    const emit = (records: readonly CodeGraphCheckpointRecordV1[]) =>
      Effect.try({
        try: () => {
          for (const raw of records) {
            const record = parseCodeGraphCheckpointRecordV1(raw);
            if (previous && compareCodeGraphCheckpointRecords(previous, record) >= 0)
              throw new Error('Checkpoint completion record order changed.');
            previous = record;
            counts[record.kind]++;
            digest.accept(record);
          }
        },
        catch: authorityError,
      });
    const files = new Bun.CryptoHasher('sha256'),
      facts = new Bun.CryptoHasher('sha256');
    yield* streamFiles(sql, binding.identity, snapshot, 1000, files, emit);
    yield* streamFileFacts(sql, snapshot, FILE_FACT_PAGE_SIZE_MAXIMUM, facts, emit);
    if (files.digest('hex') !== facts.digest('hex'))
      return yield* authorityFailure('Checkpoint completion file facts are incomplete.');
    yield* streamWorkspaceScopes(sql, snapshot.id, 1000, emit);
    yield* streamWorkspaceComponents(sql, snapshot.id, 1000, emit);
    yield* streamWorkspaceDependencies(sql, snapshot.id, 1000, emit);
    yield* streamWorkspaceExternalDependencies(sql, snapshot.id, 1000, emit);
    yield* streamSymbols(sql, snapshot.id, 1000, emit);
    yield* streamSymbolLookups(sql, snapshot.id, 1000, emit);
    yield* streamReexports(sql, snapshot.id, 1000, emit);
    yield* streamEdges(sql, snapshot.id, 1000, emit);
    yield* streamMonikers(sql, snapshot.id, 1000, emit);
    yield* streamLexical(sql, snapshot.id, 1000, emit);
    const packs = yield* loadPackProvenance(sql, snapshot.id);
    yield* emit(
      EffectArray.map(packs, pack => ({
        kind: 'pack-provenance' as const,
        id: pack.pack_id,
        cacheIdentity: pack.cache_identity,
        derivationIdentity: pack.derivation_identity,
        resolutionDomain: pack.resolution_domain,
        resolutionVersion: pack.resolution_version,
      })),
    );
    if (canonicalJson(counts) !== canonicalJson(header.counts) || digest.finish() !== header.logical.digest)
      return yield* authorityFailure('Actual stored checkpoint content differs from its verified artifact.');
    yield* revalidateRepositoryIdentityFence(binding.identity.repoRoot, binding.identity);
    if (binding.leaseToken !== undefined) {
      const now = yield* Clock.currentTimeMillis;
      const lease = yield* sql<{
        readonly token: string;
      }>`SELECT token FROM snapshot_leases WHERE snapshot_id=${binding.snapshotId} AND token=${binding.leaseToken} AND expires_at>${now} LIMIT 2`;
      if (lease.length !== 1)
        return yield* authorityFailure('Historical checkpoint source lease expired during verification.');
    }
    const token = Object.freeze({});
    completionProofs.set(token, {
      transaction: transaction.value,
      sql,
      snapshotId: snapshot.id,
      receipt: canonicalJson(input),
      completion: sha256HexSync(
        canonicalJson({domain: 'threadnote-original-checkpoint-completion-v1', input, logical: header.logical, counts}),
      ),
    });
    return token;
  },
);

export const consumeCheckpointCompletion = Effect.fn('codeGraph.consumeCheckpointCompletion')(function* (
  sql: SqlClient.SqlClient,
  token: object,
  snapshotId: string,
  input: CodeGraphCheckpointImportReceiptInput,
) {
  const proof = completionProofs.get(token);
  completionProofs.delete(token);
  const transaction = yield* Effect.serviceOption(sql.transactionService);
  if (
    !proof ||
    proof.sql !== sql ||
    Option.isNone(transaction) ||
    transaction.value !== proof.transaction ||
    snapshotId !== proof.snapshotId ||
    canonicalJson(input) !== proof.receipt
  )
    return yield* authorityFailure('Checkpoint completion is not valid in this publishing transaction.');
  return proof.completion;
});
