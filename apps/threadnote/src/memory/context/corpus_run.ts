import {
  Array as EffectArray,
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {SecureRandom} from 'effect/crypto';
import {MEMORY_RELATION_TYPES} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {readNativeCorpusWorkflowOwners} from '../../workflow_automation/store.js';
import {
  applyCorpusDecision,
  isCorpusPreservationCandidate,
  hasPendingCorpusMutation,
  readCorpusOperationDestinations,
} from './corpus_changes.js';
import {
  CORPUS_LEGACY_ARCHIVE_HOLD,
  CORPUS_MAX_DECISIONS_FILE_BYTES,
  CorpusDecisionSchema,
  corpusRequiresPreservation,
  type CorpusDecision,
  type CorpusEvidence,
} from './corpus_contract.js';
import {
  buildCorpusInventory,
  CorpusInventoryChanged,
  type CorpusCase,
  type CorpusInventory,
  type CorpusScope,
} from './corpus_inventory.js';
import {
  CORPUS_REVIEW_LIMITS,
  CorpusProviderGrantSchema,
  corpusJudgmentProvider,
  corpusProviderEndpoint,
  corpusWorkerPacket,
  interleaveCorpusReviewCases,
  judgeCorpusCase,
  readCorpusCommittedSource,
  readCorpusEvidence,
  runCorpusReviewJobs,
  validateCorpusDecision,
} from './corpus_judgment.js';
import {corpusReportDetail, resolveCorpusMemoryLink} from './corpus_report.js';
import {CorpusChangeError, readCorpusWorkflowHistoryIndex} from './corpus_change_journal.js';

const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
const AUDIT_NOTE_RESERVE_BYTES = 1024;
const COMPACT_RESULT_DETAIL = 'The journal has room for the private result reference only.';
const DEFAULT_BODY_TARGET_BYTES = 48 * 1024;
const MAX_BODY_TARGET_BYTES = 96 * 1024;
const CASE_PAGE_SIZE = 24;
const EVIDENCE_PAGE_SIZE = 3;
const AUDIT_DRAIN_LIMIT = {pages: 32, elapsedMs: 20_000};
const runIdPattern = /^corpus-[0-9a-f-]{36}$/u;
const trackedRepairCategories = new Set([
  'exact-duplicate',
  'validity-expired',
  'citation-missing',
  'relation-target-missing',
  'relation-target-inactive',
]);
const utf8 = new TextEncoder();

export class CorpusRunError extends Schema.TaggedError<CorpusRunError, {readonly brand: unique symbol}>()(
  'CorpusRunError',
  {
    message: Schema.String,
  },
) {}

class CorpusJournalCapacity extends Schema.TaggedError<CorpusJournalCapacity, {readonly brand: unique symbol}>()(
  'CorpusJournalCapacity',
  {message: Schema.String},
) {}

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const OverlapKey = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{24}|[a-f0-9]{64})$/u));
const StringList = Schema.Array(Schema.String);
const HandoffPullProof = Schema.Struct({repository: Schema.String, number: Schema.String, commit: Schema.String});
const CorpusInventorySchema = Schema.Struct({
  revision: Digest,
  records: Schema.Array(
    Schema.Struct({
      uri: Schema.String,
      memoryId: Schema.optionalKey(Schema.String),
      contentHash: Digest,
      bodyHash: Digest,
      evidenceHash: Digest,
      overlapKeys: Schema.optionalKey(Schema.Array(OverlapKey)),
      project: Schema.String,
      topic: Schema.String,
      title: Schema.String,
      kind: Schema.String,
      status: Schema.String,
      sharedTeam: Schema.optionalKey(Schema.String),
      protected: Schema.Boolean,
      historicalWorkflow: Schema.optionalKey(Schema.Boolean),
      historicalScaffolding: Schema.optionalKey(Schema.Boolean),
      historicalFeature: Schema.optionalKey(Schema.String),
      handoffCompletionHint: Schema.optionalKey(Schema.String),
      handoffPullProof: Schema.optionalKey(HandoffPullProof),
      handoffLinks: Schema.optionalKey(StringList),
      bodyBytes: Schema.Int,
      documentBytes: Schema.Int,
      archivedFrom: Schema.optionalKey(Schema.String),
      relations: Schema.optionalKey(
        Schema.Array(Schema.Struct({type: Schema.Literals(MEMORY_RELATION_TYPES), uri: Schema.String})),
      ),
    }),
  ),
  cases: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literals(['duplicate', 'overlap', 'move', 'health', 'publish', 'size']),
      uris: StringList,
      revision: Digest,
      destination: Schema.optionalKey(Schema.String),
      details: Schema.optionalKey(StringList),
      category: Schema.optionalKey(Schema.String),
      project: Schema.optionalKey(Schema.String),
      feature: Schema.optionalKey(Schema.String),
      specifications: Schema.optionalKey(
        Schema.Array(Schema.Struct({uri: Schema.String, revision: Digest})).check(Schema.isMaxLength(8)),
      ),
      sourcePath: Schema.optionalKey(Schema.String),
      citationId: Schema.optionalKey(Schema.String),
      releaseProof: Schema.optionalKey(Schema.Struct({tag: Schema.String, commit: Schema.String})),
      pullProof: Schema.optionalKey(HandoffPullProof),
    }),
  ),
  sources: Schema.Array(
    Schema.Struct({
      project: Schema.String,
      root: Schema.String,
      commit: Schema.String,
      ref: Schema.String,
      repositoryId: Schema.String,
      aliases: StringList,
    }),
  ),
  teamRevisions: Schema.Record(Schema.String, Schema.String),
  complete: Schema.Boolean,
  gaps: StringList,
  workflows: Schema.optionalKey(Schema.Struct({main: Schema.Int, closed: Schema.Int, protected: Schema.Int})),
  continuation: Schema.optionalKey(Schema.String),
});
const RunResult = Schema.Struct({
  status: Schema.Literals(['applied', 'proposed', 'deferred', 'unchanged']),
  detail: Schema.String,
  uris: Schema.optionalKey(StringList),
  proposal: Schema.optionalKey(Schema.Struct({proposalId: Digest})),
  operationId: Schema.optionalKey(Digest),
});
const Attempt = Schema.Struct({
  caseId: Schema.String,
  revision: Digest,
  model: Schema.String,
  reservedInputBytes: Schema.Int,
  reservedOutputTokens: Schema.Int,
  result: Schema.optionalKey(
    Schema.Struct({
      caseId: Schema.String,
      revision: Digest,
      model: Schema.String,
      status: Schema.Literals(['decided', 'invalid', 'failed', 'timed-out']),
      decision: Schema.optionalKey(CorpusDecisionSchema),
      elapsedMs: Schema.Finite,
      inputTokens: Schema.optionalKey(Schema.Finite),
      outputTokens: Schema.optionalKey(Schema.Finite),
    }),
  ),
});
const Run = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String,
  owner: Schema.Struct({account: Schema.String, user: Schema.String}),
  mode: Schema.Literals(['audit', 'apply']),
  scope: Schema.Struct({
    projects: StringList,
    teams: StringList,
    bodyTargetBytes: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({minimum: 1, maximum: MAX_BODY_TARGET_BYTES})),
    ),
    activeFeatures: Schema.optionalKey(StringList.check(Schema.isMaxLength(64))),
    activeRunIds: Schema.optionalKey(StringList.check(Schema.isMaxLength(512))),
  }),
  callerCwd: Schema.String,
  grant: Schema.optionalKey(CorpusProviderGrantSchema),
  inventory: Schema.optionalKey(CorpusInventorySchema),
  attempts: Schema.Array(Attempt),
  results: Schema.Array(
    Schema.Struct({
      ...RunResult.fields,
      caseId: Schema.String,
      evidenceRevision: Digest,
      decisionKey: Schema.String,
    }),
  ),
  leadDecisions: Schema.optionalKey(Schema.Array(CorpusDecisionSchema)),
  inFlight: Schema.optionalKey(CorpusDecisionSchema),
  auditNote: Schema.optionalKey(Schema.String),
  reviewNote: Schema.optionalKey(Schema.String),
});
type CorpusRun = typeof Run.Type;
type CorpusRunResult = typeof RunResult.Type;
type CorpusAttempt = typeof Attempt.Type;

function runError(message: string) {
  return CorpusRunError.make({message});
}

const scopeName = /^[\p{L}\p{N}_.-]{1,128}$/u;
export function normalizeCorpusScope(
  projects: readonly string[],
  teams: readonly string[],
  bodyTargetBytes = DEFAULT_BODY_TARGET_BYTES,
  activeFeatures: readonly string[] = [],
): CorpusScope {
  if (EffectArray.some([...projects, ...teams], name => !scopeName.test(name) || name === '.' || name === '..')) {
    throw runError('A corpus scope contains an invalid project or team name.');
  }
  if (!Number.isSafeInteger(bodyTargetBytes) || bodyTargetBytes < 1 || bodyTargetBytes > MAX_BODY_TARGET_BYTES)
    throw runError('Use a positive body size target of at most 96 KiB.');
  if (
    activeFeatures.length > 64 ||
    EffectArray.some(activeFeatures, selector => {
      const [project, feature, extra] = EffectString.split('/')(selector);
      return (
        !scopeName.test(project) ||
        !feature ||
        !scopeName.test(feature) ||
        extra !== undefined ||
        (projects.length > 0 && !projects.includes(project))
      );
    })
  )
    throw runError('Select active workflows by exact project/feature in the corpus scope.');
  return {
    projects: [...new Set(projects)].sort(),
    teams: [...new Set(teams)].sort(),
    bodyTargetBytes,
    ...(activeFeatures.length > 0 ? {activeFeatures: [...new Set(activeFeatures)].sort()} : {}),
  };
}

const corpusRunPath = Effect.fn('corpus.runPath')(function* (config: RuntimeConfig, id: string) {
  if (!runIdPattern.test(id)) return yield* runError('Provide a valid corpus run ID.');
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(config.agentContextHome);
  const directory = path.join(home, 'threadnote', 'corpus-runs');
  for (const candidate of [path.dirname(directory), directory]) {
    const stat = yield* fs.lstat(candidate).pipe(
      Effect.catchIf(
        error => error.reason._tag === 'NotFound',
        () => Effect.void,
      ),
    );
    if (stat && stat.type !== 'Directory') return yield* runError('Corpus run storage is not a regular directory.');
  }
  return path.join(directory, `${id}.json`);
});

const readBoundedJson = Effect.fn('corpus.readBoundedJson')(function* (file: string, maxBytes: number) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.lstat(file);
  if (stat.type !== 'File' || Number(stat.size) > maxBytes)
    return yield* runError('The corpus input is unavailable or exceeds its size boundary.');
  const raw = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file, {flag: 'r'});
      const bytes = yield* handle.readAlloc(Number(stat.size) + 1);
      return bytes._tag === 'Some' ? bytes.value : new Uint8Array();
    }),
  );
  if (raw.length > maxBytes) return yield* runError('The corpus input exceeds its size boundary.');
  return yield* Effect.try({
    try: (): unknown => JSON.parse(new TextDecoder().decode(raw)),
    catch: () => runError('The corpus input is not valid JSON.'),
  });
});

const readCorpusRun = Effect.fn('corpus.readRun')(function* (config: RuntimeConfig, id: string) {
  const file = yield* corpusRunPath(config, id);
  const run = yield* readBoundedJson(file, MAX_JOURNAL_BYTES).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Run, {onExcessProperty: 'error'})),
    Effect.mapError(() => runError('The corpus journal is missing or invalid.')),
  );
  if (run.id !== id || run.owner.account !== config.account || run.owner.user !== config.user)
    return yield* runError('The corpus run belongs to a different account or has an invalid identity.');
  return run;
});

const writeCorpusRun = Effect.fn('corpus.writeRun')(function* (
  config: RuntimeConfig,
  run: CorpusRun,
  reserveBytes = AUDIT_NOTE_RESERVE_BYTES,
) {
  const bytes = utf8.encode(JSON.stringify(run));
  if (bytes.length > MAX_JOURNAL_BYTES - reserveBytes)
    return yield* CorpusJournalCapacity.make({
      message: 'The corpus journal reached its storage limit. Narrow the run scope.',
    });
  const file = yield* corpusRunPath(config, run.id);
  const fs = yield* FileSystem.FileSystem;
  const nonce = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const temporary = `${file}.${nonce}.tmp`;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(temporary, {flag: 'wx', mode: 0o600});
      yield* handle.writeAll(bytes);
      yield* handle.sync;
    }),
  ).pipe(
    Effect.andThen(fs.rename(temporary, file)),
    Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)),
  );
});

function withCorpusRunLock<A, E, R>(config: RuntimeConfig, id: string, task: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* corpusRunPath(config, id);
    return yield* withExclusiveFileLock(
      fs,
      `${file}.lock`,
      {
        retryIntervalMilliseconds: 25,
        staleAfterMilliseconds: 300_000,
        waitTimeoutMilliseconds: 1_000,
        createParentDirectory: false,
      },
      task,
    );
  });
}

interface BeginCorpusRunOptions {
  readonly apply?: boolean;
  readonly scope: CorpusScope;
  readonly providerGrantFile?: string;
  readonly sourceCwd?: string;
}

export const beginCorpusRun = Effect.fn('corpus.begin')(function* (
  config: RuntimeConfig,
  options: BeginCorpusRunOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const caller = options.sourceCwd ?? system.currentDirectory();
  if (!path.isAbsolute(caller)) return yield* runError('Use an absolute source checkout path.');
  const callerCwd = yield* fs.realPath(caller);
  let scope = yield* Effect.try(() =>
    normalizeCorpusScope(
      options.scope.projects,
      options.scope.teams,
      options.scope.bodyTargetBytes,
      options.scope.activeFeatures,
    ),
  );
  if (scope.activeFeatures) {
    const ownership = yield* readNativeCorpusWorkflowOwners(config, {activeFeatures: scope.activeFeatures});
    if (!ownership.complete)
      return yield* runError(`The active workflow scope could not be verified (${ownership.reason}).`);
    for (const feature of scope.activeFeatures) {
      if (!ownership.knownFeatures.has(feature))
        return yield* runError(`No verified workflow matches the active feature "${feature}".`);
    }
    scope = {...scope, activeRunIds: [...ownership.activeRunIds]};
  }
  const grant = options.providerGrantFile
    ? yield* readBoundedJson(options.providerGrantFile, 16 * 1024).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CorpusProviderGrantSchema, {onExcessProperty: 'error'})),
        Effect.mapError(() => runError('The provider grant must contain a valid route and exact data scopes.')),
      )
    : undefined;
  if (
    grant &&
    (!corpusProviderEndpoint(grant.endpoint) ||
      !EffectString.trim(grant.model) ||
      EffectArray.some(
        grant.scopes,
        item =>
          (item.project !== '' && !scopeName.test(item.project)) ||
          (item.team !== undefined && !scope.teams.includes(item.team)) ||
          (scope.projects.length > 0 && !scope.projects.includes(item.project)),
      ) ||
      EffectArray.some(
        grant.codeScopes ?? [],
        item =>
          !scopeName.test(item.project) ||
          item.project === '.' ||
          item.project === '..' ||
          !EffectString.trim(item.repositoryId) ||
          item.repositoryId.length > 256,
      ))
  )
    return yield* runError('The provider grant is outside the run scope or does not identify an HTTPS route.');
  const id = `corpus-${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`;
  const mode = options.apply ? 'apply' : 'audit';
  yield* fs.makeDirectory(path.dirname(yield* corpusRunPath(config, id)), {recursive: true, mode: 0o700});
  const run: CorpusRun = {
    version: 1,
    id,
    owner: {account: config.account, user: config.user},
    mode,
    scope,
    callerCwd,
    grant,
    attempts: [],
    results: [],
  };
  yield* writeCorpusRun(config, run);
  return run;
});

export const auditCorpusRun = Effect.fn('corpus.audit')(function* (
  config: RuntimeConfig,
  id: string,
  refresh = false,
  drain = false,
) {
  return yield* withCorpusRunLock(
    config,
    id,
    Effect.gen(function* () {
      let run = yield* readCorpusRun(config, id);
      if (run.inFlight) return yield* runError(corpusRecoveryInstruction(run));
      let continuation = refresh ? undefined : run.inventory?.continuation;
      let restarted = false;
      const deadline = (yield* Clock.currentTimeMillis) + AUDIT_DRAIN_LIMIT.elapsedMs;
      for (let pages = 0; pages < AUDIT_DRAIN_LIMIT.pages; pages++) {
        const result = yield* buildCorpusInventory(config, {
          scope: run.scope,
          callerCwd: run.callerCwd,
          continuation,
          priorRecords: continuation ? run.inventory?.records : undefined,
        }).pipe(Effect.result);
        if (result._tag === 'Failure') {
          const failure = result.failure;
          if (!Schema.is(CorpusInventoryChanged)(failure)) return yield* failure;
          if (!restarted && pages + 1 < AUDIT_DRAIN_LIMIT.pages && (yield* Clock.currentTimeMillis) < deadline) {
            restarted = true;
            continuation = undefined;
            continue;
          }
          const paused = {
            ...run,
            auditNote: `Inventory changed (${failure.reason}). Run audit --refresh when the inventory is stable.`,
          };
          yield* writeCorpusRun(config, paused, 0);
          return paused;
        }
        const page = result.success;
        const prior = continuation && run.inventory?.revision === page.revision ? run.inventory : undefined;
        const cases = new Map(EffectArray.map(prior?.cases ?? [], candidate => [candidate.id, candidate]));
        for (const candidate of page.cases) cases.set(candidate.id, candidate);
        const next: CorpusRun = {
          ...run,
          auditNote: undefined,
          inventory: {
            ...page,
            records: [...(prior?.records ?? []), ...page.records],
            cases: [...cases.values()],
            gaps: [
              ...new Set([
                ...EffectArray.filter(prior?.gaps ?? [], gap => gap !== 'inventory-page-incomplete'),
                ...page.gaps,
              ]),
            ],
          },
        };
        const stored = yield* writeCorpusRun(config, next).pipe(
          Effect.as(true),
          Effect.catchTag('CorpusJournalCapacity', () => Effect.succeed(false)),
        );
        if (!stored) {
          const paused = {...run, auditNote: 'Journal storage limit reached. Start a new run with a narrower scope.'};
          yield* writeCorpusRun(config, paused, 0);
          return paused;
        }
        run = next;
        continuation = page.continuation;
        if (!drain || !continuation || (yield* Clock.currentTimeMillis) >= deadline) break;
      }
      return run;
    }),
  );
});

function readyInventory(run: CorpusRun): CorpusInventory {
  if (run.auditNote) throw runError(run.auditNote);
  if (!run.inventory || run.inventory.continuation) throw runError('Finish the corpus audit before review or apply.');
  return run.inventory;
}

function attemptKey(caseId: string, revision: string) {
  return `${caseId}:${revision}`;
}

function corpusDecisionKey(decision: CorpusDecision) {
  return `${attemptKey(decision.caseId, decision.evidenceRevision)}:${sha256HexSync(JSON.stringify(decision))}`;
}

function corpusRecoveryInstruction(run: CorpusRun) {
  const decisionKey = run.inFlight && corpusDecisionKey(run.inFlight);
  if (
    EffectArray.some(
      run.results,
      result => result.decisionKey === decisionKey && result.detail === CORPUS_LEGACY_ARCHIVE_HOLD,
    )
  )
    return CORPUS_LEGACY_ARCHIVE_HOLD;
  return `A private change needs recovery. Run threadnote context corpus apply --run ${run.id} --json before refreshing the audit.`;
}

function resultCaseKey(result: CorpusRun['results'][number]) {
  return attemptKey(result.caseId, result.evidenceRevision);
}

function automaticCorpusDecisions(candidate: CorpusCase): readonly CorpusDecision[] {
  const base = {
    caseId: candidate.id,
    evidenceRevision: candidate.revision,
    support: [],
    rationale: 'Exact inventory evidence.',
  };
  if (candidate.kind === 'duplicate') {
    return EffectArray.map(candidate.uris.slice(1), targetUri => ({...base, action: 'archive', targetUri}));
  }
  if (candidate.kind === 'move' && candidate.destination)
    return [{...base, action: 'move', destination: candidate.destination}];
  if (candidate.kind === 'health' && candidate.category === 'handoff-completion-unverified')
    return [
      {...base, action: 'defer', rationale: candidate.details?.[0] ?? 'Exact completion evidence is unavailable.'},
    ];
  if (candidate.kind === 'health' && candidate.category && trackedRepairCategories.has(candidate.category)) {
    return [{...base, action: 'repair'}];
  }
  return [];
}

export const reviewCorpusRun = Effect.fn('corpus.review')(function* (config: RuntimeConfig, id: string) {
  return yield* withCorpusRunLock(
    config,
    id,
    Effect.gen(function* () {
      let run = yield* readCorpusRun(config, id);
      const inventory = yield* Effect.try(() => readyInventory(run));
      const providers = yield* corpusJudgmentProvider(config, run.grant);
      const known = new Set(EffectArray.map(run.attempts, item => attemptKey(item.caseId, item.revision)));
      const deferred = new Set(
        EffectArray.map(
          EffectArray.filter(run.results, item => item.status === 'deferred'),
          resultCaseKey,
        ),
      );
      const settled = new Set(
        EffectArray.map(
          EffectArray.filter(run.results, item => item.status !== 'deferred'),
          resultCaseKey,
        ),
      );
      const recordsByUri = new Map(EffectArray.map(inventory.records, record => [record.uri, record]));
      const activeUris = new Set<string>();
      const jobs = [];
      const deadline = (yield* Clock.currentTimeMillis) + CORPUS_REVIEW_LIMITS.elapsedMs;
      for (const candidate of interleaveCorpusReviewCases(inventory.cases)) {
        if (jobs.length >= CORPUS_REVIEW_LIMITS.calls || (yield* Clock.currentTimeMillis) >= deadline) break;
        const key = attemptKey(candidate.id, candidate.revision);
        if (
          candidate.category === 'citation-unknown' ||
          candidate.category === 'citation-missing' ||
          candidate.category === 'completed-handoff' ||
          candidate.category === 'completed-workflow-scaffolding' ||
          candidate.category === 'handoff-completion-unverified' ||
          (automaticCorpusDecisions(candidate).length && !deferred.has(key)) ||
          known.has(key) ||
          settled.has(key)
        )
          continue;
        if (EffectArray.some(candidate.uris, uri => activeUris.has(uri))) continue;
        const records = EffectArray.flatMap(candidate.uris, uri => {
          const record = recordsByUri.get(uri);
          return record ? [record] : [];
        });
        if (
          records.length !== candidate.uris.length ||
          !records.length ||
          EffectArray.some(records, record => record.protected)
        )
          continue;
        const remote = providers.remote?.allowed(records) ? providers.remote : undefined;
        if (!remote && !providers.local) continue;
        const committedSource = yield* readCorpusCommittedSource(inventory, candidate);
        if (candidate.sourcePath && !committedSource) continue;
        const provider =
          remote && (!committedSource || remote.allowsCode?.(committedSource)) ? remote : providers.local;
        if (!provider) continue;
        const evidence = yield* readCorpusEvidence(config, inventory, candidate);
        const {selected} = corpusWorkerPacket(candidate, evidence, committedSource);
        const covered = new Set(
          EffectArray.map(
            EffectArray.filter(selected, item => item.kind !== 'code'),
            item => item.uri,
          ),
        );
        if (EffectArray.some(candidate.uris, uri => !covered.has(uri))) continue;
        if (candidate.sourcePath && !EffectArray.some(selected, fragment => fragment.kind === 'code')) continue;
        jobs.push({provider, candidate, records, evidence, committedSource, key});
        for (const uri of candidate.uris) activeUris.add(uri);
      }
      const reviewNote = jobs.length
        ? undefined
        : 'No new judgments are eligible. Check the audit, case evidence, and approved provider capacity.';
      run = {...run, reviewNote};
      yield* writeCorpusRun(config, run);
      const journal = yield* Semaphore.make(1);
      yield* runCorpusReviewJobs(jobs, job =>
        Effect.gen(function* () {
          const reserved = yield* journal.withPermit(
            Effect.gen(function* () {
              if ((yield* Clock.currentTimeMillis) >= deadline) return false;
              const attempt: CorpusAttempt = {
                caseId: job.candidate.id,
                revision: job.candidate.revision,
                model: job.provider.model,
                reservedInputBytes: CORPUS_REVIEW_LIMITS.packetBytes,
                reservedOutputTokens: CORPUS_REVIEW_LIMITS.outputTokens,
              };
              run = {...run, attempts: [...run.attempts, attempt]};
              yield* writeCorpusRun(config, run);
              return true;
            }),
          );
          if (!reserved) return;
          const result = yield* judgeCorpusCase(
            job.provider,
            job.candidate,
            job.records,
            job.evidence,
            deadline,
            job.committedSource,
          );
          yield* journal.withPermit(
            Effect.gen(function* () {
              run = {
                ...run,
                attempts: EffectArray.map(run.attempts, item =>
                  attemptKey(item.caseId, item.revision) === job.key ? {...item, result} : item,
                ),
              };
              yield* writeCorpusRun(config, run);
            }),
          );
        }),
      );
      return run;
    }),
  );
});

const LeadDecisions = Schema.Array(
  Schema.Struct({...CorpusDecisionSchema.fields, target: Schema.optionalKey(Digest)}),
).check(Schema.isMaxLength(64));

function corpusTarget(candidate: CorpusCase, uri: string) {
  return sha256HexSync(JSON.stringify([candidate.id, candidate.revision, uri]));
}

const executeCorpusAction = Effect.fn('corpus.executeAction')(function* (
  config: RuntimeConfig,
  run: CorpusRun,
  inventory: CorpusInventory,
  candidate: CorpusCase,
  decision: CorpusDecision,
  evidence: readonly CorpusEvidence[],
) {
  const identity = {
    caseId: candidate.id,
    evidenceRevision: candidate.revision,
    decisionKey: corpusDecisionKey(decision),
  };
  const changesContent = decision.action !== 'keep' && decision.action !== 'defer';
  let inFlight: CorpusDecision | undefined;
  let operationId: string | undefined;
  let result: CorpusRunResult;
  if (!changesContent) {
    result = {status: decision.action === 'keep' ? 'unchanged' : 'deferred', detail: decision.rationale};
  } else {
    if (!run.inFlight) {
      // The compact result is at most this row plus an array separator, even if recovery retains the intent.
      const maxCompactRow = {
        ...identity,
        status: 'unchanged',
        detail: COMPACT_RESULT_DETAIL,
        proposal: {proposalId: EffectString.repeat(64)('0')},
        operationId: EffectString.repeat(64)('0'),
      };
      const reserve = AUDIT_NOTE_RESERVE_BYTES + utf8.encode(JSON.stringify(maxCompactRow)).length + 1;
      yield* writeCorpusRun(config, {...run, inFlight: decision}, reserve);
    }
    const input = {
      runId: run.id,
      case: candidate,
      decision,
      inventory,
      scope: run.scope,
      callerCwd: run.callerCwd,
      evidence,
    };
    const outcome = yield* applyCorpusDecision(config, input).pipe(Effect.result);
    if (outcome._tag === 'Success') {
      const {status, detail, uris} = outcome.success;
      if (status === 'applied') operationId = outcome.success.operationId;
      result = {
        status,
        detail,
        uris,
        proposal: status === 'proposed' ? {proposalId: outcome.success.proposal.proposalId} : undefined,
      };
    } else {
      const canRefresh = Schema.is(CorpusChangeError)(outcome.failure) && outcome.failure.staleBeforeWrite === true;
      if (!canRefresh && (yield* hasPendingCorpusMutation(config, input))) inFlight = decision;
      result = {
        status: 'deferred',
        detail: Schema.is(CorpusChangeError)(outcome.failure)
          ? outcome.failure.message
          : 'Apply could not verify this action. Check the exact case evidence.',
      };
    }
  }
  const previous = EffectArray.filter(run.results, item => item.decisionKey !== identity.decisionKey);
  const next = (row: CorpusRunResult): CorpusRun => ({
    ...run,
    inFlight,
    results: [...previous, {...row, ...identity, operationId}],
  });
  const detailed = next(result);
  const write = writeCorpusRun(config, detailed).pipe(Effect.as(detailed));
  if (!changesContent) return yield* write;
  return yield* write.pipe(
    Effect.catchTag('CorpusJournalCapacity', () => {
      const compact = next({
        status: result.status,
        detail: COMPACT_RESULT_DETAIL,
        proposal: result.proposal,
      });
      // Previously prepared intents have only the ordinary reserve. A verified result can use that space.
      return writeCorpusRun(config, compact, 0).pipe(Effect.as(compact));
    }),
  );
});

const recoverCorpusAction = Effect.fn('corpus.recoverAction')(function* (
  config: RuntimeConfig,
  run: CorpusRun,
  inventory: CorpusInventory,
  decision: CorpusDecision,
) {
  const candidate = Option.getOrUndefined(
    EffectArray.findFirst(
      inventory.cases,
      item => item.id === decision.caseId && item.revision === decision.evidenceRevision,
    ),
  );
  if (!candidate)
    return yield* runError('The prior case revision is unavailable. Preserve the corpus journal for recovery.');
  const prepared = yield* hasPendingCorpusMutation(config, {runId: run.id, case: candidate, decision});
  const evidence = prepared
    ? []
    : [
        ...(yield* readCorpusEvidence(config, inventory, candidate)),
        ...((yield* readCorpusCommittedSource(inventory, candidate))?.evidence ?? []),
      ];
  return yield* executeCorpusAction(config, run, inventory, candidate, decision, evidence);
});

export const applyCorpusRun = Effect.fn('corpus.apply')(function* (
  config: RuntimeConfig,
  id: string,
  decisionsFile?: string,
) {
  return yield* withCorpusRunLock(
    config,
    id,
    Effect.gen(function* () {
      let run = yield* readCorpusRun(config, id);
      if (run.mode !== 'apply')
        return yield* runError('An audit-only run cannot apply changes. Begin an explicitly authorized apply run.');
      const inventory = yield* Effect.try(() => readyInventory(run));
      if (run.inFlight) return yield* recoverCorpusAction(config, run, inventory, run.inFlight);
      const input = decisionsFile
        ? yield* readBoundedJson(decisionsFile, CORPUS_MAX_DECISIONS_FILE_BYTES).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(LeadDecisions, {onExcessProperty: 'error'})),
            Effect.mapError(() => runError('The lead decision file does not match the bounded decision schema.')),
          )
        : [];
      const lead = new Map<string, CorpusDecision>();
      let stale = 0;
      const rejected = new Set<string>();
      const existingLead = new Map(
        EffectArray.map(run.leadDecisions ?? [], item => [attemptKey(item.caseId, item.evidenceRevision), item]),
      );
      for (const {target, ...item} of input) {
        if (lead.has(item.caseId)) return yield* runError('The lead decision file repeats a case.');
        const candidate = Option.getOrUndefined(
          EffectArray.findFirst(inventory.cases, value => value.id === item.caseId),
        );
        if (!candidate || item.evidenceRevision !== candidate.revision) {
          stale++;
          if (candidate) rejected.add(candidate.id);
          continue;
        }
        if (target === undefined) {
          lead.set(item.caseId, item);
          continue;
        }
        const targetUri = Option.getOrUndefined(
          EffectArray.findFirst(candidate.uris, uri => corpusTarget(candidate, uri) === target),
        );
        if (!targetUri || item.targetUri !== undefined)
          return yield* runError('The target must identify one source in the current case revision.');
        lead.set(item.caseId, {...item, targetUri});
      }
      if (stale) {
        run = {...run, reviewNote: `Skipped ${stale} stale lead decisions. Review the current case revisions.`};
        yield* writeCorpusRun(config, run);
      }
      const completed = new Set(
        EffectArray.map(
          EffectArray.filter(run.results, result => result.status !== 'deferred'),
          result => result.decisionKey,
        ),
      );
      const protectedUris = new Set(
        EffectArray.map(
          EffectArray.filter(inventory.records, record => record.protected),
          record => record.uri,
        ),
      );
      const isWorkflowArchive = (candidate: CorpusCase) => candidate.category === 'completed-workflow-scaffolding';
      const isOrdinaryHandoff = (candidate: CorpusCase) =>
        candidate.category === 'completed-handoff' && candidate.feature === undefined;
      const workflowArchives = EffectArray.filter(inventory.cases, isWorkflowArchive);
      const ordinaryHandoffs = EffectArray.filter(inventory.cases, isOrdinaryHandoff);
      const otherCases = EffectArray.filter(
        inventory.cases,
        candidate => !isWorkflowArchive(candidate) && !isOrdinaryHandoff(candidate),
      );
      const ordinarySurvivors = new Set<string>();
      for (const candidate of ordinaryHandoffs) {
        const previous = existingLead.get(attemptKey(candidate.id, candidate.revision));
        if (previous?.preservation !== undefined && completed.has(corpusDecisionKey(previous)))
          ordinarySurvivors.add(previous.preservation.uri);
      }
      for (const candidate of [...workflowArchives, ...ordinaryHandoffs, ...otherCases]) {
        if (rejected.has(candidate.id)) continue;
        const key = attemptKey(candidate.id, candidate.revision);
        // All worker outcomes are recommendations. Exact operations use the CLI's own authority.
        const selected = lead.get(candidate.id) ?? existingLead.get(key);
        const changesContent = selected && selected.action !== 'keep' && selected.action !== 'defer';
        const committedSource = changesContent ? yield* readCorpusCommittedSource(inventory, candidate) : undefined;
        const evidence = changesContent
          ? [...(yield* readCorpusEvidence(config, inventory, candidate)), ...(committedSource?.evidence ?? [])]
          : [];
        const sourceAvailable = !changesContent || !candidate.sourcePath || committedSource !== undefined;
        const valid = selected && sourceAvailable ? validateCorpusDecision(candidate, evidence, selected) : undefined;
        const mutationSubjects = candidate.kind === 'health' ? candidate.uris.slice(0, 1) : candidate.uris;
        const decisions = selected
          ? valid
            ? [valid]
            : []
          : EffectArray.some(mutationSubjects, uri => protectedUris.has(uri))
            ? []
            : automaticCorpusDecisions(candidate);
        if (selected && !valid) {
          const decisionKey = `${candidate.id}:${candidate.revision}:invalid`;
          run = {
            ...run,
            results: [
              ...EffectArray.filter(run.results, item => item.decisionKey !== decisionKey),
              {
                status: 'deferred',
                detail: 'The decision evidence is stale or unsupported. Refresh this case.',
                caseId: candidate.id,
                evidenceRevision: candidate.revision,
                decisionKey,
              },
            ],
          };
          yield* writeCorpusRun(config, run);
        }
        for (const decision of decisions) {
          const decisionKey = corpusDecisionKey(decision);
          if (completed.has(decisionKey)) continue;
          if (
            decision.action !== 'keep' &&
            decision.action !== 'defer' &&
            decision.action !== 'propose-publication' &&
            EffectArray.some(
              decision.action === 'consolidate' || isWorkflowArchive(candidate)
                ? candidate.uris
                : [decision.targetUri ?? candidate.uris[0]],
              uri => ordinarySurvivors.has(uri),
            )
          ) {
            run = yield* executeCorpusAction(
              config,
              run,
              inventory,
              candidate,
              {
                caseId: candidate.id,
                evidenceRevision: candidate.revision,
                action: 'defer',
                support: [],
                rationale: 'This change affects a memory that preserves an archived handoff in this run.',
              },
              [],
            );
            continue;
          }
          if (selected && existingLead.get(key) !== decision) {
            existingLead.set(key, decision);
            run = {...run, leadDecisions: [...existingLead.values()]};
            yield* writeCorpusRun(config, run);
          }
          run = yield* executeCorpusAction(config, run, inventory, candidate, decision, evidence);
          if (run.inFlight) return run;
          if (
            isOrdinaryHandoff(candidate) &&
            decision.preservation !== undefined &&
            run.results.at(-1)?.status === 'applied'
          )
            ordinarySurvivors.add(decision.preservation.uri);
        }
      }
      return run;
    }),
  );
});

function corpusResultHistory(config: RuntimeConfig, results: readonly CorpusRun['results'][number][]) {
  const ids = [
    ...new Set(
      EffectArray.flatMap(results, result =>
        result.status === 'applied' && result.operationId ? [result.operationId] : [],
      ),
    ),
  ];
  return Effect.forEach(ids, id => readCorpusWorkflowHistoryIndex(config, id), {concurrency: 4}).pipe(
    Effect.map(EffectArray.flatten),
  );
}

export const corpusCaseHistory = Effect.fn('corpus.history')(function* (
  config: RuntimeConfig,
  id: string,
  caseId: string,
) {
  const run = yield* readCorpusRun(config, id);
  return yield* corpusResultHistory(
    config,
    EffectArray.filter(run.results, result => result.caseId === caseId),
  );
});

export const corpusRunStatus = Effect.fn('corpus.status')(function* (
  config: RuntimeConfig,
  id: string,
  options: {
    readonly cursor?: number;
    readonly caseId?: string;
    readonly evidenceCursor?: number;
    readonly kind?: string;
    readonly category?: string;
    readonly state?: string;
  } = {},
) {
  const run = yield* readCorpusRun(config, id);
  const cursor = options.cursor ?? 0;
  const evidenceCursor = options.evidenceCursor ?? 0;
  if (!EffectArray.every([cursor, evidenceCursor], value => Number.isSafeInteger(value) && value >= 0))
    return yield* runError('Use a nonnegative corpus cursor.');
  const inventory = run.inventory;
  const cases = inventory?.cases ?? [];
  const selectedCase = options.caseId
    ? Option.getOrUndefined(EffectArray.findFirst(cases, item => item.id === options.caseId))
    : undefined;
  if (options.caseId && !selectedCase) return yield* runError('The case is unavailable in this run.');
  const resultsByCase = new Map<string, CorpusRun['results'][number][]>();
  for (const result of run.results) {
    const key = resultCaseKey(result);
    const previous = resultsByCase.get(key) ?? [];
    previous.push(result);
    resultsByCase.set(key, previous);
  }
  const attemptsByCase = new Map(EffectArray.map(run.attempts, item => [attemptKey(item.caseId, item.revision), item]));
  const entries = EffectArray.map(cases, candidate => {
    const key = attemptKey(candidate.id, candidate.revision);
    const results = resultsByCase.get(key) ?? [];
    const attempt = attemptsByCase.get(key);
    const state =
      results.at(-1)?.status ??
      (attempt?.result?.decision ? 'recommended' : attempt?.result?.status) ??
      (attempt ? 'outcome-unknown' : 'pending');
    return {candidate, results, attempt, state};
  });
  const counts = new Map<string, {kind: CorpusCase['kind']; category?: string; state: string; count: number}>();
  for (const {candidate, state} of entries) {
    const {kind, category} = candidate;
    const key = JSON.stringify([kind, category, state]);
    const count = (counts.get(key)?.count ?? 0) + 1;
    counts.set(key, {kind, category, state, count});
  }
  const matches = selectedCase
    ? EffectArray.filter(entries, ({candidate}) => candidate === selectedCase)
    : EffectArray.filter(
        entries,
        ({candidate, state}) =>
          (options.kind === undefined || candidate.kind === options.kind) &&
          (options.category === undefined || candidate.category === options.category) &&
          (options.state === undefined || state === options.state),
      );
  const recordsByUri = new Map(EffectArray.map(inventory?.records ?? [], record => [record.uri, record]));
  const rows = yield* Effect.forEach(
    selectedCase ? matches : matches.slice(cursor, cursor + CASE_PAGE_SIZE),
    ({candidate, results, attempt, state}) =>
      Effect.gen(function* () {
        const resultUris = EffectArray.flatten(
          yield* Effect.forEach(results, item =>
            item.uris !== undefined
              ? Effect.succeed(item.uris)
              : item.operationId
                ? readCorpusOperationDestinations(config, candidate, item.operationId).pipe(
                    Effect.orElseSucceed(() => []),
                  )
                : Effect.succeed([]),
          ),
        );
        const uris = [...new Set(resultUris.length ? resultUris : candidate.uris)];
        const memories = yield* Effect.forEach(
          uris,
          uri =>
            Effect.gen(function* () {
              const record = recordsByUri.get(uri);
              const link = yield* resolveCorpusMemoryLink(config, uri, record?.title);
              return {
                ...link,
                target: candidate.uris.includes(uri) ? corpusTarget(candidate, uri) : undefined,
                bodyBytes: record?.bodyBytes,
                documentBytes: record?.documentBytes,
                protected: record?.protected,
                historicalWorkflow: record?.historicalWorkflow,
              };
            }),
          {concurrency: 4},
        );
        const workflowHistory = yield* corpusResultHistory(config, results).pipe(Effect.orElseSucceed(() => []));
        const preservationCandidates =
          selectedCase && inventory && corpusRequiresPreservation(candidate.category)
            ? yield* Effect.forEach(
                EffectArray.filter(inventory.records, record =>
                  isCorpusPreservationCandidate(config, candidate, record, recordsByUri.get(candidate.uris[0])?.topic),
                ).slice(0, 8),
                record =>
                  resolveCorpusMemoryLink(config, record.uri, record.title).pipe(
                    Effect.map(link => ({...link, uri: record.uri, revision: record.contentHash})),
                  ),
              )
            : undefined;
        const specifications =
          selectedCase && candidate.specifications
            ? yield* Effect.forEach(candidate.specifications, spec =>
                resolveCorpusMemoryLink(config, spec.uri, recordsByUri.get(spec.uri)?.title).pipe(
                  Effect.map(link => ({...link, ...spec})),
                ),
              )
            : undefined;
        return {
          caseId: candidate.id,
          kind: candidate.kind,
          evidenceRevision: candidate.revision,
          category: candidate.category,
          feature: candidate.feature,
          destination: candidate.destination,
          details: candidate.details && EffectArray.map(candidate.details, corpusReportDetail),
          memories,
          preservationCandidates,
          specifications,
          workflowHistory,
          proposedDecision: attempt?.result?.decision && {
            ...attempt.result.decision,
            targetUri: undefined,
            rationale: corpusReportDetail(attempt.result.decision.rationale),
          },
          state,
          reviewElapsedMs: attempt?.result?.elapsedMs,
          results: EffectArray.map(results, item => ({
            status: item.status,
            detail: corpusReportDetail(item.detail),
            proposal: item.proposal,
          })),
        };
      }),
    {concurrency: 4},
  );
  const committedSource =
    selectedCase && inventory ? yield* readCorpusCommittedSource(inventory, selectedCase) : undefined;
  const evidence = [
    ...(selectedCase && inventory ? yield* readCorpusEvidence(config, inventory, selectedCase) : []),
    ...(committedSource?.evidence ?? []),
  ];
  const evidencePage = yield* Effect.forEach(
    evidence.slice(evidenceCursor, evidenceCursor + EVIDENCE_PAGE_SIZE),
    fragment =>
      Effect.gen(function* () {
        const memory = yield* resolveCorpusMemoryLink(config, fragment.uri, recordsByUri.get(fragment.uri)?.title);
        return {
          id: fragment.id,
          revision: fragment.revision,
          content: fragment.content,
          memory: {...memory, target: selectedCase && corpusTarget(selectedCase, fragment.uri)},
          kind: fragment.kind,
          sourcePath: fragment.sourcePath,
          fromByte: fragment.fromByte,
        };
      }),
    {concurrency: 4},
  );
  return {
    runId: id,
    mode: run.mode,
    scope: {
      projects: run.scope.projects,
      teams: run.scope.teams,
      bodyTargetBytes: run.scope.bodyTargetBytes,
      activeFeatures: run.scope.activeFeatures,
    },
    inventoryRevision: inventory?.revision,
    complete: !run.auditNote && (inventory?.complete ?? false),
    auditNote: run.auditNote,
    recovery: run.inFlight && {
      caseId: run.inFlight.caseId,
      evidenceRevision: run.inFlight.evidenceRevision,
      instruction: corpusRecoveryInstruction(run),
    },
    auditContinuation: Boolean(inventory?.continuation),
    records: inventory?.records.length ?? 0,
    namespaces: [...new Set(EffectArray.map(inventory?.records ?? [], record => record.project))].sort(),
    recordsOverBodyTarget: EffectArray.filter(
      inventory?.records ?? [],
      record => record.bodyBytes > (run.scope.bodyTargetBytes ?? DEFAULT_BODY_TARGET_BYTES),
    ).length,
    protectedRecords: EffectArray.filter(inventory?.records ?? [], record => record.protected).length,
    workflows: inventory?.workflows,
    historicalWorkflowRecords: EffectArray.filter(
      inventory?.records ?? [],
      record => record.status === 'active' && record.historicalWorkflow === true,
    ).length,
    caseCount: cases.length,
    matchedCaseCount: matches.length,
    caseCounts: [...counts.values()],
    gaps: EffectArray.map(inventory?.gaps ?? [], corpusReportDetail),
    sources: inventory?.sources ?? [],
    nextCursor: !selectedCase && cursor + CASE_PAGE_SIZE < matches.length ? cursor + CASE_PAGE_SIZE : undefined,
    cases: rows,
    evidence: evidencePage,
    committedSource: committedSource && {path: committedSource.path, commit: committedSource.commit},
    evidenceNote:
      selectedCase?.sourcePath && !committedSource
        ? 'The pinned source is unavailable. Refresh the audit before deciding this code claim.'
        : selectedCase && !evidence.length
          ? 'No matching current evidence is available for this case.'
          : undefined,
    nextEvidenceCursor:
      evidenceCursor + EVIDENCE_PAGE_SIZE < evidence.length ? evidenceCursor + EVIDENCE_PAGE_SIZE : undefined,
    review: {
      note: run.reviewNote,
      attempts: run.attempts.length,
      limits: CORPUS_REVIEW_LIMITS,
      inputBytesReserved: EffectArray.reduce(run.attempts, 0, (total, item) => total + item.reservedInputBytes),
      outputTokensReserved: EffectArray.reduce(run.attempts, 0, (total, item) => total + item.reservedOutputTokens),
      usageUnknown: EffectArray.filter(
        run.attempts,
        item => item.result?.inputTokens === undefined || item.result.outputTokens === undefined,
      ).length,
      inputTokens: EffectArray.reduce(run.attempts, 0, (total, item) => total + (item.result?.inputTokens ?? 0)),
      outputTokens: EffectArray.reduce(run.attempts, 0, (total, item) => total + (item.result?.outputTokens ?? 0)),
    },
  };
});
