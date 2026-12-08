import {createHash} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {Array as EffectArray, Record as EffectRecord, String as EffectString} from 'effect';
import {isJsonObject} from '@threadnote/platform/json';
import {
  NAVIGATION_ANSWERS_MANIFEST_PATH,
  scoreNavigationAnswerAttempt,
  scoreNavigationAnswerParity,
  verifyNavigationAnswersManifest,
  type NavigationAnswerAttemptV1,
  type NavigationAnswerRowV1,
  type NavigationAnswerStepV1,
  type NavigationAnswersCaseV1,
  type NavigationAnswersManifestV1,
} from '../navigation-answers/scorer.js';
import {fixtureRequestMilliseconds, runProviderReadiness, type ProviderInputs} from './provider-fixture.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * One repository per language. A provider session starts per worktree, and a cold Rust or Java provider per case does
 * not fit the provider-branch budget. Navigate requests only attach to a running provider, so N4-not-running runs
 * before the warm-up. Edit cases run after the read cases and restore the edited bytes. The disabled-profile cases
 * run last; N8 is one of them, so that the semantic step cannot make the CLI and MCP evidence differ.
 */
export const NAVIGATION_ANSWER_CASE_ORDER = [
  'N4-not-running',
  'N1',
  'N2',
  'N3',
  'N5-800',
  'N5-1500',
  'N7-empty',
  'N10',
  'N6',
  'N7-stale',
  'N4-disabled',
  'N8',
] as const;
const PROVIDER_STATE_PHASE = {'not-running': 0, branch: 1, disabled: 2} as const;

export const NAVIGATION_ANSWERS_SOURCE_PATHS = [
  'navigation-answers-fixture.ts',
  '../navigation-answers/scorer.ts',
  `../../../../../${NAVIGATION_ANSWERS_MANIFEST_PATH}`,
] as const;

export async function readNavigationAnswersManifest() {
  const bytes = await readFile(new URL(`../../../../../${NAVIGATION_ANSWERS_MANIFEST_PATH}`, import.meta.url), 'utf8');
  const manifest: NavigationAnswersManifestV1 = JSON.parse(bytes);
  const problems = verifyNavigationAnswersManifest(manifest);
  if (problems.length > 0) throw new Error(`Invalid navigation-answer manifest: ${EffectArray.join(problems, ', ')}`);
  const ids = EffectArray.map(manifest.cases, entry => entry.id);
  if (
    ids.length !== NAVIGATION_ANSWER_CASE_ORDER.length ||
    !EffectArray.every(NAVIGATION_ANSWER_CASE_ORDER, id => ids.includes(id))
  )
    throw new Error('Navigation-answer cases differ from the runner order');
  return {manifest, sha256: hash(bytes)};
}

/** The language project, as the candidate's fixture files. */
export function navigationAnswersProject(manifest: NavigationAnswersManifestV1, language: string) {
  const spec = manifest.languages[language];
  if (spec === undefined) throw new Error(`No navigation-answer project for ${language}`);
  const files = (list: typeof spec.sources) =>
    EffectRecord.fromEntries(EffectArray.map(list, file => [file.path, file.content] as const));
  return {sources: files(spec.sources), projectFiles: files(spec.projectFiles), action: undefined};
}

/** CLI --json prints the structured answer; any other text is an invalid response for the scorer. */
function parseAnswer(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

interface CliStepResult {
  readonly code: number;
  readonly stdout: string;
}
/** Runs the candidate CLI and returns its exit status and stdout, also when the exit status is not zero. */
export type NavigationAnswersCli = (args: readonly string[]) => Promise<CliStepResult>;

export interface NavigationAnswersOptions {
  readonly input: ProviderInputs;
  readonly project: string;
  readonly manifest: NavigationAnswersManifestV1;
  readonly manifestSha256: string;
  readonly candidate: string;
  readonly cli: NavigationAnswersCli;
  readonly index: () => Promise<unknown>;
  readonly disableProfile: () => Promise<unknown>;
  readonly readiness: Parameters<typeof runProviderReadiness>[3];
  readonly client: Client;
  readonly within: <A>(promise: Promise<A>, milliseconds: number) => Promise<A>;
  readonly deadline: number;
  readonly results: unknown[];
}

/** NAV05: run every case on CLI and MCP once, keep every attempt row, and fail the branch on any failed row. */
export async function runNavigationAnswers(options: NavigationAnswersOptions) {
  const {input, project, manifest, client, within, deadline} = options;
  const language = input.language;
  const spec = manifest.languages[language];
  if (spec === undefined) throw new Error(`No navigation-answer project for ${language}`);
  const sources = navigationAnswersProject(manifest, language).sources;
  const rows: NavigationAnswerRowV1[] = [];
  const parity: ReturnType<typeof scoreNavigationAnswerParity>[] = [];
  const attempts: unknown[] = [];
  const record = {
    operation: 'navigation-answers',
    manifest: manifest.id,
    manifestSha256: options.manifestSha256,
    language,
    status: 'observing',
    fullScenarioQualified: false,
    setup: [] as unknown[],
    rows,
    parity,
    attempts,
  };
  options.results.push(record);
  const milliseconds = () => Math.max(1, Math.min(fixtureRequestMilliseconds(language) + 35000, deadline - Date.now()));
  const original = sources[spec.edit.path];
  const restore = () => writeFile(join(project, spec.edit.path), original);
  const edit = () =>
    writeFile(
      join(project, spec.edit.path),
      EffectArray.join(EffectString.split(spec.edit.find)(original), spec.edit.replace),
    );

  const navigate = async (
    entry: NavigationAnswersCaseV1,
    surface: 'cli' | 'mcp',
    kind: 'navigate' | 'follow-up',
    continuation: string | undefined,
  ): Promise<NavigationAnswerStepV1> => {
    const codeRefs = EffectArray.map(entry.run.codeRefs, ref => spec.locations[ref.location].path);
    const started = Date.now();
    if (surface === 'cli') {
      const args = [
        'context',
        'brief',
        '--mode',
        'navigate',
        '--cwd',
        project,
        '--task',
        entry.run.task,
        '--budget-tokens',
        String(entry.run.budgetTokens),
        ...EffectArray.flatMap(codeRefs, path => ['--code-ref', path]),
        ...(continuation === undefined ? [] : ['--continuation', continuation]),
        '--json',
      ];
      const result = await within(options.cli(args), deadline - Date.now());
      return {
        kind,
        response: parseAnswer(result.stdout),
        text: EffectString.endsWith('\n')(result.stdout) ? EffectString.slice(0, -1)(result.stdout) : result.stdout,
        elapsedMilliseconds: Date.now() - started,
        exitStatus: result.code,
      };
    }
    const result = await within(
      client.callTool(
        {
          name: 'context_brief',
          arguments: {
            callerCwd: project,
            task: entry.run.task,
            budgetTokens: entry.run.budgetTokens,
            ...(codeRefs.length === 0 ? {} : {codeRefs}),
            mode: 'navigate',
            // Dual carries the same structured answer as CLI --json; the default agent text is compact lines.
            responseFormat: 'dual',
            ...(continuation === undefined ? {} : {continuation}),
          },
        },
        undefined,
        {timeout: milliseconds()},
      ),
      deadline - Date.now(),
    );
    const content = EffectArray.isArray(result.content) ? result.content : [];
    const first = content[0];
    const text = isJsonObject(first) && typeof first.text === 'string' ? first.text : '';
    return {
      kind,
      response: result.structuredContent ?? null,
      text,
      elapsedMilliseconds: Date.now() - started,
      exitStatus: result.isError === true ? 1 : 0,
    };
  };

  const attempt = async (entry: NavigationAnswersCaseV1, surface: 'cli' | 'mcp') => {
    const steps: NavigationAnswerStepV1[] = [];
    let continuation: string | undefined;
    let edited = false;
    try {
      for (const {kind} of entry.run.steps ?? [{kind: 'navigate' as const}]) {
        if (kind === 'edit') {
          await edit();
          edited = true;
        } else if (kind === 'navigate') {
          const step = await navigate(entry, surface, kind, undefined);
          if (continuation === undefined && isJsonObject(step.response))
            continuation = typeof step.response.continuation === 'string' ? step.response.continuation : undefined;
          steps.push(step);
        } else if (continuation === undefined)
          // The scorer reports a follow-up that had no continuation to pass.
          steps.push({kind, response: null, text: '', elapsedMilliseconds: 0, exitStatus: 0});
        else steps.push(await navigate(entry, surface, kind, continuation));
      }
    } finally {
      if (edited) await restore();
    }
    const value: NavigationAnswerAttemptV1 = {
      caseId: entry.id,
      language,
      surface,
      attempt: 1,
      candidate: options.candidate,
      providerState: entry.run.providerState,
      steps,
    };
    attempts.push({
      caseId: entry.id,
      surface,
      steps: EffectArray.map(steps, step => ({
        kind: step.kind,
        textSha256: hash(step.text),
        bytes: new TextEncoder().encode(step.text).byteLength,
        elapsedMilliseconds: step.elapsedMilliseconds,
        exitStatus: step.exitStatus,
      })),
    });
    rows.push(scoreNavigationAnswerAttempt(manifest, value));
    return value;
  };

  record.setup.push({step: 'index', result: await options.index()});
  // Provider states only move forward: no provider before the warm-up, then the branch, then a disabled profile.
  let phase: number = PROVIDER_STATE_PHASE['not-running'];
  for (const id of NAVIGATION_ANSWER_CASE_ORDER) {
    const entry = EffectArray.findFirst(manifest.cases, item => item.id === id);
    if (entry._tag === 'None') throw new Error(`Missing navigation-answer case ${id}`);
    const next = PROVIDER_STATE_PHASE[entry.value.run.providerState];
    if (next < phase) throw new Error(`Navigation-answer case ${id} needs an earlier provider state`);
    if (phase < PROVIDER_STATE_PHASE.branch && next >= PROVIDER_STATE_PHASE.branch)
      // The not-running cases ran before any semantic request; this explicit startup leaves the session running.
      await runProviderReadiness(input, project, sources, options.readiness, client, within, deadline, record.setup);
    if (phase < PROVIDER_STATE_PHASE.disabled && next === PROVIDER_STATE_PHASE.disabled)
      record.setup.push({step: 'disable-profile', result: await options.disableProfile()});
    phase = next;
    const cli = await attempt(entry.value, 'cli');
    const mcp = await attempt(entry.value, 'mcp');
    if (entry.value.run.parity === true) parity.push(scoreNavigationAnswerParity(cli, mcp));
  }
  const failed = EffectArray.filter(rows, row => row.result !== 'pass').length;
  const parityFailed = EffectArray.filter(parity, item => item.result !== 'pass').length;
  record.status = failed + parityFailed === 0 ? 'passed' : 'failed';
  if (failed + parityFailed > 0)
    throw new Error(`NAV05 navigation answers failed: ${failed} of ${rows.length} rows, ${parityFailed} parity`);
}
