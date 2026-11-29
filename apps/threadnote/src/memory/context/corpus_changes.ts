import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {DateTime, Effect, FileSystem, Schema} from 'effect';
import {
  assertMemoryRecordArchivable,
  formatMemoryDocument,
  memoryArchiveBody,
  memoryArchiveMetadata,
  parseMemoryDocument,
  type MemoryMetadata,
  type MemoryRecord,
} from '@threadnote/memory/document';
import {
  MAX_MEMORY_CODE_CITATIONS,
  MAX_SUPPORTED_MEMORY_SCHEMA_VERSION,
  type MemoryCodeCitationV1,
} from '@threadnote/memory/code/citation';
import {memoryCodeCitationSharingBlocker} from '@threadnote/memory/code/citation-policy';
import {corpusProvenanceBodyHash} from '@threadnote/memory/consolidation';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {isMemoryId, memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {selectMemoryMarkdownSection} from '@threadnote/memory/read/projection';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {redactSensitiveText, scrubberBlocker} from '@threadnote/platform/scrubber';
import {deriveRecallEligibilityPolicy, normalizeRecallProject} from '@threadnote/recall/eligibility';
import {recallMemoryContentHash} from '@threadnote/recall/rank';
import {exactRecallTerms} from '@threadnote/recall/results';
import {readReadyRecallSections} from '@threadnote/recall/sections_read';
import {recallScoreThresholdPolicy} from '@threadnote/recall/threshold';
import {parseResourceId, validatePortableSegment} from '@threadnote/store/resource-id';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {stableJson} from '../../workflow_memory/protocol.js';
import {projectMemoryScopeUris} from '../../mcp/server/common.js';
import {memoryDirectoryUri} from '../migrations.js';
import {hasDeferredCodeAnchorIntent} from '../deferred/code_anchor.js';
import {
  applyScopedContextHealthRepair,
  previewContextHealthRepairs,
  readScopedContextHealthRepair,
  verifyScopedContextHealthRepair,
} from './health_repair_commands.js';
import type {ContextHealthRepairProposalV1} from './health_repair.js';
import {
  canonicalCorpusFeatureUri,
  checkCorpusWorkflowProtection,
  isCorpusSourceFileMissing,
  locateExactCorpusFileRename,
  readCorpusTeamRecord,
  readCorpusSourceFile,
  corpusSourceFileMatchesHash,
  verifyCorpusAlias,
  verifyCorpusHandoffCompletion,
  verifyCorpusHandoffTeamCoverage,
  verifyCorpusSource,
  type CorpusCase,
  type CorpusInventory,
  type CorpusRecord,
  type CorpusScope,
} from './corpus_inventory.js';
import {
  CORPUS_LEGACY_ARCHIVE_HOLD,
  corpusRequiresPreservation,
  type CorpusDecision,
  type CorpusEvidence,
  type CorpusPreservation,
} from './corpus_contract.js';
import {corpusArchiveInboundState, corpusHandoffInboundState} from './corpus_handoffs.js';
import {assembleCorpusDraft, claimsIn, validateCorpusDraft, type VerifiedCorpusEvidence} from './corpus_draft.js';
import {
  corpusCitationUnion,
  corpusChangeError,
  corpusPrivateUri,
  persistCorpusResource,
  persistCorpusWorkflowHistoryIndex,
  readCorpusChangePlan,
  readCorpusResource,
  readReusableWorkflowArchive,
  replayCorpusChange,
  retainCorpusOriginal,
  selectCorpusInlineCitations,
  verifyCorpusPlanProvenance,
  verifyCorpusWorkflowHistory,
  verifyCorpusRecordProvenance,
  type CorpusChangePlan,
} from './corpus_change_journal.js';
import {prepareCorpusPublication, type CorpusPublicationProposal} from './corpus_publication.js';

export interface CorpusChangeResult {
  readonly status: 'applied' | 'proposed' | 'deferred' | 'unchanged';
  readonly detail: string;
  readonly uris?: readonly string[];
  readonly proposal?: CorpusPublicationProposal;
}

interface CorpusChangeInput {
  readonly runId: string;
  readonly case: CorpusCase;
  readonly decision: CorpusDecision;
  readonly inventory: CorpusInventory;
  readonly scope: CorpusScope;
  readonly callerCwd: string;
  readonly evidence?: readonly CorpusEvidence[];
}

function corpusOperationId(input: Pick<CorpusChangeInput, 'runId' | 'case' | 'decision'>) {
  return sha256HexSync(stableJson([input.runId, input.case.id, input.case.revision, input.decision]));
}

/** A durable plan can finish cleanup even after its old evidence moves out of the active inventory. */
export const hasPendingCorpusMutation = Effect.fn('corpusChange.hasPending')(function* (
  config: RuntimeConfig,
  input: Pick<CorpusChangeInput, 'runId' | 'case' | 'decision'>,
) {
  const id = corpusOperationId(input);
  return input.decision.action === 'repair'
    ? (yield* readCorpusResource(config, corpusPrivateUri(config, `repair-${id}`))) !== undefined
    : (yield* readCorpusChangePlan(config, id)) !== undefined;
});
interface InputRecord {
  readonly raw: string;
  readonly record: MemoryRecord;
  readonly hash: string;
  readonly historicalCitations?: readonly MemoryCodeCitationV1[];
}

const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value).byteLength;

function privateMemoryPrefix(config: RuntimeConfig) {
  return `threadnote://user/${uriSegment(config.user)}/memories/`;
}

function canWrite(config: RuntimeConfig, uri: string): boolean {
  const prefix = privateMemoryPrefix(config);
  return (
    EffectString.startsWith(prefix)(uri) &&
    !EffectString.startsWith(`${prefix}shared/`)(uri) &&
    EffectString.endsWith('.md')(uri)
  );
}

export function isCorpusPreservationCandidate(
  config: RuntimeConfig,
  candidate: CorpusCase,
  record: CorpusRecord,
  subjectTopic?: string,
) {
  const project = candidate.project;
  if (!project || record.project !== project || record.kind !== 'durable' || record.status !== 'active') return false;
  if (
    record.sharedTeam !== undefined ||
    !canWrite(config, record.uri) ||
    !EffectString.startsWith(`${privateMemoryPrefix(config)}durable/projects/${project}/`)(record.uri) ||
    candidate.uris.includes(record.uri)
  )
    return false;
  if (candidate.feature === undefined)
    return candidate.category === 'completed-handoff' && !!subjectTopic && record.topic === subjectTopic;
  return (
    candidate.feature === `${project}/${record.topic}` &&
    record.uri === canonicalCorpusFeatureUri(config, project, record.topic)
  );
}

function checkCorpusPreservation(
  config: RuntimeConfig,
  input: CorpusChangeInput,
  preservation: CorpusPreservation,
  beforeFirstWrite: boolean,
) {
  return Effect.gen(function* () {
    const candidate = Option.getOrUndefined(
      EffectArray.findFirst(input.inventory.records, record => record.uri === preservation.uri),
    );
    const subjectTopic = Option.getOrUndefined(
      EffectArray.findFirst(input.inventory.records, record => record.uri === input.case.uris[0]),
    )?.topic;
    if (
      !candidate ||
      !isCorpusPreservationCandidate(config, input.case, candidate, subjectTopic) ||
      candidate.contentHash !== preservation.revision
    )
      return yield* corpusChangeError(
        'Select an eligible active feature memory and its exact revision from the current inventory.',
        beforeFirstWrite,
      );
    const raw = yield* readCorpusResource(config, preservation.uri);
    const record = raw === undefined ? undefined : parseMemoryDocument(preservation.uri, raw);
    if (
      raw === undefined ||
      !record ||
      sha256HexSync(raw) !== preservation.revision ||
      record.metadata.kind !== 'durable' ||
      record.metadata.status !== 'active' ||
      record.metadata.visibility !== 'personal' ||
      record.metadata.project === undefined ||
      uriSegment(record.metadata.project) !== candidate.project ||
      record.metadata.topic !== candidate.topic ||
      !EffectString.trim(record.body)
    )
      return yield* corpusChangeError(
        'The selected preservation memory is no longer eligible at the exact revision.',
        beforeFirstWrite,
      );
    const links = new Set([
      ...(record.metadata.references ?? []),
      ...EffectArray.map(record.metadata.relations ?? [], relation => relation.uri),
    ]);
    for (const spec of input.case.specifications ?? []) {
      if (!links.has(spec.uri) || !canWrite(config, spec.uri) || input.case.uris.includes(spec.uri))
        return yield* corpusChangeError(
          'The preservation memory must link each pinned specification by its exact active URI.',
          beforeFirstWrite,
        );
      const content = yield* readCorpusResource(config, spec.uri);
      const pinned = content === undefined ? undefined : parseMemoryDocument(spec.uri, content);
      if (
        content === undefined ||
        !pinned ||
        sha256HexSync(content) !== spec.revision ||
        (pinned.metadata.kind !== 'durable' && pinned.metadata.kind !== 'handoff') ||
        pinned.metadata.status !== 'active' ||
        pinned.metadata.visibility !== 'personal' ||
        pinned.metadata.project === undefined ||
        uriSegment(pinned.metadata.project) !== candidate.project
      )
        return yield* corpusChangeError(
          'An exact active specification changed or is unavailable. Refresh this case.',
          beforeFirstWrite,
        );
    }
    return record;
  });
}

function verifyCorpusPreservationLexicalRecall(
  config: RuntimeConfig,
  record: MemoryRecord,
  preservation: CorpusPreservation,
) {
  return Effect.gen(function* () {
    const project = normalizeRecallProject(record.metadata.project);
    const query = EffectString.trim(preservation.query);
    if (!project || scrubberBlocker(query) || redactSensitiveText(query) !== query)
      return yield* corpusChangeError('Use a topical recall query without sensitive data.');
    const threshold = yield* recallScoreThresholdPolicy();
    const scopes = projectMemoryScopeUris(config, project, false);
    const recall = yield* readReadyRecallSections(config, {
      allowedUriScopes: scopes,
      preferredUriScopes: scopes,
      query,
      feedbackQuery: query,
      project,
      eligibility: deriveRecallEligibilityPolicy({explicitProject: project, originalQuery: query}),
      includeInactive: false,
      minimumScore: Number(threshold.value),
      allowExactRescue: threshold.source === 'default',
      allowSemanticRescue: false,
      limit: 12,
      exact: {terms: exactRecallTerms(query), uriScopes: scopes, limitPerTerm: 25},
    });
    const contentHash = recallMemoryContentHash(record.body);
    if (
      recall.operationalWarnings.length > 0 ||
      !EffectArray.some(
        recall.ranked,
        hit => hit.uri === record.uri && hit.category === 'memories' && hit.identityConflict !== true,
      ) ||
      !EffectArray.some(
        recall.expansionCandidates,
        candidate =>
          candidate.uri === record.uri &&
          candidate.contentHash === contentHash &&
          candidate.kind === 'durable' &&
          candidate.status === 'active' &&
          candidate.memoryId === record.metadata.memoryId &&
          candidate.fields?.project === record.metadata.project &&
          candidate.fields?.topic === record.metadata.topic,
      )
    )
      return yield* corpusChangeError(
        'Scoped lexical recall did not verify the selected preservation memory. Check recall and retry.',
      );
  });
}

function corpusArchiveUri(config: RuntimeConfig, metadata: MemoryMetadata, key: string, source: string) {
  const filename = EffectString.slice(0, 24)(sha256HexSync(key + source));
  return `${memoryDirectoryUri(config, metadata)}/corpus-${filename}.md`;
}

function verifiedRecord(config: RuntimeConfig, input: CorpusChangeInput, uri: string, raw: string) {
  return Effect.gen(function* () {
    const item = Option.getOrUndefined(EffectArray.findFirst(input.inventory.records, record => record.uri === uri));
    const record = parseMemoryDocument(uri, raw);
    if (!item || !record || item.contentHash !== sha256HexSync(raw) || record.uri !== uri)
      return yield* corpusChangeError('A selected memory changed after inventory.');
    if (
      item.protected ||
      record.metadata.status !== 'active' ||
      (input.scope.projects.length > 0 && !input.scope.projects.includes(item.project))
    )
      return yield* corpusChangeError('The selected memory is protected, inactive, or outside the run scope.');
    if (input.decision.action === 'propose-publication' && item.sharedTeam !== undefined) {
      if (record.metadata.visibility !== 'shared' || !input.scope.teams.includes(item.sharedTeam))
        return yield* corpusChangeError('The selected shared memory is outside the run scope.');
    } else if (record.metadata.visibility !== 'personal' || !canWrite(config, uri)) {
      return yield* corpusChangeError('The selected record lacks explicit personal visibility.');
    }
    yield* Effect.try({
      try: () => assertMemoryRecordArchivable({content: raw, metadata: record.metadata, uri}),
      catch: () => corpusChangeError('A selected memory has invalid metadata.'),
    });
    const provenance = yield* verifyCorpusRecordProvenance(config, record);
    return {raw, record, hash: item.contentHash, historicalCitations: provenance?.receipt.citations};
  });
}

function checkProtection(config: RuntimeConfig, input: CorpusChangeInput, records: readonly MemoryRecord[]) {
  return Effect.gen(function* () {
    const historical = new Set(
      EffectArray.map(
        EffectArray.filter(input.inventory.records, record => record.historicalWorkflow === true),
        record => record.uri,
      ),
    );
    const protectedUris = yield* checkCorpusWorkflowProtection(
      config,
      records,
      input.scope,
      input.inventory.sources,
      historical,
      input.case.category === 'completed-handoff' &&
        input.case.releaseProof === undefined &&
        input.case.pullProof === undefined
        ? new Set(input.case.uris)
        : undefined,
      input.case.category === 'completed-workflow-scaffolding'
        ? new Map(
            EffectArray.map(
              EffectArray.filter(
                input.inventory.records,
                record => input.case.uris.includes(record.uri) && record.historicalScaffolding === true,
              ),
              record => [record.uri, record.contentHash] as const,
            ),
          )
        : undefined,
      {
        feature: input.case.feature,
        specifications: input.case.specifications,
        blockScaffolding:
          !(input.decision.action === 'archive' && corpusRequiresPreservation(input.case.category)) &&
          input.decision.action !== 'propose-publication',
      },
    );
    if (EffectArray.some(records, record => protectedUris.has(record.uri)))
      return yield* corpusChangeError('Workflow state protects a selected memory.');
    for (const record of records) {
      if (yield* hasDeferredCodeAnchorIntent(config, record.uri))
        return yield* corpusChangeError('A selected memory has pending code evidence.');
    }
  });
}

function checkHandoffArchive(
  config: RuntimeConfig,
  input: CorpusChangeInput,
  record: MemoryRecord,
  checks: {readonly hosted: boolean; readonly scanInbound?: true; readonly beforeFirstWrite?: boolean},
) {
  return Effect.gen(function* () {
    const selected = Option.getOrUndefined(
      EffectArray.findFirst(input.inventory.records, item => item.uri === record.uri),
    );
    if (
      input.case.kind !== 'health' ||
      input.case.category !== 'completed-handoff' ||
      input.case.uris.length !== 1 ||
      !selected ||
      !(yield* verifyCorpusHandoffCompletion(input.case, selected, record, input.inventory.sources, checks.hosted))
    )
      return yield* corpusChangeError(
        'The pinned handoff completion proof is unavailable or has changed.',
        checks.beforeFirstWrite,
      );
    if (!checks.scanInbound) return;
    const inbound = yield* corpusHandoffInboundState(config, {uri: record.uri, memoryId: record.metadata.memoryId});
    if (inbound === 'linked')
      return yield* corpusChangeError(
        'An active memory links to this handoff. Resolve the reference before archival.',
        checks.beforeFirstWrite,
      );
    if (inbound !== 'clear')
      return yield* corpusChangeError('The inbound handoff reference check is incomplete.', checks.beforeFirstWrite);
    if (!(yield* verifyCorpusHandoffTeamCoverage(config, input.scope, input.inventory)))
      return yield* corpusChangeError(
        'The selected team snapshots cannot prove current inbound reference coverage.',
        checks.beforeFirstWrite,
      );
  });
}

function verifyHistory(config: RuntimeConfig, subject: CorpusInventory['records'][number]) {
  return Effect.gen(function* () {
    if (subject.historicalWorkflow && !(yield* verifyCorpusWorkflowHistory(config, subject.uri, subject.contentHash)))
      return yield* corpusChangeError('The exact workflow history is unavailable.');
  });
}

function checkSource(input: CorpusChangeInput, project: string | undefined, alias?: string) {
  return Effect.gen(function* () {
    if (!project) return;
    const source = Option.getOrUndefined(
      EffectArray.findFirst(input.inventory.sources, entry => entry.project === project),
    );
    if (!source || !(yield* alias === undefined ? verifyCorpusSource(source) : verifyCorpusAlias(source, alias)))
      return yield* corpusChangeError('The pinned primary checkout evidence is unavailable or has changed.');
  });
}

function assertKnownHeaderLines(record: MemoryRecord, raw: string) {
  const header = (content: string) =>
    EffectString.split('\n')(EffectString.split('\n\n')(EffectString.replace(/\r\n?/gu, '\n')(content))[0]).slice(1);
  const supported = new Set(header(formatMemoryDocument(record.headerTitle, record.metadata, record.body)));
  if (record.metadata.corpusProvenance) {
    const {version, receiptHash, bodyHash} = record.metadata.corpusProvenance;
    supported.add(`corpus_provenance: ${JSON.stringify({version, receiptHash, bodyHash})}`);
  }
  if (EffectArray.some(header(raw), line => !supported.has(line)))
    throw new Error('The memory contains unsupported legacy metadata. Leave it for review.');
}

function archive(record: InputRecord, key: string, config: RuntimeConfig, timestamp: string, successor?: string) {
  assertKnownHeaderLines(record.record, record.raw);
  const source = record.record.metadata;
  const metadata = memoryArchiveMetadata(
    {
      ...source,
      ...(successor === undefined ? {} : {references: [...new Set([...(source.references ?? []), successor])]}),
    },
    {
      archivedFrom: record.record.uri,
      sourceAgentClient: 'threadnote',
      timestamp,
    },
  );
  return {
    before: null,
    uri: corpusArchiveUri(config, metadata, key, record.record.uri),
    content: formatMemoryDocument('MEMORY', metadata, memoryArchiveBody(record.record.body)),
  };
}

function verifiedSuccessor(target: MemoryRecord, candidates: readonly InputRecord[]) {
  const pointsToTarget = (uri: string) =>
    uri === target.uri ||
    (target.metadata.memoryId !== undefined && memoryIdFromIdentityAlias(uri) === target.metadata.memoryId);
  const matches = EffectArray.filter(candidates, ({record}) => {
    const {metadata} = record;
    return (
      record.uri !== target.uri &&
      metadata.kind === target.metadata.kind &&
      metadata.project === target.metadata.project &&
      metadata.memoryId !== target.metadata.memoryId &&
      ((metadata.supersedes !== undefined && pointsToTarget(metadata.supersedes)) ||
        EffectArray.some(
          metadata.relations ?? [],
          relation => relation.type === 'supersedes' && pointsToTarget(relation.uri),
        ))
    );
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function planMatchesScope(
  config: RuntimeConfig,
  input: CorpusChangeInput,
  plan: CorpusChangePlan,
  actionUris: readonly string[],
) {
  const byUri = new Map(EffectArray.map(input.inventory.records, row => [row.uri, row]));
  const target = input.decision.targetUri ?? input.case.uris[0];
  const {action} = input.decision;
  const workflowArchive = action === 'archive' && input.case.category === 'completed-workflow-scaffolding';
  const removes = workflowArchive
    ? actionUris
    : action === 'consolidate'
      ? EffectArray.filter(actionUris, uri => uri !== target)
      : action === 'move' || action === 'archive'
        ? [target]
        : [];
  const inputUris = new Set(EffectArray.map(plan.inputs, entry => entry.uri));
  const removedUris = new Set(EffectArray.map(plan.removes, entry => entry.uri));
  const outputUris = new Set(EffectArray.map(plan.writes, entry => entry.uri));
  const knownSource = (entry: CorpusChangePlan['inputs'][number]) => {
    const pinned = byUri.get(entry.uri);
    return pinned !== undefined && pinned.contentHash === entry.hash && pinned.memoryId === entry.memoryId;
  };
  if (
    inputUris.size !== actionUris.length ||
    inputUris.size !== plan.inputs.length ||
    removedUris.size !== removes.length ||
    removedUris.size !== plan.removes.length ||
    outputUris.size !== plan.writes.length ||
    outputUris.size !== (action === 'consolidate' || workflowArchive ? actionUris.length : 1) ||
    !EffectArray.every(actionUris, uri => inputUris.has(uri)) ||
    !EffectArray.every(removes, uri => removedUris.has(uri)) ||
    !EffectArray.every([...plan.inputs, ...plan.removes], knownSource)
  )
    return false;
  const archivedSources = new Set<string>();
  for (const write of plan.writes) {
    const record = parseMemoryDocument(write.uri, write.content);
    if (!canWrite(config, write.uri) || !record || record.metadata.visibility !== 'personal') return false;
    if (
      write.reusedFrom !== undefined &&
      (!workflowArchive || input.decision.preservation === undefined || write.reusedFrom === plan.id)
    )
      return false;
    if (record.metadata.status === 'archived') {
      const source = record.metadata.archivedFrom;
      if (
        !source ||
        !removedUris.has(source) ||
        archivedSources.has(source) ||
        action === 'move' ||
        write.before !== null ||
        record.metadata.memoryId !== byUri.get(source)?.memoryId ||
        write.uri !== corpusArchiveUri(config, record.metadata, write.reusedFrom ?? plan.id, source)
      )
        return false;
      archivedSources.add(source);
      continue;
    }
    if (record.metadata.status !== 'active' || record.metadata.memoryId !== byUri.get(target)?.memoryId) return false;
    if (action === 'move') {
      const name = parseResourceId(target).segments.at(-1) ?? '';
      if (
        record.metadata.project !== input.case.destination ||
        write.before !== null ||
        plan.relocation?.fromUri !== target ||
        plan.relocation.toUri !== write.uri ||
        write.uri !== `${memoryDirectoryUri(config, record.metadata)}/${name}`
      )
        return false;
    } else if (
      (action !== 'rewrite' && action !== 'consolidate') ||
      write.uri !== target ||
      write.before !== byUri.get(target)?.contentHash ||
      !plan.provenanceHash ||
      plan.provenanceHash !== record.metadata.corpusProvenance?.receiptHash
    )
      return false;
  }
  if ((action === 'archive' || action === 'consolidate') && archivedSources.size !== removedUris.size) return false;
  return action === 'move' || plan.relocation === undefined;
}

function unique<T>(values: readonly T[], key: (value: T) => string) {
  return [...new Map(EffectArray.map(values, value => [key(value), value] as const)).values()];
}

function topicsWithEquivalentEvidence(a: MemoryRecord, b: MemoryRecord): boolean {
  const evidence = (record: MemoryRecord) => {
    const {metadata} = record;
    return {
      project: metadata.project,
      kind: metadata.kind,
      authority: metadata.authority,
      citations: metadata.codeCitations ?? [],
      references: metadata.references ?? [],
      relations: metadata.relations ?? [],
      evidence: metadata.evidence ?? [],
      codeSource: metadata.sourceCommit,
      sourceEvidence: metadata.sourceEvidence,
      obsidianEvidence: metadata.obsidianEvidence,
      reviewedSupport: metadata.reviewedSupport,
      consolidation: metadata.consolidation,
      corpusProvenance: metadata.corpusProvenance,
      topicMaintenance: metadata.topicMaintenance,
      owner: metadata.owner,
      reviewAfter: metadata.reviewAfter,
      workspaceScope: metadata.workspaceScope,
      validFrom: metadata.validFrom,
      validTo: metadata.validTo,
    };
  };
  return a.body === b.body && stableJson(evidence(a)) === stableJson(evidence(b));
}

function verifyCorpusEvidence(input: CorpusChangeInput, records: readonly InputRecord[]) {
  return Effect.gen(function* () {
    const evidence = input.evidence ?? [];
    const byUri = new Map(EffectArray.map(records, source => [source.record.uri, source]));
    const committed = new Map<string, string>();
    const output: VerifiedCorpusEvidence[] = [];
    const ids = new Set<string>();
    for (const fragment of evidence) {
      if (ids.has(fragment.id)) return yield* corpusChangeError('Evidence handles must be unique.');
      ids.add(fragment.id);
      const source = byUri.get(fragment.uri);
      if (!source || !EffectString.trim(fragment.content))
        return yield* corpusChangeError('A support fragment is missing or outside the reviewed case.');
      const sourceKey = stableJson([fragment.uri, fragment.revision, fragment.sourcePath, fragment.selector]);
      let sourceText: string;
      if (fragment.kind === 'code') {
        const project = input.case.project;
        const primary = Option.getOrUndefined(
          EffectArray.findFirst(
            input.inventory.sources,
            row => row.project === project || (project !== undefined && row.aliases.includes(project)),
          ),
        );
        const path = fragment.sourcePath;
        if (
          !primary ||
          !path ||
          path !== input.case.sourcePath ||
          fragment.revision !== primary.commit ||
          fragment.fromByte === undefined ||
          fragment.selector !== undefined
        )
          return yield* corpusChangeError('Code support does not match the exact reviewed primary source.');
        const text = committed.get(sourceKey) ?? (yield* readCorpusSourceFile(primary, path));
        if (text === undefined) return yield* corpusChangeError('Pinned primary source evidence is unavailable.');
        committed.set(sourceKey, text);
        sourceText = text;
      } else {
        if (source.hash !== fragment.revision)
          return yield* corpusChangeError('A support fragment belongs to another record revision.');
        sourceText = yield* Effect.try({
          try: () => selectMemoryMarkdownSection(source.record.body, fragment.selector),
          catch: () => corpusChangeError('The support section no longer exists.'),
        });
      }
      const found = EffectString.indexOf(fragment.content)(sourceText);
      const startByte =
        fragment.fromByte ?? (Option.isSome(found) ? bytes(EffectString.slice(0, found.value)(sourceText)) : -1);
      if (
        !Number.isSafeInteger(startByte) ||
        startByte < 0 ||
        new TextDecoder().decode(
          encoder.encode(sourceText).subarray(startByte, startByte + bytes(fragment.content)),
        ) !== fragment.content
      )
        return yield* corpusChangeError('A support fragment differs from the exact source bytes.');
      if (scrubberBlocker(fragment.content) || redactSensitiveText(fragment.content) !== fragment.content)
        return yield* corpusChangeError('A support fragment contains sensitive material.');
      output.push({...fragment, sourceText, startByte, sourceKey});
    }
    return output;
  });
}

function buildRewrite(
  target: InputRecord,
  sources: readonly InputRecord[],
  input: CorpusChangeInput,
  operationId: string,
  evidence: readonly VerifiedCorpusEvidence[],
) {
  const merged = input.decision.action === 'consolidate';
  const selected = new Set(EffectArray.flatMap(input.decision.sectionEdits ?? [], edit => edit.support));
  if (
    merged &&
    EffectArray.some(
      sources,
      source =>
        !EffectArray.some(evidence, fragment => fragment.uri === source.record.uri && selected.has(fragment.id)),
    )
  )
    throw new Error('Every consolidation source needs support in at least one retained section.');
  assertKnownHeaderLines(target.record, target.raw);
  const body = assembleCorpusDraft(
    target.record.body,
    input.decision,
    evidence,
    EffectArray.map(sources, source => source.record),
  );
  if (merged) {
    const retained = new Set(claimsIn(body));
    if (
      EffectArray.some(sources, source => EffectArray.some(claimsIn(source.record.body), claim => !retained.has(claim)))
    )
      throw new Error('The merged draft omits source claims. Retain them or defer consolidation.');
  }
  if (scrubberBlocker(body) || redactSensitiveText(body) !== body)
    throw new Error('The draft contains sensitive material.');
  if (
    target.record.metadata.consolidation ||
    target.record.metadata.reviewedSupport ||
    target.record.metadata.topicMaintenance
  )
    throw new Error('The target has an established provenance workflow. Select a plain durable target.');
  const bodyHash = corpusProvenanceBodyHash(body);
  const retainsOriginals = merged || EffectArray.some(sources, source => source.historicalCitations !== undefined);
  const citationInputs = EffectArray.map(sources, source => ({
    uri: source.record.uri,
    citations: source.record.metadata.codeCitations ?? [],
  }));
  const citations = retainsOriginals
    ? corpusCitationUnion(
        EffectArray.flatMap(sources, source => [
          ...(source.record.metadata.codeCitations ?? []),
          ...(source.historicalCitations ?? []),
        ]),
      )
    : undefined;
  const receipt = stableJson({
    version: retainsOriginals ? 2 : 1,
    bodyHash,
    operationId,
    citations,
    sources: EffectArray.map(sources, source => ({
      uri: source.record.uri,
      hash: source.hash,
      prior: source.record.metadata.corpusProvenance,
    })),
    evidence: EffectArray.map(
      EffectArray.filter(evidence, fragment => selected.has(fragment.id)),
      fragment => ({
        id: fragment.id,
        uri: fragment.uri,
        revision: fragment.revision,
        sourcePath: fragment.sourcePath,
        fromByte: fragment.startByte,
        content: fragment.content,
      }),
    ),
    decision: input.decision,
  });
  const receiptHash = sha256HexSync(receipt);
  const codeCitations = retainsOriginals
    ? selectCorpusInlineCitations(citationInputs, target.record.uri)
    : unique(
        EffectArray.flatMap(citationInputs, input => input.citations),
        citation => citation.id,
      );
  const relations = unique(
    EffectArray.flatMap(sources, source => source.record.metadata.relations ?? []),
    edge => `${edge.type} ${edge.uri}`,
  );
  const references = [...new Set(EffectArray.flatMap(sources, source => source.record.metadata.references ?? []))];
  const keywords = [...new Set(EffectArray.flatMap(sources, source => source.record.metadata.keywords ?? []))];
  if (codeCitations.length > MAX_MEMORY_CODE_CITATIONS || relations.length > 16)
    throw new Error('The draft cannot preserve every citation or relation within the canonical limits.');
  const metadata: MemoryMetadata = {
    ...target.record.metadata,
    schemaVersion: MAX_SUPPORTED_MEMORY_SCHEMA_VERSION,
    visibility: 'personal',
    topicMaintenance: undefined,
    reviewedSupport: undefined,
    consolidation: undefined,
    corpusProvenance: {
      version: 1,
      bodyHash,
      receiptHash,
      ...(citations && memoryCodeCitationSharingBlocker({codeCitations: citations}) ? {privateCitations: true} : {}),
    },
    codeCitations,
    relations,
    references,
    keywords,
  };
  const content = formatMemoryDocument(target.record.headerTitle, metadata, body);
  validateCorpusDraft(body, bytes(content), input.decision.sizeException, input.scope.bodyTargetBytes);
  return {receipt, receiptHash, content, retainsOriginals};
}

function chooseTarget(input: CorpusChangeInput, records: readonly InputRecord[]) {
  const uri = input.decision.targetUri ?? input.case.uris[0];
  const target = Option.getOrUndefined(EffectArray.findFirst(records, entry => entry.record.uri === uri));
  if (!target) throw new Error('The selected output target is outside the reviewed case.');
  return target;
}

function planWithFreshSources(
  config: RuntimeConfig,
  input: CorpusChangeInput,
  operationId: string,
  records: readonly InputRecord[],
  timestamp: string,
  evidence: readonly VerifiedCorpusEvidence[],
) {
  const target = chooseTarget(input, records);
  const {action} = input.decision;
  const inputs = EffectArray.map(records, ({record, hash}) => ({
    uri: record.uri,
    hash,
    memoryId: record.metadata.memoryId,
  }));
  const base = {version: 1 as const, id: operationId, inputs};
  if (action === 'archive') {
    if (input.case.category === 'completed-workflow-scaffolding')
      return {
        plan: {
          ...base,
          writes: EffectArray.map(records, entry =>
            archive(entry, operationId, config, timestamp, input.decision.preservation?.uri),
          ),
          removes: inputs,
        },
      };
    if (input.case.category === 'completed-handoff')
      return {
        plan: {
          ...base,
          writes: [archive(target, operationId, config, timestamp, input.decision.preservation?.uri)],
          removes: EffectArray.filter(inputs, entry => entry.uri === target.record.uri),
        },
      };
    const keeper =
      input.case.kind === 'duplicate'
        ? Option.getOrUndefined(EffectArray.findFirst(records, entry => entry.record.uri === input.case.uris[0]))
        : verifiedSuccessor(target.record, records);
    if (
      !keeper ||
      target === keeper ||
      (input.case.kind === 'duplicate' && !topicsWithEquivalentEvidence(target.record, keeper.record))
    )
      throw new Error('Archive requires an exact equivalent or an explicit verified successor in this reviewed case.');
    return {
      plan: {
        ...base,
        writes: [archive(target, operationId, config, timestamp, keeper.record.uri)],
        removes: EffectArray.filter(inputs, entry => entry.uri === target.record.uri),
      },
    };
  }
  if (action === 'move') {
    const project = input.case.destination;
    if (
      input.case.kind !== 'move' ||
      !project ||
      input.decision.destination !== project ||
      (input.scope.projects.length > 0 && !input.scope.projects.includes(project)) ||
      !target.record.metadata.memoryId ||
      !isMemoryId(target.record.metadata.memoryId)
    )
      throw new Error('The run does not authorize this destination or the source lacks a stable identity.');
    assertKnownHeaderLines(target.record, target.raw);
    validatePortableSegment(project, project);
    const metadata = {...target.record.metadata, project};
    const name = parseResourceId(target.record.uri).segments.at(-1) ?? '';
    const toUri = `${memoryDirectoryUri(config, metadata)}/${name}`;
    if (toUri === target.record.uri || !canWrite(config, toUri)) throw new Error('The move destination is invalid.');
    return {
      plan: {
        ...base,
        writes: [
          {
            uri: toUri,
            before: null,
            content: formatMemoryDocument(target.record.headerTitle, metadata, target.record.body),
          },
        ],
        removes: EffectArray.filter(inputs, entry => entry.uri === target.record.uri),
        relocation: {fromUri: target.record.uri, toUri},
      },
    };
  }
  if (action !== 'rewrite' && action !== 'consolidate') throw new Error('The case has no supported local change.');
  const rewrite = buildRewrite(target, records, input, operationId, evidence);
  const others = action === 'consolidate' ? EffectArray.filter(records, entry => entry !== target) : [];
  return {
    plan: {
      ...base,
      writes: [
        {uri: target.record.uri, before: target.hash, content: rewrite.content},
        ...EffectArray.map(others, entry => archive(entry, operationId, config, timestamp)),
      ],
      removes: EffectArray.filter(inputs, entry => EffectArray.some(others, source => source.record.uri === entry.uri)),
      provenanceHash: rewrite.receiptHash,
    },
    provenance: rewrite,
  };
}

const ScopedRepairReference = Schema.Struct({
  version: Schema.Literal(1),
  proposalId: Schema.String.check(Schema.isPattern(/^health-repair-[a-f0-9]{40}$/u)),
  revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});

const readCorpusRepairProposal = Effect.fn('corpusChange.readRepairProposal')(function* (
  config: RuntimeConfig,
  operationId: string,
) {
  const retained = yield* readCorpusResource(config, corpusPrivateUri(config, 'repair-' + operationId), 4096);
  if (retained === undefined) return undefined;
  const reference = yield* Schema.decodeEffect(Schema.fromJsonString(ScopedRepairReference), {
    onExcessProperty: 'error',
  })(retained).pipe(Effect.mapError(() => corpusChangeError('The retained corpus repair reference is invalid.')));
  return yield* readScopedContextHealthRepair(config, reference.proposalId, reference.revision);
});

function scopedProposalMatches(
  config: RuntimeConfig,
  candidate: CorpusCase,
  proposal: ContextHealthRepairProposalV1,
  target: string,
) {
  const mutation = proposal.mutation;
  return (
    proposal.project === candidate.project &&
    proposal.category === candidate.category &&
    mutation.kind !== 'review-only' &&
    mutation.subjectUri === target &&
    (candidate.citationId === undefined ||
      (mutation.kind === 'replace-citation' && mutation.citationId === candidate.citationId)) &&
    canWrite(config, target) &&
    EffectArray.every(proposal.preconditions, precondition => candidate.uris.includes(precondition.uri))
  );
}

/** Resolve a compact result without replaying any write. */
export const readCorpusOperationDestinations = Effect.fn('corpusChange.readOperationDestinations')(function* (
  config: RuntimeConfig,
  candidate: CorpusCase,
  operationId: string,
) {
  const plan = yield* readCorpusChangePlan(config, operationId);
  if (plan) {
    if (!plan.inputs.length || !EffectArray.every(plan.inputs, input => candidate.uris.includes(input.uri))) return [];
    const verified: string[] = [];
    for (const write of plan.writes) {
      if (canWrite(config, write.uri) && (yield* readCorpusResource(config, write.uri)) === write.content)
        verified.push(write.uri);
    }
    return verified;
  }
  if (candidate.kind !== 'health') return [];
  const proposal = yield* readCorpusRepairProposal(config, operationId);
  if (!proposal || proposal.mutation.kind === 'review-only') return [];
  const target = proposal.mutation.subjectUri;
  if (!candidate.uris.includes(target) || !scopedProposalMatches(config, candidate, proposal, target)) return [];
  return yield* verifyScopedContextHealthRepair(config, proposal);
});

const applyRepair = Effect.fn('corpusChange.repair')(function* (config: RuntimeConfig, input: CorpusChangeInput) {
  const {project, category} = input.case;
  if (!project || !category || !input.inventory.complete)
    return yield* corpusChangeError('A health repair requires complete record coverage and a scoped finding.');
  const target = input.decision.targetUri ?? input.case.uris[0];
  const selected = Option.getOrUndefined(EffectArray.findFirst(input.inventory.records, entry => entry.uri === target));
  if (
    !selected ||
    selected.protected ||
    !input.case.uris.includes(target) ||
    (input.scope.projects.length > 0 && !input.scope.projects.includes(project))
  )
    return yield* corpusChangeError('The repair target is protected or outside the run scope.');

  const source = Option.getOrUndefined(
    EffectArray.findFirst(
      input.inventory.sources,
      entry => entry.project === project || (entry.aliases?.includes(project) ?? false),
    ),
  );
  const codeDependent = EffectString.startsWith('citation-')(category);
  const missingCitation = category === 'citation-missing';
  const noRelocation = 'Pinned main has no uniquely verified relocation for this missing citation.';
  const verifyCodeSource = Effect.gen(function* () {
    if (codeDependent && (!source || !(yield* verifyCorpusSource(source))))
      return yield* corpusChangeError('The pinned primary checkout evidence is unavailable or has changed.');
  });
  yield* verifyCodeSource;
  if (missingCitation && (!source || !input.case.citationId)) return yield* corpusChangeError(noRelocation);
  const cwd = source?.root ?? input.callerCwd;
  const operationId = corpusOperationId(input);
  const name = 'repair-' + operationId;
  const fs = yield* FileSystem.FileSystem;
  return yield* withMemoryUriLocks(
    fs,
    config.agentContextHome,
    ['corpus-operation:' + name],
    Effect.gen(function* () {
      let proposal = yield* readCorpusRepairProposal(config, operationId);
      if (!proposal) {
        const raw = yield* readCorpusResource(config, target);
        if (raw === undefined) return yield* corpusChangeError('The selected repair source is missing.');
        const {record} = yield* verifiedRecord(config, input, target, raw);
        yield* checkProtection(config, input, [record]);
        let pinnedRelocation;
        if (missingCitation && source && input.case.citationId) {
          const citation = Option.getOrUndefined(
            EffectArray.findFirst(record.metadata.codeCitations ?? [], current => current.id === input.case.citationId),
          );
          if (
            !citation ||
            citation.repositoryId !== source.repositoryId ||
            !(yield* isCorpusSourceFileMissing(source, citation.path))
          )
            return yield* corpusChangeError(noRelocation);
          const exactFilePath =
            citation.target.kind === 'file' ? yield* locateExactCorpusFileRename(source, citation) : undefined;
          if (citation.target.kind === 'file' && exactFilePath === undefined)
            return yield* corpusChangeError(
              'Pinned main does not prove a unique exact file rename for this missing citation.',
            );
          pinnedRelocation = {citation, commit: source.commit, subjectUri: target, exactFilePath};
        }
        const preview = yield* previewContextHealthRepairs(config, project, cwd, {
          findingCategory: category,
          topic: selected.topic,
          limit: 64,
          recordOnly: !codeDependent,
          pinnedRelocation,
        });
        const proposals = EffectArray.filter(preview.proposals, current =>
          scopedProposalMatches(config, input.case, current, target),
        );
        if (proposals.length !== 1)
          return yield* corpusChangeError(
            missingCitation
              ? pinnedRelocation?.exactFilePath
                ? 'The current capture does not verify the exact file rename on pinned main.'
                : noRelocation
              : 'The current scoped health repair is ambiguous or requires judgment.',
          );
        proposal = proposals[0];
        if (selected.historicalWorkflow) {
          yield* retainCorpusOriginal(config, target, raw);
          yield* persistCorpusWorkflowHistoryIndex(config, operationId, [selected]);
        }
      }
      if (!scopedProposalMatches(config, input.case, proposal, target))
        return yield* corpusChangeError('The retained exact repair exceeds the original inventory case.');
      yield* verifyHistory(config, selected);
      if (proposal.mutation.kind === 'replace-citation') {
        const replacement = proposal.mutation.replacement;
        if (
          !source ||
          replacement.sourceCommit !== source.commit ||
          replacement.sourceDirty ||
          replacement.repositoryId !== source.repositoryId ||
          (!missingCitation && replacement.path !== input.case.sourcePath)
        )
          return yield* corpusChangeError(
            missingCitation ? noRelocation : 'The replacement citation does not attest the exact clean primary commit.',
          );
        if (!(yield* corpusSourceFileMatchesHash(source, replacement.path, replacement.fileContentHash.value)))
          return yield* corpusChangeError(
            missingCitation ? noRelocation : 'The replacement citation disagrees with the pinned Git bytes.',
          );
      }
      const singleWrite = proposal.mutation.kind !== 'archive-memory';
      const result = yield* applyScopedContextHealthRepair(
        config,
        proposal,
        cwd,
        record =>
          Effect.gen(function* () {
            const raw = yield* readCorpusResource(config, record.uri);
            if (raw === undefined) return yield* corpusChangeError('The health repair source is missing.');
            // The lower repair already checks a committed result before it calls this prewrite guard.
            if (record.uri === target && sha256HexSync(raw) !== selected.contentHash)
              return yield* corpusChangeError('A selected memory changed after inventory.', singleWrite);
            yield* verifiedRecord(config, input, record.uri, raw);
            yield* checkProtection(config, input, [record]);
            yield* verifyHistory(config, selected);
            yield* verifyCodeSource;
          }),
        current =>
          persistCorpusResource(
            config,
            name,
            stableJson({
              version: 1,
              proposalId: current.proposalId,
              revision: current.revision,
            }),
          ),
      );
      if (result.status !== 'applied' && result.status !== 'already-applied')
        return yield* corpusChangeError('The health repair did not verify.');
      const uris = yield* verifyScopedContextHealthRepair(config, proposal);
      return {status: 'applied' as const, detail: 'Applied and verified the exact health repair.', uris, operationId};
    }),
  );
});

/** The caller checks immutable run authority and validates every decision at the CLI boundary. */
export const applyCorpusDecision = Effect.fn('corpusChange.apply')(function* (
  config: RuntimeConfig,
  input: CorpusChangeInput,
) {
  if (input.decision.caseId !== input.case.id || input.decision.evidenceRevision !== input.case.revision)
    return yield* corpusChangeError('The decision does not match the inventory revision.');
  const {action} = input.decision;
  if (action === 'keep') return {status: 'unchanged' as const, detail: input.decision.rationale, uris: input.case.uris};
  if (action === 'defer') return {status: 'deferred' as const, detail: input.decision.rationale, uris: input.case.uris};
  if (action === 'repair') return yield* applyRepair(config, input);
  if (input.case.uris.length < 1 || input.case.uris.length > 16)
    return yield* corpusChangeError('The case exceeds its selected-record limit.');
  const actionUris =
    action === 'archive' && input.case.kind === 'duplicate' && input.decision.targetUri
      ? [...new Set([input.case.uris[0], input.decision.targetUri])]
      : input.case.uris;
  if (!EffectArray.every(actionUris, uri => input.case.uris.includes(uri)))
    return yield* corpusChangeError('The selected source lies outside the reviewed case.');
  const target = input.decision.targetUri ?? input.case.uris[0];
  const workflowArchive = action === 'archive' && input.case.category === 'completed-workflow-scaffolding';
  if (
    workflowArchive &&
    (input.case.kind !== 'health' ||
      !input.inventory.complete ||
      input.decision.targetUri !== undefined ||
      !EffectArray.every(actionUris, uri =>
        EffectArray.some(input.inventory.records, item => item.uri === uri && item.historicalScaffolding === true),
      ))
  )
    return yield* corpusChangeError('The exact completed workflow archive set is unavailable.');
  const mutationUris =
    action === 'consolidate' || action === 'propose-publication' || workflowArchive ? actionUris : [target];
  const completedHandoff = action === 'archive' && input.case.category === 'completed-handoff';
  const preservation = input.decision.preservation;
  const gatedArchive = action === 'archive' && corpusRequiresPreservation(input.case.category);
  if (preservation !== undefined && !gatedArchive)
    return yield* corpusChangeError('Preservation applies to completed-workflow and completed-handoff archives.');
  const historicalSubjects = EffectArray.filter(
    input.inventory.records,
    entry => entry.historicalWorkflow === true && mutationUris.includes(entry.uri),
  );
  const historySubjects = completedHandoff
    ? EffectArray.filter(input.inventory.records, entry => entry.uri === target)
    : historicalSubjects;
  const readSelected = Effect.forEach(actionUris, uri =>
    Effect.gen(function* () {
      const source = Option.getOrUndefined(EffectArray.findFirst(input.inventory.records, entry => entry.uri === uri));
      const team = source?.sharedTeam;
      const commit = team === undefined ? undefined : input.inventory.teamRevisions[team];
      const raw =
        team && commit
          ? yield* readCorpusTeamRecord(config, team, commit, uri)
          : yield* readCorpusResource(config, uri);
      if (raw === undefined) return yield* corpusChangeError('A selected record no longer exists.');
      return yield* verifiedRecord(config, input, uri, raw);
    }),
  );
  if (action === 'propose-publication') {
    if (historicalSubjects.length > 0) return yield* corpusChangeError('Historical workflow evidence stays private.');
    const records = yield* readSelected;
    yield* checkProtection(
      config,
      input,
      EffectArray.map(records, entry => entry.record),
    );
    const evidence = yield* verifyCorpusEvidence(input, records);
    return yield* prepareCorpusPublication(config, {...input, evidence}, records);
  }
  if (!EffectArray.every(input.case.uris, uri => canWrite(config, uri)))
    return yield* corpusChangeError('The selected scope does not permit shared mutations.');
  const operationId = corpusOperationId(input);
  const fs = yield* FileSystem.FileSystem;
  return yield* withMemoryUriLocks(
    fs,
    config.agentContextHome,
    [`corpus-operation:${operationId}`],
    Effect.gen(function* () {
      let plan: CorpusChangePlan | undefined = yield* readCorpusChangePlan(config, operationId);
      if (!plan) {
        if (gatedArchive) {
          if (preservation === undefined)
            return yield* corpusChangeError(
              'A lead archive decision requires an exact preservation memory and recall query.',
            );
          const record = yield* checkCorpusPreservation(config, input, preservation, true);
          yield* verifyCorpusPreservationLexicalRecall(config, record, preservation);
        }
        const records = yield* readSelected;
        yield* checkProtection(
          config,
          input,
          EffectArray.map(records, entry => entry.record),
        );
        if (completedHandoff) yield* checkHandoffArchive(config, input, records[0].record, {hosted: true});
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        const evidence =
          action === 'rewrite' || action === 'consolidate' ? yield* verifyCorpusEvidence(input, records) : [];
        const planned = yield* Effect.try({
          try: () => planWithFreshSources(config, input, operationId, records, timestamp, evidence),
          catch: error =>
            corpusChangeError(error instanceof Error ? error.message : 'The local change failed validation.'),
        });
        const writes: CorpusChangePlan['writes'] =
          workflowArchive && preservation !== undefined
            ? yield* Effect.forEach(planned.plan.removes, (source, index) =>
                readReusableWorkflowArchive(config, source).pipe(
                  Effect.map(reused => reused ?? planned.plan.writes[index]),
                ),
              )
            : planned.plan.writes;
        for (const write of writes) {
          if (
            write.reusedFrom === undefined &&
            write.before === null &&
            (yield* readCorpusResource(config, write.uri)) !== undefined
          )
            return yield* corpusChangeError('The destination was already occupied when the operation was prepared.');
        }
        const originals = planned.provenance?.retainsOriginals
          ? records
          : EffectArray.filter(records, entry =>
              EffectArray.some(historySubjects, row => row.uri === entry.record.uri),
            );
        for (const {record, raw} of originals) {
          const provenSessionId = workflowArchive ? record.metadata.sourceSessionId : undefined;
          yield* retainCorpusOriginal(config, record.uri, raw, provenSessionId);
        }
        yield* persistCorpusWorkflowHistoryIndex(
          config,
          operationId,
          EffectArray.map(originals, ({record, hash}) => ({uri: record.uri, contentHash: hash})),
          planned.provenance?.retainsOriginals ? 2 : 1,
        );
        if (planned.provenance) {
          yield* persistCorpusResource(
            config,
            `provenance-${planned.provenance.receiptHash}`,
            planned.provenance.receipt,
          );
        }
        plan = {...planned.plan, writes};
        if (planned.provenance?.retainsOriginals) yield* verifyCorpusPlanProvenance(config, plan);
        yield* persistCorpusResource(config, `operation-${operationId}`, stableJson(plan));
      } else if (completedHandoff && preservation !== undefined) {
        const raw = yield* readCorpusResource(config, target);
        if (raw !== undefined) {
          const record = parseMemoryDocument(target, raw);
          if (!record) return yield* corpusChangeError('The selected handoff is unavailable.');
          yield* checkHandoffArchive(config, input, record, {hosted: true});
        }
      }
      if (!planMatchesScope(config, input, plan, actionUris))
        return yield* corpusChangeError('The stored operation exceeds the authorized case.');
      yield* replayCorpusChange(
        config,
        plan,
        (subjects, beforeFirstWrite) =>
          Effect.gen(function* () {
            if (gatedArchive && (beforeFirstWrite || subjects.length > 0)) {
              if (preservation !== undefined) {
                yield* checkCorpusPreservation(config, input, preservation, beforeFirstWrite);
              } else if (beforeFirstWrite) {
                return yield* corpusChangeError(
                  'A lead archive decision requires an exact preservation memory and recall query.',
                  true,
                );
              } else {
                // An exact archived copy cannot authorize removal of an original that still exists.
                return yield* corpusChangeError(CORPUS_LEGACY_ARCHIVE_HOLD);
              }
            }
            const records = [];
            for (const subject of subjects) {
              const record = parseMemoryDocument(subject.uri, subject.raw);
              if (!record) return yield* corpusChangeError('A selected source cannot be verified.');
              records.push(record);
            }
            if (!completedHandoff && !workflowArchive) yield* checkProtection(config, input, records);
            if (completedHandoff && records.length > 0)
              yield* checkHandoffArchive(config, input, records[0], {
                hosted: false,
                scanInbound: true,
                beforeFirstWrite,
              });
            if (workflowArchive && records.length > 0) {
              const inbound = yield* corpusArchiveInboundState(
                config,
                EffectArray.map(records, record => ({uri: record.uri, memoryId: record.metadata.memoryId})),
              );
              if (
                inbound !== 'clear' ||
                !(yield* verifyCorpusHandoffTeamCoverage(config, input.scope, input.inventory))
              )
                return yield* corpusChangeError(
                  'Current memory references prevent an exact completed workflow archive.',
                  beforeFirstWrite,
                );
            }
            for (const entry of historySubjects)
              if (!(yield* verifyCorpusWorkflowHistory(config, entry.uri, entry.contentHash)))
                return yield* corpusChangeError(
                  entry.historicalWorkflow
                    ? 'The exact workflow history is unavailable.'
                    : 'The exact handoff history is unavailable.',
                );
            if (action === 'move') yield* checkSource(input, input.case.destination, input.case.project);
            if (action === 'rewrite' || action === 'consolidate') {
              if (input.case.sourcePath !== undefined) yield* checkSource(input, input.case.project);
              for (const project of new Set(
                EffectArray.map(
                  EffectArray.filter(records, item => (item.metadata.codeCitations?.length ?? 0) > 0),
                  item => item.metadata.project,
                ),
              ))
                yield* checkSource(input, project);
            }
            if (completedHandoff || workflowArchive)
              yield* checkProtection(config, input, records).pipe(
                Effect.catchTag('CorpusChangeError', error =>
                  Effect.fail(corpusChangeError(error.message, beforeFirstWrite)),
                ),
              );
          }),
        completedHandoff || workflowArchive,
        workflowArchive,
      );
      return {
        status: 'applied' as const,
        detail: 'Verified the private destinations and source disposition.',
        uris: EffectArray.map(plan.writes, entry => entry.uri),
        operationId,
      };
    }),
  );
});
