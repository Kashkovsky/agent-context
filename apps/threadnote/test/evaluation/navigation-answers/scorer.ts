import {createHash} from 'node:crypto';
import * as EffectArray from 'effect/Array';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {Option, Schema} from 'effect';
import {isJsonObject} from '@threadnote/platform/json';
import {AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN} from '@threadnote/protocol/agent-response';

/**
 * NAV05 navigation-answer cases, scored without a process, model or network.
 *
 * Runner contract. A provider branch runs only its own language, in one repository for that language, because
 * provider sessions start per worktree and a cold provider per case does not fit the branch budget:
 * - Write the language `projectFiles` and `sources` into a new Git repository, commit them, set up the host
 *   profile and index once.
 * - Run the cases in this order: N4-not-running (before any semantic query, so no provider runs yet), one
 *   warm-up semantic query, then N1, N2, N3, N5-800, N5-1500, N7-empty, N10, then N6 and N7-stale, and last
 *   N4-disabled and N8 after the profile is disabled (N8 compares surfaces only for evidence that cannot differ).
 * - `run.providerState`: 'branch' keeps the provider branch as it is; 'not-running' keeps the host profile with no
 *   coordinator; 'disabled' disables the worktree host profile.
 * - Run `run.steps` in order (default: one 'navigate'). 'navigate' asks `context-brief --mode navigate` (CLI) or
 *   `context_brief` with mode 'navigate' (MCP) with `run.task`, `run.budgetTokens` and, for each `run.codeRefs`
 *   entry, the repository-relative path of that location. 'follow-up' repeats the request with the continuation of
 *   the first navigate step; record the step even when there is no continuation. 'edit' applies the language
 *   `edit` to the working tree without a new index. After a case with an edit, restore the original file bytes
 *   before the next case, again without a new index.
 * - Keep every attempt, failed ones too, and score each one with `scoreNavigationAnswerAttempt`. For a case with
 *   `run.parity`, also compare the CLI and MCP attempts with `scoreNavigationAnswerParity`.
 */
export const NAVIGATION_ANSWERS_MANIFEST_PATH =
  'apps/threadnote/test/evaluation/fixtures/navigation-answers-v1/manifest.json';

export type NavigationAnswersRole = 'entrypoint' | 'implementation' | 'effects' | 'tests';
const ROLES: readonly NavigationAnswersRole[] = ['entrypoint', 'implementation', 'effects', 'tests'];
const PRODUCTION_ROLES: readonly NavigationAnswersRole[] = ['entrypoint', 'implementation', 'effects'];
const TEST_LOCATIONS = ['directTest', 'nameOnlyTest'];
/** Gaps that explain a missing effects role: no proof policy or facts for the language. */
const EFFECT_EXPLANATIONS = [
  'navigation-proof-policy-unsupported',
  'navigation-fact-capability-missing',
  'navigation-facts-unavailable',
];

export interface NavigationAnswersFileV1 {
  readonly path: string;
  readonly content: string;
  readonly sha256: string;
}
export interface NavigationAnswersLocationV1 {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
}
export interface NavigationAnswersLanguageV1 {
  readonly projectFiles: readonly NavigationAnswersFileV1[];
  readonly sources: readonly NavigationAnswersFileV1[];
  readonly locations: Readonly<Record<string, NavigationAnswersLocationV1>>;
  readonly edit: {readonly path: string; readonly find: string; readonly replace: string};
}
export interface NavigationAnswersCaseV1 {
  readonly id: string;
  readonly scenarioIds: readonly string[];
  readonly title: string;
  readonly run: {
    readonly task: string;
    readonly codeRefs: readonly {readonly location: string; readonly ref: 'path'}[];
    readonly budgetTokens: number;
    readonly providerState: 'branch' | 'not-running' | 'disabled';
    readonly steps?: readonly {readonly kind: 'navigate' | 'follow-up' | 'edit'}[];
    readonly parity?: boolean;
  };
  readonly oracle: {
    /** Accepted locations per role; the first supported node of a role must be one of them. */
    readonly roles: Partial<Readonly<Record<NavigationAnswersRole, readonly string[]>>>;
    readonly required: readonly NavigationAnswersRole[];
    /** No node of any role may be in these locations. */
    readonly forbidden?: readonly string[];
    readonly forbiddenByRole?: Partial<Readonly<Record<NavigationAnswersRole, readonly string[]>>>;
    readonly first?: Partial<Readonly<Record<NavigationAnswersRole, string>>>;
    /** Every material entrypoint, unless the answer reports an omission. */
    readonly allEntrypoints?: readonly string[];
    readonly gaps?: readonly string[];
    readonly anyGaps?: readonly string[];
    readonly outcomes?: readonly string[];
    readonly noSupportedRoles?: boolean;
    readonly budget?: boolean;
    /** Accepted follow-up statuses, in follow-up step order. */
    readonly followUps?: readonly (readonly string[])[];
    readonly parity?: boolean;
  };
}
export interface NavigationAnswersManifestV1 {
  readonly schemaVersion: 1;
  readonly id: 'navigation-answers-v1';
  readonly classification: string;
  readonly languages: Readonly<Record<string, NavigationAnswersLanguageV1>>;
  readonly cases: readonly NavigationAnswersCaseV1[];
}

/** One request of an attempt. `response` is the structured result; `text` is the exact response text. */
export interface NavigationAnswerStepV1 {
  readonly kind: 'navigate' | 'follow-up';
  readonly response: unknown;
  readonly text: string;
  readonly elapsedMilliseconds: number;
  readonly exitStatus: number;
}
export interface NavigationAnswerAttemptV1 {
  readonly caseId: string;
  readonly language: string;
  readonly surface: 'cli' | 'mcp';
  readonly attempt: number;
  readonly candidate: string;
  readonly providerState: NavigationAnswersCaseV1['run']['providerState'];
  readonly steps: readonly NavigationAnswerStepV1[];
}
export interface NavigationAnswerRowV1 {
  readonly version: 1;
  readonly caseId: string;
  readonly language: string;
  readonly surface: 'cli' | 'mcp';
  readonly attempt: number;
  readonly candidate: string;
  readonly providerState: string;
  readonly result: 'pass' | 'fail';
  /** Stable codes, for example 'role-missing:effects' or 'wrong-path:implementation:test_store.py:4-5'. */
  readonly failures: readonly string[];
  readonly outcome: string;
  /** Per role: status and the location names (or 'path:start-end') of its nodes, in answer order. */
  readonly roles: Readonly<Record<string, {readonly status: string; readonly locations: readonly string[]}>>;
  readonly gaps: readonly string[];
  readonly linksByBasis: Readonly<Record<string, number>>;
  readonly wrongPaths: number;
  readonly criticalOmissions: number;
  readonly extraAcquisitions: number;
  readonly bytes: number;
  readonly elapsedMilliseconds: number;
  readonly exitStatus: number;
}

/** Problems with the manifest bytes themselves: hashes, locations and edits. Empty means valid. */
export function verifyNavigationAnswersManifest(manifest: NavigationAnswersManifestV1): readonly string[] {
  const problems: string[] = [];
  for (const [language, spec] of EffectRecord.toEntries(manifest.languages)) {
    const files = new Map(EffectArray.map(spec.sources, file => [file.path, file.content] as const));
    for (const file of [...spec.projectFiles, ...spec.sources])
      if (sha256(file.content) !== file.sha256) problems.push(`${language}:${file.path}:sha256`);
    for (const [name, location] of EffectRecord.toEntries(spec.locations)) {
      const content = files.get(location.path);
      const lines = content === undefined ? undefined : EffectString.split('\n')(content);
      if (
        lines === undefined ||
        location.startLine < 1 ||
        location.endLine < location.startLine ||
        location.endLine > lines.length
      )
        problems.push(`${language}:${name}:location`);
    }
    const edited = files.get(spec.edit.path);
    if (edited === undefined || EffectString.split(spec.edit.find)(edited).length !== 2)
      problems.push(`${language}:edit`);
  }
  for (const entry of manifest.cases)
    for (const name of [
      ...EffectArray.flatMap(ROLES, role => entry.oracle.roles[role] ?? []),
      ...(entry.oracle.forbidden ?? []),
      ...EffectArray.map(entry.run.codeRefs, ref => ref.location),
    ])
      if (!EffectArray.every(EffectRecord.values(manifest.languages), spec => name in spec.locations))
        problems.push(`${entry.id}:location:${name}`);
  return problems;
}

/** Score one attempt against its case oracle. Pure: the same inputs always give the same row. */
export function scoreNavigationAnswerAttempt(
  manifest: NavigationAnswersManifestV1,
  attempt: NavigationAnswerAttemptV1,
): NavigationAnswerRowV1 {
  const entry = EffectArray.findFirst(manifest.cases, item => item.id === attempt.caseId);
  const spec = manifest.languages[attempt.language];
  const failures: string[] = [];
  const steps = attempt.steps;
  const navigate = EffectArray.findLast(steps, step => step.kind === 'navigate');
  const base = {
    version: 1 as const,
    caseId: attempt.caseId,
    language: attempt.language,
    surface: attempt.surface,
    attempt: attempt.attempt,
    candidate: attempt.candidate,
    providerState: attempt.providerState,
    bytes: EffectArray.reduce(steps, 0, (total, step) => total + utf8(step.text)),
    elapsedMilliseconds: EffectArray.reduce(steps, 0, (total, step) => total + step.elapsedMilliseconds),
    exitStatus: EffectArray.reduce(steps, 0, (worst, step) => (step.exitStatus !== 0 ? step.exitStatus : worst)),
  };
  const empty = {
    outcome: 'invalid',
    roles: {},
    gaps: [],
    linksByBasis: {},
    wrongPaths: 0,
    criticalOmissions: 0,
    extraAcquisitions: 0,
  };
  if (entry._tag === 'None' || spec === undefined)
    return {...base, ...empty, result: 'fail', failures: ['unknown-case-or-language']};
  for (const step of steps) if (step.exitStatus !== 0) failures.push(`exit:${step.kind}:${step.exitStatus}`);
  const answer = navigate._tag === 'Some' ? navigationOf(navigate.value.response) : undefined;
  if (answer === undefined) return {...base, ...empty, result: 'fail', failures: [...failures, 'invalid-response']};
  const {oracle, run} = entry.value;
  const locate = (node: readonly unknown[]): string => {
    const path = text(answer.sources[integer(node[1])]?.[0]);
    const start = integer(node[2]);
    const end = integer(node[3]);
    const names = EffectArray.filter(EffectRecord.keys(spec.locations), name => {
      const location = spec.locations[name];
      return location.path === path && start <= location.endLine && end >= location.startLine;
    });
    return names.length === 0 ? `${path}:${start}-${end}` : EffectArray.join(names, '|');
  };
  const matches = (located: string, accepted: readonly string[]) =>
    EffectArray.some(EffectString.split('|')(located), name => accepted.includes(name));
  const roles: Record<string, {status: string; locations: string[]}> = {};
  for (const row of answer.roles)
    roles[text(row[0])] = {
      status: text(row[1]),
      locations: EffectArray.flatMap(integers(row[2]), index => {
        const node = answer.nodes[index];
        return node === undefined ? [] : [locate(node)];
      }),
    };
  const gaps = [...new Set([...answer.gaps, ...laneGaps(navigate._tag === 'Some' ? navigate.value.response : {})])];
  let wrongPaths = 0;
  let criticalOmissions = 0;
  const wrong = (role: string, located: string) => {
    wrongPaths++;
    failures.push(`wrong-path:${role}:${located}`);
  };
  for (const role of ROLES) {
    const result = roles[role];
    const supported = result?.status === 'supported' ? result.locations : [];
    const accepted = oracle.roles[role];
    if (oracle.noSupportedRoles === true) {
      for (const located of supported) wrong(role, located);
      continue;
    }
    const forbidden = [
      ...(oracle.forbidden ?? []),
      ...(oracle.forbiddenByRole?.[role] ?? []),
      ...(PRODUCTION_ROLES.includes(role) ? TEST_LOCATIONS : []),
    ];
    const expectedFirst = oracle.first?.[role];
    // The first node is where an agent reads: it must be accepted. No node may be in a forbidden location.
    for (const [index, located] of supported.entries())
      if (
        matches(located, forbidden) ||
        (index === 0 &&
          ((accepted !== undefined && !matches(located, accepted)) ||
            (expectedFirst !== undefined && !matches(located, [expectedFirst]))))
      )
        wrong(role, located);
    if (oracle.required.includes(role) && supported.length === 0) {
      failures.push(`role-missing:${role}`);
      const explained =
        result?.status === 'omitted' ||
        (role === 'effects' && EffectArray.some(EFFECT_EXPLANATIONS, gap => gaps.includes(gap)));
      if (!explained) criticalOmissions++;
    }
  }
  if (oracle.allEntrypoints !== undefined) {
    const entrypoints = roles.entrypoint?.status === 'supported' ? roles.entrypoint.locations : [];
    const omitted = roles.entrypoint?.status === 'omitted' || integer(answer.omissions?.nodes) > 0;
    for (const name of oracle.allEntrypoints)
      if (!omitted && !EffectArray.some(entrypoints, located => matches(located, [name])))
        failures.push(`branch-missing:${name}`);
  }
  for (const gap of oracle.gaps ?? []) if (!gaps.includes(gap)) failures.push(`gap-missing:${gap}`);
  if (oracle.anyGaps !== undefined && !EffectArray.some(oracle.anyGaps, gap => gaps.includes(gap)))
    failures.push(`gap-missing:${EffectArray.join(oracle.anyGaps, '|')}`);
  const outcome = answer.outcome;
  if (oracle.outcomes !== undefined && !oracle.outcomes.includes(outcome)) failures.push(`outcome:${outcome}`);
  const extraAcquisitions = answer.followUps.length;
  if (oracle.budget === true) {
    if (
      navigate._tag === 'Some' &&
      utf8(navigate.value.text) > run.budgetTokens * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN
    )
      failures.push('budget-exceeded');
    if (extraAcquisitions > 2) failures.push('acquisitions-exceeded');
  }
  const followUps = EffectArray.filter(steps, step => step.kind === 'follow-up');
  for (const [index, accepted] of (oracle.followUps ?? []).entries()) {
    const response = followUps[index]?.response;
    const status =
      isJsonObject(response) && isJsonObject(response.followUp) && typeof response.followUp.status === 'string'
        ? response.followUp.status
        : 'missing';
    if (!accepted.includes(status)) failures.push(`follow-up:${index}:${status}`);
  }
  const linksByBasis: Record<string, number> = {};
  for (const link of answer.links) {
    const basis = text(link[3]);
    linksByBasis[basis] = (linksByBasis[basis] ?? 0) + 1;
  }
  return {
    ...base,
    result: failures.length === 0 ? 'pass' : 'fail',
    failures,
    outcome,
    roles,
    gaps,
    linksByBasis,
    wrongPaths,
    criticalOmissions,
    extraAcquisitions,
  };
}

/** For a parity case: the CLI and MCP structured answers of the same evidence must be equal, step by step. */
export function scoreNavigationAnswerParity(
  cli: NavigationAnswerAttemptV1,
  mcp: NavigationAnswerAttemptV1,
): {
  readonly caseId: string;
  readonly language: string;
  readonly result: 'pass' | 'fail';
  readonly failures: readonly string[];
} {
  const failures: string[] = [];
  if (cli.surface !== 'cli' || mcp.surface !== 'mcp' || cli.caseId !== mcp.caseId || cli.language !== mcp.language)
    failures.push('parity-pair-invalid');
  else if (cli.steps.length !== mcp.steps.length) failures.push('parity-steps-differ');
  else
    for (const [index, step] of cli.steps.entries())
      if (JSON.stringify(step.response) !== JSON.stringify(mcp.steps[index].response))
        failures.push(`parity-response:${index}`);
  return {caseId: cli.caseId, language: cli.language, result: failures.length === 0 ? 'pass' : 'fail', failures};
}

const Row = Schema.Array(Schema.Unknown);
/** Only the projection fields the scorer reads; the rows stay loose and are read through narrow helpers. */
const ProjectedNavigation = Schema.Struct({
  outcome: Schema.String,
  nodes: Schema.Array(Row),
  sources: Schema.Array(Row),
  roles: Schema.Array(Row),
  links: Schema.Array(Row),
  gaps: Schema.Array(Schema.String),
  followUps: Schema.Array(Schema.Unknown),
  omissions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const LaneAnswer = Schema.Struct({
  type: Schema.Literal('context-brief-navigation'),
  version: Schema.Literal(1),
  outcome: Schema.optionalKey(Schema.String),
  gaps: Schema.optionalKey(Schema.Array(Schema.String)),
  navigation: Schema.optionalKey(ProjectedNavigation),
});
const decodeLaneAnswer = Schema.decodeUnknownOption(LaneAnswer);

/** The projected navigation; an answer without one (an unavailable read, for example) has empty lists. */
function navigationOf(response: unknown): typeof ProjectedNavigation.Type | undefined {
  const decoded = decodeLaneAnswer(response);
  if (Option.isNone(decoded)) return undefined;
  return (
    decoded.value.navigation ?? {
      outcome: decoded.value.outcome ?? 'invalid',
      nodes: [],
      sources: [],
      roles: [],
      links: [],
      gaps: [],
      followUps: [],
    }
  );
}

function laneGaps(response: unknown): readonly string[] {
  const decoded = decodeLaneAnswer(response);
  return Option.isSome(decoded) ? (decoded.value.gaps ?? []) : [];
}

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const integer = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) ? value : -1);
const integers = (value: unknown): readonly number[] =>
  EffectArray.isArray(value) ? EffectArray.filter(value, (item): item is number => integer(item) >= 0) : [];
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const utf8 = (text: string) => new TextEncoder().encode(text).byteLength;
