import {Array as EffectArray} from 'effect';
import {Predicate, Schema, SchemaIssue, Struct} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {WorkflowAutomationError} from './contracts.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import {Option as EffectOption} from 'effect';

const invalid = (message: string, detail?: {readonly path: string; readonly limit?: number}) =>
  WorkflowAutomationError.make({code: 'invalid-document', message, ...(detail === undefined ? {} : {detail})});
/** The single phase ID of every compact-origin plan; compact bindings use this key. */
export const NATIVE_COMPACT_PHASE_ID = 'compact';

const AUTHORING_CONTROL_CHARACTER = /[^\u0020-\u007e\u00a0-\u{10ffff}]/u;
const AUTHORING_TEXT_CONTROL_CHARACTER = /(?!\n)[^\u0020-\u007e\u00a0-\u{10ffff}]/u;
const boundedText = (maximum: number, nonblank = false, singleLine = false) =>
  Schema.String.check(
    Schema.makeFilter(
      value => {
        if (new TextEncoder().encode(value).byteLength > maximum) return `Text exceeds ${maximum} UTF-8 bytes.`;
        if (nonblank && Effect.pipe(value, EffectString.trim).length === 0) return 'Text must not be blank.';
        if (AUTHORING_TEXT_CONTROL_CHARACTER.test(value)) return 'Text contains a control character.';
        if (singleLine && /[\r\n]/u.test(value)) return 'Text must be a single line.';
        return undefined;
      },
      // Advertise only the nonblank rule; the byte and control-character limits stay runtime checks.
      nonblank ? {toJsonSchema: () => [{pattern: '\\S'}, true]} : undefined,
    ),
  );
const portableId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
  Schema.makeFilter(value =>
    Effect.pipe(value, EffectString.includes('..')) ||
    value === 'constructor' ||
    value === 'prototype' ||
    value === '__proto__'
      ? 'Reserved identifiers are not allowed.'
      : undefined,
  ),
);
const featureId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/u),
  Schema.makeFilter(value =>
    Effect.pipe(value, EffectString.includes('..'))
      ? 'Feature identifiers cannot contain traversal markers.'
      : undefined,
  ),
);
const relativePathDescription =
  'Canonical relative path: non-empty slash-separated segments; no leading or trailing slash, empty, . or .. segments, backslashes, colons, or control characters.';
const canonicalRelativePathCheck = Schema.makeFilter(
  (value: string) => {
    if (
      new TextEncoder().encode(value).byteLength > 4096 ||
      Effect.pipe(value, EffectString.startsWith('/')) ||
      Effect.pipe(value, EffectString.includes('\\')) ||
      Effect.pipe(value, EffectString.includes(':')) ||
      AUTHORING_CONTROL_CHARACTER.test(value) ||
      EffectArray.some(
        Effect.pipe(value, EffectString.split('/')),
        segment => segment.length === 0 || segment === '.' || segment === '..',
      )
    )
      return 'Paths must be canonical relative paths without traversal or platform-specific roots.';
    return undefined;
  },
  {
    expected: 'a canonical relative path',
    toJsonSchema: () => [{description: relativePathDescription, minLength: 1, maxLength: 4096}, true],
  },
);
const relativePath = Schema.String.check(canonicalRelativePathCheck);
const revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const memoryId = Schema.String.check(Schema.isPattern(/^tn_[A-Za-z0-9_-]{1,128}$/u));
const memoryUri = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.isPattern(/^threadnote:\/\/[^\s]+$/u),
);
const prose = boundedText(8192, true);
const shortText = boundedText(4096, true);
const proseList = (min: number, max: number) => Schema.Array(prose).check(Schema.isBetweenLength(min, max));
const idList = (min: number, max: number) => Schema.Array(portableId).check(Schema.isBetweenLength(min, max));
const revisionFile = Schema.Struct({path: relativePath, sha256: revision});
const source = Schema.Struct({
  head: Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),
  files: Schema.Array(revisionFile).check(Schema.isMaxLength(128)),
});
const evidenceReference = Schema.Struct({uri: memoryUri, memoryId, revision});
const context = Schema.Struct({
  codeRefs: Schema.Array(relativePath).check(Schema.isMaxLength(8)),
  evidenceRefs: Schema.Array(evidenceReference).check(Schema.isMaxLength(16)),
  note: boundedText(4096),
  // Caller-asserted provenance, never an approval or execution capability.
  // Adoption verifies the canonical portable reference before binding this field.
  sharedPlanRef: Schema.optionalKey(
    boundedText(512, true, true).check(Schema.isPattern(/^portableplan-v[12]\.[A-Za-z0-9_-]+$/u)),
  ),
});
const requirement = Schema.Struct({id: portableId, behavior: prose});
const scenario = Schema.Struct({
  id: portableId,
  requirementIds: idList(1, 128),
  given: prose,
  when: prose,
  then: prose,
});
const assumption = Schema.Struct({
  statement: prose,
  basis: prose,
  authority: Schema.Literals(['user', 'evidence', 'agent']),
});
const question = Schema.Struct({
  id: portableId,
  question: prose,
  impact: prose,
  disposition: Schema.Literals(['open', 'deferred-to-plan']),
});
const artifactSection = Schema.Struct({heading: boundedText(256, true, true), body: prose});
const specArtifact = Schema.Struct({
  id: portableId,
  kind: Schema.Literals(['domain', 'workflow', 'contract', 'capability']),
  title: boundedText(256, true, true),
  summary: prose,
  diagram: Schema.optionalKey(prose),
  sections: Schema.Array(artifactSection).check(Schema.isMaxLength(16)),
});
const review = Schema.Struct({required: Schema.Boolean, reason: prose});
const common = {
  format: Schema.Literal('threadnote-native-authoring'),
  schemaVersion: Schema.Literal(1),
  id: featureId,
  project: portableId,
  title: boundedText(256, true, true),
  objective: shortText,
  requirements: Schema.Array(requirement).check(Schema.isBetweenLength(1, 128)),
  context,
  source: Schema.NullOr(source),
  sourceFreeReason: Schema.optionalKey(shortText),
} as const;

const nativeSpecSchema = Schema.Struct({
  ...common,
  kind: Schema.Literal('spec'),
  actors: proseList(1, 32),
  inScope: proseList(1, 64),
  outOfScope: Schema.Array(prose).check(Schema.isMaxLength(64)),
  constraints: Schema.Array(prose).check(Schema.isMaxLength(64)),
  observations: Schema.Array(prose).check(Schema.isMaxLength(128)),
  scenarios: Schema.Array(scenario).check(Schema.isBetweenLength(1, 256)),
  assumptions: Schema.Array(assumption).check(Schema.isMaxLength(64)),
  questions: Schema.Array(question).check(Schema.isMaxLength(64)),
  artifacts: Schema.Array(specArtifact).check(Schema.isMaxLength(32)),
  review,
});

const architecture = Schema.Struct({
  summary: prose,
  components: Schema.Array(prose).check(Schema.isMaxLength(128)),
  contracts: Schema.Array(prose).check(Schema.isMaxLength(128)),
  diagram: boundedText(8192),
});
const compactOrigin = Schema.Struct({
  version: Schema.Literal(1),
  eligibilityRationale: prose,
  expanded: Schema.Boolean,
});
const acceptance = Schema.Struct({
  id: portableId,
  criterion: prose,
  verification: prose,
  requirementIds: idList(1, 128),
  scenarioIds: Schema.optionalKey(idList(0, 256)),
});
const maximumCombinedPhasePathEntries = 256;
const phasePathListLimit = Schema.isMaxLength(maximumCombinedPhasePathEntries);
const combinedPhasePathsLimit = Schema.makeFilter(
  (phase: {readonly affectedPaths: readonly string[]; readonly newPaths: readonly string[]}) =>
    phase.affectedPaths.length + phase.newPaths.length <= maximumCombinedPhasePathEntries,
  {
    expected: 'at most 256 affected and new path entries combined',
    toJsonSchema: () => [
      {description: 'Runtime validation requires affectedPaths and newPaths to contain at most 256 entries combined.'},
      true,
    ],
  },
);
const phase = Schema.Struct({
  id: portableId,
  title: boundedText(256, true, true),
  outcome: prose,
  dependsOn: idList(0, 128),
  affectedPaths: Schema.Array(relativePath).check(phasePathListLimit),
  newPaths: Schema.Array(relativePath).check(phasePathListLimit),
  contracts: Schema.Array(prose).check(Schema.isMaxLength(128)),
  acceptance: Schema.Array(acceptance).check(Schema.isBetweenLength(1, 128)),
  safeBoundary: prose,
}).check(combinedPhasePathsLimit);
const alternative = Schema.Struct({id: portableId, design: prose, tradeoffs: prose});
const maximumDecisionAlternatives = 2;
const decisionAlternativesLimit = Schema.isMaxLength(maximumDecisionAlternatives);
const decision = Schema.Struct({
  id: portableId,
  question: prose,
  selection: Schema.Literals(['retain', 'adapt', 'no-better-alternative']),
  selected: prose,
  alternatives: Schema.Array(alternative).check(decisionAlternativesLimit),
  rationale: prose,
  affectedPhases: idList(0, 128),
  authority: Schema.Literal('orchestrator'),
});
const specBinding = Schema.Struct({
  bindingId: revision,
  runId: portableId,
  generation: shortText,
  profile: Schema.Literals(['desktop', 'codex-cloud-personal', 'cursor-cloud-personal']),
  team: Schema.optionalKey(portableId),
});
const linkedSpec = Schema.Struct({
  root: Schema.Struct({uri: memoryUri, memoryId, revision}),
  binding: specBinding,
  documentHash: revision,
  intentHash: revision,
  requirements: Schema.Array(requirement).check(Schema.isBetweenLength(1, 128)),
  scenarios: Schema.Array(scenario).check(Schema.isBetweenLength(1, 256)),
});
const nativePlanSchema = Schema.Struct({
  ...common,
  kind: Schema.Literal('plan'),
  current: architecture,
  target: architecture,
  phases: Schema.Array(phase).check(Schema.isBetweenLength(1, 128)),
  decisions: Schema.Array(decision).check(Schema.isMaxLength(64)),
  openQuestions: Schema.Array(prose).check(Schema.isMaxLength(64)),
  review,
  spec: Schema.optionalKey(linkedSpec),
  compactOrigin: Schema.optionalKey(compactOrigin),
});

const NativeCompactIntentInputSchema = Schema.Struct({
  title: boundedText(256, true, true),
  currentBehavior: prose,
  desiredChange: prose,
  affectedPaths: Schema.Array(relativePath).check(Schema.isMaxLength(16)).annotate({
    description:
      'Existing repository files the change edits. May be empty when newPaths lists every file the change creates.',
  }),
  newPaths: Schema.optionalKey(
    Schema.Array(relativePath).check(Schema.isMaxLength(16)).annotate({
      description:
        'New files. workflow_task_start moves HEAD-tracked ones to affectedPaths. Never list new ones there.',
    }),
  ),
  acceptanceCriterion: prose,
  verification: prose,
  eligibilityRationale: prose,
  eligibility: Schema.Union([
    Schema.Struct({status: Schema.Literal('eligible')}),
    Schema.Struct({
      status: Schema.Literal('needs-planning'),
      missingDecision: prose,
      evidenceRefs: Schema.Array(memoryUri).check(Schema.isMaxLength(8)),
    }),
  ]),
  review: Schema.Struct({required: Schema.Boolean, reason: prose}).annotate({
    description: 'Plan review of this intent; source review is separate.',
  }),
});

export const NativeAuthoringSpecDocumentSchema = nativeSpecSchema;
export const NativeAuthoringPlanDocumentSchema = nativePlanSchema;
export const NativeAuthoringDocumentSchema = Schema.Union([nativeSpecSchema, nativePlanSchema]);
export type NativeAuthoringDocument = typeof NativeAuthoringDocumentSchema.Type;
export const NativeCompactIntentSchema = NativeCompactIntentInputSchema;
export type NativeCompactIntent = typeof NativeCompactIntentSchema.Type;
export const NativeCompactSourceSnapshotSchema = source;

const businessArchitecture = Schema.Struct({
  ...architecture.fields,
  diagram: Schema.optionalKey(architecture.fields.diagram),
});
/** Document fields that the runtime owns; callers omit them from business JSON. */
export const NativeAuthoringMetadataKeys = [
  'format',
  'schemaVersion',
  'id',
  'project',
  'source',
  'sourceFreeReason',
] as const;
const planBusinessFields = Struct.omit(nativePlanSchema.fields, [
  ...NativeAuthoringMetadataKeys,
  'kind',
  'spec',
  'compactOrigin',
]);
/**
 * Plan business JSON: the plan fields a caller supplies. The runtime adds format, identity, source and origin
 * metadata. Decode it with `onExcessProperty: 'error'`. Evidence references may be plain threadnote:// URIs; the
 * runtime pins each one to its memory identity and revision before it saves the plan.
 */
export const NativePlanBusinessContentSchema = Schema.Struct({
  ...planBusinessFields,
  requirements: Schema.optionalKey(planBusinessFields.requirements),
  context: Schema.Struct({
    ...context.fields,
    evidenceRefs: Schema.Array(Schema.Union([memoryUri, evidenceReference])).check(Schema.isMaxLength(16)),
  }),
  current: businessArchitecture,
  target: businessArchitecture,
});

export const NativePlanIntentPolicyVersion = 2 as const;
/** Version 3 leaves ownership out of plan intent: phase paths and the compact expansion marker need no confirmation. */
export const NativeDerivedOwnershipPlanIntentPolicyVersion = 3 as const;
export type NativePlanIntentPolicyVersion =
  1 | typeof NativePlanIntentPolicyVersion | typeof NativeDerivedOwnershipPlanIntentPolicyVersion;

/** Standard-profile runs derive ownership, so their plans confirm intent without phase paths. */
export const nativePlanIntentPolicyFor = (state: {
  readonly policy?: {readonly mode: 'standard' | 'strict'};
}): typeof NativePlanIntentPolicyVersion | typeof NativeDerivedOwnershipPlanIntentPolicyVersion =>
  state.policy?.mode === 'standard' ? NativeDerivedOwnershipPlanIntentPolicyVersion : NativePlanIntentPolicyVersion;

const alternativesDiagnostic = (issue: SchemaIssue.Issue, path: readonly PropertyKey[] = []): string | undefined => {
  if (
    path.length > 3 ||
    (path.length > 0 && path[0] !== 'decisions') ||
    (path.length > 1 && (typeof path[1] !== 'number' || !Number.isSafeInteger(path[1]) || path[1] < 0)) ||
    (path.length > 2 && path[2] !== 'alternatives')
  )
    return undefined;
  switch (issue._tag) {
    case 'Pointer':
      return alternativesDiagnostic(issue.issue, [...path, ...issue.path]);
    case 'AnyOf':
    case 'Composite':
      for (const child of issue.issues) {
        const diagnostic = alternativesDiagnostic(child, path);
        if (diagnostic !== undefined) return diagnostic;
      }
      return undefined;
    case 'Filter':
      if (
        path.length === 3 &&
        typeof path[1] === 'number' &&
        issue.filter === decisionAlternativesLimit &&
        EffectArray.isArray(issue.input)
      )
        return `decisions[${path[1]}].alternatives has ${issue.input.length} items; maximum ${maximumDecisionAlternatives}.`;
      return undefined;
    default:
      return undefined;
  }
};

const combinedPhasePathsDiagnostic = (
  issue: SchemaIssue.Issue,
  path: readonly PropertyKey[] = [],
): string | undefined => {
  if (
    path.length > 3 ||
    (path.length > 0 && path[0] !== 'phases') ||
    (path.length > 1 && (typeof path[1] !== 'number' || !Number.isSafeInteger(path[1]) || path[1] < 0)) ||
    (path.length > 2 && path[2] !== 'affectedPaths' && path[2] !== 'newPaths')
  )
    return undefined;
  switch (issue._tag) {
    case 'Pointer':
      return combinedPhasePathsDiagnostic(issue.issue, [...path, ...issue.path]);
    case 'AnyOf':
    case 'Composite':
      for (const child of issue.issues) {
        const diagnostic = combinedPhasePathsDiagnostic(child, path);
        if (diagnostic !== undefined) return diagnostic;
      }
      return undefined;
    case 'Filter':
      if (
        (path.length === 2 && issue.filter === combinedPhasePathsLimit) ||
        (path.length === 3 && issue.filter === phasePathListLimit)
      )
        return 'A phase may contain at most 256 affectedPaths and newPaths entries combined.';
      return undefined;
    default:
      return undefined;
  }
};

const issueLocation = (path: readonly PropertyKey[]) =>
  EffectArray.reduce(path, '', (result, part) =>
    typeof part === 'number' ? `${result}[${part}]` : result ? `${result}.${String(part)}` : String(part),
  );

const pathDiagnostic = (issue: SchemaIssue.Issue, path: readonly PropertyKey[] = []): string | undefined => {
  const validIndex = (value: PropertyKey | undefined) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const recognized =
    (path.length === 3 && path[0] === 'context' && path[1] === 'codeRefs' && validIndex(path[2])) ||
    (path.length === 4 && path[0] === 'source' && path[1] === 'files' && validIndex(path[2]) && path[3] === 'path') ||
    (path.length === 4 &&
      path[0] === 'phases' &&
      validIndex(path[1]) &&
      (path[2] === 'affectedPaths' || path[2] === 'newPaths') &&
      validIndex(path[3]));
  if (
    path.length > 4 ||
    (path.length > 0 && !recognized && !(['context', 'source', 'phases'].includes(String(path[0])) && path.length < 4))
  )
    return undefined;
  switch (issue._tag) {
    case 'Pointer':
      return pathDiagnostic(issue.issue, [...path, ...issue.path]);
    case 'AnyOf':
    case 'Composite':
      for (const child of issue.issues) {
        const diagnostic = pathDiagnostic(child, path);
        if (diagnostic !== undefined) return diagnostic;
      }
      return undefined;
    case 'Filter': {
      if (issue.filter !== canonicalRelativePathCheck || typeof issue.issue.input !== 'string') return undefined;
      let rule: string | undefined;
      const value = issue.issue.input;
      if (value.length === 0) rule = 'the non-empty path requirement';
      else if (Effect.pipe(value, EffectString.endsWith('/'))) rule = 'a trailing separator';
      else if (Effect.pipe(value, EffectString.startsWith('/'))) rule = 'a leading separator';
      else if (Effect.pipe(value, EffectString.includes('\\'))) rule = 'a backslash';
      else if (Effect.pipe(value, EffectString.includes(':'))) rule = 'a colon';
      else if (AUTHORING_CONTROL_CHARACTER.test(value)) rule = 'a control character';
      else if (EffectArray.some(Effect.pipe(value, EffectString.split('/')), segment => segment.length === 0))
        rule = 'an empty path segment';
      else if (EffectArray.some(Effect.pipe(value, EffectString.split('/')), segment => segment === '.'))
        rule = 'a dot path segment';
      else if (EffectArray.some(Effect.pipe(value, EffectString.split('/')), segment => segment === '..'))
        rule = 'a parent path segment';
      else if (new TextEncoder().encode(value).byteLength > 4096) rule = 'the 4096-byte path limit';
      if (rule === undefined) return undefined;
      const message = `${issueLocation(path)} violates ${rule}.`;
      return new TextEncoder().encode(message).byteLength <= 256 ? message : undefined;
    }
    default:
      return undefined;
  }
};

const fieldDiagnostic = (path: readonly PropertyKey[], constraint: string): string | undefined => {
  if (path.length === 0) return undefined;
  const message = `${issueLocation(path)}: ${constraint}`;
  return new TextEncoder().encode(message).byteLength <= 256 ? message : undefined;
};

/** A top-level unexpected key is named only when it is a plain bounded identifier. */
const rootUnexpectedKey = (path: readonly PropertyKey[]): string | undefined => {
  const [key] = path;
  return path.length === 1 && typeof key === 'string' && /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/u.test(key)
    ? key
    : undefined;
};

/**
 * First failing schema field and its declared constraint; never the rejected input. A nested unexpected key is
 * reported at its parent object; a top-level one is named, because the root has no field path of its own.
 */
const schemaIssueDiagnostic = (issue: SchemaIssue.Issue, path: readonly PropertyKey[] = []): string | undefined => {
  switch (issue._tag) {
    case 'Pointer':
      return schemaIssueDiagnostic(issue.issue, [...path, ...issue.path]);
    case 'Encoding':
      return schemaIssueDiagnostic(issue.issue, path);
    case 'Composite':
      return schemaIssueDiagnostic(issue.issues[0], path);
    case 'AnyOf': {
      const [first] = issue.issues;
      return first
        ? schemaIssueDiagnostic(first, path)
        : fieldDiagnostic(path, SchemaIssue.defaultLeafHook(new SchemaIssue.InvalidType(issue.ast)));
    }
    case 'Filter':
      return fieldDiagnostic(
        path,
        SchemaIssue.defaultCheckHook(issue) ??
          `Expected ${String(issue.filter.annotations?.expected ?? 'a valid value')}`,
      );
    case 'InvalidType':
      return fieldDiagnostic(path, SchemaIssue.defaultLeafHook(new SchemaIssue.InvalidType(issue.ast)));
    case 'MissingKey':
      return fieldDiagnostic(path, SchemaIssue.defaultLeafHook(issue));
    case 'UnexpectedKey': {
      const key = rootUnexpectedKey(path);
      return key === undefined
        ? fieldDiagnostic(path.slice(0, -1), 'contains an unsupported field')
        : `Unexpected key \`${key}\`: remove this unsupported field.`;
    }
    default:
      return fieldDiagnostic(path, 'Invalid value');
  }
};

const schemaIssueLimit = (issue: SchemaIssue.Filter): number | undefined => {
  const payload = issue.filter.annotations?.representation?.payload;
  if (!Predicate.isObject(payload)) return undefined;
  return typeof payload.maxLength === 'number'
    ? payload.maxLength
    : typeof payload.maximum === 'number'
      ? payload.maximum
      : undefined;
};

/** The first failing schema location and, for a size rule, its limit; the same walk as the bounded message. */
const schemaIssueLocation = (
  issue: SchemaIssue.Issue,
  path: readonly PropertyKey[] = [],
): {readonly path: readonly PropertyKey[]; readonly limit?: number} => {
  switch (issue._tag) {
    case 'Pointer':
      return schemaIssueLocation(issue.issue, [...path, ...issue.path]);
    case 'Encoding':
      return schemaIssueLocation(issue.issue, path);
    case 'Composite':
      return schemaIssueLocation(issue.issues[0], path);
    case 'AnyOf':
      return issue.issues[0] ? schemaIssueLocation(issue.issues[0], path) : {path};
    case 'Filter': {
      const limit = schemaIssueLimit(issue);
      return limit === undefined ? {path} : {path, limit};
    }
    case 'UnexpectedKey':
      return rootUnexpectedKey(path) === undefined ? {path: path.slice(0, -1)} : {path};
    default:
      return {path};
  }
};

/** Structured refusal detail for a native authoring schema rejection: the field path and any size limit. */
export const nativeAuthoringSchemaDetail = (
  error: unknown,
): {readonly path: string; readonly limit?: number} | undefined => {
  if (!Predicate.isObject(error) || !SchemaIssue.isIssue(error.issue)) return undefined;
  try {
    const location = schemaIssueLocation(error.issue);
    if (location.path.length === 0) return undefined;
    const path = issueLocation(location.path);
    return location.limit === undefined ? {path} : {path, limit: location.limit};
  } catch {
    return undefined;
  }
};

/** Bounded caller-facing diagnostic for a native authoring schema rejection, or undefined when none is safe. */
export const nativeAuthoringSchemaDiagnostic = (error: unknown): string | undefined => {
  if (!Predicate.isObject(error) || !SchemaIssue.isIssue(error.issue)) return undefined;
  const issue = error.issue;
  try {
    return (
      alternativesDiagnostic(issue) ??
      combinedPhasePathsDiagnostic(issue) ??
      pathDiagnostic(issue) ??
      schemaIssueDiagnostic(issue)
    );
  } catch {
    // Optional diagnostics must preserve the original rejection if projection fails.
    return undefined;
  }
};

export function decodeNativeAuthoringDocument(input: unknown): NativeAuthoringDocument {
  let document: NativeAuthoringDocument;
  try {
    document = Schema.decodeUnknownSync(NativeAuthoringDocumentSchema, {onExcessProperty: 'error', reportInput: true})(
      input,
    );
  } catch (error) {
    throw invalid(
      nativeAuthoringSchemaDiagnostic(error) ??
        'The native authoring document is malformed or contains unsupported fields.',
      nativeAuthoringSchemaDetail(error),
    );
  }
  if (new TextEncoder().encode(canonicalAuthoringJson(document)).byteLength > 1_000_000)
    throw invalid('The native authoring document exceeds 1000000 canonical UTF-8 bytes.');
  return document;
}

export interface NativeCompactSourceSnapshot {
  readonly head: string;
  readonly files: readonly {readonly path: string; readonly sha256: string}[];
}

export type NativeCompactIntentProjection =
  | {readonly status: 'eligible'; readonly document: NativeAuthoringDocument}
  | {
      readonly status: 'needs-planning';
      readonly missingDecision: string;
      readonly evidenceRefs: readonly string[];
      readonly eligibilityRationale: string;
    };

/** Map one compact, caller-authored intent into the existing canonical plan once. */
export function projectNativeCompactIntent(
  input: unknown,
  identity: {readonly featureId: string; readonly project: string},
  sourceSnapshot: NativeCompactSourceSnapshot,
): NativeCompactIntentProjection {
  let compact: NativeCompactIntent;
  try {
    compact = Schema.decodeUnknownSync(NativeCompactIntentSchema)(input);
  } catch (error) {
    throw invalid(
      nativeAuthoringSchemaDiagnostic(error) ??
        'The compact task intent is malformed or exceeds its bounded input limits.',
    );
  }
  if (compact.eligibility.status === 'needs-planning')
    return {
      status: 'needs-planning',
      missingDecision: compact.eligibility.missingDecision,
      evidenceRefs: compact.eligibility.evidenceRefs,
      eligibilityRationale: compact.eligibilityRationale,
    };
  if (Effect.pipe(compact.currentBehavior, EffectString.trim) === Effect.pipe(compact.desiredChange, EffectString.trim))
    throw invalid('Compact intent must describe a desired change from the current behavior.');
  const newPaths = compact.newPaths ?? [];
  if (compact.affectedPaths.length + newPaths.length === 0)
    throw invalid('Compact intent must declare at least one path in affectedPaths or newPaths.');
  if (new Set([...compact.affectedPaths, ...newPaths]).size !== compact.affectedPaths.length + newPaths.length)
    throw invalid('Compact affectedPaths and newPaths must be unique and must not overlap.');
  const sourcePaths = EffectArray.map(sourceSnapshot.files, item => item.path);
  if (
    sourcePaths.length !== compact.affectedPaths.length ||
    EffectArray.some(compact.affectedPaths, path => !sourcePaths.includes(path))
  )
    throw invalid('Every compact affected path must be included in the exact inspected source snapshot.');
  const document = decodeNativeAuthoringDocument({
    format: 'threadnote-native-authoring',
    schemaVersion: 1,
    kind: 'plan',
    id: identity.featureId,
    project: identity.project,
    title: compact.title,
    objective: `Implement the bounded change: ${compact.desiredChange}`,
    requirements: [{id: 'behavior', behavior: compact.desiredChange}],
    context: {codeRefs: sourcePaths.slice(0, 8), evidenceRefs: [], note: ''},
    source: sourceSnapshot,
    current: {summary: compact.currentBehavior, components: [], contracts: [], diagram: ''},
    target: {summary: compact.desiredChange, components: [], contracts: [], diagram: ''},
    phases: [
      {
        id: NATIVE_COMPACT_PHASE_ID,
        title: compact.title,
        outcome: compact.desiredChange,
        dependsOn: [],
        affectedPaths: compact.affectedPaths,
        newPaths,
        contracts: [],
        acceptance: [
          {
            id: 'acceptance',
            criterion: compact.acceptanceCriterion,
            verification: compact.verification,
            requirementIds: ['behavior'],
          },
        ],
        safeBoundary: 'Limit changes to the declared affected paths and approved behavior.',
      },
    ],
    decisions: [],
    openQuestions: [],
    review: compact.review,
    compactOrigin: {version: 1, eligibilityRationale: compact.eligibilityRationale, expanded: false},
  });
  return {status: 'eligible', document};
}

export function canonicalAuthoringJson(value: unknown): string {
  const serialized = JSON.stringify(sortJson(value, new Set()));
  if (serialized === undefined) throw invalid('The native authoring value is not JSON serializable.');
  return serialized;
}

export function nativeAuthoringDigest(document: NativeAuthoringDocument): string {
  const decoded = decodeNativeAuthoringDocument(document);
  return sha256HexSync(`threadnote.native-authoring.document.v1\n${canonicalAuthoringJson(decoded)}`);
}

export function isNativeMermaidDiagram(value: string): boolean {
  const firstLine = Effect.pipe(
    value,
    EffectString.trimStart,
    EffectString.split(/\r?\n/u),
    EffectArray.findFirst(() => true),
    EffectOption.getOrElse(() => ''),
    EffectString.trim,
  );
  if (firstLine.length === 0 || Effect.pipe(firstLine, EffectString.startsWith('```'))) return false;
  return (
    /^(?:graph|flowchart)\s+(?:TB|TD|BT|RL|LR)(?:\s*;.*)?$/iu.test(firstLine) ||
    /^(?:sequenceDiagram|stateDiagram(?:-v2)?|classDiagram|erDiagram)(?:\s*;.*)?$/iu.test(firstLine)
  );
}

/**
 * The plan-intent policy a saved plan records. A save that keeps the prior root's confirmation keeps the policy that
 * root recorded with it, so a confirmed root stays confirmed until the next confirmation after a switch to standard;
 * any other save takes the run's policy.
 */
export function nativePlanIntentPolicyForSave(
  state: {readonly policy?: {readonly mode: 'standard' | 'strict'}},
  prior:
    | {
        readonly confirmation?: {readonly intentHash: string};
        readonly planIntentPolicyVersion?: NativePlanIntentPolicyVersion;
      }
    | undefined,
  confirmedIntentHash: string | undefined,
): NativePlanIntentPolicyVersion {
  return confirmedIntentHash !== undefined && prior?.confirmation?.intentHash === confirmedIntentHash
    ? (prior.planIntentPolicyVersion ?? 1)
    : nativePlanIntentPolicyFor(state);
}

export function nativeSpecIntentDigest(
  document: NativeAuthoringDocument,
  planPolicyVersion: NativePlanIntentPolicyVersion = NativePlanIntentPolicyVersion,
): string {
  const decoded = decodeNativeAuthoringDocument(document);
  if (decoded.kind === 'plan') {
    if (planPolicyVersion === 1) return nativeAuthoringDigest(decoded);
    const intent = {
      kind: decoded.kind,
      schemaVersion: decoded.schemaVersion,
      format: decoded.format,
      id: decoded.id,
      project: decoded.project,
      title: decoded.title,
      objective: decoded.objective,
      requirements: decoded.requirements,
      current: decoded.current,
      target: decoded.target,
      phases:
        planPolicyVersion === NativeDerivedOwnershipPlanIntentPolicyVersion
          ? EffectArray.map(decoded.phases, ({affectedPaths: _affected, newPaths: _new, ...phase}) => phase)
          : decoded.phases,
      decisions: decoded.decisions,
      reviewRequired: decoded.review.required,
      ...(decoded.spec
        ? {
            spec: {
              intentHash: decoded.spec.intentHash,
              requirements: decoded.spec.requirements,
              scenarios: decoded.spec.scenarios,
            },
          }
        : {}),
      ...(decoded.compactOrigin
        ? {
            compactOrigin:
              planPolicyVersion === NativeDerivedOwnershipPlanIntentPolicyVersion
                ? {
                    version: decoded.compactOrigin.version,
                    eligibilityRationale: decoded.compactOrigin.eligibilityRationale,
                  }
                : decoded.compactOrigin,
          }
        : {}),
    };
    return sha256HexSync(
      `threadnote.native-authoring.plan-intent.v${planPolicyVersion}\n${canonicalAuthoringJson(intent)}`,
    );
  }
  const intent = {
    kind: decoded.kind,
    schemaVersion: decoded.schemaVersion,
    format: decoded.format,
    id: decoded.id,
    project: decoded.project,
    title: decoded.title,
    objective: decoded.objective,
    requirements: decoded.requirements,
    actors: decoded.actors,
    inScope: decoded.inScope,
    outOfScope: decoded.outOfScope,
    constraints: decoded.constraints,
    scenarios: decoded.scenarios,
    assumptions: decoded.assumptions,
    questions: decoded.questions,
    artifacts: decoded.artifacts,
  };
  return sha256HexSync(`threadnote.native-authoring.spec-intent.v1\n${canonicalAuthoringJson(intent)}`);
}

export interface NativeAuthoringIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

/** Lists at most `limit` computed issues by code, document path and fixed explanation. */
export const nativeAuthoringIssueSummary = (issues: readonly NativeAuthoringIssue[], limit = 5): string => {
  const listed = EffectArray.map(
    EffectArray.take(issues, limit),
    issue => `${issue.code} at ${issue.path} (${issue.message})`,
  );
  const remaining = issues.length - listed.length;
  return EffectArray.join(remaining > 0 ? [...listed, `and ${remaining} more`] : listed, '; ');
};

export interface NativeAuthoringValidationOptions {
  readonly ready?: boolean;
  readonly planIntentPolicyVersion?: NativePlanIntentPolicyVersion;
  readonly confirmation?: {readonly intentHash: string; readonly decision: 'approved'; readonly response: string};
  readonly review?: {
    readonly documentHash: string;
    readonly outcome: 'accepted' | 'changes-requested';
    readonly blockingIssueCount: number;
  };
}
export interface NativeAuthoringValidation {
  readonly documentHash: string;
  readonly intentHash: string;
  readonly ready: boolean;
  readonly issues: readonly NativeAuthoringIssue[];
}

export function validateNativeAuthoring(
  document: NativeAuthoringDocument,
  options: NativeAuthoringValidationOptions = {},
): NativeAuthoringValidation {
  const decoded = decodeNativeAuthoringDocument(document);
  const issues: NativeAuthoringIssue[] = [];
  const add = (code: string, path: string, message: string) => issues.push({code, path, message});
  const sourcePaths = new Set(
    EffectOption.getOrUndefined(
      EffectOption.map(EffectOption.fromNullishOr(decoded.source?.files), __effectArrayReceiver =>
        EffectArray.map(__effectArrayReceiver, file => file.path),
      ),
    ) ?? [],
  );
  if (
    !decoded.source &&
    !Effect.pipe(decoded.sourceFreeReason, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
    )
  )
    add('source-required', 'sourceFreeReason', 'A native document without a source snapshot needs a concrete reason.');
  EffectArray.forEach(decoded.context.codeRefs, (codeRef, index) => {
    if (!sourcePaths.has(codeRef))
      add(
        'code-ref-out-of-snapshot',
        `context.codeRefs[${index}]`,
        'Code references must name an inspected source path.',
      );
  });
  const sourceFilePaths =
    EffectOption.getOrUndefined(
      EffectOption.map(EffectOption.fromNullishOr(decoded.source?.files), __effectArrayReceiver =>
        EffectArray.map(__effectArrayReceiver, file => file.path),
      ),
    ) ?? [];
  EffectArray.forEach(duplicates(sourceFilePaths), path =>
    add('duplicate-source-path', 'source.files', `Source path ${path} appears more than once.`),
  );

  const requirementIds = new Set(EffectArray.map(decoded.requirements, item => item.id));
  reportDuplicates(
    EffectArray.map(decoded.requirements, item => item.id),
    'requirements',
    add,
  );
  if (decoded.kind === 'spec') {
    reportDuplicates(
      EffectArray.map(decoded.scenarios, item => item.id),
      'scenarios',
      add,
    );
    reportDuplicates(
      EffectArray.map(decoded.questions, item => item.id),
      'questions',
      add,
    );
    reportDuplicates(
      EffectArray.map(decoded.artifacts, item => item.id),
      'artifacts',
      add,
    );
    EffectArray.forEach(decoded.scenarios, (item, index) => {
      reportReferences(item.requirementIds, requirementIds, `scenarios[${index}].requirementIds`, add);
      if (new Set(item.requirementIds).size !== item.requirementIds.length)
        add(
          'duplicate-reference',
          `scenarios[${index}].requirementIds`,
          'Scenario requirement references must be unique.',
        );
    });
    const covered = new Set(EffectArray.flatMap(decoded.scenarios, item => item.requirementIds));
    EffectArray.forEach(decoded.requirements, (item, index) => {
      if (!covered.has(item.id))
        add('requirement-uncovered', `requirements[${index}]`, `Requirement ${item.id} is not covered by a scenario.`);
    });
    EffectArray.forEach(decoded.artifacts, (item, index) => {
      if (
        (item.kind === 'domain' || item.kind === 'workflow') &&
        !Effect.pipe(item.diagram, effectOptionalString =>
          effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
        )
      )
        add(
          'artifact-diagram-required',
          `artifacts[${index}].diagram`,
          'Domain and workflow artifacts need a diagram.',
        );
    });
  } else {
    reportDuplicates(
      EffectArray.map(decoded.phases, item => item.id),
      'phases',
      add,
    );
    reportDuplicates(
      EffectArray.map(decoded.decisions, item => item.id),
      'decisions',
      add,
    );
    const allAcceptanceIds = EffectArray.flatMap(decoded.phases, item =>
      EffectArray.map(item.acceptance, entry => entry.id),
    );
    reportDuplicates(allAcceptanceIds, 'phases.acceptance', add);
    const phaseIds = new Set(EffectArray.map(decoded.phases, item => item.id));
    const planRequirementIds = new Set(EffectArray.map(decoded.requirements, item => item.id));
    const coveredPlanRequirements = new Set<string>();
    EffectArray.forEach(decoded.phases, (item, index) => {
      reportReferences(item.dependsOn, phaseIds, `phases[${index}].dependsOn`, add);
      if (item.dependsOn.includes(item.id))
        add('phase-self-dependency', `phases[${index}].dependsOn`, 'A phase cannot depend on itself.');
      reportDuplicates(
        EffectArray.map(item.acceptance, entry => entry.id),
        `phases[${index}].acceptance`,
        add,
      );
      EffectArray.forEach(item.acceptance, (entry, acceptanceIndex) => {
        reportReferences(
          entry.requirementIds,
          planRequirementIds,
          `phases[${index}].acceptance[${acceptanceIndex}].requirementIds`,
          add,
        );
        EffectArray.forEach(entry.requirementIds, id => coveredPlanRequirements.add(id));
        if (new Set(entry.requirementIds).size !== entry.requirementIds.length)
          add(
            'duplicate-reference',
            `phases[${index}].acceptance[${acceptanceIndex}].requirementIds`,
            'Acceptance requirement references must be unique.',
          );
        if (entry.scenarioIds && new Set(entry.scenarioIds).size !== entry.scenarioIds.length)
          add(
            'duplicate-reference',
            `phases[${index}].acceptance[${acceptanceIndex}].scenarioIds`,
            'Acceptance scenario references must be unique.',
          );
      });
    });
    EffectArray.forEach(decoded.decisions, (item, index) =>
      reportDuplicates(
        EffectArray.map(item.alternatives, alternative => alternative.id),
        `decisions[${index}].alternatives`,
        add,
      ),
    );
    EffectArray.forEach(decoded.requirements, (item, index) => {
      if (!coveredPlanRequirements.has(item.id))
        add(
          'requirement-uncovered',
          `requirements[${index}]`,
          `Requirement ${item.id} is not covered by a phase acceptance.`,
        );
    });
    EffectArray.forEach(decoded.decisions, (item, index) =>
      reportReferences(item.affectedPhases, phaseIds, `decisions[${index}].affectedPhases`, add),
    );
    if (hasDependencyCycle(decoded.phases))
      add('phase-dependency-cycle', 'phases', 'Phase dependencies must form an acyclic graph.');

    if (decoded.spec) {
      const linkedRequirements = new Set(EffectArray.map(decoded.spec.requirements, item => item.id));
      const linkedScenarios = new Set(EffectArray.map(decoded.spec.scenarios, item => item.id));
      reportDuplicates(
        EffectArray.map(decoded.spec.requirements, item => item.id),
        'spec.requirements',
        add,
      );
      reportDuplicates(
        EffectArray.map(decoded.spec.scenarios, item => item.id),
        'spec.scenarios',
        add,
      );
      if (!sameRequirements(decoded.requirements, decoded.spec.requirements))
        add(
          'linked-spec-requirements-changed',
          'requirements',
          'The plan requirement IDs and behavior must exactly match its linked specification snapshot.',
        );
      EffectArray.forEach(decoded.spec.scenarios, (item, index) =>
        reportReferences(item.requirementIds, linkedRequirements, `spec.scenarios[${index}].requirementIds`, add),
      );
      const referencedRequirements = new Set<string>();
      const referencedScenarios = new Set<string>();
      EffectArray.forEach(decoded.phases, (item, phaseIndex) =>
        EffectArray.forEach(item.acceptance, (entry, acceptanceIndex) => {
          reportReferences(
            entry.requirementIds,
            linkedRequirements,
            `phases[${phaseIndex}].acceptance[${acceptanceIndex}].requirementIds`,
            add,
          );
          EffectArray.forEach(entry.requirementIds, id => referencedRequirements.add(id));
          EffectOption.getOrUndefined(
            EffectOption.map(EffectOption.fromNullishOr(entry.scenarioIds), __effectArrayReceiver =>
              EffectArray.forEach(__effectArrayReceiver, (id, scenarioIndex) => {
                if (!linkedScenarios.has(id))
                  add(
                    'unknown-scenario-reference',
                    `phases[${phaseIndex}].acceptance[${acceptanceIndex}].scenarioIds[${scenarioIndex}]`,
                    `Scenario ${id} is not present in the linked specification.`,
                  );
                referencedScenarios.add(id);
              }),
            ),
          );
        }),
      );
      EffectArray.forEach(decoded.spec.requirements, (item, index) => {
        if (!referencedRequirements.has(item.id))
          add(
            'requirement-uncovered',
            `spec.requirements[${index}]`,
            `Linked requirement ${item.id} is not covered by a phase.`,
          );
      });
      EffectArray.forEach(decoded.spec.scenarios, (item, index) => {
        if (!referencedScenarios.has(item.id))
          add(
            'scenario-uncovered',
            `spec.scenarios[${index}]`,
            `Linked scenario ${item.id} is not covered by a phase.`,
          );
      });
    } else {
      EffectArray.forEach(decoded.phases, (item, phaseIndex) =>
        EffectArray.forEach(item.acceptance, (entry, acceptanceIndex) => {
          EffectOption.getOrUndefined(
            EffectOption.map(EffectOption.fromNullishOr(entry.scenarioIds), __effectArrayReceiver =>
              EffectArray.forEach(__effectArrayReceiver, (id, scenarioIndex) =>
                add(
                  'unknown-scenario-reference',
                  `phases[${phaseIndex}].acceptance[${acceptanceIndex}].scenarioIds[${scenarioIndex}]`,
                  `Scenario ${id} cannot be referenced without a linked specification.`,
                ),
              ),
            ),
          );
        }),
      );
    }
  }

  const documentHash = nativeAuthoringDigest(decoded);
  const intentHash = nativeSpecIntentDigest(decoded, options.planIntentPolicyVersion);
  if (decoded.kind === 'plan' && !decoded.compactOrigin) {
    for (const [label, architecture] of [
      ['current', decoded.current],
      ['target', decoded.target],
    ] as const) {
      if (architecture.components.length === 0)
        add(
          'architecture-components-required',
          `${label}.components`,
          'A standard plan needs at least one architecture component.',
        );
    }
  }
  if (options.ready) {
    if (decoded.kind === 'spec') {
      EffectArray.forEach(decoded.questions, (item, index) => {
        if (item.disposition === 'open')
          add('open-question', `questions[${index}]`, 'Open behavioral questions must be resolved before readiness.');
      });
    } else {
      if (decoded.compactOrigin && !decoded.compactOrigin.expanded) {
        const compactPhase = decoded.phases[0];
        if (
          decoded.phases.length !== 1 ||
          decoded.requirements.length !== 1 ||
          decoded.decisions.length !== 0 ||
          decoded.openQuestions.length !== 0 ||
          compactPhase?.dependsOn.length !== 0 ||
          compactPhase?.acceptance.length !== 1 ||
          !decoded.source ||
          compactPhase?.affectedPaths.length + compactPhase?.newPaths.length === 0 ||
          compactPhase?.affectedPaths.length > 16
        )
          add(
            'compact-shape-invalid',
            'compactOrigin',
            'An unexpanded compact plan must remain one source-bound behavior with one acceptance and no dependencies or unresolved decisions.',
          );
      }
      EffectArray.forEach(decoded.openQuestions, (_, index) =>
        add('open-question', `openQuestions[${index}]`, 'Open plan questions must be resolved before readiness.'),
      );
      if (decoded.decisions.length === 0 && (!decoded.compactOrigin || decoded.compactOrigin.expanded))
        add(
          'decision-required',
          'decisions',
          'A ready plan needs an orchestrator decision, including a justified no-better-alternative when applicable.',
        );
      for (const [label, diagram] of [
        ['current.diagram', decoded.current.diagram],
        ['target.diagram', decoded.target.diagram],
      ] as const) {
        if (Effect.pipe(diagram, EffectString.trimStart, EffectString.startsWith('```')))
          add('diagram-invalid', label, 'Architecture Mermaid diagrams must not be fenced in the authoring document.');
      }
    }
    if (
      (decoded.kind === 'spec' || decoded.compactOrigin !== undefined) &&
      (typeof options.confirmation?.response !== 'string' ||
        Effect.pipe(options.confirmation.response, EffectString.trim).length === 0 ||
        options.confirmation.decision !== 'approved' ||
        options.confirmation.intentHash !== intentHash)
    )
      add(
        'confirmation-required',
        'confirmation',
        'Readiness needs an explicit nonblank approval for the exact authoring intent.',
      );
    if (decoded.review.required) {
      if (
        options.review?.documentHash !== documentHash ||
        options.review.outcome !== 'accepted' ||
        options.review.blockingIssueCount !== 0
      )
        add(
          'review-required',
          'review',
          'Readiness needs an accepted review of this exact document with no blocking issues.',
        );
    }
  }
  return {documentHash, intentHash, ready: options.ready === true && issues.length === 0, issues};
}

function sortJson(value: unknown, ancestors: Set<object>): unknown {
  if (EffectArray.isArray(value)) {
    if (ancestors.has(value)) throw invalid('Canonical authoring JSON cannot contain cycles.');
    const next = new Set(ancestors).add(value);
    return EffectArray.map(value, item => sortJson(item, next));
  }
  if (value !== null && typeof value === 'object') {
    if (ancestors.has(value)) throw invalid('Canonical authoring JSON cannot contain cycles.');
    const next = new Set(ancestors).add(value);
    return EffectRecord.fromEntries(
      EffectArray.map(
        EffectArray.filter(EffectRecord.toEntries(value), ([, item]) => item !== undefined).sort(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0,
        ),
        ([key, item]) => [key, sortJson(item, next)],
      ),
    );
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol')
    throw invalid('Canonical authoring JSON contains a non-JSON value.');
  return value;
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated].sort();
}

function sameRequirements(
  left: readonly {readonly id: string; readonly behavior: string}[],
  right: readonly {readonly id: string; readonly behavior: string}[],
): boolean {
  if (left.length !== right.length) return false;
  const leftById = new Map(EffectArray.map(left, item => [item.id, item.behavior]));
  const rightById = new Map(EffectArray.map(right, item => [item.id, item.behavior]));
  return (
    leftById.size === rightById.size &&
    EffectArray.every([...leftById], ([id, behavior]) => rightById.get(id) === behavior)
  );
}

function reportDuplicates(
  values: readonly string[],
  path: string,
  add: (code: string, path: string, message: string) => void,
) {
  for (const id of duplicates(values)) add('duplicate-id', path, `Stable identifier ${id} is duplicated.`);
}

function reportReferences(
  values: readonly string[],
  known: ReadonlySet<string>,
  path: string,
  add: (code: string, path: string, message: string) => void,
) {
  EffectArray.forEach(values, (id, index) => {
    if (!known.has(id)) add('unknown-reference', `${path}[${index}]`, `Referenced identifier ${id} does not exist.`);
  });
}

function hasDependencyCycle(phases: readonly {readonly id: string; readonly dependsOn: readonly string[]}[]): boolean {
  const graph = new Map(EffectArray.map(phases, item => [item.id, item.dependsOn]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dependency of graph.get(id) ?? []) {
      if (graph.has(dependency) && visit(dependency)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return EffectArray.some([...graph.keys()], visit);
}
