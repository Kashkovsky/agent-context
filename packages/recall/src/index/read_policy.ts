import {
  Context,
  Array as EffectArray,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
  String as EffectString,
  pipe as EffectArrayPipe,
} from 'effect';
import * as SqliteClient from '@effect/sql-sqlite-bun/SqliteClient';
import * as SqlClient from 'effect/sql/SqlClient';
import type {SqlError} from 'effect/sql/SqlError';
import type {RecallEligibilityPolicy} from '../eligibility.js';
import type {RecallCandidate} from '../rank.js';
import {makeRecallLexicalTermCache, type RecallLexicalTermCache} from '../tokenize.js';
import {recallUriScopePredicate} from './scope.js';

// This private marker permits candidate selection, never returning an authorized result.
const pendingExternalAuthorization = Symbol('recall.pendingExternalAuthorization');
export const DEFAULT_RECALL_QUERY_RESULT_LIMIT = 100;
export const MAX_READY_RECALL_SOURCE_CHECKS = 4_096;
export interface RecallReadyExactWindow {
  readonly scope: string;
  readonly term: string;
  readonly uris: readonly string[];
  readonly complete: boolean;
}
export function normalizeRecallExactTerms(terms: readonly string[]): readonly string[] {
  return [
    ...new Map(
      EffectArray.map(
        EffectArray.filter(EffectArray.map(terms, EffectString.trim), Boolean),
        term => [EffectString.toLocaleLowerCase()(term), term] as const,
      ),
    ).values(),
  ];
}
export class RecallReadyReadIncomplete extends Schema.TaggedError<
  RecallReadyReadIncomplete,
  {readonly brand: unique symbol}
>()('RecallReadyReadIncomplete', {
  message: Schema.String,
  maintenance: Schema.optionalKey(Schema.Literals(['refresh', 'reconcile'])),
  staleUris: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

export function readyRecallSelectionPolicy(policy: RecallEligibilityPolicy | undefined) {
  const base = policy ?? ({kind: 'candidate-policy', authority: 'any', projects: {mode: 'unrestricted'}} as const);
  return {...base, [pendingExternalAuthorization]: true};
}

export function recallSelectionDefersExternalAuthorization(policy: RecallEligibilityPolicy | undefined): boolean {
  return (
    policy !== undefined && pendingExternalAuthorization in policy && policy[pendingExternalAuthorization] === true
  );
}

/** Upper bound of the memory map that a ready lexical read may request. */
export const RECALL_READY_READ_MMAP_LIMIT_BYTES = 1024 * 1024 * 1024;

/** State that one ready-read worker shares across the reads of its requests. */
export interface RecallReadyWorkerScopeShape {
  /**
   * Live projections that this worker already read and indexed, keyed by the lexical content generation, the URI
   * and the source file identity. Never a read result: each read still applies its own selection and fences.
   */
  readonly validatedSources: Map<string, RecallCandidate | undefined>;
  /** Ranking terms this worker already tokenized; active only while the worker serves requests. */
  readonly lexicalTerms: RecallLexicalTermCache;
  /** The content generation each snapshot path last resolved to. */
  readonly generations: Map<string, string>;
}

export function makeRecallReadyWorkerScope(): RecallReadyWorkerScopeShape {
  return {validatedSources: new Map(), lexicalTerms: makeRecallLexicalTermCache(), generations: new Map()};
}

/**
 * Record the content generation a ready read resolved for its snapshot. When a published pointer moved since an
 * earlier read, drop every validated source, which belongs to an older generation. The ranking terms are dropped
 * too, only to bound memory: tokenization is pure, so they stay correct across generations.
 */
export function observeRecallReadyGeneration(
  scope: RecallReadyWorkerScopeShape,
  databasePath: string,
  generation: string,
) {
  const previous = scope.generations.get(databasePath);
  if (previous !== undefined && previous !== generation) {
    scope.validatedSources.clear();
    scope.lexicalTerms.terms.clear();
    scope.lexicalTerms.characters = 0;
    scope.generations.clear();
  }
  scope.generations.set(databasePath, generation);
}

/**
 * Present only inside a ready-read worker request. Its lexical reads then map the snapshot into memory instead of
 * reading each page with a system call, so concurrent workers share the operating-system page cache without kernel
 * contention, and its reads share validated sources.
 */
export const RecallReadyWorkerScope = Context.Reference<RecallReadyWorkerScopeShape | undefined>(
  '@threadnote/recall/index/RecallReadyWorkerScope',
  {defaultValue: () => undefined},
);

export interface RecallReadOnlyDatabaseOptions {
  /** Requested `PRAGMA mmap_size`; clamped to `RECALL_READY_READ_MMAP_LIMIT_BYTES`. Absent means no memory map. */
  readonly mmapBytes?: number;
}

/** @internal Exported for the read-policy test. */
export function boundedRecallReadMmapBytes(requested: number | undefined): number | undefined {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) return undefined;
  return Math.min(Math.floor(requested), RECALL_READY_READ_MMAP_LIMIT_BYTES);
}

export function useRecallDatabaseReadOnly<A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
  options: RecallReadOnlyDatabaseOptions = {},
): Effect.Effect<A, E | SqlError, Exclude<R, SqlClient.SqlClient>> {
  const mmapBytes = boundedRecallReadMmapBytes(options.mmapBytes);
  return Effect.scoped(
    Layer.build(
      SqliteClient.layer({
        create: false,
        busyTimeout: 50,
        disableWAL: true,
        filename: databasePath,
        readonly: true,
        readwrite: false,
      }).pipe(Layer.orDie),
    ).pipe(
      Effect.flatMap(context =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          // A memory map is safe because a published lexical file never shrinks: no lexical path runs VACUUM or
          // enables auto_vacuum, and a refresh without activation writes in place under SQLite locks. SQLite takes
          // its shared lock before it reads mapped pages. On Windows a mapped file cannot be deleted while it is
          // open, so legacy cleanup after publication is best-effort (see removeLegacyRecallIndexArtifacts).
          if (mmapBytes !== undefined) yield* sql.unsafe(`PRAGMA mmap_size = ${mmapBytes}`);
          return yield* sql.withTransaction(effect);
        }).pipe(Effect.provideService(SqlClient.SqlClient, Context.get(context, SqlClient.SqlClient))),
      ),
    ),
  );
}

export interface RecallMetadataRow {
  readonly key: string;
  readonly value: string;
}

export function loadRecallMetadata(sql: SqlClient.SqlClient) {
  return sql<RecallMetadataRow>`SELECT key, value FROM metadata`.pipe(
    Effect.map(rows => new Map(EffectArray.map(rows, row => [row.key, row.value]))),
  );
}

export function numericMetadata(metadata: ReadonlyMap<string, string>, key: string): number {
  const value = Number(metadata.get(key) ?? '0');
  return Number.isFinite(value) ? value : 0;
}

export function chunkRecallValues<Value>(values: readonly Value[], size: number): readonly (readonly Value[])[] {
  const chunks: Value[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

export const readRecallPublishedMetadataHint = Effect.fn('recall.publishedMetadataHint')(function* (config: {
  readonly root: string;
  readonly pointer: string;
  readonly fixed: string;
  readonly pointerVersion: number;
  readonly schemaVersion: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const databasePath = yield* resolveNegativeHintDatabasePath(fs, path, config);
  if (databasePath === undefined) return undefined;
  if (!(yield* fs.exists(databasePath))) return undefined;
  return yield* useRecallDatabaseReadOnly(
    databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const columns = yield* sql.unsafe<{readonly name: string; readonly pk: number}>("PRAGMA table_info('metadata')");
      if (
        columns.length !== 2 ||
        columns[0]?.name !== 'key' ||
        columns[0].pk !== 1 ||
        columns[1]?.name !== 'value' ||
        columns[1].pk !== 0
      )
        return undefined;
      const rows = yield* sql<{readonly key: string; readonly value: string | null}>`SELECT key,
        CASE WHEN typeof(value) = 'text' THEN CASE WHEN octet_length(value) <= 65536 THEN value END END AS value FROM metadata
      WHERE key IN ('schema_version', 'initialized', 'content_generation') LIMIT 3`;
      const metadata = new Map(EffectArray.map(rows, row => [row.key, row.value]));
      const generation = metadata.get('content_generation');
      return metadata.get('schema_version') === String(config.schemaVersion) &&
        metadata.get('initialized') === 'true' &&
        typeof generation === 'string' &&
        generation.length > 0 &&
        generation.length <= 65536
        ? generation
        : undefined;
    }),
  );
});

// Optional negative metadata must not add an unbounded pointer read before useful recall.
const resolveNegativeHintDatabasePath = Effect.fn('recall.resolveNegativeHintDatabasePath')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  config: {readonly root: string; readonly pointer: string; readonly fixed: string; readonly pointerVersion: number},
) {
  const pointerPath = config.pointer;
  if (!(yield* fs.exists(pointerPath))) return config.fixed;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(pointerPath);
      const info = yield* file.stat;
      if (info.type !== 'File' || info.size > 8192n) return undefined;
      const bytes = yield* file.readAlloc(8193);
      if (Option.isNone(bytes) || bytes.value.length !== Number(info.size) || bytes.value.length > 8192)
        return undefined;
      const raw = yield* Effect.try(() => new TextDecoder('utf-8', {fatal: true}).decode(bytes.value));
      const pointer = yield* Effect.try(() => JSON.parse(raw) as unknown);
      if (!Predicate.isObject(pointer)) return undefined;
      const relative =
        typeof pointer.database === 'string'
          ? EffectArrayPipe(pointer.database, EffectString.replaceAll('\\', '/'))
          : undefined;
      if (
        pointer.version !== config.pointerVersion ||
        !relative ||
        !EffectArrayPipe(relative, EffectString.startsWith('generations/')) ||
        EffectArray.some(
          EffectArrayPipe(relative, EffectString.split('/')),
          segment => segment === '' || segment === '.' || segment === '..',
        ) ||
        !EffectArrayPipe(relative, EffectString.endsWith('.sqlite'))
      )
        return undefined;
      const databasePath = path.join(config.root, ...EffectArrayPipe(relative, EffectString.split('/')));
      return (yield* fs.exists(databasePath)) ? databasePath : undefined;
    }),
  );
});

/**
 * Find an earlier selection that differs from this one only by URI scopes, when this one is global. The two reads
 * are equal when no indexed document lies outside the earlier scopes: they select from the same documents with the
 * same statistics. The SQL scope test is not wider than the in-memory one, so an unclear case runs the query.
 */
export const coveringScopedRecallSelection = Effect.fn('recall.coveringScopedSelection')(function* (
  sql: SqlClient.SqlClient,
  selections: readonly {readonly allowedUriScopes?: readonly string[]}[],
  index: number,
) {
  const selection = selections[index];
  if (selection === undefined || (selection.allowedUriScopes?.length ?? 0) > 0) return undefined;
  const comparable = (value: (typeof selections)[number]) =>
    JSON.stringify({...value, allowedUriScopes: undefined, onQueryDiagnostics: undefined});
  const target = comparable(selection);
  for (let earlier = 0; earlier < index; earlier += 1) {
    const candidate = selections[earlier];
    if (!candidate.allowedUriScopes?.length || comparable(candidate) !== target) continue;
    const scope = recallUriScopePredicate('d', candidate.allowedUriScopes);
    const rows = yield* sql.unsafe<{readonly outside: number}>(
      `SELECT EXISTS(SELECT 1 FROM documents AS d WHERE (${scope.sql}) IS NOT 1) AS outside`,
      [...scope.params],
    );
    if (rows[0]?.outside === 0) return earlier;
  }
  return undefined;
});
