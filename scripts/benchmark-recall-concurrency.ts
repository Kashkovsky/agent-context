import {loadavg} from 'node:os';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {getDefaultEnvironment, StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import * as BunServices from '@effect/platform-bun/BunServices';
import {Array as EffectArray, Console, Effect, FileSystem, Layer, Option, Path, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {SystemInfo} from '@threadnote/platform/system';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {THREADNOTE_STORAGE_LAYOUT_VERSION} from '@threadnote/store/layout';
import {provideScriptLayer, ScriptError} from './effect/errors.js';
import {hasScriptHelpFlag, markFailure, printJson, scriptArguments} from './effect/script.js';
import {ScriptCommandExecutorLayer, ScriptSystemInfoLayer} from './effect/system-layer.js';

const DEFAULTS = {
  callTimeoutMilliseconds: 180_000,
  concurrency: 8,
  documents: 15_000,
  query: 'recall context lexical ranking worker latency under concurrent calls',
  rounds: 3,
  singles: 5,
} as const;
const MINIMUM_SINGLES = 5;
const MINIMUM_ROUNDS = 3;
const WARM_CALLS = 2;
const PROJECT = 'threadnote';
const SYNTHETIC_USER = 'benchmark';
const LOG_SETTLE_MILLISECONDS = 10_000;
const INDEX_REBUILD_TIMEOUT_MILLISECONDS = 30 * 60_000;
const STDERR_TAIL_CHARACTERS = 2_000;

const HELP = `Measure how recall_context calls queue inside one Threadnote MCP server process.

Usage: bun run bench:recall:concurrency -- [options]

Options (each takes one value):
  --home <path>              Use an existing LOCAL COPY of a Threadnote home instead of a synthetic one.
                             WARNING: the run writes logs and index files into this folder. It must be a copy.
                             The script refuses ~/.threadnote, the THREADNOTE_HOME value, and any folder that
                             contains or sits inside either. The operator deletes the copy after the run.
                             Before it measures, the run rebuilds the copy's lexical and vector indexes with the
                             measured server ('index rebuild'). A copy keeps the scope of its source home, so
                             without the rebuild its ready reads find no compatible snapshot and measure no work.
                             Default: a temporary synthetic home that the script deletes itself.
  --documents <n>            Synthetic home only: lexical memory documents to create. Default ${DEFAULTS.documents}.
  --binary <path>            Run the server from this compiled standalone binary. Build it with
                             'bun run build:release': plain 'bun run build' omits dist/runtime/vector-reader, so
                             semantic retrieval fails and refine passes do not run. Run the binary from its dist
                             folder. Default: source mode, which is slower to start.
  --sub-phases <check|ignore>
                             'ignore' accepts a binary from an older checkout that logs no lexical sub-phases,
                             for example a baseline. Its sub-phase columns are then zero. Default check.
  --singles <n>              Single-call samples, at least ${MINIMUM_SINGLES}. Default ${DEFAULTS.singles}.
  --rounds <n>               Rounds of concurrent calls, at least ${MINIMUM_ROUNDS}. Default ${DEFAULTS.rounds}.
  --concurrency <n>          Concurrent calls per round. Default ${DEFAULTS.concurrency}.
  --query <text>             Recall query. Default: a fixed technical query.
  --call-timeout-ms <n>      Per-call timeout in milliseconds. Default ${DEFAULTS.callTimeoutMilliseconds}.
  --help, -h                 Show this text.

Sequence: ${WARM_CALLS} warm calls, then the single calls, then the concurrent rounds. The 1-minute load average
is printed before each group. The summary holds only timings and counts, never memory text.
Exit code is non-zero when fewer production-log entries than calls are found.`;

const BASE_WORDS = EffectString.split(' ')(
  'recall context lexical ranking worker index memory handoff decision project query semantic vector embedding ' +
    'candidate score threshold snapshot generation boundary process stdout schema decode parent child latency ' +
    'concurrent queue timeout deadline cleanup owned group signal cancellation budget output limit bytes sqlite ' +
    'posting rows statement terms document corpus refresh stale ready directory maintenance wake demand revision ' +
    'graph code source symbol import module package bazel target generate install global release patch version ' +
    'agent skill hook session transcript review closeout publish share team default private preference durable ' +
    'effect layer service fiber scope interrupt exit cause error typed failure retry schedule clock test vitest ' +
    'manager browser server client protocol tool call result warning remediation status health audit repair apply ' +
    'benchmark measure timing phase invocation finished started production log entry rotate lock file system home',
);
const syllables = EffectString.split(' ')(
  'ka ro mi te su ven dal pri o lin gar bo xe na zu fi hal tor wen yas dre kol mur pe sa',
);

interface Options {
  readonly binary: string | undefined;
  readonly callTimeoutMilliseconds: number;
  readonly concurrency: number;
  readonly documents: number;
  readonly home: string | undefined;
  readonly query: string;
  readonly rounds: number;
  readonly singles: number;
  readonly subPhases: 'check' | 'ignore';
}

/** Reports unknown flags, missing values and invalid numbers as separate errors. */
function parseOptions(args: readonly string[]): Options {
  let binary: string | undefined;
  let home: string | undefined;
  let query: string = DEFAULTS.query;
  let callTimeoutMilliseconds: number = DEFAULTS.callTimeoutMilliseconds;
  let concurrency: number = DEFAULTS.concurrency;
  let documents: number = DEFAULTS.documents;
  let rounds: number = DEFAULTS.rounds;
  let singles: number = DEFAULTS.singles;
  let subPhases: 'check' | 'ignore' = 'check';
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    const known = [
      '--binary',
      '--call-timeout-ms',
      '--concurrency',
      '--documents',
      '--home',
      '--query',
      '--rounds',
      '--singles',
      '--sub-phases',
    ];
    if (!known.includes(flag))
      throw ScriptError.make({message: `Unknown flag ${flag}. Use --help to list the options.`});
    if (value === undefined || EffectString.startsWith('--')(value))
      throw ScriptError.make({message: `Missing value for ${flag}.`});
    const integer = () => {
      const parsed = Number(value);
      if (!/^\d+$/u.test(value) || !Number.isSafeInteger(parsed) || parsed < 1)
        throw ScriptError.make({message: `Invalid number for ${flag}: expected a positive integer.`});
      return parsed;
    };
    switch (flag) {
      case '--binary':
        binary = value;
        break;
      case '--home':
        home = value;
        break;
      case '--query':
        query = value;
        break;
      case '--call-timeout-ms':
        callTimeoutMilliseconds = integer();
        break;
      case '--concurrency':
        concurrency = integer();
        break;
      case '--documents':
        documents = integer();
        break;
      case '--rounds':
        rounds = integer();
        break;
      case '--singles':
        singles = integer();
        break;
      case '--sub-phases':
        if (value !== 'check' && value !== 'ignore')
          throw ScriptError.make({message: '--sub-phases must be check or ignore.'});
        subPhases = value;
        break;
    }
  }
  if (singles < MINIMUM_SINGLES) throw ScriptError.make({message: `--singles must be at least ${MINIMUM_SINGLES}.`});
  if (rounds < MINIMUM_ROUNDS) throw ScriptError.make({message: `--rounds must be at least ${MINIMUM_ROUNDS}.`});
  return {binary, callTimeoutMilliseconds, concurrency, documents, home, query, rounds, singles, subPhases};
}

/** Small deterministic generator; the corpus must be the same on every run. */
function makeRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function tailWord(index: number): string {
  let value = index;
  let word = '';
  do {
    word += syllables[value % syllables.length];
    value = Math.floor(value / syllables.length);
  } while (value > 0);
  return word;
}

/** Zipf-like draw: common domain words dominate; a long tail of rare words fills the vocabulary. */
function documentBody(random: () => number): string {
  const words = 90 + Math.floor(random() * 260);
  const out: string[] = [];
  for (let index = 0; index < words; index += 1) {
    out.push(
      random() < 0.55
        ? BASE_WORDS[Math.floor(random() * random() * BASE_WORDS.length)]
        : tailWord(Math.floor(random() * random() * 6_000)),
    );
    if (index % 18 === 17) out.push('.\n');
  }
  return EffectString.replaceAll(' .', '.')(EffectArray.join(out, ' '));
}

function writeSyntheticHome(home: string, documents: number) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.join(home, 'data', 'local', 'user', SYNTHETIC_USER, 'memories', 'durable', 'projects', PROJECT);
    yield* fs.makeDirectory(root, {recursive: true});
    yield* fs.writeFileString(
      path.join(home, 'layout.json'),
      `${JSON.stringify({createdBy: 'threadnote', version: THREADNOTE_STORAGE_LAYOUT_VERSION})}\n`,
    );
    const random = makeRandom(20_261_209);
    yield* Effect.forEach(
      Array.from({length: documents}, (_unused, index) => index),
      index =>
        fs.writeFileString(
          path.join(root, `memory-${index}.md`),
          formatMemoryDocument(
            'MEMORY',
            {
              kind: 'durable',
              status: 'active',
              project: PROJECT,
              topic: `${BASE_WORDS[index % BASE_WORDS.length]} ${tailWord(index)} ${BASE_WORDS[(index * 7) % BASE_WORDS.length]}`,
              memoryId: `tn_bench_${index}`,
              sourceAgentClient: 'benchmark',
              timestamp: '2026-11-04T00:00:00.000Z',
            },
            documentBody(random),
          ),
        ),
      {concurrency: 32, discard: true},
    );
    return SYNTHETIC_USER;
  });
}

function detectUser(home: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const users = EffectArray.filter(
      yield* fs.readDirectory(path.join(home, 'data', 'local', 'user')),
      name => !EffectString.startsWith('.')(name),
    );
    if (users.length !== 1) return yield* ScriptError.make({message: 'Expected exactly one local user in --home.'});
    return users[0];
  });
}

/**
 * Rebuild a home copy's indexes with the measured server. Its output can name private memory, so it is discarded and
 * a failure reports only the exit code.
 */
function rebuildCopyIndexes(
  serverCommand: (subcommand: readonly string[]) => readonly string[],
  home: string,
  cwd: string,
  env: Record<string, string>,
) {
  const [command, ...args] = serverCommand([
    '--home',
    home,
    '--manifest',
    env.THREADNOTE_MANIFEST ?? '',
    'index',
    'rebuild',
  ]);
  return Effect.tryPromise({
    try: () =>
      // The same inherited variables (HOME, USER, ...) that the MCP transport gives the measured server.
      Bun.spawn([command, ...args], {
        cwd,
        env: {...getDefaultEnvironment(), ...env},
        killSignal: 'SIGKILL',
        stderr: 'ignore',
        stdin: 'ignore',
        stdout: 'ignore',
        timeout: INDEX_REBUILD_TIMEOUT_MILLISECONDS,
      }).exited,
    catch: cause => ScriptError.make({message: 'The index rebuild of the --home copy could not start.', cause}),
  }).pipe(
    Effect.flatMap(exitCode =>
      exitCode === 0
        ? Console.error('Rebuilt the --home copy indexes with the measured server.')
        : ScriptError.make({
            message:
              `The index rebuild of the --home copy failed with exit code ${exitCode}. Its output is discarded; ` +
              'to see it, run the measured server by hand: threadnote --home <copy> index rebuild.',
          }),
    ),
  );
}

/** Refuse any home that is, contains, or sits inside the real Threadnote home or the THREADNOTE_HOME value. */
function assertNotRealHome(candidate: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const system = yield* SystemInfo;
    const environment = system.environment();
    const userHome = environment.HOME;
    if (userHome === undefined || userHome.length === 0)
      return yield* ScriptError.make({message: 'HOME is not set, so the real Threadnote home cannot be protected.'});
    const fold = (value: string) =>
      system.platform === 'darwin' || system.platform === 'win32' ? EffectString.toLowerCase(value) : value;
    const resolved = (value: string) =>
      fs.realPath(value).pipe(
        Effect.orElseSucceed(() => path.resolve(value)),
        Effect.map(fold),
      );
    const protectedHomes = EffectArray.filter(
      [path.join(userHome, '.threadnote'), environment.THREADNOTE_HOME],
      (value): value is string => value !== undefined && value.length > 0,
    );
    const target = yield* resolved(candidate);
    const within = (inner: string, outer: string) =>
      inner === outer || EffectString.startsWith(outer + path.sep)(inner);
    for (const protectedHome of protectedHomes) {
      const real = yield* resolved(protectedHome);
      if (within(target, real) || within(real, target))
        return yield* ScriptError.make({
          message: '--home must be a separate local copy, never the real Threadnote home.',
        });
    }
  });
}

const LogLine = Schema.Struct({
  durationMilliseconds: Schema.optionalKey(Schema.Finite),
  event: Schema.String,
  invocationId: Schema.String,
  operation: Schema.String,
  phaseTimings: Schema.optionalKey(
    Schema.Array(Schema.Struct({durationMilliseconds: Schema.Finite, phase: Schema.String})),
  ),
  processId: Schema.Finite,
  timestamp: Schema.String,
});
const decodeLogLine = Schema.decodeUnknownOption(Schema.fromJsonString(LogLine));

interface FinishedEntry {
  readonly durationMilliseconds: number;
  readonly phaseTimings: readonly {readonly durationMilliseconds: number; readonly phase: string}[];
  readonly startedAt: number;
}

function productionLogEntries(home: string, processId: number) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const content = yield* fs
      .readFileString(path.join(home, 'logs', 'threadnote.log'))
      .pipe(Effect.orElseSucceed(() => ''));
    const started = new Map<string, number>();
    const finished: FinishedEntry[] = [];
    for (const line of EffectString.split('\n')(content)) {
      const decoded = decodeLogLine(line);
      if (Option.isNone(decoded)) continue;
      const entry = decoded.value;
      if (entry.processId !== processId || entry.operation !== 'recall_context') continue;
      if (entry.event === 'invocation.started') started.set(entry.invocationId, Date.parse(entry.timestamp));
      if (entry.event === 'invocation.finished') {
        const duration = entry.durationMilliseconds ?? 0;
        finished.push({
          durationMilliseconds: duration,
          phaseTimings: entry.phaseTimings ?? [],
          startedAt: started.get(entry.invocationId) ?? Date.parse(entry.timestamp) - duration,
        });
      }
    }
    return EffectArray.sort(finished, (left, right) => left.startedAt - right.startedAt);
  });
}

const sumPhase = (entry: FinishedEntry, phase: string) =>
  EffectArray.reduce(
    EffectArray.filter(entry.phaseTimings, timing => timing.phase === phase),
    0,
    (total, timing) => total + timing.durationMilliseconds,
  );

interface CallMetrics {
  readonly boot: number;
  readonly decode: number;
  readonly io: number;
  readonly lexicalRanking: number;
  readonly passes: number;
  readonly residual: number;
  readonly semanticRetrieval: number;
  readonly sessionHold: number;
  readonly total: number;
  readonly work: number;
}

function callMetrics(entry: FinishedEntry): CallMetrics {
  const lexicalRanking = sumPhase(entry, 'recall.lexical-ranking');
  const boot = sumPhase(entry, 'recall.lexical-ranking.worker-boot');
  const work = sumPhase(entry, 'recall.lexical-ranking.worker-work');
  const io = sumPhase(entry, 'recall.lexical-ranking.worker-io');
  const decode = sumPhase(entry, 'recall.lexical-ranking.parent-decode');
  return {
    boot,
    decode,
    io,
    lexicalRanking,
    passes: EffectArray.filter(entry.phaseTimings, timing => timing.phase === 'recall.lexical-ranking').length,
    // The four sub-phases do not overlap; the residual is lexical-ranking time that no sub-phase explains.
    residual: lexicalRanking - boot - work - io - decode,
    semanticRetrieval: sumPhase(entry, 'recall.semantic-retrieval'),
    // Time the call held ready-read worker sessions, and so their standalone process leases. Zero without sessions.
    sessionHold: sumPhase(entry, 'recall.ready-read.session-hold'),
    total: entry.durationMilliseconds,
    work,
  };
}

function median(values: readonly number[]): number {
  const sorted = EffectArray.sort(values, (left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/** Callers pass non-empty groups only. */
const spread = (values: readonly number[]) => ({
  median: median(values),
  min: Math.min(...values),
  max: Math.max(...values),
});

function summarizeGroup(calls: readonly CallMetrics[]) {
  const pick = (select: (call: CallMetrics) => number) => spread(EffectArray.map(calls, select));
  const passes = EffectArray.map(calls, call => call.passes);
  return {
    calls: calls.length,
    passes: {min: Math.min(...passes), max: Math.max(...passes)},
    totalMs: pick(call => call.total),
    lexicalRankingMs: pick(call => call.lexicalRanking),
    workerBootMs: pick(call => call.boot),
    workerWorkMs: pick(call => call.work),
    workerIoMs: pick(call => call.io),
    parentDecodeMs: pick(call => call.decode),
    unlabeledResidualMs: pick(call => call.residual),
    semanticRetrievalMs: pick(call => call.semanticRetrieval),
    sessionHoldMs: pick(call => call.sessionHold),
  };
}

const SUB_PHASE_NAMES = [
  'recall.lexical-ranking.worker-boot',
  'recall.lexical-ranking.worker-work',
  'recall.lexical-ranking.worker-io',
  'recall.lexical-ranking.parent-decode',
];

/** A binary built from another checkout logs a different sub-phase set; its numbers would mislead. */
const subPhasesMismatch = (entries: readonly FinishedEntry[]) =>
  EffectArray.some(entries, entry => {
    const passes = EffectArray.filter(entry.phaseTimings, timing => timing.phase === 'recall.lexical-ranking').length;
    const unknown = EffectArray.some(
      entry.phaseTimings,
      timing =>
        EffectString.startsWith('recall.lexical-ranking.')(timing.phase) && !SUB_PHASE_NAMES.includes(timing.phase),
    );
    return (
      unknown ||
      EffectArray.some(
        SUB_PHASE_NAMES,
        name => EffectArray.filter(entry.phaseTimings, timing => timing.phase === name).length !== passes,
      )
    );
  });

const currentLoad = () => Number(loadavg()[0].toFixed(2));

const benchmarkRecallConcurrency = Effect.scoped(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const system = yield* SystemInfo;
    const args = yield* scriptArguments();
    if (hasScriptHelpFlag(args)) return yield* Console.log(HELP);
    const options = parseOptions(args);
    const providedHome = options.home === undefined ? undefined : path.resolve(options.home);
    if (providedHome !== undefined) {
      const isHome = yield* fs.exists(path.join(providedHome, 'layout.json'));
      if (!isHome)
        return yield* ScriptError.make({
          message: '--home does not exist or is not a Threadnote home (no layout.json found).',
        });
      yield* assertNotRealHome(providedHome);
    }
    const home = providedHome ?? (yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-recall-concurrency-'}));
    const user =
      providedHome === undefined ? yield* writeSyntheticHome(home, options.documents) : yield* detectUser(home);
    const config = {account: 'local', agentContextHome: home, user};
    const repository = path.resolve(import.meta.dirname, '..');
    const binary = options.binary === undefined ? undefined : path.resolve(options.binary);
    const serverEnvironment = {
      PATH: system.environment().PATH ?? '',
      THREADNOTE_ACCOUNT: 'local',
      THREADNOTE_AGENT_ID: 'threadnote',
      THREADNOTE_HOME: home,
      THREADNOTE_MANIFEST: path.join(home, 'seed-manifest.yaml'),
      THREADNOTE_USER: user,
    };
    const serverCommand = (subcommand: readonly string[]) =>
      binary === undefined
        ? [process.execPath, path.join(repository, 'apps', 'threadnote', 'src', 'standalone.ts'), ...subcommand]
        : [binary, ...subcommand];
    if (providedHome !== undefined) yield* rebuildCopyIndexes(serverCommand, home, repository, serverEnvironment);
    const indexed =
      providedHome === undefined
        ? yield* loadRecallIndexData(config, {forceRefresh: true, includeInactive: false})
        : undefined;

    const client = new Client({name: 'threadnote-recall-concurrency', version: '0.0.0'});
    const [command, ...commandArguments] = serverCommand(['mcp-server']);
    const transport = new StdioClientTransport({
      args: commandArguments,
      command,
      cwd: repository,
      env: serverEnvironment,
      stderr: 'pipe',
    });
    const stderrChunks: string[] = [];
    transport.stderr?.on('data', chunk => {
      stderrChunks.push(String(chunk));
      if (stderrChunks.length > 64) stderrChunks.shift();
    });
    // A provided home may hold private memory, so its server output never enters error text.
    const failureDetail = () =>
      providedHome === undefined
        ? `Server stderr tail: ${EffectString.slice(-STDERR_TAIL_CHARACTERS)(EffectArray.join(stderrChunks, ''))}`
        : 'Server stderr is withheld because --home is set.';
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => client.connect(transport),
        catch: cause => ScriptError.make({message: `MCP server did not start. ${failureDetail()}`, cause}),
      }),
      () => Effect.promise(() => transport.close()).pipe(Effect.ignore),
    );
    const processId = transport.pid;
    if (processId === null) return yield* ScriptError.make({message: 'MCP server process id is unavailable.'});

    const callRecall = () =>
      Effect.tryPromise({
        try: async (): Promise<void> => {
          const result = await client.callTool(
            {name: 'recall_context', arguments: {query: options.query, project: PROJECT, callerCwd: repository}},
            undefined,
            {timeout: options.callTimeoutMilliseconds},
          );
          if (result.isError === true) throw new Error('recall_context returned an error result');
        },
        catch: cause => ScriptError.make({message: `recall_context call failed. ${failureDetail()}`, cause}),
      });

    yield* Effect.forEach(Array.from({length: WARM_CALLS}), () => callRecall(), {discard: true});
    const loadBeforeSingles = currentLoad();
    yield* Effect.forEach(Array.from({length: options.singles}), () => callRecall(), {discard: true});
    const roundResults = yield* Effect.forEach(Array.from({length: options.rounds}), () =>
      Effect.gen(function* () {
        const loadBefore = currentLoad();
        const startedAt = performance.now();
        yield* Effect.all(
          Array.from({length: options.concurrency}, () => callRecall()),
          {concurrency: 'unbounded'},
        );
        return {loadBefore, wallMs: Math.round(performance.now() - startedAt)};
      }),
    );

    // The finished entries are written after each call returns; wait until all of them are on disk.
    const expected = WARM_CALLS + options.singles + options.rounds * options.concurrency;
    let entries = yield* productionLogEntries(home, processId);
    for (let waited = 0; entries.length < expected && waited < LOG_SETTLE_MILLISECONDS; waited += 250) {
      yield* Effect.sleep(250);
      entries = yield* productionLogEntries(home, processId);
    }
    const header = {
      schemaVersion: 1,
      server: binary === undefined ? 'source-mode (bun standalone.ts)' : 'compiled binary',
      home: providedHome === undefined ? 'synthetic-temporary' : 'provided-copy',
      indexedDocuments: indexed === undefined ? 'rebuilt-by-server' : indexed.candidates.length,
      expectedCalls: expected,
      loggedCalls: entries.length,
    };
    if (entries.length < expected) {
      yield* printJson({...header, complete: false});
      yield* markFailure();
      return;
    }
    if (binary !== undefined && options.subPhases === 'check' && subPhasesMismatch(entries)) {
      yield* printJson({...header, complete: false, reason: 'sub-phase-mismatch'});
      yield* Console.error(
        'The binary does not match this checkout: its lexical sub-phases differ from the expected set. Rebuild with bun run build:release.',
      );
      yield* markFailure();
      return;
    }
    const metrics = EffectArray.map(entries, callMetrics);
    const singleSummary = summarizeGroup(metrics.slice(WARM_CALLS, WARM_CALLS + options.singles));
    const concurrentSummary = summarizeGroup(metrics.slice(WARM_CALLS + options.singles));
    yield* printJson({
      ...header,
      complete: true,
      loadAverage1Minute: {
        beforeSingles: loadBeforeSingles,
        beforeRounds: EffectArray.map(roundResults, r => r.loadBefore),
      },
      roundWallMs: EffectArray.map(roundResults, round => round.wallMs),
      singleCalls: singleSummary,
      concurrentCalls: {concurrency: options.concurrency, rounds: options.rounds, ...concurrentSummary},
      ...(singleSummary.lexicalRankingMs.median === 0
        ? {}
        : {
            lexicalRankingMedianRatioConcurrentOverSingle: Number(
              (concurrentSummary.lexicalRankingMs.median / singleSummary.lexicalRankingMs.median).toFixed(2),
            ),
          }),
    });
  }),
);

const layer = Layer.mergeAll(
  ScriptSystemInfoLayer,
  ScriptCommandExecutorLayer.pipe(Layer.provide(ScriptSystemInfoLayer)),
).pipe(Layer.provideMerge(BunServices.layer));

if (import.meta.main) BunRuntime.runMain(provideScriptLayer(benchmarkRecallConcurrency, layer));
