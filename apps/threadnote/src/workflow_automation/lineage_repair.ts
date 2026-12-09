import {Array as EffectArray, DateTime, Effect, Option} from 'effect';
import {SecureRandom} from 'effect/crypto';
import * as EffectString from 'effect/String';
import {parseMemoryDocument, type MemoryRecord, type MemoryRelation} from '@threadnote/memory/document';
import {memoryIdFromIdentityAlias, memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import {MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import {ResourceStore} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {captureConsoleWithoutProgress} from '../effect/console.js';
import {storeMemory} from '../memory/commands.js';
import {resourceStoreLocation} from '../memory/migrations.js';
import {resolveAuthoredMemoryRelations} from '../memory/relations.js';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {readAuthoringTrailerPayload} from './authoring_trailer.js';
import {readNativeCorpusWorkflowOwners} from './store.js';

/** One lineage memory carries at most this many supersedes relations, the memory relation limit. */
export const LINEAGE_RELATION_LIMIT = 16;
const ROOT_FORMAT = 'threadnote-native-authoring-root';
const INDEX_FORMAT = 'threadnote-native-authoring-index';
/** Child roles native authoring writes under a family prefix; anything else is not a family member. */
const MEMBER_NAME =
  /^(?:source|index|history|context|validation|decisions|arch|arch-current|arch-target|spec|plan|spec-overview|plan-overview)(?:-v\d+)?$/u;
const ROOT_NAME = /^(workflow-.+)-(spec|plan)$/u;

const fail = (message: string) => WorkflowAutomationError.make({code: 'lineage-repair', message});

interface Reference {
  readonly uri?: string;
  readonly memoryId?: string;
}
interface Trailer {
  readonly format?: string;
  readonly kind?: string;
  readonly featureId?: string;
  readonly data?: Reference;
  readonly documents?: readonly {readonly reference?: Reference}[];
  readonly children?: readonly Reference[];
  readonly previous?: Reference;
}
interface Entry {
  readonly record: MemoryRecord;
  readonly name: string;
  readonly memoryId?: string;
  readonly updatedAt: number;
  readonly trailer?: Trailer;
}
interface Target {
  readonly memoryId: string;
  readonly uri: string;
}
export interface LineageFamilyPlan {
  readonly project: string;
  readonly projectName: string;
  readonly family: string;
  readonly featureId: string;
  readonly previousHead: Target | null;
  readonly lineages: readonly {readonly name: string; readonly members: readonly Target[]}[];
}
export interface LineageRepairPlan {
  readonly families: readonly LineageFamilyPlan[];
  readonly skipped: readonly {readonly project: string; readonly family: string; readonly reason: string}[];
  readonly intentHash: string;
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

/**
 * Read any payload trailer without its strict schema: only links, format, kind and feature ID matter here. Document
 * children carry their document envelope, which has no authoring format field.
 */
function readTrailer(body: string): Trailer | undefined {
  const value = readAuthoringTrailerPayload(body);
  return isObject(value) ? value : undefined;
}

const timeOf = (record: MemoryRecord) => {
  const parsed = Date.parse(record.metadata.updatedAt ?? record.metadata.timestamp);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
};

const baseName = (uri: string) =>
  Option.getOrElse(EffectArray.last(EffectString.split('/')(EffectString.replace(/[#?].*$/u, '')(uri))), () => '');

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/** Child links of a root (data and documents) or data index (children); other envelopes have no link fields. */
function trailerLinks(trailer: Trailer | undefined): readonly (Reference | undefined)[] {
  const references = (values: unknown, field?: string): readonly Reference[] =>
    EffectArray.isArray(values)
      ? EffectArray.flatMap(values, value => {
          const reference = field === undefined || !isObject(value) ? value : value[field];
          return isObject(reference) ? [reference] : [];
        })
      : [];
  if (trailer?.format === ROOT_FORMAT) return [trailer.data, ...references(trailer.documents, 'reference')];
  if (trailer?.format === INDEX_FORMAT) return references(trailer.children);
  return [];
}

/** Split ordered members into lineage memories; each memory supersedes its predecessor first, then members. */
export function lineageChunks<A>(members: readonly A[], hasPreviousHead: boolean): readonly (readonly A[])[] {
  const chunks: A[][] = [];
  let offset = 0;
  while (offset < members.length) {
    const size = chunks.length === 0 && !hasPreviousHead ? LINEAGE_RELATION_LIMIT : LINEAGE_RELATION_LIMIT - 1;
    chunks.push(members.slice(offset, offset + size));
    offset += size;
  }
  return chunks;
}

const loadProjectEntries = Effect.fn('workflowLineage.loadProject')(function* (
  config: RuntimeConfig,
  directoryUri: string,
) {
  const store = yield* ResourceStore;
  const location = resourceStoreLocation(config);
  const listed = yield* store.list(location, directoryUri);
  const files = EffectArray.filter(listed, entry => {
    const name = baseName(entry.uri);
    return entry.type === 'file' && EffectString.startsWith('workflow-')(name) && EffectString.endsWith('.md')(name);
  });
  const entries = yield* Effect.forEach(
    files,
    file =>
      store.read(location, file.uri).pipe(
        Effect.map(content => {
          const record = parseMemoryDocument(file.uri, content);
          return record === undefined ? [] : [record];
        }),
      ),
    {concurrency: 8},
  );
  // Lineage ordinals are never reused: names of every status count, also files that do not parse as active memories.
  const inactive = yield* Effect.forEach(['archived', 'expired', 'superseded'], status =>
    store
      .list(location, EffectString.replace(/\/projects\/([^/]+)$/u, `/${status}/$1`)(directoryUri))
      .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([]))),
  );
  const names = EffectArray.flatMap([files, ...inactive], listing =>
    EffectArray.map(listing, entry => EffectString.replace(/\.md$/u, '')(baseName(entry.uri))),
  );
  return {records: EffectArray.flatten(entries), names};
});

/** Plan one project directory from its listed memories: roots, their current sets, family members and lineage chains. */
export function planLineageProject(
  project: string,
  records: readonly MemoryRecord[],
  activeFamilies: ReadonlySet<string>,
  names: readonly string[] = [],
): {readonly families: LineageFamilyPlan[]; readonly skipped: LineageRepairPlan['skipped'][number][]} {
  const entries = EffectArray.flatMap(records, (record): Entry[] => {
    if (record.metadata.status !== 'active') return [];
    const trailer = readTrailer(record.body);
    return [
      {
        record,
        name: EffectString.replace(/\.md$/u, '')(baseName(record.uri)),
        ...(record.metadata.memoryId === undefined ? {} : {memoryId: record.metadata.memoryId}),
        updatedAt: timeOf(record),
        ...(trailer === undefined ? {} : {trailer}),
      },
    ];
  });
  const byUri = new Map(EffectArray.map(entries, entry => [entry.record.uri, entry] as const));
  const byId = new Map(
    EffectArray.flatMap(entries, entry => (entry.memoryId === undefined ? [] : [[entry.memoryId, entry] as const])),
  );
  const resolve = (reference: Reference | undefined) => {
    if (reference === undefined) return undefined;
    const alias = reference.uri === undefined ? undefined : memoryIdFromIdentityAlias(reference.uri);
    return (
      (reference.memoryId === undefined ? undefined : byId.get(reference.memoryId)) ??
      (alias === undefined ? undefined : byId.get(alias)) ??
      (reference.uri === undefined ? undefined : byUri.get(reference.uri))
    );
  };
  const roots = EffectArray.flatMap(entries, entry => {
    const match = ROOT_NAME.exec(entry.name);
    return match !== null && entry.trailer?.format === ROOT_FORMAT && entry.trailer.kind === match[2]
      ? [{entry, family: match[1]}]
      : [];
  });
  const rootUris = new Set(EffectArray.map(roots, root => root.entry.record.uri));
  // Every root's replaced history child is an old version. Exclude all of them before any traversal, so a plan root
  // that reaches its spec root cannot pull the spec's history into the current set, whatever the root order.
  const histories = new Set(
    EffectArray.flatMap(roots, ({entry}) => {
      const previous = resolve(entry.trailer?.previous);
      return previous === undefined ? [] : [previous.record.uri];
    }),
  );
  // The current set of every root: references and trailer links, never a history child.
  const current = new Set<string>();
  const pending = EffectArray.map(roots, root => root.entry);
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (current.has(next.record.uri) || histories.has(next.record.uri)) continue;
    current.add(next.record.uri);
    const links = [
      ...EffectArray.flatMap(next.record.metadata.relations ?? [], relation =>
        relation.type === 'references' ? [{uri: relation.uri}] : [],
      ),
      ...trailerLinks(next.trailer),
    ];
    for (const link of links) {
      const target = resolve(link);
      if (target !== undefined && !histories.has(target.record.uri) && !current.has(target.record.uri))
        pending.push(target);
    }
  }
  const families = new Map<string, {roots: Entry[]; members: Entry[]; lineages: {entry: Entry; ordinal: number}[]}>();
  for (const {entry, family} of roots) {
    const known = families.get(family) ?? {roots: [], members: [], lineages: []};
    known.roots.push(entry);
    families.set(family, known);
  }
  const prefixes = [...families.keys()].sort((left, right) => right.length - left.length);
  for (const entry of entries) {
    if (rootUris.has(entry.record.uri)) continue;
    const family = EffectArray.findFirst(prefixes, prefix => EffectString.startsWith(prefix + '-')(entry.name));
    if (Option.isNone(family)) continue;
    const known = families.get(family.value)!;
    const rest = EffectString.slice(family.value.length + 1)(entry.name);
    const lineage = /^lineage-v(\d+)$/u.exec(rest);
    if (lineage !== null) {
      known.lineages.push({entry, ordinal: Number(lineage[1])});
      continue;
    }
    if (entry.trailer === undefined || entry.memoryId === undefined || !MEMBER_NAME.test(rest)) continue;
    if (current.has(entry.record.uri)) continue;
    if (entry.updatedAt > Math.max(...EffectArray.map(known.roots, root => root.updatedAt))) continue;
    known.members.push(entry);
  }
  const planned: LineageFamilyPlan[] = [];
  const skipped: LineageRepairPlan['skipped'][number][] = [];
  for (const family of [...families.keys()].sort(compareText)) {
    const known = families.get(family)!;
    const featureId = known.roots[0].trailer?.featureId ?? family;
    if (activeFamilies.has(family)) {
      skipped.push({project, family, reason: 'active-native-run'});
      continue;
    }
    const superseded = new Set(
      EffectArray.flatMap(known.lineages, ({entry}) =>
        EffectArray.flatMap(entry.record.metadata.relations ?? [], relation =>
          relation.type === 'supersedes' ? [resolve({uri: relation.uri})?.record.uri ?? relation.uri] : [],
        ),
      ),
    );
    const members = EffectArray.filter(known.members, member => !superseded.has(member.record.uri)).sort(
      (left, right) => left.updatedAt - right.updatedAt || compareText(left.record.uri, right.record.uri),
    );
    if (members.length === 0) continue;
    const head = EffectArray.findFirst(
      [...known.lineages].sort((left, right) => right.ordinal - left.ordinal),
      lineage => lineage.entry.memoryId !== undefined,
    );
    const previousHead = Option.isSome(head)
      ? {memoryId: head.value.entry.memoryId!, uri: head.value.entry.record.uri}
      : null;
    const ordinals = EffectArray.flatMap(names, name => {
      const match = /^lineage-v(\d+)$/u.exec(EffectString.slice(family.length + 1)(name));
      return EffectString.startsWith(family + '-')(name) && match !== null ? [Number(match[1])] : [];
    });
    const nextOrdinal = Math.max(0, ...ordinals, ...EffectArray.map(known.lineages, lineage => lineage.ordinal)) + 1;
    planned.push({
      project,
      projectName: known.roots[0].record.metadata.project ?? project,
      family,
      featureId,
      previousHead,
      lineages: EffectArray.map(lineageChunks(members, previousHead !== null), (chunk, index) => ({
        name: `${family}-lineage-v${nextOrdinal + index}`,
        members: EffectArray.map(chunk, member => ({memoryId: member.memoryId!, uri: member.record.uri})),
      })),
    });
  }
  return {families: planned, skipped};
}

/** Compute the exact repair plan. Fails when the native run registry cannot prove which families are active. */
export const planWorkflowLineageRepair = Effect.fn('workflowLineage.plan')(function* (
  config: RuntimeConfig,
  options: {readonly project?: string},
) {
  const ownership = yield* readNativeCorpusWorkflowOwners(config, {activeFeatures: []});
  if (!ownership.complete)
    return yield* fail(`The native run registry could not be verified (${ownership.reason}). Nothing was planned.`);
  const store = yield* ResourceStore;
  const projectsUri = `threadnote://user/${uriSegment(config.user)}/memories/durable/projects`;
  const listed = yield* store
    .list(resourceStoreLocation(config), projectsUri)
    .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([])));
  const selected = options.project === undefined ? undefined : uriSegment(options.project);
  const projects = EffectArray.filter(
    EffectArray.map(
      EffectArray.filter(listed, entry => entry.type === 'directory'),
      entry => baseName(entry.uri),
    ),
    project => selected === undefined || project === selected,
  ).sort(compareText);
  const families: LineageFamilyPlan[] = [];
  const skipped: LineageRepairPlan['skipped'][number][] = [];
  for (const project of projects) {
    const {records, names} = yield* loadProjectEntries(config, `${projectsUri}/${project}`);
    const active = new Set<string>();
    for (const [owner, stems] of ownership.activeFamilies)
      if (uriSegment(owner) === project) for (const stem of stems) active.add(stem);
    const planned = planLineageProject(project, records, active, names);
    families.push(...planned.families);
    skipped.push(...planned.skipped);
  }
  const intentHash = sha256HexSync(
    stableJson({
      format: 'threadnote-workflow-lineage-repair',
      version: 1,
      families: EffectArray.map(families, family => ({
        project: family.project,
        family: family.family,
        featureId: family.featureId,
        previousHead: family.previousHead,
        lineages: family.lineages,
      })),
    }),
  );
  return {families, skipped, intentHash} satisfies LineageRepairPlan;
});

const summarize = (plan: LineageRepairPlan) => ({
  intentHash: plan.intentHash,
  memberCount: EffectArray.reduce(plan.families, 0, (total, family) =>
    EffectArray.reduce(family.lineages, total, (sum, lineage) => sum + lineage.members.length),
  ),
  families: EffectArray.map(plan.families, family => ({
    project: family.project,
    family: family.family,
    featureId: family.featureId,
    memberCount: EffectArray.reduce(family.lineages, 0, (sum, lineage) => sum + lineage.members.length),
    previousHead: family.previousHead,
    lineages: EffectArray.map(family.lineages, lineage => ({
      name: lineage.name,
      memberCount: lineage.members.length,
      members: EffectArray.map(lineage.members, member => member.uri),
    })),
  })),
  skipped: plan.skipped,
});

/** Write one lineage memory through the remember path: verified relation targets, create-only, indexed. */
const writeLineage = Effect.fn('workflowLineage.write')(function* (
  config: RuntimeConfig,
  family: LineageFamilyPlan,
  name: string,
  predecessor: Target | null,
  members: readonly Target[],
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const memoryId = `tn_${EffectString.replaceAll('-', '')(yield* crypto.uuidV4())}`;
  const targets = [...(predecessor === null ? [] : [predecessor]), ...members];
  const resolved = yield* resolveAuthoredMemoryRelations(
    config,
    EffectArray.map(targets, target => ({type: 'supersedes', uri: target.uri})),
    {allowedUriScopes: [`threadnote://user/${uriSegment(config.user)}/memories`], sourceMemoryId: memoryId},
  );
  const expected = new Set(EffectArray.map(targets, target => memoryIdentityAlias(target.memoryId)));
  const relations: readonly MemoryRelation[] = resolved.relations ?? [];
  if (relations.length !== targets.length || EffectArray.some(relations, relation => !expected.has(relation.uri)))
    return yield* fail('A lineage target changed identity after the preview. Run the preview again.');
  // The predecessor link comes first, so a reader sees the chain before the hidden versions.
  const head = predecessor === null ? undefined : memoryIdentityAlias(predecessor.memoryId);
  const ordered = [
    ...EffectArray.filter(relations, relation => relation.uri === head),
    ...EffectArray.filter(relations, relation => relation.uri !== head),
  ];
  const timestamp = DateTime.formatIso(yield* DateTime.now);
  const captured = yield* captureConsoleWithoutProgress(
    storeMemory(config, {
      title: 'MEMORY',
      dryRun: false,
      createOnly: true,
      // The caller refreshes recall once for every lineage write; relation preparation loads identities itself.
      deferRecallIndexRefresh: true,
      bodyText:
        `Superseded workflow versions of ${family.featureId}.\n\n` +
        `This lineage record hides ${members.length} earlier native authoring saves of the ${family.family} ` +
        'workflow family from recall. They stay readable by URI.',
      expectedSourceContent: resolved.targets,
      metadata: {
        kind: 'durable',
        status: 'active',
        project: family.projectName,
        topic: name,
        memoryId,
        relations: ordered,
        schemaVersion: MEMORY_SCHEMA_VERSION,
        sourceAgentClient: 'threadnote',
        timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
        visibility: 'personal',
      },
    }),
  );
  return {uri: captured.value, memoryId, name, supersedes: ordered.length};
});

/**
 * Preview, or apply an exact previewed plan. Apply recomputes the plan and writes nothing when its hash differs.
 * Existing memories are never rewritten, archived or deleted.
 */
export const runWorkflowLineageRepair = Effect.fn('workflowLineage.run')(function* (
  config: RuntimeConfig,
  options: {readonly project?: string; readonly apply?: boolean; readonly intent?: string},
) {
  if (options.apply !== true && options.intent !== undefined)
    return yield* fail('Use --intent only together with --apply.');
  if (options.apply === true && options.intent === undefined)
    return yield* fail('Apply requires --intent with the intentHash from the preview.');
  const plan = yield* planWorkflowLineageRepair(config, options);
  if (options.apply !== true) return {status: 'preview' as const, ...summarize(plan)};
  if (plan.intentHash !== options.intent)
    return yield* fail('The lineage plan changed since the preview. Nothing was written; run the preview again.');
  const written: Effect.Success<ReturnType<typeof writeLineage>>[] = [];
  yield* Effect.gen(function* () {
    for (const family of plan.families) {
      let predecessor = family.previousHead;
      for (const lineage of family.lineages) {
        const result = yield* writeLineage(config, family, lineage.name, predecessor, lineage.members);
        written.push(result);
        predecessor = {memoryId: result.memoryId, uri: result.uri};
      }
    }
  }).pipe(
    Effect.ensuring(
      Effect.suspend(() =>
        written.length === 0
          ? Effect.void
          : refreshRecallDerivedIndexesAfterCanonicalMutation(
              config,
              EffectArray.map(written, item => item.uri),
            ).pipe(Effect.asVoid),
      ),
    ),
  );
  return {status: 'applied' as const, ...summarize(plan), written};
});
