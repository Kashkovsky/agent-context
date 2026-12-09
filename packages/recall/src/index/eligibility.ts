import {Array as EffectArray} from 'effect';
import type {MemoryAuthority, MemoryTrust} from '@threadnote/memory/document';
import {normalizeRecallProject, recallAuthorityIsEligible, type RecallEligibilityPolicy} from '../eligibility.js';
import type {RecallSqlPredicate} from './scope.js';
import {recallSelectionDefersExternalAuthorization} from './read_policy.js';
import * as EffectRecord from 'effect/Record';

const PERSONAL_HANDOFF_URI_PATTERN = 'threadnote://user/%/memories/handoffs/%';

export function recallApprovedAuthoritative(
  authority: MemoryAuthority | undefined,
  trust: MemoryTrust | undefined,
): boolean {
  return recallAuthorityIsEligible('approved-authoritative', authority, trust);
}

/**
 * Builds the lexical-index predicate used before posting, exact-match, sample,
 * and corpus-statistics limits. Pinned recall remains governed by its separate
 * URI predicate and deliberately adds no metadata restriction here.
 */
export function recallEligibilityPredicate(
  alias: string,
  policy: RecallEligibilityPolicy | undefined,
  externalHashExpression: string | false = `json_extract(${alias}.candidate_json, '$.contentHash')`,
): RecallSqlPredicate {
  const roots = [
    'threadnote://resources/external/superhuman',
    'threadnote://resources/external/pocket',
    'threadnote://resources/external/github',
    'threadnote://resources/external/linear',
  ];
  const outside = EffectArray.join(
    EffectArray.map(roots, () => `(${alias}.uri <> ? AND (${alias}.uri < ? OR ${alias}.uri >= ?))`),
    ' AND ',
  );
  const access = policy?.externalResources ?? {};
  const deferred = recallSelectionDefersExternalAuthorization(policy);
  const externalPredicate = deferred
    ? '1 = 1'
    : EffectRecord.keys(access).length === 0
      ? outside
      : `(${outside} OR EXISTS (SELECT 1 FROM json_each(?) AS external_access WHERE external_access.key = ${alias}.uri ${externalHashExpression === false ? '' : `AND external_access.value = ${externalHashExpression}`}))`;
  const externalParams = deferred
    ? []
    : [
        ...EffectArray.flatMap(roots, root => [root, `${root}/`, `${root}0`]),
        ...(EffectRecord.keys(access).length === 0 ? [] : [JSON.stringify(access)]),
      ];
  if (policy === undefined || policy.kind === 'pinned-hard-uri-bypass') {
    return {params: externalParams, restricted: true, sql: externalPredicate};
  }
  if (policy.projects.mode === 'deny-all') {
    return {params: [], restricted: true, sql: '0 = 1'};
  }

  const predicates: string[] = [externalPredicate];
  const params: string[] = externalParams;
  // Preferences are global guidance: their frontmatter `project` is a topic
  // category, not a repository scope. Exempt them from the project filter so a
  // workspace-scoped recall still surfaces them. The JSON exemption keeps
  // existing rows (indexed with their category) eligible; new rows are stored
  // projectless (see refresh/vector mappings). Vector chunks carry no
  // candidate_json, so their exemption arrives via the projectless mapping and
  // automatic re-embedding.
  const preferenceExemption =
    externalHashExpression === false ? undefined : `json_extract(${alias}.candidate_json, '$.kind') = 'preference'`;
  if (policy.projects.mode === 'projectless-only') {
    predicates.push(
      preferenceExemption === undefined
        ? `${alias}.project IS NULL`
        : `(${alias}.project IS NULL OR ${preferenceExemption})`,
    );
  } else if (policy.projects.mode === 'allow-projects-and-projectless') {
    const projects = EffectArray.filter(
      EffectArray.map(policy.projects.projects, normalizeRecallProject),
      (project): project is string => project !== undefined,
    );
    if (projects.length === 0) {
      return {params: [], restricted: true, sql: '0 = 1'};
    }
    // Mirrors recallProjectlessHandoffIsExcluded. Handoffs live only under personal handoff URIs, and vector chunks
    // carry no candidate JSON, so the URI identifies the kind for every index.
    predicates.push(`(${alias}.project IS NOT NULL OR ${alias}.uri NOT LIKE ?)`);
    params.push(PERSONAL_HANDOFF_URI_PATTERN);
    predicates.push(
      preferenceExemption === undefined
        ? `(${alias}.project IS NULL OR ${alias}.project IN (${EffectArray.join(
            EffectArray.map(projects, () => '?'),
            ', ',
          )}))`
        : `(${alias}.project IS NULL OR ${alias}.project IN (${EffectArray.join(
            EffectArray.map(projects, () => '?'),
            ', ',
          )}) OR ${preferenceExemption})`,
    );
    params.push(...projects);
  }
  if (policy.authority === 'approved-authoritative') {
    predicates.push(`${alias}.approved_authoritative = 1`);
  }
  return predicates.length === 0
    ? {params: [], restricted: false, sql: '1 = 1'}
    : {params, restricted: true, sql: EffectArray.join(predicates, ' AND ')};
}
