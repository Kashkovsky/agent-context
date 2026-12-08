import {readFileSync} from 'node:fs';
import {Array as EffectArray, Order, Record as EffectRecord, String as EffectString} from 'effect';
import {describe, expect, it} from 'vitest';
import {
  NAVIGATION_ANSWERS_MANIFEST_PATH,
  scoreNavigationAnswerAttempt,
  scoreNavigationAnswerParity,
  verifyNavigationAnswersManifest,
  type NavigationAnswerAttemptV1,
  type NavigationAnswersManifestV1,
  type NavigationAnswerStepV1,
} from '../evaluation/navigation-answers/scorer.js';

const manifest: NavigationAnswersManifestV1 = JSON.parse(
  readFileSync(new URL(`../../../../${NAVIGATION_ANSWERS_MANIFEST_PATH}`, import.meta.url), 'utf8'),
);
const python = manifest.languages.python.locations;

/** A projected navigate answer whose roles point at the given Python fixture locations. */
function answer(
  roles: Record<string, {readonly status?: string; readonly at: readonly string[]}>,
  extra: {readonly gaps?: readonly string[]; readonly followUps?: readonly unknown[]; readonly outcome?: string} = {},
) {
  const nodes: unknown[] = [];
  const sources: string[] = [];
  const rows = EffectArray.map(EffectRecord.toEntries(roles), ([role, {status = 'supported', at}]) => {
    const indexes = EffectArray.map(at, name => {
      const location = python[name];
      if (!sources.includes(location.path)) sources.push(location.path);
      nodes.push([`cgs_${nodes.length}`, sources.indexOf(location.path), location.startLine, location.endLine]);
      return nodes.length - 1;
    });
    return [role, status, status === 'supported' ? indexes : [], []];
  });
  return {
    type: 'context-brief-navigation',
    version: 1,
    outcome: extra.outcome ?? 'ok',
    gaps: [],
    navigation: {
      outcome: extra.outcome ?? 'ok',
      nodes,
      sources: EffectArray.map(sources, path => [path, 'hash', 'verified-current']),
      roles: rows,
      links: [[0, 1, 'calls', 'structural', 'verified']],
      gaps: extra.gaps ?? [],
      followUps: extra.followUps ?? [],
      omissions: {nodes: 0},
    },
  };
}
const step = (response: unknown, kind: NavigationAnswerStepV1['kind'] = 'navigate'): NavigationAnswerStepV1 => ({
  kind,
  response,
  text: JSON.stringify(response),
  elapsedMilliseconds: 10,
  exitStatus: 0,
});
const attempt = (caseId: string, steps: readonly NavigationAnswerStepV1[], surface: 'cli' | 'mcp' = 'cli') =>
  ({
    caseId,
    language: 'python',
    surface,
    attempt: 1,
    candidate: 'fixture',
    providerState: 'branch',
    steps,
  }) satisfies NavigationAnswerAttemptV1;
const route = {
  entrypoint: {at: ['saveCommand', 'previewCommand']},
  implementation: {at: ['saveNote']},
  effects: {at: ['writeCall']},
  tests: {at: ['directTest']},
};

describe('navigation-answers-v1 manifest', () => {
  it('has valid hashes, locations and edits for every language', () => {
    expect(verifyNavigationAnswersManifest(manifest)).toEqual([]);
    expect(EffectArray.sort(EffectRecord.keys(manifest.languages), Order.String)).toEqual([
      'go',
      'java',
      'javascript',
      'python',
      'rust',
      'typescript',
    ]);
  });
});

describe('navigation answer scorer', () => {
  it('passes a complete route and fails a test file as the implementation', () => {
    const passed = scoreNavigationAnswerAttempt(manifest, attempt('N1', [step(answer(route))]));
    expect(passed).toMatchObject({result: 'pass', failures: [], wrongPaths: 0, criticalOmissions: 0});
    expect(passed.roles.implementation).toEqual({status: 'supported', locations: ['saveNote|writeCall']});
    expect(passed.linksByBasis).toEqual({structural: 1});
    const trapped = scoreNavigationAnswerAttempt(
      manifest,
      attempt('N10', [step(answer({implementation: {at: ['directTest', 'normalizeNote']}}))]),
    );
    expect(trapped).toMatchObject({result: 'fail', wrongPaths: 1});
    expect(trapped.failures).toContain('wrong-path:implementation:directTest');
  });

  it('counts a missing role as a critical omission only when no gap explains it', () => {
    const missing = {...route, effects: {status: 'unknown', at: []}};
    const unexplained = scoreNavigationAnswerAttempt(manifest, attempt('N1', [step(answer(missing))]));
    expect(unexplained).toMatchObject({result: 'fail', criticalOmissions: 1});
    expect(unexplained.failures).toContain('role-missing:effects');
    const explained = scoreNavigationAnswerAttempt(
      manifest,
      attempt('N1', [step(answer(missing, {gaps: ['navigation-proof-policy-unsupported']}))]),
    );
    expect(explained).toMatchObject({result: 'fail', criticalOmissions: 0});
  });

  it('checks the first test, the budget, follow-up statuses and an empty answer', () => {
    const nameFirst = scoreNavigationAnswerAttempt(
      manifest,
      attempt('N3', [step(answer({tests: {at: ['nameOnlyTest', 'directTest']}}))]),
    );
    expect(nameFirst.failures).toEqual(['wrong-path:tests:nameOnlyTest']);
    const oversized = step(answer(route, {followUps: [1, 2, 3]}));
    const budget = scoreNavigationAnswerAttempt(
      manifest,
      attempt('N5-800', [{...oversized, text: EffectString.repeat(2401)('x')}]),
    );
    expect(budget.failures).toEqual(['budget-exceeded', 'acquisitions-exceeded']);
    const followUp = (status: string) =>
      step({type: 'context-brief-navigation', version: 1, followUp: {status}}, 'follow-up');
    expect(
      scoreNavigationAnswerAttempt(
        manifest,
        attempt('N6', [step(answer(route)), followUp('unchanged'), followUp('invalidated')]),
      ).result,
    ).toBe('pass');
    expect(
      scoreNavigationAnswerAttempt(
        manifest,
        attempt('N6', [step(answer(route)), followUp('unchanged'), followUp('unchanged')]),
      ).failures,
    ).toEqual(['follow-up:1:unchanged']);
    const unavailable = {type: 'context-brief-navigation', version: 1, outcome: 'unavailable', gaps: ['x']};
    expect(scoreNavigationAnswerAttempt(manifest, attempt('N7-empty', [step(unavailable)])).result).toBe('pass');
    expect(scoreNavigationAnswerAttempt(manifest, attempt('N7-empty', [step(answer(route))])).wrongPaths).toBe(5);
    expect(scoreNavigationAnswerAttempt(manifest, attempt('N1', [step({type: 'context-brief'})])).failures).toEqual([
      'invalid-response',
    ]);
  });

  it('compares the CLI and MCP structured answers step by step', () => {
    const cli = attempt('N8', [step(answer(route))]);
    expect(scoreNavigationAnswerParity(cli, attempt('N8', cli.steps, 'mcp')).result).toBe('pass');
    // The surfaces print different text (CLI JSON, MCP dual summary); only the structured answer must agree.
    expect(
      scoreNavigationAnswerParity(cli, attempt('N8', [{...cli.steps[0], text: `${cli.steps[0].text} `}], 'mcp')).result,
    ).toBe('pass');
    expect(
      scoreNavigationAnswerParity(cli, attempt('N8', [step(answer(route, {outcome: 'partial'}))], 'mcp')).failures,
    ).toEqual(['parity-response:0']);
  });
});
