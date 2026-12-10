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
import {readCorpusCitationProvenance, readCorpusWorkflowHistoryLink} from '../memory/context/corpus_change_journal.js';
import {renderCorpusMemoryLink, resolveCorpusMemoryLink} from '../memory/context/corpus_report.js';
import {materializeCorpusPublication} from '../memory/context/corpus_publication.js';
import type {CliRuntimeRunner} from './cli_runtime_contract.js';
import {
  boolean,
  describeFlag,
  integerFlag,
  optional,
  optionalPath,
  optionalString,
  repeatedString,
  requiredString,
} from './cli/flags.js';
import {writeFinalCliOutput} from './cli/output.js';

const scopeFlags = {
  projects: repeatedString('project', 'Select an exact project namespace', 64),
  teams: repeatedString('team', 'Include an exact local team snapshot', 64),
  bodyTargetKiB: optional(integerFlag('body-target-kib')),
  activeFeatures: repeatedString('active-feature', 'Protect an active workflow by exact project/feature', 64),
  sourceCwd: optionalPath('source-cwd', 'Absolute source checkout for project evidence'),
};
const jsonFlag = boolean('json', 'Emit bounded JSON status');
const runFlag = requiredString('run', 'Resume an existing local corpus run');
const CITATION_PAGE_SIZE = 12;
const CITATION_HISTORY_PAGE_SIZE = 12;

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
            return yield* CorpusRunError.make({message: 'No verified original Markdown exists for this case.'});
          yield* writeFinalCliOutput(
            options.json
              ? JSON.stringify(links)
              : EffectArray.join(EffectArray.map(links, renderCorpusMemoryLink), '\n'),
          );
        }),
      ),
  ).pipe(Command.withDescription('Find the local Markdown copy of an original memory revision'));
  const citations = Command.make(
    'citations',
    {
      uri: requiredString('uri', 'Exact personal memory URI'),
      cursor: optional(describeFlag(integerFlag('cursor'), 'Nonnegative position from the previous page')),
      citationIndex: optional(
        describeFlag(integerFlag('citation-index'), 'Zero-based citation index for an original Markdown link page'),
      ),
      json: jsonFlag,
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const cursor = options.cursor ?? 0;
          if (!Number.isSafeInteger(cursor) || cursor < 0)
            return yield* CorpusRunError.make({message: 'Use a nonnegative citation cursor.'});
          const provenance = yield* readCorpusCitationProvenance(config, options.uri);
          const selected = options.citationIndex;
          if (
            selected !== undefined &&
            (!Number.isSafeInteger(selected) || selected < 0 || selected >= (provenance?.citations.length ?? 0))
          )
            return yield* CorpusRunError.make({message: 'Select a citation index from the retained citation list.'});
          const memory = yield* resolveCorpusMemoryLink(config, options.uri);
          if (!provenance) {
            const note = 'This memory has no retained citation history.';
            return yield* writeFinalCliOutput(
              options.json
                ? JSON.stringify({memory, citations: [], note})
                : `${renderCorpusMemoryLink(memory)}\n${note}`,
            );
          }
          const start = selected ?? cursor;
          const end = start + (selected === undefined ? CITATION_PAGE_SIZE : 1);
          const historyStart = selected === undefined ? 0 : cursor;
          const historyEnd = historyStart + CITATION_HISTORY_PAGE_SIZE;
          const links = new Map<string, {title: string; path?: string; reason?: string}>();
          const page = yield* Effect.forEach(provenance.citations.slice(start, end), (citation, index) =>
            Effect.gen(function* () {
              const citationIndex = start + index;
              const sources = provenance.citationSources[citationIndex] ?? [];
              const history = yield* Effect.forEach(sources.slice(historyStart, historyEnd), source =>
                Effect.gen(function* () {
                  const key = JSON.stringify([source.uri, source.revision]);
                  let link = links.get(key);
                  if (!link) {
                    const original = yield* readCorpusWorkflowHistoryLink(config, source.uri, source.revision).pipe(
                      Effect.orElseSucceed(() => undefined),
                    );
                    link = {
                      title: 'Original memory',
                      path: original?.path,
                      reason: original ? undefined : 'No verified local Markdown file is available.',
                    };
                    links.set(key, link);
                  }
                  return {...link, revision: source.revision};
                }),
              );
              return {
                citation,
                citationIndex,
                history,
                historyCount: sources.length,
                nextHistoryCursor: historyEnd < sources.length ? historyEnd : undefined,
              };
            }),
          );
          const nextCursor = selected === undefined && end < provenance.citations.length ? end : undefined;
          if (options.json)
            return yield* writeFinalCliOutput(
              JSON.stringify({memory, receiptHash: provenance.receiptHash, citations: page, nextCursor}),
            );
          const lines = [renderCorpusMemoryLink(memory), `Retained citation receipt ${provenance.receiptHash}.`];
          if (!page.length) lines.push('This page has no retained citations.');
          for (const {citation, citationIndex, history, historyCount, nextHistoryCursor} of page) {
            lines.push(
              `- Citation ${citationIndex}. ${citation.path} at ${citation.sourceCommit}${citation.sourceDirty ? ' (dirty snapshot)' : ''}`,
            );
            for (const link of history) lines.push(`  - ${renderCorpusMemoryLink(link)}`);
            if (nextHistoryCursor !== undefined)
              lines.push(
                `  - Use \`--citation-index ${citationIndex} --cursor ${nextHistoryCursor}\` for more of the ${historyCount} originals.`,
              );
          }
          if (nextCursor !== undefined) lines.push(`Next citation cursor: ${nextCursor}.`);
          yield* writeFinalCliOutput(EffectArray.join(lines, '\n'));
        }),
      ),
  ).pipe(Command.withDescription('Read retained citation history and verified original Markdown links'));
  return Command.make('corpus').pipe(
    Command.withDescription('Audit and maintain a local memory corpus'),
    Command.withSubcommands([begin, audit, review, status, apply, publication, history, citations]),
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
    lines.push(`- ${row.caseId} ${row.kind}${row.category ? ` ${row.category}` : ''} (${row.state})`);
    if (row.feature) lines.push(`  - Workflow ${row.feature}.`);
    if (
      row.category === 'completed-handoff' ||
      row.category === 'completed-workflow-scaffolding' ||
      row.category === 'handoff-completion-unverified'
    ) {
      for (const detail of row.details ?? []) lines.push(`  - ${detail}`);
    }
    for (const link of row.memories) lines.push(`  - ${renderCorpusMemoryLink(link)}`);
    for (const link of row.preservationCandidates ?? []) {
      lines.push(`  - Candidate feature memory ${renderCorpusMemoryLink(link)}`);
    }
    for (const link of row.specifications ?? []) {
      lines.push(`  - Protected specification ${renderCorpusMemoryLink(link)}`);
    }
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
