import {Array as EffectArray, Effect} from 'effect';
import {Command} from 'effect/cli';
import {
  applyCorpusRun,
  auditCorpusRun,
  beginCorpusRun,
  corpusCaseHistory,
  CorpusRunError,
  corpusRunStatus,
  reviewCorpusRun,
} from '../memory/context/corpus_run.js';
import {renderCorpusMemoryLink} from '../memory/context/corpus_report.js';
import {materializeCorpusPublication} from '../memory/context/corpus_publication.js';
import type {CliRuntimeRunner} from './cli_runtime_contract.js';
import {boolean, integerFlag, optional, optionalString, repeatedString, requiredString} from './cli/flags.js';
import {writeFinalCliOutput} from './cli/output.js';

const scopeFlags = {
  projects: repeatedString('project', 'Select an exact project namespace', 64),
  teams: repeatedString('team', 'Include an exact local team snapshot', 64),
  bodyTargetKiB: optional(integerFlag('body-target-kib')),
  activeFeatures: repeatedString('active-feature', 'Protect an active workflow by exact project/feature', 64),
  sourceCwd: optionalString('source-cwd', 'Absolute source checkout for project evidence'),
};
const jsonFlag = boolean('json', 'Emit bounded JSON status');
const runFlag = requiredString('run', 'Resume an existing local corpus run');

export function makeContextCorpusCommand(withRuntime: CliRuntimeRunner) {
  const begin = Command.make(
    'begin',
    {
      ...scopeFlags,
      apply: boolean('apply', 'Create a run for explicitly authorized private writes'),
      providerGrantFile: optionalString(
        'provider-grant',
        'JSON file with an explicitly authorized provider route and data scopes',
      ),
      json: jsonFlag,
    },
    options =>
      withRuntime(config =>
        beginCorpusRun(config, {
          apply: options.apply,
          scope: {
            projects: options.projects,
            teams: options.teams,
            activeFeatures: options.activeFeatures,
            bodyTargetBytes: options.bodyTargetKiB === undefined ? undefined : options.bodyTargetKiB * 1024,
          },
          sourceCwd: options.sourceCwd,
          providerGrantFile: options.providerGrantFile,
        }).pipe(
          Effect.flatMap(run => corpusRunStatus(config, run.id)),
          Effect.flatMap(status => outputCorpusStatus(status, options.json)),
        ),
      ),
  ).pipe(Command.withDescription('Begin a local corpus run with immutable scope'));
  const audit = Command.make(
    'audit',
    {
      ...scopeFlags,
      run: optionalString('run', 'Resume a previously selected scope'),
      refresh: boolean('refresh', 'Restart inventory within the same run scope'),
      drain: boolean('drain', 'Audit up to 32 pages within one bounded process'),
      json: jsonFlag,
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          if (
            options.run !== undefined &&
            (options.projects.length ||
              options.teams.length ||
              options.activeFeatures.length ||
              options.sourceCwd ||
              options.bodyTargetKiB !== undefined)
          ) {
            return yield* CorpusRunError.make({message: 'A resumed run uses its original scope and source checkout.'});
          }
          const id =
            options.run ??
            (yield* beginCorpusRun(config, {
              scope: {
                projects: options.projects,
                teams: options.teams,
                activeFeatures: options.activeFeatures,
                bodyTargetBytes: options.bodyTargetKiB === undefined ? undefined : options.bodyTargetKiB * 1024,
              },
              sourceCwd: options.sourceCwd,
            })).id;
          yield* auditCorpusRun(config, id, options.refresh, options.drain);
          yield* outputCorpusStatus(yield* corpusRunStatus(config, id), options.json);
        }),
      ),
  ).pipe(Command.withDescription('Inventory and check a bounded page without touching canonical memories'));
  const review = Command.make('review', {run: runFlag, json: jsonFlag}, options =>
    withRuntime(config =>
      Effect.gen(function* () {
        yield* reviewCorpusRun(config, options.run);
        yield* outputCorpusStatus(yield* corpusRunStatus(config, options.run), options.json);
      }),
    ),
  ).pipe(Command.withDescription('Run one bounded batch of independent judgment jobs'));
  const status = Command.make(
    'status',
    {
      run: runFlag,
      cursor: optional(integerFlag('cursor')),
      caseId: optionalString('case', 'Read one case and its local evidence'),
      evidenceCursor: optional(integerFlag('evidence-cursor')),
      kind: optionalString('kind', 'Filter listed cases by kind'),
      category: optionalString('category', 'Filter listed cases by category'),
      state: optionalString('state', 'Filter listed cases by state'),
      json: jsonFlag,
    },
    options =>
      withRuntime(config =>
        corpusRunStatus(config, options.run, options).pipe(
          Effect.flatMap(result => outputCorpusStatus(result, options.json)),
        ),
      ),
  ).pipe(Command.withDescription('Display current results, local Markdown links, and continuation'));
  const apply = Command.make(
    'apply',
    {
      run: runFlag,
      decisionsFile: optionalString('decisions-file', 'JSON array of evidence-bound lead decisions'),
      json: jsonFlag,
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          yield* applyCorpusRun(config, options.run, options.decisionsFile);
          yield* outputCorpusStatus(yield* corpusRunStatus(config, options.run), options.json);
        }),
      ),
  ).pipe(Command.withDescription('Apply verified private changes within an authorized run'));
  const publication = Command.make(
    'publication',
    {
      proposalId: requiredString('proposal', 'Exact private corpus proposal ID'),
      apply: boolean('apply', 'Materialize only on a local branch'),
      approvalDigest: optionalString('approval-digest', 'Digest of the separately reviewed proposal'),
      json: jsonFlag,
    },
    options =>
      withRuntime(config =>
        materializeCorpusPublication(config, options).pipe(
          Effect.flatMap(result =>
            writeFinalCliOutput(
              options.json
                ? JSON.stringify(result)
                : EffectArray.join(
                    [
                      `Proposal ${result.proposalId} is ${result.status}.`,
                      `Local branch ${result.branch}. Base ${result.expectedRevision}.`,
                      result.diff,
                    ],
                    '\n',
                  ),
            ),
          ),
        ),
      ),
  ).pipe(Command.withDescription('Preview or separately approve a local publication branch'));
  const history = Command.make(
    'history',
    {
      run: runFlag,
      caseId: requiredString('case', 'Exact applied maintenance case'),
      json: jsonFlag,
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const links = yield* corpusCaseHistory(config, options.run, options.caseId);
          if (links.length === 0)
            return yield* CorpusRunError.make({message: 'No verified workflow history exists for this case.'});
          yield* writeFinalCliOutput(
            options.json
              ? JSON.stringify(links)
              : EffectArray.join(EffectArray.map(links, renderCorpusMemoryLink), '\n'),
          );
        }),
      ),
  ).pipe(Command.withDescription('Find the local Markdown copy of an original workflow revision'));
  return Command.make('corpus').pipe(
    Command.withDescription('Audit and maintain a local memory corpus'),
    Command.withSubcommands([begin, audit, review, status, apply, publication, history]),
  );
}

function outputCorpusStatus(status: Effect.Success<ReturnType<typeof corpusRunStatus>>, json: boolean) {
  if (json) return writeFinalCliOutput(JSON.stringify(status));
  const lines = [
    `# Corpus run ${status.runId}`,
    `Mode: ${status.mode}. Inventory: ${status.records} records, ${status.caseCount} cases.`,
    ...EffectArray.map(status.gaps, gap => `- ${gap}`),
  ];
  if (status.matchedCaseCount !== status.caseCount) lines.push(`Matching cases: ${status.matchedCaseCount}.`);
  if (status.historicalWorkflowRecords)
    lines.push(`Eligible historical workflow records: ${status.historicalWorkflowRecords}.`);
  if (status.auditNote) lines.push(status.auditNote);
  else if (status.auditContinuation)
    lines.push(`Continue with \`threadnote context corpus audit --run ${status.runId} --drain\`.`);
  if (status.recovery) lines.push(status.recovery.instruction);
  if (status.review.note) lines.push(status.review.note);
  if (status.evidenceNote) lines.push(status.evidenceNote);
  for (const row of status.cases) {
    lines.push(`- ${row.caseId} ${row.kind} (${row.state})`);
    for (const link of row.memories) lines.push(`  - ${renderCorpusMemoryLink(link)}`);
    for (const link of row.workflowHistory) lines.push(`  - ${renderCorpusMemoryLink(link)}`);
    if (row.proposedDecision)
      lines.push(`  - Model recommendation: ${row.proposedDecision.action}. ${row.proposedDecision.rationale}`);
    for (const result of row.results) {
      lines.push(`  - ${result.detail}`);
      if (result.proposal) lines.push(`  - Private proposal ${result.proposal.proposalId}.`);
    }
  }
  for (const item of status.evidence)
    lines.push(
      `- ${item.id} ${item.kind === 'code' ? `${item.sourcePath} at ${item.revision}` : renderCorpusMemoryLink(item.memory)}\n\n${item.content}`,
    );
  if (status.nextCursor !== undefined) lines.push(`Next case cursor: ${status.nextCursor}.`);
  if (status.nextEvidenceCursor !== undefined) lines.push(`Next evidence cursor: ${status.nextEvidenceCursor}.`);
  return writeFinalCliOutput(EffectArray.join(lines, '\n'));
}
