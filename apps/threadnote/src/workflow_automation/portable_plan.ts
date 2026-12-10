import {Array as EffectArray, Option as EffectOption, Record as EffectRecord, Schema, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {applyScrubber} from '@threadnote/platform/scrubber';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {stableJson} from '../workflow_memory/protocol.js';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {Effect} from 'effect';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import {decodeNativeDocument} from '@threadnote/workflow-automations/documents';
import {decodeAuthoringArtifact} from './authoring_artifacts.js';
import {hasAuthoringTrailer} from './authoring_trailer.js';
import type {ShareRuntime} from '../types.js';
import {uriSegment} from '@threadnote/workspace/manifest';
import {normalizeGitRemoteUrl} from '@threadnote/remote-memory/git/canonical_store';
import {
  NATIVE_RESOURCE_BACKEND,
  assertShareTeamWritable,
  ensureSharedDirectoryChain,
  readMemoryContent,
  readTeamsFile,
  resolveTeam,
  resourceExists,
  writeMemoryFile,
} from '../share/core.js';
import {
  assertSharedWorktreeFileReady,
  gitFileContent,
  publishShareGitChange,
  writeSharedWorktreeFile,
} from '../share/git.js';
import {
  decodeNativeAuthoringDocument,
  canonicalAuthoringJson,
  nativeAuthoringDigest,
  nativeSpecIntentDigest,
  NativeDerivedOwnershipPlanIntentPolicyVersion,
  NativePlanIntentPolicyVersion,
  type NativeAuthoringDocument,
} from '@threadnote/workflow-automations/authoring';

/** A shared plan is data. Its donor identifiers are never an execution capability. */
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const scopeId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,127}$/u));
/**
 * Hash of the normalized share remote: the team identity that is the same on every machine. A hash keeps the remote
 * URL, which can be a local path, out of the shared root and the ref.
 */
const remoteId = hash;
const reference = Schema.Struct({
  uri: Schema.String.check(Schema.isPattern(/^threadnote:\/\/[^\s]+$/u), Schema.isMaxLength(4096)),
  memoryId: Schema.String.check(Schema.isPattern(/^tn_[A-Za-z0-9_-]{1,128}$/u)),
  revision: hash,
});
export const PortablePlanPayloadSchema = Schema.Struct({
  format: Schema.Literal('threadnote-portable-plan'),
  version: Schema.Literal(1),
  project: scopeId,
  plan: Schema.Struct({document: Schema.String.check(Schema.isMaxLength(1_000_000)), documentHash: hash}),
  spec: Schema.optionalKey(
    Schema.Struct({document: Schema.String.check(Schema.isMaxLength(1_000_000)), documentHash: hash}),
  ),
  evidence: Schema.Array(
    Schema.Struct({
      reference,
      body: Schema.String.check(Schema.isMaxLength(60_000)),
      bodyHash: hash,
      review: Schema.Literal('approved-durable'),
    }),
  ).check(Schema.isMaxLength(16)),
  provenance: Schema.Struct({
    root: reference,
    documentHash: hash,
    intentHash: hash,
    /** Absent marks a plan shared before this field existed: policy 2 or 3 is accepted, whichever matches. */
    intentPolicyVersion: Schema.optionalKey(Schema.Literals([1, NativeDerivedOwnershipPlanIntentPolicyVersion])),
    review: Schema.Struct({
      outcome: Schema.Literal('accepted'),
      blockingIssueCount: Schema.Literal(0),
    }),
    approval: Schema.Literal('approved'),
  }),
});
export type PortablePlanPayload = typeof PortablePlanPayloadSchema.Type;
const rootPages = Schema.Array(Schema.Struct({reference, contentHash: hash})).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
);
/**
 * Root v1 binds the publisher's local team name. Root v2 binds a hash of the
 * normalized share remote, because a local team name differs per machine and can be renamed.
 */
export const PortablePlanRootSchema = Schema.Union([
  Schema.Struct({
    format: Schema.Literal('threadnote-portable-plan-root'),
    version: Schema.Literal(1),
    project: scopeId,
    team: scopeId,
    payloadHash: hash,
    pages: rootPages,
  }),
  Schema.Struct({
    format: Schema.Literal('threadnote-portable-plan-root'),
    version: Schema.Literal(2),
    project: scopeId,
    remote: remoteId,
    payloadHash: hash,
    pages: rootPages,
  }),
]);
export type PortablePlanRoot = typeof PortablePlanRootSchema.Type;
const PortablePlanRefSchema = Schema.Union([
  Schema.Struct({version: Schema.Literal(1), team: scopeId, project: scopeId, payloadHash: hash}),
  Schema.Struct({version: Schema.Literal(2), remote: remoteId, project: scopeId, payloadHash: hash}),
]);
export type PortablePlanRef = typeof PortablePlanRefSchema.Type;
/** The share scope that a recipient must match: a v1 team label or a v2 remote identity. */
export type PortablePlanScope = {readonly team: string} | {readonly remote: string};

/**
 * Hash of the case-insensitive normalized remote, without credentials or a `.git` suffix. Undefined for an empty remote
 * or one that still holds `@`, which a normalized remote never keeps and which could be a credential.
 */
export function portablePlanRemoteIdentity(remote: string): string | undefined {
  const normalized = pipe(normalizeGitRemoteUrl(remote), EffectString.toLowerCase);
  return normalized === '' || EffectString.includes('@')(normalized) ? undefined : sha256HexSync(normalized);
}

/** undefined: not an authoring artifact; null: an authoring root or job, which no recipient can read. */
export function authoringDocumentKind(body: string) {
  if (!hasAuthoringTrailer(body)) return undefined;
  try {
    return decodeNativeDocument(decodeAuthoringArtifact(body + '\n', Schema.Unknown)).kind;
  } catch {
    return null;
  }
}

/** The linked specification root travels through `spec`, so its exact pin is not separate evidence. */
export function portableEvidenceRefs<A extends PortablePlanPayload['evidence'][number]['reference']>(
  references: readonly A[],
  plan: NativeAuthoringDocument,
): readonly A[] {
  const specRoot = plan.kind === 'plan' ? plan.spec?.root : undefined;
  return specRoot
    ? EffectArray.filter(references, reference => stableJson(reference) !== stableJson(specRoot))
    : references;
}

/** Semantic handoff/preferences remain private even when a producer used a durable path. */
export function portableEvidenceBody(
  reference: PortablePlanPayload['evidence'][number]['reference'],
  content: string,
  project: string,
): string {
  const record = parseMemoryDocument(reference.uri, content);
  if (
    sha256HexSync(content) !== reference.revision ||
    record?.metadata.memoryId !== reference.memoryId ||
    record.metadata.project !== project ||
    record.metadata.kind !== 'durable' ||
    record.metadata.status !== 'active'
  )
    throw fail('portable-plan-conflict', 'Required plan evidence changed identity or revision.');
  const nativeKind = authoringDocumentKind(record.body);
  if (nativeKind === null)
    throw fail('portable-plan-private', unshareableAuthoringMessage(`Evidence ${reference.uri}`));
  if (
    nativeKind === 'handoff' ||
    (record.metadata.visibility !== 'shared' &&
      !(
        record.metadata.trust === 'approved' &&
        (record.metadata.authority === 'user_approved' || record.metadata.reviewedSupport)
      ))
  )
    throw fail(
      'portable-plan-private',
      'A handoff, preference or unreviewed private memory cannot enter a shared plan.',
    );
  const scrub = applyScrubber(record.body, {redact: false});
  if (scrub.blocker || scrub.redactions.length)
    throw fail('portable-plan-private', 'Required evidence contains material that cannot be shared.');
  return record.body;
}

export const unshareableAuthoringMessage = (subject: string) =>
  `${subject} is a workflow authoring artifact and cannot be shared. Remove it from context.evidenceRefs; ` +
  'a linked specification already travels through spec.';

const fail = (code: string, message: string) => WorkflowAutomationError.make({code, message});
const MAX_PAYLOAD_BYTES = 1_250_000;
const MAX_PAGE_BYTES = 24_000;
/** The workflow start boundary bounds `sharedPlanRef` to 512 characters. */
const MAX_REF_LENGTH = 512;
const refPrefix = (version: PortablePlanRef['version']) => `portableplan-v${version}.`;
const encoder = new TextEncoder();

export function encodePortablePlanRef(value: PortablePlanRef): string {
  return (
    refPrefix(value.version) +
    pipe(
      btoa(stableJson(value)),
      EffectString.replaceAll('+', '-'),
      EffectString.replaceAll('/', '_'),
      EffectString.replace(/=+$/u, ''),
    )
  );
}

export function decodePortablePlanRef(value: string): PortablePlanRef {
  const prefix = EffectArray.findFirst([refPrefix(2), refPrefix(1)], candidate =>
    pipe(value, EffectString.startsWith(candidate)),
  );
  if (EffectOption.isNone(prefix) || value.length > MAX_REF_LENGTH)
    throw fail('portable-plan-malformed', 'Provide a current portable plan reference.');
  try {
    const encoded = pipe(
      value,
      EffectString.slice(prefix.value.length),
      EffectString.replaceAll('-', '+'),
      EffectString.replaceAll('_', '/'),
    );
    const parsed: unknown = JSON.parse(atob(encoded));
    const decoded = Schema.decodeUnknownSync(PortablePlanRefSchema, {onExcessProperty: 'error'})(parsed);
    if (encodePortablePlanRef(decoded) !== value) throw new Error('Noncanonical reference');
    return decoded;
  } catch {
    throw fail('portable-plan-malformed', 'Provide a current portable plan reference.');
  }
}

export function encodePortablePlanPages(payload: PortablePlanPayload): readonly string[] {
  const validated = decodePortablePlanPayload(payload).payload;
  const bytes = encoder.encode(stableJson(validated));
  if (bytes.byteLength > MAX_PAYLOAD_BYTES)
    throw fail('portable-plan-oversized', 'The shared plan payload exceeds its bounded size.');
  const pages: string[] = [];
  for (let offset = 0; offset < bytes.length;) {
    let end = Math.min(offset + 20_000, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    pages.push(new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(offset, end)));
    offset = end;
  }
  if (pages.length > 64) throw fail('portable-plan-oversized', 'The shared plan needs too many bounded pages.');
  return pages;
}

function decodeDocument(text: string, expected: 'plan' | 'spec'): NativeAuthoringDocument {
  let document: NativeAuthoringDocument;
  try {
    document = decodeNativeAuthoringDocument(JSON.parse(text));
  } catch {
    throw fail('portable-plan-malformed', 'The shared authoring document is malformed.');
  }
  if (document.kind !== expected || canonicalAuthoringJson(document) !== text) {
    // The canonical serialization is part of the portable contract: it closes
    // JSON aliases and excess fields before any recipient authoring mutation.
    throw fail('portable-plan-malformed', 'The shared authoring document is not canonical.');
  }
  return document;
}

/** Decode the entire verified snapshot before creating a recipient run or draft. */
export function decodePortablePlanPayload(input: unknown): {
  readonly payload: PortablePlanPayload;
  readonly plan: NativeAuthoringDocument;
  readonly spec?: NativeAuthoringDocument;
} {
  let payload: PortablePlanPayload;
  try {
    payload = Schema.decodeUnknownSync(PortablePlanPayloadSchema, {onExcessProperty: 'error'})(input);
  } catch {
    throw fail('portable-plan-malformed', 'The shared plan payload is malformed or exceeds its bounds.');
  }
  if (encoder.encode(stableJson(payload)).byteLength > MAX_PAYLOAD_BYTES)
    throw fail('portable-plan-oversized', 'The shared plan payload exceeds its bounded size.');
  const privacy = applyScrubber(stableJson(payload), {redact: false});
  if (privacy.blocker || privacy.redactions.length)
    throw fail('portable-plan-private', 'The shared plan contains material that cannot be used.');
  const plan = decodeDocument(payload.plan.document, 'plan');
  if (plan.kind !== 'plan') throw fail('portable-plan-malformed', 'The shared plan has the wrong kind.');
  if (plan.project !== payload.project || nativeAuthoringDigest(plan) !== payload.plan.documentHash)
    throw fail('portable-plan-conflict', 'The shared plan project or document digest changed.');
  // A recorded policy is verified strictly. Plans shared before the field existed hashed under policy 2
  // (strict runs) or 3 (standard runs), so an absent field accepts either; documentHash still covers the plan.
  const policies = payload.provenance.intentPolicyVersion
    ? [payload.provenance.intentPolicyVersion]
    : [NativePlanIntentPolicyVersion, NativeDerivedOwnershipPlanIntentPolicyVersion];
  if (
    payload.provenance.documentHash !== payload.plan.documentHash ||
    !EffectArray.some(policies, version => nativeSpecIntentDigest(plan, version) === payload.provenance.intentHash)
  )
    throw fail('portable-plan-conflict', 'The shared plan provenance differs from its document.');
  const spec = payload.spec ? decodeDocument(payload.spec.document, 'spec') : undefined;
  if (spec && spec.kind !== 'spec')
    throw fail('portable-plan-malformed', 'The linked specification has the wrong kind.');
  if (Boolean(plan.spec) !== Boolean(spec))
    throw fail('portable-plan-missing', 'The linked specification is missing from the shared closure.');
  if (
    spec &&
    (spec.project !== payload.project ||
      spec.id !== plan.id ||
      nativeAuthoringDigest(spec) !== payload.spec?.documentHash ||
      plan.spec?.documentHash !== payload.spec.documentHash ||
      nativeSpecIntentDigest(spec) !== plan.spec?.intentHash ||
      stableJson(spec.requirements) !== stableJson(plan.spec?.requirements) ||
      stableJson(spec.scenarios) !== stableJson(plan.spec?.scenarios))
  )
    throw fail('portable-plan-conflict', 'The linked specification differs from the pinned plan.');
  const evidenceUris = new Set<string>();
  for (const item of payload.evidence) {
    if (sha256HexSync(item.body) !== item.bodyHash)
      throw fail('portable-plan-conflict', 'A shared evidence revision changed.');
    if (evidenceUris.has(item.reference.uri))
      throw fail('portable-plan-malformed', 'The shared evidence inventory contains duplicates.');
    evidenceUris.add(item.reference.uri);
    if (applyScrubber(item.body, {redact: false}).blocker)
      throw fail('portable-plan-private', 'Shared evidence contains material that cannot be published.');
  }
  const required = new Map<string, PortablePlanPayload['evidence'][number]['reference']>();
  for (const reference of portableEvidenceRefs(
    [...plan.context.evidenceRefs, ...(spec?.context.evidenceRefs ?? [])],
    plan,
  )) {
    const prior = required.get(reference.uri);
    if (prior && stableJson(prior) !== stableJson(reference))
      throw fail('portable-plan-conflict', 'The linked documents pin different revisions of one evidence URI.');
    required.set(reference.uri, reference);
  }
  if (
    required.size !== payload.evidence.length ||
    EffectArray.some([...required.keys()], uri => !evidenceUris.has(uri))
  )
    throw fail('portable-plan-missing', 'The required plan evidence closure is incomplete.');
  if (
    EffectArray.some(
      payload.evidence,
      item => stableJson(required.get(item.reference.uri)) !== stableJson(item.reference),
    )
  )
    throw fail('portable-plan-conflict', 'Shared evidence identity or revision differs from the pinned plan.');
  return {payload, plan, ...(spec ? {spec} : {})};
}

/** Join hash-pinned pages before parsing any content; no partial payload is admitted. */
export function decodePortablePlanPages(
  rootInput: unknown,
  pages: readonly {readonly reference: PortablePlanRoot['pages'][number]['reference']; readonly content: string}[],
  expected: PortablePlanScope & {readonly project: string},
) {
  let root: PortablePlanRoot;
  try {
    root = Schema.decodeUnknownSync(PortablePlanRootSchema, {onExcessProperty: 'error'})(rootInput);
  } catch {
    throw fail('portable-plan-malformed', 'The shared plan root is malformed.');
  }
  if (!rootMatchesScope(root, expected) || root.project !== expected.project)
    throw fail('portable-plan-scope', 'The shared plan belongs to another team or project.');
  if (pages.length !== root.pages.length) throw fail('portable-plan-missing', 'A shared plan page is missing.');
  let body = '';
  for (const [index, page] of pages.entries()) {
    const pinned = root.pages[index];
    if (
      stableJson(page.reference) !== stableJson(pinned.reference) ||
      encoder.encode(page.content).byteLength > MAX_PAGE_BYTES ||
      sha256HexSync(page.content) !== pinned.contentHash
    )
      throw fail('portable-plan-conflict', 'A shared plan page differs from its pinned revision or size.');
    body += page.content;
    if (encoder.encode(body).byteLength > MAX_PAYLOAD_BYTES)
      throw fail('portable-plan-oversized', 'The shared plan payload exceeds its bounded size.');
  }
  if (sha256HexSync(body) !== root.payloadHash)
    throw fail('portable-plan-conflict', 'The shared plan payload digest changed.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw fail('portable-plan-malformed', 'The shared plan payload is malformed.');
  }
  return decodePortablePlanPayload(parsed);
}

function rootMatchesScope(root: PortablePlanRoot, scope: PortablePlanScope): boolean {
  return 'remote' in scope
    ? root.version === 2 && root.remote === scope.remote
    : root.version === 1 && root.team === scope.team;
}

/** A v2 root has its own leaf, so republishing a payload already published with a v1 root does not conflict. */
const rootLeaf = (version: PortablePlanRef['version']) => (version === 2 ? 'root-v2' : 'root');
const sharedRelative = (project: string, payloadHash: string, leaf: string) =>
  `durable/projects/${project}/portable-plans/${payloadHash}/${leaf}.md`;
const sharedUri = (config: ShareRuntime, team: string, relative: string) =>
  `threadnote://user/${uriSegment(config.user)}/memories/shared/${team}/${relative}`;
const memoryBody = (project: string, topic: string, body: string, memoryId: string) =>
  formatMemoryDocument(
    'MEMORY',
    {
      kind: 'durable',
      status: 'active',
      project,
      topic,
      memoryId,
      sourceAgentClient: 'threadnote',
      timestamp: '1970-01-01T00:00:00.000Z',
      visibility: 'shared',
    },
    body,
  );
const pageToBody = (content: string) => btoa(String.fromCharCode(...encoder.encode(content)));
const bodyToPage = (content: string) => {
  try {
    const binary = atob(content);
    if (btoa(binary) !== content) throw new Error('Noncanonical base64');
    return new TextDecoder('utf-8', {fatal: true}).decode(
      Uint8Array.from(binary, char => pipe(char, EffectString.charCodeAt(0), EffectOption.getOrThrow)),
    );
  } catch {
    throw fail('portable-plan-malformed', 'A shared plan page has malformed encoding.');
  }
};

/** Publish dependency pages first, verify their exact bytes, then expose the root. */
export const publishPortablePlanPayload = Effect.fn('workflowAutomation.publishPortablePlanPayload')(function* (
  config: ShareRuntime,
  input: PortablePlanPayload,
  teamName: string,
) {
  const {payload} = decodePortablePlanPayload(input);
  const team = yield* resolveTeam(config, teamName);
  assertShareTeamWritable(team, 'publish portable plans');
  const remote = portablePlanRemoteIdentity(team.config.remote);
  if (remote === undefined) return yield* fail('portable-plan-scope', 'The shared team has no usable remote identity.');
  const pages = encodePortablePlanPages(payload);
  const payloadHash = sha256HexSync(stableJson(payload));
  const sharedPlanRef = encodePortablePlanRef({version: 2, remote, project: payload.project, payloadHash});
  const privacy = applyScrubber(stableJson(payload), {redact: false});
  if (privacy.blocker || privacy.redactions.length)
    return yield* fail('portable-plan-private', 'The plan contains material that cannot be shared.');
  const prepared = EffectArray.map(pages, (content, index) => {
    const relative = sharedRelative(payload.project, payloadHash, `page-${index}`);
    const memoryId = `tn_${pipe(sha256HexSync(relative), EffectString.slice(0, 32))}`;
    const bytes = memoryBody(
      payload.project,
      `portable-plan-${payloadHash}-page-${index}`,
      pageToBody(content),
      memoryId,
    );
    return {
      relative,
      uri: sharedUri(config, team.name, relative),
      bytes,
      contentHash: sha256HexSync(content),
      reference: {uri: sharedUri(config, team.name, relative), memoryId, revision: sha256HexSync(bytes)},
    };
  });
  const root: PortablePlanRoot = {
    format: 'threadnote-portable-plan-root',
    version: 2,
    project: payload.project,
    remote,
    payloadHash,
    pages: EffectArray.map(prepared, page => ({reference: page.reference, contentHash: page.contentHash})),
  };
  const rootRelative = sharedRelative(payload.project, payloadHash, rootLeaf(2));
  const rootUri = sharedUri(config, team.name, rootRelative);
  const rootBytes = memoryBody(
    payload.project,
    `portable-plan-${payloadHash}-root`,
    stableJson(root),
    `tn_${pipe(sha256HexSync(rootRelative), EffectString.slice(0, 32))}`,
  );
  const writeExact = (relative: string, uri: string, content: string) =>
    Effect.gen(function* () {
      const exists = yield* resourceExists(NATIVE_RESOURCE_BACKEND, config, uri);
      if (exists && (yield* readMemoryContent(config, NATIVE_RESOURCE_BACKEND, uri, false)) !== content)
        return yield* fail('portable-plan-conflict', 'A published plan dependency changed.');
      yield* assertSharedWorktreeFileReady(
        team.config.worktree,
        relative,
        exists ? content : undefined,
        false,
        (left, right) => left === right,
        {exactRetryContent: content},
      );
      if (!exists) {
        yield* ensureSharedDirectoryChain(config, NATIVE_RESOURCE_BACKEND, uri, false);
        yield* writeMemoryFile(config, NATIVE_RESOURCE_BACKEND, uri, content, 'create', false, {quiet: true});
      }
      if ((yield* readMemoryContent(config, NATIVE_RESOURCE_BACKEND, uri, false)) !== content)
        return yield* fail('portable-plan-conflict', 'A published plan dependency failed readback.');
      yield* writeSharedWorktreeFile(team.config.worktree, relative, content);
      yield* publishShareGitChange(
        team.config.worktree,
        relative,
        `share: portable plan ${pipe(payloadHash, EffectString.slice(0, 12))}`,
      );
    });
  for (const page of prepared) yield* writeExact(page.relative, page.uri, page.bytes);
  // Recheck the entire closure just before the root becomes observable.
  for (const page of prepared) {
    const current = yield* readMemoryContent(config, NATIVE_RESOURCE_BACKEND, page.uri, false);
    if (sha256HexSync(current) !== page.reference.revision)
      return yield* fail('portable-plan-conflict', 'A published plan dependency changed before root publication.');
  }
  yield* writeExact(rootRelative, rootUri, rootBytes);
  return {sharedPlanRef};
});

/**
 * Select this user's team for a ref. A v2 ref names the share remote, so any local
 * team name for that remote resolves. A v1 ref names the publisher's team label:
 * use that local team when it exists, else the single configured team whose
 * committed HEAD holds the pinned root path. The root then must carry the same label.
 */
const selectPortablePlanTeam = Effect.fn('workflowAutomation.selectPortablePlanTeam')(function* (
  config: ShareRuntime,
  decoded: PortablePlanRef,
  rootRelative: string,
) {
  const teams = yield* readTeamsFile(config).pipe(
    Effect.mapError(() => fail('portable-plan-scope', 'Configure and sync the selected shared team first.')),
  );
  const configured = EffectArray.map(EffectRecord.toEntries(teams.teams), ([name, team]) => ({name, config: team}));
  const named =
    decoded.version === 1
      ? EffectArray.findFirst(configured, team => team.name === decoded.team)
      : EffectOption.none<(typeof configured)[number]>();
  if (EffectOption.isSome(named)) return named.value;
  const scoped =
    decoded.version === 2
      ? EffectArray.filter(configured, team => portablePlanRemoteIdentity(team.config.remote) === decoded.remote)
      : configured;
  if (scoped.length === 0)
    return yield* fail('portable-plan-scope', 'Configure and sync a shared team for this plan first.');
  const holding = [];
  for (const team of scoped)
    if ((yield* gitFileContent(team.config.worktree, 'HEAD', rootRelative)) !== undefined) holding.push(team);
  // A v1 label does not name a remote. Two different remotes that hold the same
  // root path are ambiguous, so fail closed instead of choosing one of them.
  if (
    decoded.version === 1 &&
    new Set(EffectArray.map(holding, team => portablePlanRemoteIdentity(team.config.remote))).size > 1
  )
    return yield* fail('portable-plan-scope', 'More than one shared team holds this plan. Use a current reference.');
  return holding[0] ?? scoped[0];
});

/** Resolve a user-independent ref through this user's synchronized team namespace. */
export const readPortablePlanPayload = Effect.fn('workflowAutomation.readPortablePlanPayload')(function* (
  config: ShareRuntime,
  reference: string,
  project: string,
) {
  const decoded = decodePortablePlanRef(reference);
  if (decoded.project !== project)
    return yield* fail('portable-plan-scope', 'The shared plan belongs to another project.');
  const rootRelative = sharedRelative(project, decoded.payloadHash, rootLeaf(decoded.version));
  const team = yield* selectPortablePlanTeam(config, decoded, rootRelative);
  const scope: PortablePlanScope = decoded.version === 2 ? {remote: decoded.remote} : {team: decoded.team};
  const readCommittedPage = (relative: string, uri: string, missing: string, changed: string) =>
    Effect.gen(function* () {
      const cached = yield* readMemoryContent(config, NATIVE_RESOURCE_BACKEND, uri, false).pipe(
        Effect.mapError(() => fail('portable-plan-missing', missing)),
      );
      const committed = yield* gitFileContent(team.config.worktree, 'HEAD', relative);
      if (committed === undefined) return yield* fail('portable-plan-missing', missing);
      // Git may check out LF memory pages as CRLF. Keep the committed bytes as the
      // hash authority while requiring the synchronized cache to match that page.
      if (cached !== committed && pipe(cached, EffectString.replace(/\r\n/gu, '\n')) !== committed)
        return yield* fail('portable-plan-conflict', changed);
      return committed;
    });
  const rootUri = sharedUri(config, team.name, rootRelative);
  const rootBytes = yield* readCommittedPage(
    rootRelative,
    rootUri,
    'Sync the selected team before starting this plan.',
    'The shared plan root changed after synchronization.',
  );
  const record = parseMemoryDocument(rootUri, rootBytes);
  if (
    !record ||
    record.metadata.visibility !== 'shared' ||
    record.metadata.project !== project ||
    record.metadata.kind !== 'durable' ||
    record.metadata.status !== 'active'
  )
    return yield* fail('portable-plan-private', 'The shared plan root is not an eligible shared memory.');
  const root = yield* Effect.try({
    try: () => JSON.parse(record.body) as unknown,
    catch: () => fail('portable-plan-malformed', 'The shared plan root is malformed.'),
  });
  const checked = yield* Schema.decodeUnknownEffect(PortablePlanRootSchema, {onExcessProperty: 'error'})(root).pipe(
    Effect.mapError(() => fail('portable-plan-malformed', 'The shared plan root is malformed.')),
  );
  if (checked.payloadHash !== decoded.payloadHash || !rootMatchesScope(checked, scope) || checked.project !== project)
    return yield* fail('portable-plan-conflict', 'The shared plan root differs from its reference.');
  const pages = [];
  for (const pinned of checked.pages) {
    const relative = sharedRelative(project, decoded.payloadHash, `page-${pages.length}`);
    const localUri = sharedUri(config, team.name, relative);
    // Pinned page URIs carry the publisher's user and local team segments. Only the
    // path under the team is portable; a v1 root also pins its own team label.
    const pinnedPath = /^threadnote:\/\/user\/[^/]+\/memories\/shared\/([^/]+)\/(.+)$/u.exec(pinned.reference.uri);
    if (!pinnedPath || pinnedPath[2] !== relative || (checked.version === 1 && pinnedPath[1] !== checked.team))
      return yield* fail('portable-plan-scope', 'A shared plan page belongs to another closure.');
    const bytes = yield* readCommittedPage(
      relative,
      localUri,
      'A shared plan page is missing. Sync the selected team.',
      'A shared plan page revision changed.',
    );
    if (sha256HexSync(bytes) !== pinned.reference.revision)
      return yield* fail('portable-plan-conflict', 'A shared plan page revision changed.');
    const page = parseMemoryDocument(localUri, bytes);
    if (
      !page ||
      page.metadata.visibility !== 'shared' ||
      page.metadata.project !== project ||
      page.metadata.kind !== 'durable' ||
      page.metadata.status !== 'active' ||
      page.metadata.memoryId !== pinned.reference.memoryId
    )
      return yield* fail('portable-plan-private', 'A shared plan page has invalid identity or visibility.');
    pages.push({reference: pinned.reference, content: bodyToPage(page.body)});
  }
  return decodePortablePlanPages(checked, pages, {...scope, project});
});
