import {Array as EffectArray, Effect, Option} from 'effect';
import * as EffectString from 'effect/String';
import {assertMemoryRecordArchivable, type MemoryRecord} from '@threadnote/memory/document';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';
import {hasAuthoringSpecificationTrailer, hasAuthoringTrailer} from '../../workflow_automation/authoring_trailer.js';
import type {readNativeCorpusWorkflowOwners} from '../../workflow_automation/store.js';
import {canRetainCorpusOriginal} from './corpus_change_journal.js';
import type {CorpusCase, CorpusRecord, CorpusScope} from './corpus_inventory.js';
import {readContextMaintenanceCanonicalRecord} from './maintenance_inventory.js';

export type WorkflowOwnership = Effect.Success<ReturnType<typeof readNativeCorpusWorkflowOwners>>;

const MAXIMUM_SPECIFICATION_ARTIFACTS = 128;
// Native authoring permits 1 MB of decoded data and a 60 KB body per artifact.
// Leave room for base64, navigation, metadata, and a bounded revision history.
const MAXIMUM_SPECIFICATION_ARTIFACT_BYTES = 256 * 1024;
const MAXIMUM_SPECIFICATION_BYTES = 4 * 1024 * 1024;

export const verifySpecificationPins = Effect.fn('corpus.verifySpecificationPins')(function* (
  config: RuntimeConfig,
  ownership: WorkflowOwnership,
  feature: string,
  expected: NonNullable<CorpusCase['specifications']>,
) {
  const registered = ownership.specifications.get(feature) ?? [];
  const exact = new Map(
    EffectArray.flatMap(registered, pin =>
      pin.artifacts === undefined ? [] : [[`${pin.uri}\n${pin.revision}`, pin.artifacts] as const],
    ),
  );
  const uris = new Set(EffectArray.map(registered, pin => pin.uri));
  if (expected.length !== uris.size || new Set(EffectArray.map(expected, pin => pin.uri)).size !== uris.size)
    return false;
  const required = new Map<string, {readonly memoryId: string; readonly revision: string}>();
  for (const pin of expected) {
    const artifacts = exact.get(`${pin.uri}\n${pin.revision}`);
    if (artifacts === undefined) return false;
    for (const artifact of artifacts) {
      const previous = required.get(artifact.uri);
      if (
        previous !== undefined &&
        (previous.memoryId !== artifact.memoryId || previous.revision !== artifact.revision)
      )
        return false;
      required.set(artifact.uri, artifact);
    }
  }
  if (required.size > MAXIMUM_SPECIFICATION_ARTIFACTS) return false;
  const [project] = EffectString.split('/')(feature);
  let remainingBytes = MAXIMUM_SPECIFICATION_BYTES;
  for (const [uri, artifact] of required) {
    if (remainingBytes === 0) return false;
    const read = yield* readContextMaintenanceCanonicalRecord(config, uri, {
      maxBytes: Math.min(remainingBytes, MAXIMUM_SPECIFICATION_ARTIFACT_BYTES),
    }).pipe(Effect.option);
    if (Option.isNone(read)) return false;
    remainingBytes -= read.value.bytes;
    const {record, hash} = read.value;
    if (
      hash !== artifact.revision ||
      record.metadata.memoryId !== artifact.memoryId ||
      record.metadata.status !== 'active' ||
      record.metadata.visibility !== 'personal' ||
      record.metadata.project === undefined ||
      uriSegment(record.metadata.project) !== project
    )
      return false;
  }
  return true;
});

export function activeFeatureSpecifications(ownership: WorkflowOwnership, records: readonly CorpusRecord[]) {
  const active = new Map(
    EffectArray.flatMap(records, record =>
      record.protected &&
      (record.kind === 'durable' || record.kind === 'handoff') &&
      record.status === 'active' &&
      record.sharedTeam === undefined
        ? [[record.uri, record] as const]
        : [],
    ),
  );
  const proven = new Map<string, CorpusCase['specifications'] | false>();
  return (feature: string | undefined): CorpusCase['specifications'] | false => {
    if (feature === undefined) return undefined;
    if (proven.has(feature)) return proven.get(feature);
    const pins = ownership.specifications.get(feature);
    if (pins === undefined) return undefined;
    const [project] = EffectString.split('/')(feature);
    const uris = new Set<string>();
    const current = new Map<string, {uri: string; revision: string}>();
    const artifactBytes = new Map<string, number>();
    for (const {uri, revision, artifacts} of pins) {
      uris.add(uri);
      if (
        artifacts !== undefined &&
        EffectArray.every(artifacts, artifact => {
          const record = active.get(artifact.uri);
          return (
            record?.contentHash === artifact.revision &&
            record.memoryId === artifact.memoryId &&
            record.project === project &&
            record.documentBytes <= MAXIMUM_SPECIFICATION_ARTIFACT_BYTES
          );
        })
      ) {
        current.set(uri, {uri, revision});
        for (const artifact of artifacts) artifactBytes.set(artifact.uri, active.get(artifact.uri)!.documentBytes);
      }
    }
    const result =
      current.size === uris.size &&
      current.size <= 8 &&
      artifactBytes.size <= MAXIMUM_SPECIFICATION_ARTIFACTS &&
      EffectArray.reduce([...artifactBytes.values()], 0, (sum, bytes) => sum + bytes) <= MAXIMUM_SPECIFICATION_BYTES
        ? [...current.values()].sort((left, right) => (left.uri < right.uri ? -1 : left.uri > right.uri ? 1 : 0))
        : false;
    proven.set(feature, result);
    return result;
  };
}

function hasWorkflowPin(record: MemoryRecord, uris: ReadonlySet<string>, ids: ReadonlySet<string>): boolean {
  return uris.has(record.uri) || (record.metadata.memoryId !== undefined && ids.has(record.metadata.memoryId));
}

export function isHistoricalWorkflow(record: MemoryRecord, ownership: WorkflowOwnership): boolean {
  return (
    ownership.complete &&
    record.metadata.visibility === 'personal' &&
    hasWorkflowPin(record, ownership.historicalUris, ownership.historicalIds)
  );
}

export function exactHistoricalFeature(
  record: MemoryRecord,
  hash: string,
  ownership: WorkflowOwnership,
  scaffolding = false,
) {
  if (record.metadata.status !== 'active' || !isHistoricalWorkflow(record, ownership)) return undefined;
  let feature: string | undefined;
  let eligible = !scaffolding;
  for (const artifact of ownership.historicalArtifacts.get(record.uri) ?? []) {
    if (
      artifact.memoryId !== record.metadata.memoryId ||
      artifact.revision !== hash ||
      artifact.sourceSessionId !== record.metadata.sourceSessionId
    )
      continue;
    if (feature !== undefined && feature !== artifact.feature) return undefined;
    feature = artifact.feature;
    eligible ||= artifact.scaffolding;
  }
  return eligible ? feature : undefined;
}

export function historicalScaffoldingFeature(record: MemoryRecord, hash: string, ownership: WorkflowOwnership) {
  return record.metadata.kind === 'durable' ? exactHistoricalFeature(record, hash, ownership, true) : undefined;
}

export function canArchiveCorpusWorkflowScaffolding(config: RuntimeConfig, record: MemoryRecord): boolean {
  try {
    assertMemoryRecordArchivable(record);
    return canRetainCorpusOriginal(config, record.uri, record.content, record.metadata.sourceSessionId);
  } catch {
    return false;
  }
}

function legacySpecification(topic: string, body: string): boolean {
  return (
    /(?:^|[-_.])(?:spec|specification)(?:[-_.](?:root|overview|history|data|requirements|scenarios|acceptance|contracts|source|index|v?\d+))*$/iu.test(
      topic,
    ) || hasAuthoringSpecificationTrailer(body)
  );
}

export const canonicalCorpusFeatureUri = (config: RuntimeConfig, project: string, feature: string) =>
  `threadnote://user/${uriSegment(config.user)}/memories/durable/projects/${project}/${uriSegment(feature)}.md`;

export function workflowOwned(
  config: RuntimeConfig,
  record: MemoryRecord,
  ownership: WorkflowOwnership,
  scope?: CorpusScope,
): boolean {
  const {visibility, authority, project, topic = ''} = record.metadata;
  if (
    visibility === 'external' ||
    authority === 'external' ||
    hasWorkflowPin(record, ownership.uris, ownership.ids) ||
    legacySpecification(topic, record.body) ||
    /^(?:portable-(?:evidence|plan)(?:[-_.]|$)|workflow-.+-(?:state|manifest)$)/iu.test(topic)
  )
    return true;
  if (project !== undefined && visibility === 'personal' && record.metadata.kind === 'durable') {
    const projectSlug = uriSegment(project);
    if (
      ownership.knownFeatures.has(`${projectSlug}/${topic}`) &&
      record.uri === canonicalCorpusFeatureUri(config, projectSlug, topic)
    )
      return true;
  }
  if (
    project !== undefined &&
    EffectArray.some(scope?.activeFeatures ?? [], selector => {
      const [selectedProject, feature] = EffectString.split('/')(selector);
      return (
        selectedProject === uriSegment(project) &&
        feature !== undefined &&
        (topic === feature || EffectString.startsWith(feature + '-')(topic))
      );
    })
  )
    return true;
  const activeFamilies = project === undefined ? undefined : ownership.activeFamilies.get(project);
  if (activeFamilies) {
    for (const stem of activeFamilies) {
      if (topic === stem || EffectString.startsWith(stem + '-')(topic)) return true;
    }
  }
  if (isHistoricalWorkflow(record, ownership)) return false;
  return /^(?:workflow|dev-(?:spec|plan|cycle))(?:[-_.]|$)/iu.test(topic) || hasAuthoringTrailer(record.body);
}
