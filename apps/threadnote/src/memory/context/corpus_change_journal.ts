import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Option, Path, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {memoryIdentityLockKey} from '@threadnote/memory/identity-alias';
import {recordMemoryRelocation, readMemoryWithRelocations} from '@threadnote/memory/relocation';
import {
  formatMemoryCodeCitation,
  assertMemoryCodeCitation,
  memoryCodeCitationAnchorId,
  MAX_MEMORY_CODE_CITATIONS,
  type MemoryCodeCitationV1,
} from '@threadnote/memory/code/citation';
import {memoryCodeCitationSharingBlocker} from '@threadnote/memory/code/citation-policy';
import {CorpusProvenanceReference} from '@threadnote/memory/consolidation';
import {parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {redactSensitiveText, scrubberBlocker} from '@threadnote/platform/scrubber';
import {threadnoteStorageLayout} from '@threadnote/store/layout';
import {parseResourceId} from '@threadnote/store/resource-id';
import {ResourceStore, type ResourceStoreMutation} from '@threadnote/store/resource-store';
import {readCanonicalMutationGeneration} from '@threadnote/store/resource/mutation_generation';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {resourceStoreLocation} from '../migrations.js';
import {validatePreviewMemoryPath} from '../../manager/memory/read.js';
import {stableJson} from '../../workflow_memory/protocol.js';
import {CorpusDecisionSchema} from './corpus_contract.js';

const MAX_RECEIPT_BYTES = 2 * 1024 * 1024;
const MAX_WORKFLOW_HISTORY_BYTES = 8 * 1024 * 1024;
const MAX_PROVENANCE_RESOURCES = 512;
const MAX_PROVENANCE_BYTES = 64 * 1024 * 1024;
const encoder = new TextEncoder();
const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const Subject = Schema.Struct({uri: Schema.String, hash: Digest, memoryId: Schema.optionalKey(Schema.String)});
const HistoryIndex = Schema.Array(Schema.Struct({uri: Schema.String, contentHash: Digest})).check(
  Schema.isMaxLength(16),
);
const Write = Schema.Struct({
  uri: Schema.String,
  before: Schema.NullOr(Digest),
  content: Schema.String,
  reusedFrom: Schema.optionalKey(Digest),
});
const ChangePlanSchema = Schema.Struct({
  version: Schema.Literal(1),
  id: Digest,
  inputs: Schema.Array(Subject).check(Schema.isMaxLength(16)),
  writes: Schema.Array(Write).check(Schema.isMaxLength(16)),
  removes: Schema.Array(Subject).check(Schema.isMaxLength(16)),
  provenanceHash: Schema.optionalKey(Digest),
  relocation: Schema.optionalKey(Schema.Struct({fromUri: Schema.String, toUri: Schema.String})),
});
const ProvenanceSource = Schema.Struct({
  uri: Schema.String,
  hash: Digest,
  prior: Schema.optionalKey(CorpusProvenanceReference),
});
const ProvenanceV2 = Schema.Struct({
  version: Schema.Literal(2),
  bodyHash: Digest,
  operationId: Digest,
  sources: Schema.Array(ProvenanceSource).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  citations: Schema.Array(Schema.Unknown),
  evidence: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      uri: Schema.String,
      revision: Schema.String,
      sourcePath: Schema.optionalKey(Schema.String),
      fromByte: Schema.Int,
      content: Schema.String,
    }),
  ),
  decision: CorpusDecisionSchema,
});
const ProvenanceVersion = Schema.Struct({version: Schema.Literals([1, 2])});
type CorpusOriginal = {readonly uri: string; readonly revision: string};
export type CorpusChangePlan = typeof ChangePlanSchema.Type;

export class CorpusChangeError extends Schema.TaggedError<CorpusChangeError, {readonly brand: unique symbol}>()(
  'CorpusChangeError',
  {message: Schema.String, staleBeforeWrite: Schema.Boolean},
) {}
export const corpusChangeError = (message: string, staleBeforeWrite = false) =>
  CorpusChangeError.make({message, staleBeforeWrite});

export function corpusPrivateUri(config: RuntimeConfig, name: string): string {
  return `threadnote://user/${uriSegment(config.user)}/private/corpus-maintenance/${name}.json`;
}

export const readCorpusResource = Effect.fn('corpusChange.readResource')(function* (
  config: RuntimeConfig,
  uri: string,
  maximumBytes = MAX_RECEIPT_BYTES,
) {
  const store = yield* ResourceStore;
  const result = yield* store
    .readBounded(resourceStoreLocation(config), uri, maximumBytes)
    .pipe(Effect.catchTag('ResourceNotFound', () => Effect.void));
  if (result?.truncated) return yield* corpusChangeError('Corpus resource exceeds its read bound.');
  return result?.content;
});

export const persistCorpusResource = Effect.fn('corpusChange.persistPrivate')(function* (
  config: RuntimeConfig,
  name: string,
  content: string,
) {
  if (encoder.encode(content).byteLength > MAX_RECEIPT_BYTES)
    return yield* corpusChangeError('Corpus receipt exceeds its size bound.');
  const uri = corpusPrivateUri(config, name);
  const store = yield* ResourceStore;
  const existing = yield* readCorpusResource(config, uri);
  if (existing === undefined) {
    yield* store.write(resourceStoreLocation(config), uri, content, {mode: 'create'});
  }
  if ((yield* readCorpusResource(config, uri)) !== content)
    return yield* corpusChangeError('The private receipt is missing or changed.');
});

function workflowHistoryName(uri: string, revision: string) {
  return `history-${sha256HexSync(JSON.stringify([uri, revision]))}.md`;
}

function workflowHistoryUri(config: RuntimeConfig, uri: string, revision: string) {
  return `threadnote://user/${uriSegment(config.user)}/private/corpus-maintenance/${workflowHistoryName(uri, revision)}`;
}

function isExactPrivateMemoryUri(config: RuntimeConfig, uri: string): boolean {
  try {
    const source = parseResourceId(uri);
    return (
      source.canonicalUri === uri &&
      source.namespace === 'user' &&
      source.anchor === undefined &&
      source.segments[0] === uriSegment(config.user) &&
      source.segments[1] === 'memories' &&
      source.segments[2] !== 'shared' &&
      /^.+\.md$/u.test(source.segments.at(-1) ?? '')
    );
  } catch {
    return false;
  }
}

const readCorpusOriginal = Effect.fn('corpusChange.readOriginal')(function* (
  config: RuntimeConfig,
  {uri, revision}: CorpusOriginal,
) {
  if (!isExactPrivateMemoryUri(config, uri)) return;
  const raw = yield* readCorpusResource(config, workflowHistoryUri(config, uri, revision), MAX_WORKFLOW_HISTORY_BYTES);
  if (raw !== undefined && sha256HexSync(raw) === revision) return raw;
});

export const verifyCorpusWorkflowHistory = Effect.fn('corpusChange.verifyWorkflowHistory')(function* (
  config: RuntimeConfig,
  uri: string,
  revision: string,
) {
  return (yield* readCorpusOriginal(config, {uri, revision})) !== undefined;
});

function maskNativeSessionHeader(uri: string, raw: string, provenSessionId: string): string {
  const separator = /\r?\n\r?\n/u.exec(raw);
  if (!separator) return raw;
  const header = EffectString.slice(0, separator.index)(raw);
  const lines = EffectString.split(/\r?\n/u)(header);
  if (lines[0] !== 'MEMORY' && lines[0] !== 'HANDOFF') return raw;
  const sessionHeaders = EffectArray.filter(lines, line => /^\s*source_session_id\s*[:=]/iu.test(line));
  if (sessionHeaders.length !== 1) return raw;
  const metadata = parseMemoryDocument(uri, raw)?.metadata;
  const id = metadata?.sourceSessionId;
  if (
    metadata?.visibility !== 'personal' ||
    metadata.sourceAgentClient !== 'threadnote' ||
    id !== provenSessionId ||
    !/^native-v1-[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id) ||
    EffectString.includes('..')(id) ||
    sessionHeaders[0] !== `source_session_id: ${id}`
  )
    return raw;

  // Keep the value and the rest of the document visible to the assignment scrubber.
  return (
    EffectString.replace(/\nsource_session_id: /u, '\nsource_workflow_id: ')(header) +
    EffectString.slice(separator.index)(raw)
  );
}

export function canRetainCorpusOriginal(config: RuntimeConfig, uri: string, raw: string, provenSessionId?: string) {
  if (
    !isExactPrivateMemoryUri(config, uri) ||
    encoder.encode(raw).byteLength > MAX_WORKFLOW_HISTORY_BYTES ||
    scrubberBlocker(raw)
  )
    return false;
  const checked = provenSessionId === undefined ? raw : maskNativeSessionHeader(uri, raw, provenSessionId);
  return redactSensitiveText(checked) === checked;
}

/** Preserve exact original bytes outside recall before any canonical change. */
export const retainCorpusOriginal = Effect.fn('corpusChange.retainOriginal')(function* (
  config: RuntimeConfig,
  uri: string,
  raw: string,
  provenSessionId?: string,
) {
  if (!canRetainCorpusOriginal(config, uri, raw, provenSessionId))
    return yield* corpusChangeError('The preimage cannot be copied safely. Preserve the original memory.');
  const revision = sha256HexSync(raw);
  const target = workflowHistoryUri(config, uri, revision);
  const store = yield* ResourceStore;
  if (!(yield* verifyCorpusWorkflowHistory(config, uri, revision))) {
    yield* store
      .write(resourceStoreLocation(config), target, raw, {mode: 'create'})
      .pipe(Effect.catchTag('ResourceAlreadyExists', () => Effect.void));
    if (!(yield* verifyCorpusWorkflowHistory(config, uri, revision)))
      return yield* corpusChangeError('The original copy is missing or changed.');
  }
});
export const readCorpusWorkflowHistoryLink = Effect.fn('corpusChange.workflowHistoryLink')(function* (
  config: RuntimeConfig,
  uri: string,
  revision: string,
) {
  const user = uriSegment(config.user);
  if (!isExactPrivateMemoryUri(config, uri) || !/^[0-9a-f]{64}$/u.test(revision))
    return yield* corpusChangeError('Use an exact private memory URI and its original SHA-256 revision.');
  if (!(yield* verifyCorpusWorkflowHistory(config, uri, revision))) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(config.agentContextHome);
  const root = threadnoteStorageLayout(path, home, config.account, user).accountRoot;
  const file = path.join(root, 'user', user, 'private', 'corpus-maintenance', workflowHistoryName(uri, revision));
  yield* validatePreviewMemoryPath(root, file);
  return {title: 'Original memory', path: file};
});

export function persistCorpusWorkflowHistoryIndex(
  config: RuntimeConfig,
  id: string,
  subjects: readonly {readonly uri: string; readonly contentHash: string}[],
  version: 1 | 2 = 1,
) {
  if (subjects.length === 0) return Effect.void;
  return persistCorpusResource(
    config,
    version === 2 ? `history-index-v2-${id}` : `history-index-${id}`,
    JSON.stringify(EffectArray.map(subjects, ({uri, contentHash}) => ({uri, contentHash}))),
  );
}

export const readCorpusWorkflowHistoryIndex = Effect.fn('corpusChange.readWorkflowHistoryIndex')(function* (
  config: RuntimeConfig,
  id: string,
) {
  const current = yield* readCorpusResource(config, corpusPrivateUri(config, `history-index-v2-${id}`));
  const raw = current ?? (yield* readCorpusResource(config, corpusPrivateUri(config, `history-index-${id}`)));
  if (raw === undefined) return [];
  const entries = yield* Schema.decodeEffect(Schema.fromJsonString(HistoryIndex))(raw);
  return yield* Effect.forEach(entries, subject =>
    Effect.gen(function* () {
      const link = yield* readCorpusWorkflowHistoryLink(config, subject.uri, subject.contentHash);
      if (!link) return yield* corpusChangeError('The exact workflow history is unavailable.');
      return link;
    }),
  );
});

function workflowArchiveProofName(uri: string, revision: string) {
  return `workflow-archive-${sha256HexSync(JSON.stringify([uri, revision]))}`;
}

function readVerifiedWorkflowArchiveDestination(
  config: RuntimeConfig,
  plan: CorpusChangePlan,
  source: CorpusChangePlan['removes'][number],
) {
  return Effect.gen(function* () {
    const {uri, hash, memoryId} = source;
    if (
      !memoryId ||
      !EffectArray.some(plan.removes, item => item.uri === uri && item.hash === hash && item.memoryId === memoryId)
    )
      return undefined;
    for (const write of plan.writes) {
      if (write.before !== null || !isExactPrivateMemoryUri(config, write.uri)) continue;
      const archived = parseMemoryDocument(write.uri, write.content);
      if (
        archived?.metadata.status === 'archived' &&
        archived.metadata.visibility === 'personal' &&
        archived.metadata.archivedFrom === uri &&
        archived.metadata.memoryId === memoryId
      )
        return (yield* readCorpusResource(config, write.uri)) === write.content ? write : undefined;
    }
    return undefined;
  });
}

const unavailablePriorArchive =
  'A prior archive proof no longer verifies its exact archive copy. Keep the live source.';

export const readReusableWorkflowArchive = Effect.fn('corpusChange.readReusableWorkflowArchive')(function* (
  config: RuntimeConfig,
  source: CorpusChangePlan['removes'][number],
) {
  const pointer = corpusPrivateUri(config, workflowArchiveProofName(source.uri, source.hash));
  const id = yield* readCorpusResource(config, pointer, 64);
  if (id === undefined) return;
  const plan = Schema.is(Digest)(id) ? yield* readCorpusChangePlan(config, id) : undefined;
  const write = plan && (yield* readVerifiedWorkflowArchiveDestination(config, plan, source));
  if (!write || write.reusedFrom !== undefined) return yield* corpusChangeError(unavailablePriorArchive, true);
  return {...write, reusedFrom: id};
});

/** Read exact retired bytes for an owned workflow receipt, only while its archive remains verified. */
export const readCorpusArchivedWorkflowOriginal = Effect.fn('corpusChange.readArchivedWorkflowOriginal')(function* (
  config: RuntimeConfig,
  source: {readonly uri: string; readonly revision: string; readonly memoryId: string},
) {
  const {uri, revision, memoryId} = source;
  if (!isExactPrivateMemoryUri(config, uri) || !/^[0-9a-f]{64}$/u.test(revision)) return;
  const store = yield* ResourceStore;
  const live = store
    .stat(resourceStoreLocation(config), uri)
    .pipe(Effect.catchTag('ResourceNotFound', () => Effect.void));
  if ((yield* live) !== undefined) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(config.agentContextHome);
  const generation = readCanonicalMutationGeneration(fs, path, home, config.account);
  const before = yield* generation;
  const name = workflowArchiveProofName(uri, revision);
  const operation = yield* readCorpusResource(config, corpusPrivateUri(config, name), 64);
  if (operation === undefined || !/^[0-9a-f]{64}$/u.test(operation)) return;
  const plan = yield* readCorpusChangePlan(config, operation);
  if (!plan || !(yield* readVerifiedWorkflowArchiveDestination(config, plan, {uri, hash: revision, memoryId}))) return;
  const original = yield* readCorpusOriginal(config, source);
  if (original === undefined || (yield* live) !== undefined || (yield* generation) !== before) return;
  return original;
});

export const readCorpusChangePlan = Effect.fn('corpusChange.readPlan')(function* (
  config: RuntimeConfig,
  operationId: string,
) {
  const content = yield* readCorpusResource(config, corpusPrivateUri(config, `operation-${operationId}`));
  if (content === undefined) return;
  const plan = yield* Schema.decodeEffect(Schema.fromJsonString(ChangePlanSchema), {onExcessProperty: 'error'})(
    content,
  ).pipe(Effect.mapError(() => corpusChangeError('The corpus operation receipt is malformed.')));
  if (plan.id !== operationId) return yield* corpusChangeError('The corpus operation receipt changed identity.');
  return plan;
});

/** Keep distinct records even when their capture ID or logical anchor is the same. */
export function corpusCitationUnion(citations: readonly MemoryCodeCitationV1[]) {
  return [...new Map(EffectArray.map(citations, citation => [formatMemoryCodeCitation(citation), citation])).values()];
}

/** Keep the target's inline evidence first. Prior overflow remains in the receipt. */
export function selectCorpusInlineCitations(
  records: readonly {readonly uri: string; readonly citations: readonly MemoryCodeCitationV1[]}[],
  targetUri: string,
): readonly MemoryCodeCitationV1[] {
  const target = Option.getOrUndefined(EffectArray.findFirst(records, record => record.uri === targetUri));
  const preferred = [
    ...(target?.citations ?? []),
    ...EffectArray.flatMap(records, record => (record.uri === targetUri ? [] : record.citations)),
  ];
  const ids = new Set<string>();
  const anchors = new Set<string>();
  const selected: MemoryCodeCitationV1[] = [];
  for (const citation of preferred) {
    if (selected.length === MAX_MEMORY_CODE_CITATIONS) break;
    const anchor = memoryCodeCitationAnchorId(citation);
    if (ids.has(citation.id) || anchors.has(anchor)) continue;
    ids.add(citation.id);
    anchors.add(anchor);
    selected.push(citation);
  }
  return selected;
}

const readPrivateProvenance = Effect.fn('corpusChange.readPrivateProvenance')(function* (
  config: RuntimeConfig,
  {receiptHash, bodyHash, privateCitations}: NonNullable<MemoryRecord['metadata']['corpusProvenance']>,
  count: (raw: string) => Effect.Effect<void, CorpusChangeError>,
) {
  const raw = yield* readCorpusResource(config, corpusPrivateUri(config, `provenance-${receiptHash}`));
  if (raw === undefined || sha256HexSync(raw) !== receiptHash)
    return yield* corpusChangeError('The private provenance receipt is missing or changed.');
  yield* count(raw);
  const invalid = () => corpusChangeError('The private provenance receipt is malformed.');
  const version = yield* Schema.decodeEffect(Schema.fromJsonString(ProvenanceVersion))(raw).pipe(
    Effect.mapError(invalid),
  );
  // Version 1 kept every citation inline and did not retain the original Markdown.
  if (version.version === 1) {
    if (privateCitations) return yield* invalid();
    return;
  }
  const receipt = yield* Schema.decodeEffect(Schema.fromJsonString(ProvenanceV2), {onExcessProperty: 'error'})(
    raw,
  ).pipe(Effect.mapError(invalid));
  if (receipt.bodyHash !== bodyHash)
    return yield* corpusChangeError('The private provenance receipt does not bind the exact memory body.');
  const citations = yield* Effect.try({
    try: () =>
      EffectArray.map(receipt.citations, entry => {
        const citation = assertMemoryCodeCitation(entry);
        formatMemoryCodeCitation(citation);
        return citation;
      }),
    catch: invalid,
  });
  if ((memoryCodeCitationSharingBlocker({codeCitations: citations}) !== undefined) !== (privateCitations === true))
    return yield* corpusChangeError('The private provenance receipt does not match the citation sharing policy.');
  return {bodyHash, privateCitations, operationId: receipt.operationId, sources: receipt.sources, citations};
});

export const verifyCorpusRecordProvenance = Effect.fn('corpusChange.verifyRecordProvenance')(function* (
  config: RuntimeConfig,
  record: MemoryRecord,
) {
  const reference = record.metadata.corpusProvenance;
  if (!reference) return;
  let resources = 0;
  let bytes = 0;
  const count = (raw: string) => {
    resources++;
    bytes += encoder.encode(raw).byteLength;
    return resources > MAX_PROVENANCE_RESOURCES || bytes > MAX_PROVENANCE_BYTES
      ? Effect.fail(corpusChangeError('The private provenance history exceeds its verification limit.'))
      : Effect.void;
  };
  const root = yield* readPrivateProvenance(config, reference, count);
  if (!root) return;
  const knownReceipts = new Map<string, typeof root | undefined>([[reference.receiptHash, root]]);
  const pending = [root];
  const originals = new Map<string, CorpusOriginal>();
  const originalEvidence = new Map<
    string,
    {
      readonly uri: string;
      readonly citations: readonly MemoryCodeCitationV1[];
      readonly prior: MemoryRecord['metadata']['corpusProvenance'];
    }
  >();
  const sourcesByCitation = new Map<string, Map<string, CorpusOriginal>>();
  for (const receipt of pending) {
    const expected: MemoryCodeCitationV1[] = [];
    const directUris = new Set<string>();
    for (const source of receipt.sources) {
      const original = {uri: source.uri, revision: source.hash};
      const key = stableJson(original);
      if (directUris.has(source.uri))
        return yield* corpusChangeError('The private provenance receipt repeats a source URI.');
      directUris.add(source.uri);
      let evidence = originalEvidence.get(key);
      if (!evidence) {
        const raw = yield* readCorpusOriginal(config, original);
        if (raw !== undefined) yield* count(raw);
        const parsed = raw === undefined ? undefined : parseMemoryDocument(source.uri, raw);
        if (
          !parsed ||
          parsed.metadata.visibility !== 'personal' ||
          parsed.metadata.citationErrors?.length ||
          parsed.metadata.corpusProvenanceError
        )
          return yield* corpusChangeError('A private provenance original is missing, invalid, or changed.');
        evidence = {
          uri: source.uri,
          citations: parsed.metadata.codeCitations ?? [],
          prior: parsed.metadata.corpusProvenance,
        };
        originalEvidence.set(key, evidence);
        originals.set(key, original);
        for (const citation of evidence.citations) {
          const citationKey = formatMemoryCodeCitation(citation);
          const sources = sourcesByCitation.get(citationKey) ?? new Map();
          sources.set(key, original);
          sourcesByCitation.set(citationKey, sources);
        }
      }
      if (stableJson(source.prior) !== stableJson(evidence.prior))
        return yield* corpusChangeError('The private provenance receipt does not bind the exact prior receipt.');
      expected.push(...evidence.citations);
      if (source.prior) {
        const {receiptHash, bodyHash, privateCitations} = source.prior;
        if (!knownReceipts.has(receiptHash)) {
          const prior = yield* readPrivateProvenance(config, source.prior, count);
          knownReceipts.set(receiptHash, prior);
          if (prior) pending.push(prior);
        }
        const prior = knownReceipts.get(receiptHash);
        if (prior) {
          if (prior.bodyHash !== bodyHash || prior.privateCitations !== privateCitations)
            return yield* corpusChangeError('The private provenance receipt does not bind the exact memory metadata.');
          expected.push(...prior.citations);
        }
      }
    }
    if (stableJson(receipt.citations) !== stableJson(corpusCitationUnion(expected)))
      return yield* corpusChangeError('The private provenance receipt does not preserve the exact citation union.');
  }
  return {
    receipt: root,
    sources: [...originals.values()],
    citationSources: EffectArray.map(root.citations, citation => [
      ...(sourcesByCitation.get(formatMemoryCodeCitation(citation))?.values() ?? []),
    ]),
    directOriginals: EffectArray.map(root.sources, ({uri, hash}) =>
      originalEvidence.get(stableJson({uri, revision: hash})),
    ),
  };
});

/** Read historical citation records and their exact private originals. */
export const readCorpusCitationProvenance = Effect.fn('corpusChange.readCitationProvenance')(function* (
  config: RuntimeConfig,
  uri: string,
) {
  if (!isExactPrivateMemoryUri(config, uri)) return yield* corpusChangeError('Use an exact private memory URI.');
  const raw = yield* readCorpusResource(config, uri);
  const record = raw === undefined ? undefined : parseMemoryDocument(uri, raw);
  if (!record || record.metadata.visibility !== 'personal' || record.metadata.corpusProvenanceError)
    return yield* corpusChangeError('The exact private memory is missing or invalid.');
  const history = yield* verifyCorpusRecordProvenance(config, record);
  if (!history || !record.metadata.corpusProvenance) return;
  return {
    uri,
    receiptHash: record.metadata.corpusProvenance.receiptHash,
    sources: history.sources,
    citations: history.receipt.citations,
    citationSources: history.citationSources,
  };
});

export const verifyCorpusPlanProvenance = Effect.fn('corpusChange.verifyPlanProvenance')(function* (
  config: RuntimeConfig,
  plan: CorpusChangePlan,
) {
  if (!plan.provenanceHash) {
    for (const {uri, content} of plan.writes) {
      const record = parseMemoryDocument(uri, content);
      if (record) yield* verifyCorpusRecordProvenance(config, record);
    }
    return;
  }
  const record = parseMemoryDocument(plan.writes[0]?.uri ?? '', plan.writes[0]?.content ?? '');
  if (record?.metadata.corpusProvenance?.receiptHash !== plan.provenanceHash)
    return yield* corpusChangeError('The canonical record does not bind the verified receipt.');
  const history = yield* verifyCorpusRecordProvenance(config, record);
  if (!history) return;
  const {receipt, directOriginals} = history;
  const sources = EffectArray.map(receipt.sources, ({uri, hash}) => ({uri, hash}));
  const inputs = EffectArray.map(plan.inputs, ({uri, hash}) => ({uri, hash}));
  const originals = EffectArray.filter(directOriginals, source => source !== undefined);
  if (
    receipt.operationId !== plan.id ||
    stableJson(sources) !== stableJson(inputs) ||
    stableJson(record.metadata.codeCitations ?? []) !== stableJson(selectCorpusInlineCitations(originals, record.uri))
  )
    return yield* corpusChangeError('The private provenance receipt does not match the exact operation.');
});

export function replayCorpusChange<E, R>(
  config: RuntimeConfig,
  plan: CorpusChangePlan,
  validate: (
    subjects: readonly {readonly uri: string; readonly raw: string}[],
    beforeFirstWrite: boolean,
  ) => Effect.Effect<void, E, R>,
  singleBatch = false,
  workflowArchive = false,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const store = yield* ResourceStore;
    const location = resourceStoreLocation(config);
    const lockKeys = new Set([
      ...EffectArray.map(plan.inputs, item => item.uri),
      ...EffectArray.map(plan.writes, item => item.uri),
    ]);
    for (const entry of plan.inputs) {
      const identity = memoryIdentityLockKey(entry.memoryId);
      if (identity) lockKeys.add(identity);
    }
    yield* withMemoryUriLocks(
      fs,
      config.agentContextHome,
      [...lockKeys],
      Effect.gen(function* () {
        const expectedWrites = new Map(EffectArray.map(plan.writes, write => [write.uri, write]));
        const removing = new Set(EffectArray.map(plan.removes, entry => entry.uri));
        const read = (uri: string) => readCorpusResource(config, uri);
        const validateCurrent = (beforeFirstWrite: boolean) =>
          Effect.gen(function* () {
            yield* verifyCorpusPlanProvenance(config, plan);
            const subjects = [];
            for (const input of plan.inputs) {
              const current = yield* read(input.uri);
              if (current === undefined && removing.has(input.uri)) continue;
              if (current === undefined) return yield* corpusChangeError('A selected memory is missing.');
              if (sha256HexSync(current) !== input.hash && current !== expectedWrites.get(input.uri)?.content)
                return yield* corpusChangeError('A selected memory has changed since review.', beforeFirstWrite);
              subjects.push({uri: input.uri, raw: current});
            }
            yield* validate(subjects, beforeFirstWrite);
          });

        // An interrupted copy is safe to resume only when it has the exact planned bytes.
        const pendingWrites: ResourceStoreMutation[] = [];
        const presentWrites: CorpusChangePlan['writes'][number][] = [];
        let reusedArchiveChanged = false;
        for (const write of plan.writes) {
          const current = yield* read(write.uri);
          if (current === write.content) {
            presentWrites.push(write);
            continue;
          }
          if (write.reusedFrom !== undefined) {
            reusedArchiveChanged = true;
            continue;
          }
          if ((current === undefined ? null : sha256HexSync(current)) !== write.before)
            return yield* corpusChangeError('The destination contains different content.');
          pendingWrites.push({
            type: 'write',
            uri: write.uri,
            content: write.content,
            options: write.before === null ? {mode: 'create'} : {mode: 'replace', expectedFingerprint: write.before},
          });
        }
        let beforeFirstWrite = !EffectArray.some(presentWrites, entry => entry.reusedFrom === undefined);
        if (
          beforeFirstWrite &&
          workflowArchive &&
          EffectArray.some(plan.writes, entry => entry.reusedFrom !== undefined)
        ) {
          for (const source of plan.removes) {
            if ((yield* read(source.uri)) === undefined) beforeFirstWrite = false;
          }
        }
        if (reusedArchiveChanged) return yield* corpusChangeError(unavailablePriorArchive, beforeFirstWrite);
        // A missing source is evidence of replay only when every destination already exists.
        if (pendingWrites.length > 0) {
          for (const entry of plan.removes) {
            if ((yield* read(entry.uri)) === undefined)
              return yield* corpusChangeError('A selected source is missing before its destination was verified.');
          }
        }
        const verifyOutputs = (writes = plan.writes) =>
          Effect.gen(function* () {
            for (const write of writes) {
              if ((yield* read(write.uri)) !== write.content)
                return yield* corpusChangeError('The exact canonical destination could not be verified.');
            }
          });
        if (!singleBatch) {
          yield* store.mutateChecked(location, pendingWrites, validateCurrent(false));
          yield* verifyOutputs();
        }
        const pendingRemoves: ResourceStoreMutation[] = [];
        for (const source of plan.removes) {
          if ((yield* read(source.uri)) === undefined) continue;
          pendingRemoves.push({type: 'remove', uri: source.uri, options: {expectedFingerprint: source.hash}});
        }
        if (singleBatch) {
          const proofWrites: ResourceStoreMutation[] = [];
          const reusedArchives: {
            source: CorpusChangePlan['removes'][number];
            write: CorpusChangePlan['writes'][number];
          }[] = [];
          if (workflowArchive) {
            for (const source of plan.removes) {
              const proofUri = corpusPrivateUri(config, workflowArchiveProofName(source.uri, source.hash));
              const reused = Option.getOrUndefined(
                EffectArray.findFirst(
                  plan.writes,
                  write =>
                    write.reusedFrom !== undefined &&
                    parseMemoryDocument(write.uri, write.content)?.metadata.archivedFrom === source.uri,
                ),
              );
              if (reused !== undefined) {
                reusedArchives.push({source, write: reused});
                continue;
              }
              const current = yield* readCorpusResource(config, proofUri, 64);
              if (current === undefined) {
                proofWrites.push({type: 'write', uri: proofUri, content: plan.id, options: {mode: 'create'}});
              } else if (current !== plan.id) {
                return yield* corpusChangeError(
                  'The exact workflow archive proof has a different operation. Refresh this case.',
                  beforeFirstWrite,
                );
              }
            }
          }
          // Archive proof becomes visible only after its exact archive exists and its source is removed.
          yield* store.mutateChecked(
            location,
            [...pendingWrites, ...proofWrites, ...pendingRemoves],
            Effect.gen(function* () {
              yield* validateCurrent(beforeFirstWrite);
              yield* verifyOutputs(presentWrites);
              for (const {source, write} of reusedArchives) {
                const prior = yield* readReusableWorkflowArchive(config, source).pipe(
                  Effect.mapError(() => corpusChangeError(unavailablePriorArchive, beforeFirstWrite)),
                );
                if (
                  prior?.uri !== write.uri ||
                  prior.reusedFrom !== write.reusedFrom ||
                  prior.content !== write.content
                )
                  return yield* corpusChangeError(unavailablePriorArchive, beforeFirstWrite);
              }
            }),
          );
        } else {
          yield* store.mutateChecked(
            location,
            pendingRemoves,
            Effect.gen(function* () {
              yield* validateCurrent(false);
              yield* verifyOutputs();
              if (!plan.relocation) return;
              const {fromUri, toUri} = plan.relocation;
              const before = yield* read(fromUri);
              const after = yield* read(toUri);
              if (before === undefined) return;
              if (
                after === undefined ||
                !(yield* recordMemoryRelocation(config, {
                  fromUri,
                  fromContent: before,
                  toUri,
                  toContent: after,
                }))
              )
                return yield* corpusChangeError('The move could not preserve its stable identity and old URI.');
            }),
          );
        }
        yield* verifyOutputs();
        for (const entry of plan.removes) {
          if ((yield* read(entry.uri)) !== undefined)
            return yield* corpusChangeError('The selected source remains during final verification.');
        }
        if (plan.relocation) {
          const moved = yield* readMemoryWithRelocations(config, plan.relocation.fromUri);
          if (moved.canonicalUri !== plan.relocation.toUri)
            return yield* corpusChangeError('The old memory URI did not resolve to its verified destination.');
        }
      }),
    );
  });
}
