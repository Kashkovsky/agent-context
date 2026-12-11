import {pipe as EffectArrayPipe} from 'effect';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Schema} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {WorkflowAutomationError} from './contracts.js';
import {nativeGateRefuses, type NativeWorkflowPolicy} from './gates.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const CYCLE_CONTROL_CHARACTER = /[^\u0020-\u007e\u00a0-\u{10ffff}]/u;
const CYCLE_TEXT_CONTROL_CHARACTER = /(?!\n)[^\u0020-\u007e\u00a0-\u{10ffff}]/u;

const id = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
  Schema.makeFilter(value =>
    Effect.pipe(value, EffectString.includes('..')) || ['constructor', 'prototype', '__proto__'].includes(value)
      ? 'Reserved identifier.'
      : undefined,
  ),
);
export const nativeCycleHasControl = (value: string, allowLineFeed = false): boolean =>
  (allowLineFeed ? CYCLE_TEXT_CONTROL_CHARACTER : CYCLE_CONTROL_CHARACTER).test(value);
const text = (max = 4096) =>
  Schema.String.check(
    Schema.makeFilter(value =>
      !Effect.pipe(value, EffectString.trim) ||
      new TextEncoder().encode(value).byteLength > max ||
      nativeCycleHasControl(value, true)
        ? 'Use nonblank bounded text without control characters.'
        : undefined,
    ),
  );
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const gitObject = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u));
const isGitObject = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
export const nativeCycleAbsolutePath = (value: string): boolean =>
  !nativeCycleHasControl(value) &&
  (Effect.pipe(value, EffectString.startsWith('/')) ||
    /^[A-Za-z]:[\\/]/u.test(value) ||
    /^\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/u.test(value));
const memoryUri = text().check(Schema.isPattern(/^threadnote:\/\/[^\s]+$/u));
const root = Schema.Struct({
  uri: memoryUri,
  memoryId: text(128).check(Schema.isPattern(/^tn_[A-Za-z0-9_-]+$/u)),
  revision: digest,
});
const binding = Schema.Struct({
  bindingId: digest,
  runId: id,
  generation: text(),
  profile: Schema.Literals(['desktop', 'codex-cloud-personal', 'cursor-cloud-personal']),
  team: Schema.optionalKey(id),
});
const refs = Schema.Array(id).check(Schema.isMaxLength(128));
const acceptanceRef = Schema.Struct({id, criterion: text(), requirements: refs, specScenarios: refs});
const phaseSchema = Schema.Struct({
  id,
  definitionHash: digest,
  /** The phase definition without its paths; present on plans exported for standard-profile runs. */
  intentDefinitionHash: Schema.optionalKey(digest),
  title: text(256),
  dependsOn: refs,
  allowedPaths: Schema.Array(text()).check(Schema.isMaxLength(256)),
  acceptanceCriteria: Schema.Array(text()).check(Schema.isBetweenLength(1, 128)),
  safeToMergeReason: text(),
  branch: text(256),
  baseBranch: text(256),
  status: Schema.Literal('pending'),
  acceptanceRefs: Schema.Array(acceptanceRef).check(Schema.isBetweenLength(1, 128)),
});
export const NativeCyclePlanSchema = Schema.Struct({
  format: Schema.Literal('threadnote-native-cycle-plan'),
  version: Schema.Literal(1),
  featureId: id,
  project: id,
  objective: text(),
  delivery: Schema.Literals(['local', 'commit', 'pr']),
  source: Schema.Struct({root, binding, documentHash: digest}),
  spec: Schema.optionalKey(Schema.Unknown),
  decisions: Schema.optionalKey(Schema.Unknown),
  completion: Schema.Unknown,
  phases: Schema.Array(phaseSchema).check(Schema.isBetweenLength(1, 128)),
});
export type NativeCyclePlan = typeof NativeCyclePlanSchema.Type;
const validationSchema = Schema.Struct({
  snapshotTree: gitObject,
  status: Schema.Literal('passed'),
  productState: Schema.Literal('working'),
  checks: Schema.Array(Schema.Struct({command: text(), result: Schema.Literal('passed'), evidence: text()})).check(
    Schema.isBetweenLength(1, 64),
  ),
  acceptance: Schema.Array(
    Schema.Struct({criterion: text(), result: Schema.Literal('passed'), evidence: text()}),
  ).check(Schema.isBetweenLength(1, 128)),
  reviewTree: Schema.optionalKey(gitObject),
  /** The audited waiver that let the validated tree through, when one did. */
  waiverId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^waiver-[a-f0-9]{48}$/u))),
  head: Schema.optionalKey(gitObject),
});
export const NativeCycleValidationSchema = validationSchema;
export type NativeCycleValidation = typeof validationSchema.Type;
/** Validation input names each acceptance criterion by its phase `acceptanceRefs` id or by its exact stored text. */
export const NativeCycleValidationInputSchema = Schema.Struct({
  checks: validationSchema.fields.checks,
  acceptance: Schema.Array(
    Schema.Struct({
      id: Schema.optionalKey(id),
      criterion: Schema.optionalKey(text()),
      result: Schema.Literal('passed'),
      evidence: text(),
    }),
  ).check(Schema.isBetweenLength(1, 128)),
});
export type NativeCycleAcceptanceInput = (typeof NativeCycleValidationInputSchema.Type)['acceptance'];
/** Resolve acceptance ids to stored criterion text; text entries pass unchanged to phase validation. */
export function resolveNativeCycleAcceptance(
  plan: NativeCyclePlan,
  phaseId: string | undefined,
  entries: NativeCycleAcceptanceInput,
): NativeCycleValidation['acceptance'] {
  const phase = EffectOption.getOrUndefined(EffectArray.findFirst(plan.phases, x => x.id === phaseId));
  if (!phase) err('Unknown phase.');
  return EffectArray.map(entries, ({id: refId, criterion: stated, result, evidence}, index) => {
    if ((refId === undefined) === (stated === undefined))
      err(`Acceptance entry ${index} needs exactly one of id or criterion.`);
    const ref = EffectOption.getOrUndefined(EffectArray.findFirst(phase.acceptanceRefs, x => x.id === refId));
    if (refId !== undefined && !ref)
      err(
        `Acceptance entry ${index} names an unknown acceptance id. Known ids: ${quotedList(EffectArray.map(phase.acceptanceRefs, x => x.id))}.`,
      );
    return {criterion: ref?.criterion ?? stated ?? '', result, evidence};
  });
}
/** Spread a publication only when the caller supplied one, so a receipt without it has no key. */
export const nativeCyclePublicationField = <P>(publication: P | undefined): {publication?: P} =>
  publication === undefined ? {} : {publication};
/** Name the phase that waits for delivery and the work it holds back. */
export const nativeCycleDeliveryPendingMessage = (waitingPhaseId: string | undefined, before: string): string =>
  `Phase ${waitingPhaseId ?? 'unknown'} waits for delivery; deliver it before ${before}.`;
const watchSchema = Schema.Struct({
  prUrl: text(2048),
  headSha: gitObject,
  state: Schema.Literals(['active', 'terminal']),
  stateDir: text(2048),
  consumerKind: Schema.Literals(['worker', 'heartbeat', 'orchestrator']),
  consumerId: text(256),
  evidence: text(),
});
const baseRefBindingSchema = Schema.Struct({
  ref: text(512).check(
    Schema.makeFilter(ref =>
      nativeCycleHasControl(ref) ||
      /[ ~^:?*[\\]/u.test(ref) ||
      Effect.pipe(ref, EffectString.includes('..')) ||
      Effect.pipe(ref, EffectString.includes('@{')) ||
      Effect.pipe(ref, EffectString.endsWith('.')) ||
      EffectArray.some(
        EffectString.split(ref, '/'),
        part =>
          !part || Effect.pipe(part, EffectString.startsWith('.')) || Effect.pipe(part, EffectString.endsWith('.lock')),
      )
        ? 'Use one canonical Git tracking ref.'
        : undefined,
    ),
  ),
  remote: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)),
  repository: text(512),
});
const prSchema = Schema.Struct({
  url: text(2048),
  headSha: gitObject,
  branch: text(256),
  baseBranch: text(256),
  state: Schema.Literals(['open', 'merged']),
  baseRefBinding: Schema.optionalKey(baseRefBindingSchema),
}).check(
  Schema.makeFilter(pr => {
    const proof = pr.baseRefBinding;
    if (!proof) return undefined;
    const target = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/u.exec(pr.url);
    return target &&
      proof.ref === `refs/remotes/${proof.remote}/${pr.baseBranch}` &&
      proof.repository === Effect.pipe(`https://github.com/${target[1]}/${target[2]}`, EffectString.toLowerCase)
      ? undefined
      : 'PR base binding is inconsistent.';
  }),
);
/** Actual caller-supplied publication authority retained with a new PR receipt. */
const publicationText = (maximum: number) =>
  text(maximum).check(
    Schema.makeFilter(value =>
      nativeCycleHasControl(value) ? 'Use bounded single-line publication evidence.' : undefined,
    ),
  );
export const NativeCyclePublicationAuthoritySchema = Schema.Union([
  Schema.Struct({exemption: Schema.Literals(['small-fix', 'maintenance']), reason: publicationText(512)}),
  Schema.Struct({
    state: Schema.Literal('published'),
    team: publicationText(128),
    uri: publicationText(4096),
    revision: digest,
    currentHead: gitObject,
    remoteCommit: gitObject,
    evidence: publicationText(4096),
  }),
]);
const providerIdentitySchema = Schema.Struct({
  url: text(2048),
  number: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0)),
  baseRepository: text(256),
  headRepository: text(256),
  baseBranch: text(256),
  headBranch: text(256),
  headSha: gitObject,
  state: Schema.Literals(['open', 'merged']),
});
export const NativeCycleDeliverySchema = Schema.Struct({
  phaseId: id,
  phaseHash: digest,
  delivery: Schema.Literals(['local', 'commit', 'pr']),
  headSha: gitObject,
  validatedTree: gitObject,
  commitEvidence: Schema.optionalKey(text()),
  pr: Schema.optionalKey(prSchema),
  watch: Schema.optionalKey(watchSchema),
  mergedSource: Schema.optionalKey(
    Schema.Struct({headSha: gitObject, mergeCommit: gitObject, advancedTree: Schema.optionalKey(gitObject)}),
  ),
  publication: Schema.optionalKey(NativeCyclePublicationAuthoritySchema),
  userAuthority: Schema.optionalKey(text()),
  providerIdentity: Schema.optionalKey(providerIdentitySchema),
}).check(
  Schema.makeFilter(delivery => {
    if (delivery.mergedSource && (delivery.delivery !== 'pr' || delivery.pr?.state !== 'merged'))
      return 'Verified merge source requires a merged PR receipt.';
    const identity = delivery.providerIdentity;
    if (!!identity !== !!delivery.userAuthority) return 'Retain both caller authority and provider identity.';
    if (!identity) return undefined;
    const pr = delivery.pr;
    const target = pr
      ? /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/u.exec(pr.url)
      : undefined;
    return delivery.delivery === 'pr' &&
      pr &&
      target &&
      identity.url === pr.url &&
      identity.number === Number(target[3]) &&
      EffectString.toLowerCase(identity.baseRepository) === EffectString.toLowerCase(`${target[1]}/${target[2]}`) &&
      EffectString.toLowerCase(identity.headRepository) === EffectString.toLowerCase(identity.baseRepository) &&
      identity.baseBranch === pr.baseBranch &&
      identity.headBranch === pr.branch &&
      identity.headSha === pr.headSha
      ? undefined
      : 'Provider identity does not match this exact same-repository PR receipt.';
  }),
);
export type NativeCycleDelivery = typeof NativeCycleDeliverySchema.Type;
const deliverySchema = NativeCycleDeliverySchema;

/**
 * A PR receipt binds its head, except that a first receipt of an already merged PR can bind a later validated head
 * whose provider-verified merge source is the frozen PR head.
 */
function prHeadMatches(d: typeof deliverySchema.Type): boolean {
  return (
    d.pr?.headSha === d.headSha || (d.pr?.state === 'merged' && !d.watch && d.mergedSource?.headSha === d.pr.headSha)
  );
}
function matchesPRBase(base: string, pr: typeof prSchema.Type): boolean {
  const proof = pr.baseRefBinding;
  return proof
    ? base !== pr.baseBranch && (base === `${proof.remote}/${pr.baseBranch}` || base === proof.ref)
    : base === pr.baseBranch;
}
export const NativeCyclePhaseProofSchema = Schema.Struct({
  phaseHash: digest,
  head: gitObject,
  tree: gitObject,
  validation: validationSchema,
  delivery: Schema.optionalKey(deliverySchema),
});
const phaseStateSchema = Schema.Struct({
  status: Schema.Literals(['pending', 'active', 'validated', 'published', 'merged', 'stale', 'blocked']),
  /** The phase contract the current proof binds; the plan's own hash unless `planPhaseHash` says otherwise. */
  phaseHash: digest,
  /** The current plan's phase hash, kept beside retained proof that a standard path-only reconcile left in place. */
  planPhaseHash: Schema.optionalKey(digest),
  validation: Schema.optionalKey(validationSchema),
  head: Schema.optionalKey(gitObject),
  tree: Schema.optionalKey(gitObject),
  delivery: Schema.optionalKey(deliverySchema),
  reason: Schema.optionalKey(text()),
  history: Schema.optionalKey(Schema.Array(NativeCyclePhaseProofSchema).check(Schema.isMaxLength(64))),
});
/** Supplemental history reserves at most one quarter of the native store's 16 MiB envelope.
 * The application's full-state preflight still owns capacity including all original proof. */
export const nativeCycleSupplementalLimits = {
  publications: 128,
  recordsPerPublication: 256,
  totalRecords: 2048,
  bytes: 4 * 1024 * 1024,
} as const;
/** New state version prevents older readers from silently discarding supplemental proof. */
export const NativeCycleSupplementalEventSchema = Schema.Union([
  Schema.Struct({kind: Schema.Literal('provider-verified'), pr: prSchema, evidence: publicationText(4096)}),
  Schema.Struct({kind: Schema.Literal('watch'), watch: watchSchema}),
  Schema.Struct({kind: Schema.Literal('completed'), evidence: publicationText(4096)}),
  Schema.Struct({kind: Schema.Literal('merged'), mergeCommit: gitObject, evidence: publicationText(4096)}),
]);
export const NativeCycleSupplementalInitSchema = Schema.Struct({
  version: Schema.Literal(1),
  expectedRevision: digest,
  planDigest: digest,
  phaseId: id,
  phaseHash: digest,
  snapshotId: id,
  validationDigest: digest,
  localReceiptDigest: digest,
  taskRefDigest: Schema.optionalKey(digest),
  head: gitObject,
  tree: gitObject,
  pr: prSchema,
  // This is supplied attachment authority, not an authenticated actor identity.
  authority: publicationText(4096),
});
export const NativeCycleSupplementalPublicationSchema = Schema.Struct({
  initialization: NativeCycleSupplementalInitSchema,
  publicationId: digest,
  records: Schema.Array(
    Schema.Struct({
      version: Schema.Literal(1),
      operationId: digest,
      expectedRevision: digest,
      previousRef: digest,
      event: NativeCycleSupplementalEventSchema,
    }),
  ).check(Schema.isMaxLength(nativeCycleSupplementalLimits.recordsPerPublication)),
});
export type NativeCycleSupplementalPublication = typeof NativeCycleSupplementalPublicationSchema.Type;
const specPinSchema = Schema.Struct({root, binding, documentHash: digest, intentHash: digest});
const specAmendmentSchema = Schema.Struct({
  before: specPinSchema,
  after: specPinSchema,
  reason: text(),
  userAuthority: text(),
});
export const NativeCycleStateSchema = Schema.Struct({
  format: Schema.Literal('threadnote-native-cycle'),
  version: Schema.Literals([1, 2]),
  plan: NativeCyclePlanSchema,
  phases: Schema.Record(id, phaseStateSchema),
  supplementalPublications: Schema.optionalKey(
    Schema.Array(NativeCycleSupplementalPublicationSchema).check(
      Schema.isBetweenLength(1, nativeCycleSupplementalLimits.publications),
      Schema.makeFilter(publications => {
        const count = EffectArray.reduce(publications, 0, (sum, publication) => sum + publication.records.length);
        return count > nativeCycleSupplementalLimits.totalRecords ||
          new TextEncoder().encode(canonical(publications)).byteLength > nativeCycleSupplementalLimits.bytes
          ? 'Supplemental history exceeds its aggregate record or byte budget.'
          : undefined;
      }),
    ),
  ),
  specAmendments: Schema.optionalKey(Schema.Array(specAmendmentSchema).check(Schema.isMaxLength(64))),
});
export type NativeCycleState = typeof NativeCycleStateSchema.Type;
function err(message: string): never {
  throw WorkflowAutomationError.make({code: 'invalid-cycle', message});
}
export {canonical as nativeCycleCanonicalJson};
function canonical(v: unknown): string {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number' && Number.isFinite(v)) return JSON.stringify(v);
  if (EffectArray.isArray(v)) return `[${EffectArray.join(EffectArray.map(v, canonical), ',')}]`;
  if (v && typeof v === 'object')
    return `{${EffectArray.join(
      EffectArray.map(
        EffectArray.filter(EffectRecord.toEntries(v), ([, value]) => value !== undefined).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
        ([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`,
      ),
      ',',
    )}}`;
  return err('Value is not canonical JSON.');
}
function isJson(v: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (EffectArray.isArray(v)) return v.length <= 4096 && EffectArray.every(v, x => isJson(x, depth + 1));
  if (v && typeof v === 'object')
    return (
      Object.getPrototypeOf(v) === Object.prototype &&
      EffectRecord.toEntries(v).length <= 4096 &&
      EffectArray.every(EffectRecord.values(v), x => x === undefined || isJson(x, depth + 1))
    );
  return false;
}
function decode<A>(schema: Schema.ConstraintDecoder<A>, v: unknown, message: string): A {
  try {
    return Schema.decodeUnknownSync(schema, {onExcessProperty: 'error'})(v);
  } catch {
    return err(message);
  }
}
function safePath(p: string): boolean {
  return (
    p.length > 0 &&
    new TextEncoder().encode(p).byteLength <= 4096 &&
    !/[\\:]/u.test(p) &&
    !nativeCycleHasControl(p) &&
    !Effect.pipe(p, EffectString.startsWith('/')) &&
    !/^[A-Za-z]:/u.test(p) &&
    Effect.pipe(p, EffectString.split('/'), __effectNativeArray =>
      EffectArray.every(
        __effectNativeArray,
        (part, i) => part !== '.' && part !== '..' && (part !== '' || i === __effectNativeArray.length - 1),
      ),
    )
  );
}
function validatePlan(p: NativeCyclePlan): void {
  if (
    (p.spec !== undefined && !isJson(p.spec)) ||
    (p.decisions !== undefined && !isJson(p.decisions)) ||
    !isJson(p.completion)
  )
    err('Plan contains non-JSON metadata.');
  if (new TextEncoder().encode(canonical(p)).length > 1_000_000) err('Plan exceeds its canonical byte limit.');
  const ids = new Set(EffectArray.map(p.phases, x => x.id));
  if (ids.size !== p.phases.length) err('Duplicate phase IDs.');
  const acceptanceIds = new Set<string>();
  for (const ph of p.phases) {
    if (
      new Set(ph.dependsOn).size !== ph.dependsOn.length ||
      EffectArray.some(ph.dependsOn, x => !ids.has(x) || x === ph.id)
    )
      err('Invalid phase dependency.');
    if (EffectArray.some(ph.allowedPaths, x => !safePath(x))) err('Unsafe relative path.');
    if (
      new Set(ph.acceptanceCriteria).size !== ph.acceptanceCriteria.length ||
      ph.acceptanceRefs.length !== ph.acceptanceCriteria.length
    )
      err('Acceptance refs must cover each criterion exactly once.');
    const criteria = new Set<string>();
    for (const ref of ph.acceptanceRefs) {
      if (
        acceptanceIds.has(ref.id) ||
        criteria.has(ref.criterion) ||
        !ph.acceptanceCriteria.includes(ref.criterion) ||
        new Set(ref.requirements).size !== ref.requirements.length ||
        new Set(ref.specScenarios).size !== ref.specScenarios.length
      )
        err('Invalid acceptance references.');
      acceptanceIds.add(ref.id);
      criteria.add(ref.criterion);
    }
  }
  const visiting = new Set<string>(),
    done = new Set<string>();
  const visit = (x: string): void => {
    if (visiting.has(x)) err('Dependency cycle.');
    if (done.has(x)) return;
    visiting.add(x);
    EffectArray.forEach(nativeCycleEffectiveParents(p, x), visit);
    visiting.delete(x);
    done.add(x);
  };
  EffectArray.forEach(p.phases, x => visit(x.id));
}
export function decodeNativeCyclePlan(value: unknown): NativeCyclePlan {
  const p = decode(NativeCyclePlanSchema, value, 'Unsupported or malformed native cycle plan.');
  validatePlan(p);
  return p;
}
export function decodeNativeCycleState(value: unknown): NativeCycleState {
  const omitUndefined = (input: unknown): unknown =>
    EffectArray.isArray(input)
      ? EffectArray.map(input, omitUndefined)
      : input && typeof input === 'object'
        ? EffectRecord.fromEntries(
            EffectArray.map(
              EffectArray.filter(EffectRecord.toEntries(input), ([, item]) => item !== undefined),
              ([key, item]) => [key, omitUndefined(item)],
            ),
          )
        : input;
  const s = decode(NativeCycleStateSchema, omitUndefined(value), 'Malformed native cycle state.');
  if ((s.version === 2) !== (s.supplementalPublications !== undefined))
    err('Supplemental proof requires cycle version 2.');
  validatePlan(s.plan);
  if (canonical(EffectRecord.keys(s.phases).sort()) !== canonical(EffectArray.map(s.plan.phases, p => p.id).sort()))
    err('State phase keyset does not match plan.');
  for (const p of s.plan.phases) {
    const r = s.phases[p.id];
    if ((r.planPhaseHash ?? r.phaseHash) !== nativeCyclePhaseHash(s.plan, p.id))
      err('State phase hash is inconsistent.');
    if (r.planPhaseHash !== undefined && (r.planPhaseHash === r.phaseHash || !r.validation))
      err('Only retained proof keeps an earlier phase hash.');
    if (
      ['validated', 'published', 'merged'].includes(r.status) &&
      (!r.validation ||
        !r.head ||
        !r.tree ||
        r.validation.snapshotTree !== r.tree ||
        (r.validation.head && r.validation.head !== r.head))
    )
      err('State proof fields are inconsistent.');
    if (r.validation) {
      if (!['validated', 'published', 'merged'].includes(r.status)) err('Inactive phase carries current validation.');
      const criteria = EffectArray.map(r.validation.acceptance, item => item.criterion);
      if (
        new Set(criteria).size !== criteria.length ||
        criteria.length !== p.acceptanceCriteria.length ||
        EffectArray.some(p.acceptanceCriteria, item => !criteria.includes(item))
      )
        err('State acceptance proof is inconsistent.');
    }
    if (
      r.delivery &&
      (!r.validation ||
        r.delivery.phaseId !== p.id ||
        r.delivery.phaseHash !== r.phaseHash ||
        r.delivery.headSha !== r.head ||
        r.delivery.validatedTree !== r.tree)
    )
      err('Delivery receipt is inconsistent.');
    if (r.status === 'merged' && r.delivery?.delivery === 'pr' && r.delivery.pr?.state !== 'merged')
      err('Merged state lacks merge evidence.');
    if (r.delivery && r.delivery.delivery !== s.plan.delivery) err('Delivery mode does not match plan.');
    if (r.delivery?.delivery === 'local' && (r.delivery.pr || r.delivery.watch || r.delivery.commitEvidence))
      err('Local delivery carries unrelated publication fields.');
    if (
      r.delivery?.delivery === 'commit' &&
      (!Effect.pipe(r.delivery.commitEvidence, effectOptionalString =>
        effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
      ) ||
        r.delivery.pr ||
        r.delivery.watch)
    )
      err('Commit delivery lacks its exact commit evidence.');
    if (r.delivery?.delivery === 'pr') {
      const pr = r.delivery.pr;
      if (
        !Effect.pipe(r.delivery.commitEvidence, effectOptionalString =>
          effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
        )
      )
        err('PR delivery lacks commit evidence.');
      if (!pr || !/^https:\/\//u.test(pr.url) || !prHeadMatches(r.delivery) || !matchesPRBase(p.baseBranch, pr))
        err('PR receipt does not match plan metadata.');
      if (
        pr.state === 'open' &&
        (!r.delivery.watch ||
          r.delivery.watch.prUrl !== pr.url ||
          r.delivery.watch.headSha !== pr.headSha ||
          r.delivery.watch.state !== 'active' ||
          !nativeCycleAbsolutePath(r.delivery.watch.stateDir) ||
          !Effect.pipe(r.delivery.commitEvidence, effectOptionalString =>
            effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
          ))
      )
        err('Open PR receipt lacks matching watch evidence.');
      if (
        pr.state === 'merged' &&
        r.delivery.watch &&
        (r.delivery.watch.prUrl !== pr.url ||
          (r.delivery.watch.state === 'active' &&
            (!r.delivery.mergedSource || r.delivery.watch.headSha !== r.delivery.headSha)) ||
          !nativeCycleAbsolutePath(r.delivery.watch.stateDir) ||
          !Effect.pipe(r.delivery.watch.consumerId, EffectString.trim) ||
          !Effect.pipe(r.delivery.watch.evidence, EffectString.trim))
      )
        err('Merged PR watch evidence does not match the receipt.');
      if (pr.state === 'merged' && r.status !== 'merged') err('Merged receipt has an inconsistent phase status.');
      if (pr.state === 'open' && r.status !== 'published') err('Open PR has an inconsistent phase status.');
    }
    if (r.status === 'merged' && (!r.delivery || s.plan.delivery !== 'pr'))
      err('Merged state requires a merged PR receipt.');
    if (r.status === 'published' && !r.delivery) err('Published state requires a delivery receipt.');
    if (r.status === 'pending' && (r.validation || r.delivery)) err('Pending state carries current proof.');
  }
  return s;
}
export function nativeCyclePhaseHash(plan: NativeCyclePlan, phaseId: string): string {
  const p = EffectOption.getOrUndefined(EffectArray.findFirst(plan.phases, x => x.id === phaseId));
  if (!p) return err('Unknown phase.');
  const {
    id: key,
    title,
    dependsOn,
    allowedPaths,
    acceptanceCriteria,
    acceptanceRefs,
    safeToMergeReason,
    definitionHash,
  } = p;
  return sha256HexSync(
    `threadnote.native-cycle.phase.v1\n${canonical({objective: plan.objective, delivery: plan.delivery, featureId: plan.featureId, project: plan.project, spec: plan.spec, phase: {id: key, title, dependsOn, allowedPaths, acceptanceCriteria, acceptanceRefs, safeToMergeReason, definitionHash}})}`,
  );
}
type NativeCyclePlanPhase = NativeCyclePlan['phases'][number];
const phaseIntentDigest = (plan: NativeCyclePlan, phase: NativeCyclePlanPhase, intentDefinitionHash?: string) => {
  const {id: key, title, dependsOn, acceptanceCriteria, acceptanceRefs, safeToMergeReason} = phase;
  return sha256HexSync(
    `threadnote.native-cycle.phase-intent.v1\n${canonical({objective: plan.objective, delivery: plan.delivery, featureId: plan.featureId, project: plan.project, spec: plan.spec, phase: {id: key, title, dependsOn, acceptanceCriteria, acceptanceRefs, safeToMergeReason, intentDefinitionHash}})}`,
  );
};
/**
 * Business intent of a phase: everything but its owned paths and branch binding. A plan exported before the standard
 * profile keeps its phase hash as the snapshot intent, so earlier reviews under that same plan still cover a tree.
 */
export function nativeCyclePhaseIntentHash(plan: NativeCyclePlan, phaseId: string): string {
  const p = EffectOption.getOrUndefined(EffectArray.findFirst(plan.phases, x => x.id === phaseId));
  if (!p) return err('Unknown phase.');
  return p.intentDefinitionHash === undefined
    ? nativeCyclePhaseHash(plan, phaseId)
    : phaseIntentDigest(plan, p, p.intentDefinitionHash);
}
/**
 * Whether a phase keeps its business intent across a reconcile. A plan exported before the standard profile has no
 * path-free definition, so its changed definition is intent unless `pathOnly` names the phase.
 */
function samePhaseIntent(
  old: NativeCyclePlan,
  plan: NativeCyclePlan,
  phaseId: string,
  pathOnly: readonly string[],
): boolean {
  const before = EffectOption.getOrUndefined(EffectArray.findFirst(old.phases, x => x.id === phaseId));
  const after = EffectOption.getOrUndefined(EffectArray.findFirst(plan.phases, x => x.id === phaseId));
  if (!before || !after) return false;
  if (before.intentDefinitionHash !== undefined && after.intentDefinitionHash !== undefined)
    return nativeCyclePhaseIntentHash(old, phaseId) === nativeCyclePhaseIntentHash(plan, phaseId);
  return (
    phaseIntentDigest(old, before) === phaseIntentDigest(plan, after) &&
    (before.definitionHash === after.definitionHash || pathOnly.includes(phaseId))
  );
}
export function initializeNativeCycle(value: NativeCyclePlan): NativeCycleState {
  const plan = decodeNativeCyclePlan(value);
  return {
    format: 'threadnote-native-cycle',
    version: 1,
    plan,
    // oxlint-disable-next-line effecttsgo/prefer-effect-record -- This value is not a total homogeneous readonly record accepted by Effect Record.
    phases: Object.fromEntries(
      EffectArray.map(plan.phases, p => [p.id, {status: 'pending', phaseHash: nativeCyclePhaseHash(plan, p.id)}]),
    ),
  };
}
export type NativeCycleAction = {
  readonly action: 'deliver' | 'implement' | 'complete' | 'blocked';
  readonly phaseId?: string;
  readonly reason?: string;
};
/** Exact branch bindings add stack parents without changing authored material intent. */
export function nativeCycleEffectiveParents(plan: NativeCyclePlan, idValue: string): readonly string[] {
  const selected = EffectOption.getOrUndefined(EffectArray.findFirst(plan.phases, p => p.id === idValue));
  if (!selected) err('Unknown phase.');
  return EffectArray.map(
    EffectArrayPipe(plan.phases, __effectArrayValues =>
      EffectArray.filter(
        __effectArrayValues,
        (p, __effectArrayIndex) =>
          __effectArrayIndex in __effectArrayValues &&
          (selected.dependsOn.includes(p.id) ||
            (p.id !== selected.id && selected.branch !== selected.baseBranch && p.branch === selected.baseBranch)),
      ),
    ),
    p => p.id,
  );
}
export function nativeCycleParentsReady(s: NativeCycleState, idValue: string): boolean {
  // The plan is an admitted bounded DAG. Memoization is confined to this traversal.
  const accepted = new Map<string, boolean>();
  const ready = (id: string): boolean => {
    const cached = accepted.get(id);
    if (cached !== undefined) return cached;
    const phase = s.phases[id];
    const result =
      ['validated', 'published', 'merged'].includes(phase.status) &&
      (s.plan.delivery === 'local' || phase.delivery !== undefined) &&
      EffectArray.every(nativeCycleEffectiveParents(s.plan, id), ready);
    accepted.set(id, result);
    return result;
  };
  return EffectArray.every(nativeCycleEffectiveParents(s.plan, idValue), ready);
}
export function nextNativeCycle(value: NativeCycleState): NativeCycleAction {
  const s = decodeNativeCycleState(value),
    ps = s.plan.phases;
  for (const p of ps)
    if (
      s.phases[p.id].status === 'validated' &&
      s.plan.delivery !== 'local' &&
      !s.phases[p.id].delivery &&
      nativeCycleParentsReady(s, p.id)
    )
      return {action: 'deliver', phaseId: p.id};
  const eligible = EffectArray.filter(
    ps,
    p => ['pending', 'active'].includes(s.phases[p.id].status) && nativeCycleParentsReady(s, p.id),
  );
  // A reopened or resumed phase carries a reason or proof history; it keeps the card ahead of fresh pending work.
  const ready = EffectOption.getOrUndefined(
    EffectOption.orElse(
      EffectArray.findFirst(
        eligible,
        p => s.phases[p.id].reason !== undefined || (s.phases[p.id].history?.length ?? 0) > 0,
      ),
      () => EffectArray.head(eligible),
    ),
  );
  if (ready) return {action: 'implement', phaseId: ready.id};
  const stuck = EffectOption.getOrUndefined(
    EffectArray.findFirst(
      ps,
      __effectArrayValue => !!(p => ['stale', 'blocked'].includes(s.phases[p.id].status))(__effectArrayValue),
    ),
  );
  if (stuck)
    return {action: 'blocked', phaseId: stuck.id, reason: s.phases[stuck.id].reason ?? 'A phase is stale or blocked.'};
  if (EffectArray.every(ps, p => ['validated', 'published', 'merged'].includes(s.phases[p.id].status)))
    return {action: 'complete'};
  return {action: 'blocked', reason: 'No eligible phase is available.'};
}
export interface CycleSnapshot {
  readonly head: string;
  readonly tree: string;
  readonly files: readonly string[];
  /** The tree the covering review reviewed, when it differs from `tree` or no review covers it. */
  readonly reviewTree?: string;
  /** The audited waiver that lets the tree through, when one does. */
  readonly waiverId?: string;
}
export function checkNativeCycleScope(phase: NativeCyclePlan['phases'][number], files: readonly string[]): boolean {
  return EffectArray.every(
    files,
    f =>
      safePath(f) &&
      EffectArray.some(phase.allowedPaths, a => {
        if (!Effect.pipe(a, EffectString.includes('*')))
          return Effect.pipe(a, EffectString.endsWith('/')) ? Effect.pipe(f, EffectString.startsWith(a)) : f === a;
        const regex = new RegExp(
          `^${EffectArray.join(
            EffectArray.map(Effect.pipe(a, EffectString.split('*')), x =>
              Effect.pipe(x, EffectString.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')),
            ),
            '.*',
          )}$`,
          'u',
        );
        return regex.test(f);
      }),
  );
}
const quotedList = (items: ReadonlyArray<string>) => {
  const shown = EffectArray.join(
    EffectArray.map(EffectArray.take(items, 3), item =>
      JSON.stringify(item.length > 80 ? `${Effect.pipe(item, EffectString.slice(0, 79))}…` : item),
    ),
    ', ',
  );
  return items.length > 3 ? `${shown} and ${items.length - 3} more` : shown;
};
/** Name what differs so the caller can copy the exact stored criterion text. */
function acceptanceCoverageMessage(stored: ReadonlyArray<string>, covered: ReadonlyArray<string>): string {
  const missing = EffectArray.filter(stored, x => !covered.includes(x)),
    duplicate = EffectArray.dedupe(EffectArray.filter(covered, (x, i) => covered.indexOf(x) !== i)),
    extra = EffectArray.dedupe(EffectArray.filter(covered, x => !stored.includes(x)));
  return EffectArray.join(
    [
      'Acceptance criteria coverage is incomplete.',
      ...(missing.length > 0 ? [`Missing stored criteria: ${quotedList(missing)}.`] : []),
      ...(duplicate.length > 0 ? [`Duplicate entries: ${quotedList(duplicate)}.`] : []),
      ...(extra.length > 0 ? [`Entries that match no stored criterion: ${quotedList(extra)}.`] : []),
    ],
    ' ',
  );
}
/** Under a standard policy, out-of-plan paths are drift the reviewed snapshot covers, not a scope violation. */
export function validateNativeCyclePhase(
  value: NativeCycleState,
  idValue: string,
  snapshot: CycleSnapshot,
  evidence: unknown,
  policy: NativeWorkflowPolicy = 'strict',
): NativeCycleState {
  const s = decodeNativeCycleState(value),
    r = s.phases[idValue],
    p = EffectOption.getOrUndefined(EffectArray.findFirst(s.plan.phases, x => x.id === idValue));
  if (!r || !p) err('Unknown phase.');
  if (r.status === 'merged') err('Merged history cannot be rewritten.');
  if (!nativeCycleParentsReady(s, idValue)) err('Reconcile unvalidated dependencies before accepting this phase.');
  const pending = nextNativeCycle(s);
  if (pending.action === 'deliver' && pending.phaseId !== idValue)
    err(nativeCycleDeliveryPendingMessage(pending.phaseId, `validating phase ${idValue}`));
  const v = decode(validationSchema, evidence, 'Invalid validation evidence.');
  if (
    !isGitObject(snapshot.head) ||
    !isGitObject(snapshot.tree) ||
    v.snapshotTree !== snapshot.tree ||
    (v.head && v.head !== snapshot.head) ||
    (v.reviewTree && v.reviewTree !== ('reviewTree' in snapshot ? snapshot.reviewTree : snapshot.tree)) ||
    v.waiverId !== snapshot.waiverId ||
    (r.planPhaseHash ?? r.phaseHash) !== nativeCyclePhaseHash(s.plan, idValue)
  )
    err('Validation does not match snapshot.');
  if (!checkNativeCycleScope(p, snapshot.files) && nativeGateRefuses(policy, 'scope.out-of-plan'))
    err('Changed paths exceed allowed scope.');
  const covered = EffectArray.map(v.acceptance, x => x.criterion);
  if (
    new Set(covered).size !== covered.length ||
    covered.length !== p.acceptanceCriteria.length ||
    EffectArray.some(p.acceptanceCriteria, x => !covered.includes(x))
  )
    err(acceptanceCoverageMessage(p.acceptanceCriteria, covered));
  if (r.head === snapshot.head && r.tree === snapshot.tree && canonical(r.validation ?? null) === canonical(v))
    return s;
  return {
    ...s,
    phases: {
      ...s.phases,
      [idValue]: {
        ...r,
        status: 'validated',
        history: withHistory(r),
        validation: v,
        head: snapshot.head,
        tree: snapshot.tree,
        delivery: undefined,
        reason: undefined,
      },
    },
  };
}
export function recordNativeCycleDelivery(value: NativeCycleState, idValue: string, input: unknown): NativeCycleState {
  const s = decodeNativeCycleState(value),
    r = s.phases[idValue];
  if (
    !r ||
    !['validated', 'published', 'merged'].includes(r.status) ||
    !r.validation ||
    (r.planPhaseHash ?? r.phaseHash) !== nativeCyclePhaseHash(s.plan, idValue)
  )
    err('Phase has no current validation.');
  const d = decode(deliverySchema, input, 'Invalid delivery receipt.');
  if (r.status === 'merged') {
    if (canonical(r.delivery) === canonical(d)) return s;
    const {mergedSource, ...legacyReceipt} = d;
    if (mergedSource && r.delivery && !r.delivery.mergedSource && canonical(r.delivery) === canonical(legacyReceipt))
      return decodeNativeCycleState({...s, phases: {...s.phases, [idValue]: {...r, delivery: d}}});
    err('Merged delivery history cannot be rewritten.');
  }
  if (!nativeCycleParentsReady(s, idValue)) err('Reconcile and deliver effective parents before phase delivery.');
  const pending = nextNativeCycle(s);
  if (pending.action === 'deliver' && pending.phaseId !== idValue)
    err(nativeCycleDeliveryPendingMessage(pending.phaseId, `delivering phase ${idValue}`));
  if (
    d.phaseId !== idValue ||
    d.phaseHash !== r.phaseHash ||
    d.delivery !== s.plan.delivery ||
    d.headSha !== r.head ||
    d.validatedTree !== r.tree
  )
    err('Delivery receipt does not match validation.');
  let status: 'published' | 'merged' = 'published';
  if (d.delivery === 'local') {
    if (d.pr || d.watch || d.commitEvidence) err('Unexpected local delivery evidence.');
  } else if (d.delivery === 'commit') {
    if (
      !Effect.pipe(d.commitEvidence, effectOptionalString =>
        effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
      ) ||
      d.pr ||
      d.watch
    )
      err('Commit evidence is required.');
  } else {
    const pr = d.pr,
      p = EffectOption.getOrUndefined(EffectArray.findFirst(s.plan.phases, x => x.id === idValue))!;
    if (
      !Effect.pipe(d.commitEvidence, effectOptionalString =>
        effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
      )
    )
      err('PR delivery requires verified commit evidence.');
    if (!pr || !/^https:\/\//u.test(pr.url) || !prHeadMatches(d) || !matchesPRBase(p.baseBranch, pr))
      err('PR receipt does not match delivery metadata.');
    if (pr.state === 'open') {
      const w = d.watch;
      if (
        !w ||
        w.prUrl !== pr.url ||
        w.headSha !== d.headSha ||
        w.state !== 'active' ||
        !nativeCycleAbsolutePath(w.stateDir) ||
        !Effect.pipe(w.consumerId, EffectString.trim) ||
        !Effect.pipe(w.evidence, EffectString.trim)
      )
        err('Open PR requires a matching watch.');
    } else {
      // Only a phase whose open PR had an active watch at its head saw the commits that later moved that head.
      const prior = r.delivery;
      if (d.mergedSource && prior && (prior.pr?.state !== 'open' || canonical(prior.watch) !== canonical(d.watch)))
        err('Provider-verified merge must preserve the published PR watch receipt.');
      // A first receipt of an already merged PR has no watch, and its provider head is the delivered head.
      if (d.mergedSource && !prior && (r.status !== 'validated' || d.watch || d.mergedSource.headSha !== pr.headSha))
        err('A first merged PR receipt must bind the exact validated head without a watch.');
      if (d.watch && (d.watch.prUrl !== pr.url || (d.watch.state !== 'terminal' && !d.mergedSource)))
        err('Merged PR watch evidence does not match the receipt.');
      if (
        d.watch &&
        d.watch.headSha !== d.headSha &&
        (r.status !== 'published' ||
          prior?.pr?.state !== 'open' ||
          prior.watch?.state !== 'active' ||
          prior.watch.headSha !== d.headSha)
      )
        err('Only a phase published while its PR was open can merge above its delivered head.');
      status = 'merged';
    }
  }
  return decodeNativeCycleState({...s, phases: {...s.phases, [idValue]: {...r, status, delivery: d}}});
}
function descendants(plans: readonly NativeCyclePlan[], seeds: readonly string[]) {
  const found = new Set(seeds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const plan of plans)
      for (const p of plan.phases)
        if (!found.has(p.id) && EffectArray.some(nativeCycleEffectiveParents(plan, p.id), id => found.has(id))) {
          found.add(p.id);
          changed = true;
        }
  }
  return found;
}
function withHistory(r: NativeCycleState['phases'][string]) {
  if (r.validation && r.head && r.tree) {
    const history = [
      ...(r.history ?? []),
      {
        phaseHash: r.phaseHash,
        head: r.head,
        tree: r.tree,
        validation: r.validation,
        ...(r.delivery ? {delivery: r.delivery} : {}),
      },
    ];
    if (history.length > 64) err('Historical proof capacity is exhausted.');
    return history;
  }
  return r.history;
}
export function invalidateNativeCycle(value: NativeCycleState, idValue: string, reason: string): NativeCycleState {
  const s = decodeNativeCycleState(value);
  if (!Effect.pipe(reason, EffectString.trim)) err('Record the concrete invalidation reason.');
  if (!s.phases[idValue]) err('Unknown phase.');
  const affected = descendants([s.plan], [idValue]);
  for (const k of affected) if (s.phases[k].status === 'merged') err('Merged history cannot be rewritten.');
  const phases = {...s.phases};
  for (const k of affected) {
    const {planPhaseHash, ...old} = phases[k];
    phases[k] = {
      ...old,
      status: 'stale',
      phaseHash: planPhaseHash ?? old.phaseHash,
      history: withHistory(old),
      validation: undefined,
      delivery: undefined,
      reason,
    };
  }
  return {...s, phases};
}
/**
 * `pathOnly` names the phases of a plan exported before the standard profile whose current definition, recomputed
 * with their recorded paths, reproduces their recorded definition hash. Only the authoring owner can check that.
 */
export function reconcileNativeCyclePlan(
  value: NativeCycleState,
  newValue: NativeCyclePlan,
  reason: string,
  userAuthority?: string,
  policy: 'standard' | 'strict' = 'strict',
  pathOnly: readonly string[] = [],
): {readonly state: NativeCycleState; readonly affected: readonly string[]} {
  const s = decodeNativeCycleState(value),
    plan = decodeNativeCyclePlan(newValue),
    old = s.plan;
  if (plan.featureId !== old.featureId || plan.project !== old.project || plan.delivery !== old.delivery)
    err('Plan reconciliation changes identity.');
  let specAmendments = s.specAmendments;
  if (canonical(plan.spec ?? null) !== canonical(old.spec ?? null)) {
    // The executor verifies the new ready authoring export before admission.
    // Approval cannot replace the original specification identity or binding.
    if (!Schema.is(specPinSchema)(old.spec) || !Schema.is(specPinSchema)(plan.spec))
      err('Specification amendments require the original linked specification.');
    const before = Schema.decodeSync(specPinSchema)(old.spec);
    const after = Schema.decodeSync(specPinSchema)(plan.spec);
    if (
      before.root.uri !== after.root.uri ||
      before.root.memoryId !== after.root.memoryId ||
      canonical(before.binding) !== canonical(after.binding)
    )
      err('Specification amendments cannot change identity or binding.');
    const amendment = decode(
      specAmendmentSchema,
      {before, after, reason, userAuthority},
      'Record bounded reconciliation reason and explicit user authority for the specification amendment.',
    );
    if ((specAmendments?.length ?? 0) >= 64) err('Specification amendment history capacity is exhausted.');
    specAmendments = [...(specAmendments ?? []), amendment];
  }
  for (const p of old.phases)
    if (!EffectArray.some(plan.phases, x => x.id === p.id) && s.phases[p.id].status !== 'pending')
      err('Cannot remove evidence-bearing phases.');
  const seeds = EffectArray.map(
    EffectArray.filter(old.phases, p => !EffectArray.some(plan.phases, x => x.id === p.id)),
    p => p.id,
  );
  for (const p of plan.phases) {
    const before = EffectOption.getOrUndefined(EffectArray.findFirst(old.phases, x => x.id === p.id));
    // Under standard, paths and an undelivered base binding are derived bookkeeping, not material intent.
    const material =
      policy === 'standard'
        ? !before ||
          !samePhaseIntent(old, plan, p.id, pathOnly) ||
          (before.baseBranch !== p.baseBranch && s.phases[p.id]?.delivery !== undefined)
        : !before ||
          before.baseBranch !== p.baseBranch ||
          nativeCyclePhaseHash(old, p.id) !== nativeCyclePhaseHash(plan, p.id);
    if (material) seeds.push(p.id);
  }
  const affected = descendants([old, plan], seeds);
  for (const k of affected) if (s.phases[k]?.status === 'merged') err('Merged history cannot be rewritten.');
  const phases: Record<string, NativeCycleState['phases'][string]> = {};
  for (const p of plan.phases) {
    const prior = s.phases[p.id],
      phaseHash = nativeCyclePhaseHash(plan, p.id);
    if (!prior || affected.has(p.id))
      phases[p.id] = {status: 'stale', phaseHash, reason, ...(prior ? {history: withHistory(prior)} : {})};
    else {
      const before = EffectOption.getOrUndefined(EffectArray.findFirst(old.phases, x => x.id === p.id))!,
        metadataChanged = before.branch !== p.branch || before.baseBranch !== p.baseBranch,
        {planPhaseHash: _retired, ...kept} = prior,
        // Proof keeps the contract it was produced under, so its snapshots, refs and receipts stay bound unchanged.
        proofHash = prior.validation ? prior.phaseHash : phaseHash;
      if (metadataChanged && prior.status === 'merged') err('Merged delivery metadata cannot change.');
      phases[p.id] = {
        ...kept,
        phaseHash: proofHash,
        ...(proofHash === phaseHash ? {} : {planPhaseHash: phaseHash}),
        ...(metadataChanged && prior.delivery
          ? {
              history: withHistory(prior),
              delivery: undefined,
              status: prior.status === 'merged' ? ('merged' as const) : ('validated' as const),
            }
          : {}),
      };
    }
  }
  return {state: {...s, plan, phases, ...(specAmendments ? {specAmendments} : {})}, affected: [...affected]};
}
