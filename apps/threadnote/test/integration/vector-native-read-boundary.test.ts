import {it as effectIt} from '@effect/vitest';
import {Database} from 'bun:sqlite';
import {
  Array as EffectArray,
  Clock,
  Console,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Schema,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {LocalModelRuntime} from '@threadnote/inference/engine/local-model-runtime';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {BUILTIN_MODEL_MANIFESTS} from '@threadnote/inference/models/builtin';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {
  ensureVectorIndex,
  rebuildVectorIndex,
  vectorIndexDatabaseFilename,
  loadRecallVectorAuthorizationKey,
  recallVectorStorage,
} from '@threadnote/recall/vector-index';
import {readSelectedSemanticVectorState} from '@threadnote/recall/vector/semantic-read';
import {
  loadNativeVectorReader,
  nativeVectorReaderHostProfile,
  verifyNativeVectorReaderPayload,
} from '@threadnote/recall/vector/native-reader-payload';
import {deriveRecallEligibilityPolicy} from '@threadnote/recall/eligibility';
import {
  recallVectorQueryStateSchema,
  RecallReadyReadBoundaryError,
  type RecallReadyReadRequest,
} from '@threadnote/recall/read_boundary';
import {makeReadDeadline} from '@threadnote/platform/read_deadline';
import {SystemInfo} from '@threadnote/platform/system';
import {CommandExecutor, type CommandExecutionError} from '@threadnote/platform/command';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {
  makeReadyRecallReadBoundary,
  readyReadWorkerInvocation,
  RECALL_READY_READ_MILLISECONDS,
} from '../../src/recall/ready_read_boundary.js';
import {RECALL_READY_READ_WORKER_ARGUMENT} from '../../src/worker_protocol.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {removeCompiledFixture} from '../helpers/native-release-cleanup.js';
import {TestError} from '@threadnote/testing/test-error';
import {slowPlatformTimeout} from '@threadnote/testing/slow-platform-timeout';
import {advanceCanonicalMutationGeneration} from '@threadnote/store/resource/mutation_generation';
import {
  externalResourceUri,
  renderExternalResource,
  serializeExternalDocumentManifest,
} from '@threadnote/store/external-resource';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {sha256FileHex} from '@threadnote/platform/digest';
import {getThreadnoteVersion} from '@threadnote/workspace/runtime-version';
import {runtimeSourceIdentity} from '../../../../scripts/runtime-source-identity.js';
import {writeSourceConfiguration, sourceConfigurationFingerprint} from '../../src/integrations/config.js';
import {captureConsole} from '../../src/effect/console.js';
import {withProductionLogging, productionLogSupportExcerpt} from '../../src/effect/production_log.js';
import {RecallEmbeddingWakePort} from '@threadnote/recall/background/demand';
import * as SqlClient from 'effect/sql/SqlClient';
import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import fc from 'fast-check';

import {nativeVectorTestsEnabled, nativeVectorTestsRequired} from '@threadnote/testing/native-vector-fixture';
const manifest = Option.getOrThrow(
  EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, value => value.id === 'bge-small-en-v1.5-q8'),
);
const model = {
  id: manifest.id,
  sha256: manifest.sha256,
  dimensions: manifest.dimensions,
  promptPrefixes: manifest.promptPrefixes,
};
const vector = Array.from({length: manifest.dimensions}, (_, index) => (index === 0 ? 1 : 0));
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const options = {prefix: 'threadnote-native-vector-'};
  const home = yield* system.platform === 'win32'
    ? Effect.acquireRelease(fs.makeTempDirectory(options), home => Effect.promise(() => removeCompiledFixture(home)))
    : fs.makeTempDirectoryScoped(options);
  const config = {
    account: 'local',
    user: 'test',
    agentContextHome: home,
    manifestPath: path.join(home, 'manifest.yaml'),
  };
  yield* fs.writeFileString(config.manifestPath, 'version: 1\nprojects: []\n');
  const uris: string[] = [];
  const files: string[] = [];
  for (const project of ['alpha', 'beta']) {
    const uri = `threadnote://user/test/memories/durable/projects/${project}/entry.md`;
    const file = path.join(home, `data/local/user/test/memories/durable/projects/${project}/entry.md`);
    yield* fs.makeDirectory(path.dirname(file), {recursive: true});
    yield* fs.writeFileString(
      file,
      formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          status: 'active',
          project,
          memoryId: `tn_vector_${project}`,
          sourceAgentClient: 'test',
          timestamp: '2026-11-04T00:00:00.000Z',
        },
        `PRIVATE_VECTOR_${project}`,
      ),
    );
    uris.push(uri);
    files.push(file);
  }
  const lexical = yield* loadRecallIndexData(config, {includeInactive: false});
  const installed = {
    installed: true,
    bytes: manifest.size,
    modelId: manifest.id,
    path: path.join(home, 'unused.gguf'),
    partialBytes: 0,
    verified: true,
  };
  const runtime = LocalModelRuntime.of({
    diagnostics: Effect.succeed({backend: 'fixture', buildType: 'prebuilt', cpuMathCores: 1}),
    embedMany: ({inputs}) => Effect.succeed(EffectArray.map(inputs, () => vector)),
    generate: () => Effect.die('unexpected'),
    rerank: () => Effect.die('unexpected'),
  });
  const store = LocalModelStore.of({
    install: () => Effect.die('unexpected'),
    remove: () => Effect.succeed(false),
    path: () => installed.path,
    status: () => Effect.succeed(installed),
    verify: () => Effect.succeed(installed),
  });
  yield* ensureVectorIndex(config, manifest, lexical.candidates, {corpusGeneration: lexical.generation}).pipe(
    Effect.provideService(LocalModelRuntime, runtime),
    Effect.provideService(LocalModelStore, store),
  );
  const database = path.join(home, 'indexes', 'vectors', manifest.id, vectorIndexDatabaseFilename());
  const scope = deriveRecallEligibilityPolicy({explicitProject: 'alpha', originalQuery: 'private vector'});
  return {fs, path, home, config, uris, files, database, scope, lexical, runtime, store};
});

const productionReadyWorker = (f: Pick<Effect.Success<typeof fixture>, 'fs' | 'path' | 'home'>) =>
  Effect.gen(function* () {
    const system = yield* SystemInfo;
    const command = yield* CommandExecutor;
    const expectedVersion = yield* getThreadnoteVersion();
    const root = Bun.fileURLToPath(new URL('../../../../', import.meta.url));
    const distribution = f.path.join(root, 'dist');
    const release = yield* Schema.decodeEffect(
      Schema.fromJsonString(
        Schema.Struct({
          executable: Schema.String,
          runtime: Schema.String,
          target: Schema.String,
          version: Schema.String,
          sourceIdentity: Schema.Unknown,
        }),
      ),
    )(yield* f.fs.readFileString(f.path.join(distribution, 'release.json')));
    if (release.version !== expectedVersion)
      return yield* TestError.make({message: 'Compiled native worker release differs from the current version.'});
    const manifestPath = f.path.join(distribution, 'runtime', 'vector-reader', 'manifest.json');
    const configuredManifest = system.environment().THREADNOTE_NATIVE_VECTOR_READER_MANIFEST;
    if (!configuredManifest || (yield* f.fs.realPath(configuredManifest)) !== (yield* f.fs.realPath(manifestPath)))
      return yield* TestError.make({message: 'Required native worker must use its compiled distribution payload.'});
    const native = yield* Effect.tryPromise({
      try: () => verifyNativeVectorReaderPayload(manifestPath),
      catch: cause => TestError.make({message: 'Compiled native worker payload validation failed.', cause}),
    });
    expect(native.development).toBe(false);
    expect(native.bunTarget).toBe(nativeVectorReaderHostProfile(system));
    expect(release.target).toBe(native.bunTarget);
    expect(release.runtime).toBe(`bun-${Bun.version}`);
    const identity = yield* runtimeSourceIdentity(root, release.target);
    if (!identity) return yield* TestError.make({message: 'Compiled native worker needs a clean source identity.'});
    expect(release.sourceIdentity).toEqual(identity);
    expect(native.buildInfo.sourceCommit).toBe(identity.commit);
    expect(native.buildInfo.sourceTree).toBe(identity.tree);
    expect(f.path.basename(release.executable)).toBe(release.executable);
    const executable = yield* f.fs.realPath(f.path.join(distribution, release.executable));
    expect(f.path.dirname(executable)).toBe(yield* f.fs.realPath(distribution));
    const stat = yield* f.fs.stat(executable);
    expect(stat.type).toBe('File');
    const selected = {...system, executablePath: executable};
    expect(readyReadWorkerInvocation(selected.executablePath, selected.developmentEntrypoint)).toEqual({
      executable,
      arguments: [RECALL_READY_READ_WORKER_ARGUMENT],
    });
    const version = yield* command.execute(executable, ['--home', f.home, '--version'], {
      env: {...system.environment(), THREADNOTE_HOME: f.home},
      timeoutMs: 5000,
      maxOutputBytes: 16 * 1024,
      forceKillAfterMilliseconds: 0,
      verifyOwnedProcessExit: system.platform === 'win32' ? 'leader' : 'group',
    });
    expect(EffectString.trim(version.stdout)).toBe(`threadnote v${expectedVersion}`);
    return {
      system: selected,
      bundleBytes: Number(stat.size),
      bundleSha256: yield* sha256FileHex(executable),
    };
  }).pipe(
    Effect.timed,
    Effect.map(([duration, result]) => ({...result, setupMilliseconds: Duration.toMillis(duration)})),
  );

// Required normal reads execute the already-built production worker. Explicit
// observed shims and optional development fixtures keep their source entry.
// Compile the actual entry with bytecode, as releases do, before this example's
// read deadline: an uncompiled source bundle spends its child allowance parsing
// and evaluating modules the production executable loads as bytecode. The setup
// command owns Bun.build's lifetime because its Promise has no cancellation API.
const bundledReadyWorker = (f: Pick<Effect.Success<typeof fixture>, 'fs' | 'path' | 'home'>, entrypoint?: string) =>
  Effect.gen(function* () {
    if (entrypoint === undefined && nativeVectorTestsRequired) return yield* productionReadyWorker(f);
    entrypoint ??= Bun.fileURLToPath(new URL('../../src/recall/ready_read_entry.ts', import.meta.url));
    const system = yield* SystemInfo;
    const command = yield* CommandExecutor;
    const directory = f.path.join(f.home, 'ready-worker-bundle', f.path.basename(entrypoint));
    const compiled = f.path.join(directory, system.platform === 'win32' ? 'ready-worker.exe' : 'ready-worker');
    const [duration] = yield* command
      .execute(
        system.executablePath,
        [
          '--eval',
          `const result = await Bun.build(${JSON.stringify({
            entrypoints: [entrypoint],
            compile: {
              outfile: compiled,
              autoloadBunfig: false,
              autoloadDotenv: false,
              autoloadPackageJson: false,
              autoloadTsconfig: false,
            },
            bytecode: true,
            target: 'bun',
            format: 'esm',
            minify: true,
          })});
if (!result.success) throw new Error('Ready worker compile failed.');`,
        ],
        {
          env: {...system.environment(), THREADNOTE_HOME: f.home},
          timeoutMs: 60_000,
          maxOutputBytes: 16 * 1024,
          forceKillAfterMilliseconds: 0,
          verifyOwnedProcessExit: system.platform === 'win32' ? 'leader' : 'group',
        },
      )
      .pipe(Effect.timed);
    // macOS assesses a newly written executable on its first launch. Pay that
    // once here, as the production worker's version probe does, rather than
    // inside a request. The roleless launch exits without reading any state.
    yield* command
      .execute(compiled, [], {
        env: {...system.environment(), THREADNOTE_HOME: f.home},
        timeoutMs: 30_000,
        maxOutputBytes: 16 * 1024,
        forceKillAfterMilliseconds: 0,
        verifyOwnedProcessExit: system.platform === 'win32' ? 'leader' : 'group',
      })
      .pipe(Effect.ignore);
    const selected = {...system, executablePath: compiled};
    expect(readyReadWorkerInvocation(selected.executablePath, selected.developmentEntrypoint)).toEqual({
      executable: compiled,
      arguments: [RECALL_READY_READ_WORKER_ARGUMENT],
    });
    return {
      system: selected,
      setupMilliseconds: Duration.toMillis(duration),
      bundleBytes: Number((yield* f.fs.stat(compiled)).size),
      bundleSha256: yield* sha256FileHex(compiled),
    };
  });

effectIt.effect.skipIf(!nativeVectorTestsRequired)(
  'refuses a mismatched production worker release before starting a child',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let starts = 0;
      const failure = yield* bundledReadyWorker({
        fs: {
          ...fs,
          readFileString: () =>
            Effect.succeed(
              JSON.stringify({
                executable: 'threadnote',
                runtime: `bun-${Bun.version}`,
                target: 'bun-darwin-arm64',
                version: 'deliberately-invalid-version',
                sourceIdentity: null,
              }),
            ),
        },
        path,
        home: 'unused-no-child',
      }).pipe(
        Effect.provideService(
          CommandExecutor,
          CommandExecutor.of({
            execute: () => {
              starts++;
              return Effect.die('A mismatched worker must not start.');
            },
            executeStreaming: () => Effect.die('Unexpected streaming worker command.'),
          }),
        ),
        Effect.flip,
      );
      expect(Schema.is(TestError)(failure) && failure.message).toBe(
        'Compiled native worker release differs from the current version.',
      );
      expect(starts).toBe(0);
    }).pipe(provideTestLayer(ApplicationLayer)),
);

// Examples that compile a source worker include that compile in their timeout;
// it is setup before any read deadline starts.
const compiledWorkerExampleMilliseconds = slowPlatformTimeout(30_000);

const installSynchronousScoringStall = (database: string, stall = true) =>
  Effect.sync(() => {
    const db = new Database(database);
    try {
      db.exec('ALTER TABLE vector_values RENAME TO fixture_vector_values');
      const entered = '0';
      const expression = stall
        ? `(WITH RECURSIVE n(x) AS (VALUES(${entered}) UNION ALL SELECT x+1 FROM n WHERE x<1000000000) SELECT sum(x) FROM n)>0`
        : '1';
      db.exec(`CREATE VIEW vector_values AS SELECT id, vector_key, vector FROM fixture_vector_values
        WHERE CASE WHEN (SELECT timeout FROM pragma_busy_timeout)=50 THEN (${expression}) ELSE json('wrong-vector-busy-timeout') END`);
    } finally {
      db.close();
    }
  });

// Observe the actual addon export without instrumentation in production code.
const observedWorker = (f: Effect.Success<typeof fixture>, promote = false) =>
  Effect.gen(function* () {
    const script = f.path.join(f.home, 'observed-vector-worker.ts');
    const entered = f.path.join(f.home, 'native-query-entered.pid');
    const timeoutFile = f.path.join(f.home, 'native-query-timeout.json');
    const stageFile = f.path.join(f.home, 'native-worker-stages.json');
    const native = true;
    yield* f.fs.writeFileString(
      script,
      `
import {Database} from 'bun:sqlite';
import {renameSync, writeFileSync} from 'node:fs';
const started = performance.now();
const stages = [];
function mark(stage) {
  if (stages.length >= 8) throw new Error('Unexpected fixture stage count.');
  stages.push({stage, atMilliseconds: Date.now(), elapsedMilliseconds: Math.round(performance.now() - started)});
  writeFileSync(${JSON.stringify(stageFile)} + '.tmp', JSON.stringify(stages));
  renameSync(${JSON.stringify(stageFile)} + '.tmp', ${JSON.stringify(stageFile)});
}
mark('entry');
let promoted = false;
function promoteGeneration() {
  ${
    promote
      ? `if (!promoted) {
        promoted = true;
        const writer = new Database(${JSON.stringify(f.database)});
        try {
          writer.exec('PRAGMA foreign_keys=OFF; BEGIN');
          for (const table of ['vector_generations','vector_chunks','vector_aliases','vector_pointer']) writer.exec("UPDATE "+table+" SET generation=generation||'-abcdef'");
          writer.exec('COMMIT');
        } finally {writer.close();}
      }`
      : ''
  }
}
if (${native}) {
  const originalDlopen = process.dlopen;
  process.dlopen = function(module, filename, flags) {
    if (String(filename).endsWith('threadnote-vector-reader.node')) mark('dlopen-start');
    const result = originalDlopen.call(process, module, filename, flags);
    if (typeof module.exports.readSelected === 'function') {
      mark('dlopen-complete');
      const originalRead = module.exports.readSelected;
      module.exports.readSelected = function(...args) {
        const pending = originalRead.apply(this, args);
        mark('native-call');
        const entered = ${JSON.stringify(entered)};
        writeFileSync(entered + '.tmp', String(process.pid));
        renameSync(entered + '.tmp', entered);
        return pending.then(value => { mark('native-settled'); promoteGeneration(); return value; });
      };
    }
    return result;
  };
}
// Invoke the same narrow main as the ordinary source read worker. Importing
// standalone here would also initialize unrelated CLI dispatch dependencies.
const {Effect, Layer, Runtime} = await import(${JSON.stringify(Bun.fileURLToPath(import.meta.resolve('effect')))});
const {makeReadyRecallReadWorkerProgram, readyRecallReadWorkerLayer} = await import(${JSON.stringify(Bun.fileURLToPath(new URL('../../src/recall/ready_read_main.ts', import.meta.url)))});
const {withCliDiagnostics} = await import(${JSON.stringify(Bun.fileURLToPath(new URL('../../src/effect/cli/output.ts', import.meta.url)))});
const {runtimeEntrypointLayer} = await import(${JSON.stringify(Bun.fileURLToPath(new URL('../../src/effect/runtime-entrypoint.ts', import.meta.url)))});
const {signalTransparentTeardown} = await import(${JSON.stringify(Bun.fileURLToPath(new URL('../../src/process/signal_transparent_main.ts', import.meta.url)))});
const {telemetryChildEnvironmentPolicyLayer} = await import(${JSON.stringify(Bun.fileURLToPath(new URL('../../src/telemetry/session.ts', import.meta.url)))});
mark('imports-complete');
Runtime.makeRunMain(signalTransparentTeardown)(
  makeReadyRecallReadWorkerProgram(process.argv.slice(2), process.env).pipe(
    Effect.provide(readyRecallReadWorkerLayer.pipe(
      Layer.provideMerge(Layer.merge(telemetryChildEnvironmentPolicyLayer, runtimeEntrypointLayer)),
    )),
    withCliDiagnostics,
  ),
  {disableErrorReporting: true},
);
`,
    );
    const bundled = yield* bundledReadyWorker(f, script);
    yield* f.fs.remove(stageFile, {force: true});
    return {...bundled, entered, timeoutFile, stageFile, native};
  });

const awaitNativePid = (f: Effect.Success<typeof fixture>, entered: string) =>
  Effect.gen(function* () {
    const end = (yield* Clock.currentTimeMillis) + 700;
    while (!(yield* f.fs.exists(entered))) {
      if ((yield* Clock.currentTimeMillis) >= end)
        return yield* TestError.make({
          message: 'Owned vector worker did not enter synchronous scoring within its request allowance.',
        });
      yield* Effect.sleep(5);
    }
    const pid = Number(yield* f.fs.readFileString(entered));
    if (!Number.isSafeInteger(pid) || pid <= 0)
      return yield* TestError.make({message: 'Owned vector worker supplied an invalid PID.'});
    return pid;
  });

// Functional examples prove authorization, freshness, scope and redaction
// through the actual worker and Rust reader. They run under caller cancellation
// so a shared-runner stall cannot fail a correct read. The stall and caller
// cancellation examples below own the production read deadline.
const functionalReadBoundary = () => makeReadyRecallReadBoundary(undefined);

describe.skipIf(!nativeVectorTestsEnabled)('bundled native vector capability', () => {
  effectIt.effect(
    'executes the actual production worker with canonical validation through Rust SQLite',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const system = yield* SystemInfo;
        const binding = yield* Effect.tryPromise(() => loadNativeVectorReader(system));
        expect(binding).toBeDefined();
        const bundled = yield* observedWorker(f);
        const command = yield* CommandExecutor;
        let requestOrdinal = 0;
        const read = (request: RecallReadyReadRequest) =>
          Effect.gen(function* () {
            const ordinal = ++requestOrdinal;
            let allowance: number | undefined;
            let commandStartedAt: number | undefined;
            yield* f.fs.remove(bundled.stageFile, {force: true});
            const boundary = yield* functionalReadBoundary().pipe(
              Effect.provideService(SystemInfo, bundled.system),
              Effect.provideService(
                CommandExecutor,
                CommandExecutor.of({
                  ...command,
                  execute: (executable, arguments_, options) =>
                    Effect.gen(function* () {
                      allowance = options?.timeoutMs;
                      commandStartedAt = yield* Clock.currentTimeMillis;
                      return yield* command.execute(executable, arguments_, options);
                    }),
                }),
              ),
            );
            return yield* boundary.read(request).pipe(
              Effect.tapError(() =>
                Effect.gen(function* () {
                  const stages = yield* Effect.gen(function* () {
                    const stat = yield* f.fs.stat(bundled.stageFile);
                    if (Number(stat.size) > 4096) return [];
                    return yield* Schema.decodeEffect(
                      Schema.fromJsonString(
                        Schema.Array(
                          Schema.Struct({
                            stage: Schema.Literals([
                              'entry',
                              'imports-complete',
                              'dlopen-start',
                              'dlopen-complete',
                              'native-call',
                              'native-settled',
                            ]),
                            atMilliseconds: Schema.Finite,
                            elapsedMilliseconds: Schema.Finite,
                          }),
                        ).check(Schema.isMaxLength(8)),
                      ),
                    )(yield* f.fs.readFileString(bundled.stageFile));
                  }).pipe(Effect.orElseSucceed(() => []));
                  yield* Effect.logError('Native capability worker failed', {
                    operation: request.operation,
                    requestOrdinal: ordinal,
                    timeoutMilliseconds: allowance,
                    setupMilliseconds: bundled.setupMilliseconds,
                    bundleBytes: bundled.bundleBytes,
                    bundleSha256: bundled.bundleSha256,
                    // Epoch time correlates two processes for diagnostics only;
                    // every deadline above continues to use its original monotonic clock.
                    stages: EffectArray.map(stages, stage => ({
                      stage: stage.stage,
                      elapsedMilliseconds: stage.elapsedMilliseconds,
                      ...(commandStartedAt === undefined
                        ? {}
                        : {afterCommandMilliseconds: stage.atMilliseconds - commandStartedAt}),
                    })),
                  }).pipe(Effect.provideService(Console.Console, globalThis.console));
                }),
              ),
            );
          });
        const opening = yield* read({operation: 'vector-state', config: f.config, options: {model}});
        const proof = yield* Schema.decodeUnknownEffect(recallVectorQueryStateSchema)(opening.value);
        if (proof.readiness !== 'current') return yield* Effect.die('Missing native capability opening proof');
        const result = yield* read({
          operation: 'vector-scores',
          config: f.config,
          options: {model, state: proof.state, queryVector: vector, eligibility: f.scope},
        });
        expect(result.outcome).toBe('success');
        expect(result.value).toEqual([[f.uris[0], 1]]);
        const nativePid = yield* awaitNativePid(f, bundled.entered);
        expect(bundled.system.isProcessRunning(nativePid)).toBe(false);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: compiledWorkerExampleMilliseconds},
  );
});

describe.skipIf(!nativeVectorTestsEnabled)('model-free native vector reads', () => {
  effectIt.effect(
    'the closing vector fence rejects promotion at the actual scoring boundary',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const bundled = yield* bundledReadyWorker(f);
        const boundary = yield* functionalReadBoundary().pipe(Effect.provideService(SystemInfo, bundled.system));
        const reply = yield* boundary.read({operation: 'vector-state', config: f.config, options: {model}});
        const proof = yield* Schema.decodeUnknownEffect(recallVectorQueryStateSchema)(reply.value);
        if (proof.readiness !== 'current') return yield* Effect.die('Missing closing-fence opening proof');
        yield* installSynchronousScoringStall(f.database, false);
        const observed = yield* observedWorker(f, true);
        const scoring = yield* functionalReadBoundary().pipe(Effect.provideService(SystemInfo, observed.system));
        const result = yield* scoring.read({
          operation: 'vector-scores',
          config: f.config,
          options: {model, state: proof.state, queryVector: vector, eligibility: f.scope},
        });
        expect(result.outcome).toBe('success');
        expect(result.value).toBeUndefined();
        const pid = yield* awaitNativePid(f, observed.entered);
        expect(observed.system.isProcessRunning(pid)).toBe(false);
        // Native SQL views assert the actual connection timeout inside the query.
        if (!observed.native)
          expect(JSON.parse(yield* f.fs.readFileString(observed.timeoutFile))).toEqual({timeout: 50});
        // Verifying the new generation is a separate request after the scoring
        // worker has exited.
        const currentRead = yield* functionalReadBoundary().pipe(Effect.provideService(SystemInfo, observed.system));
        const current = yield* currentRead.read({operation: 'vector-state', config: f.config, options: {model}});
        const closing = yield* Schema.decodeUnknownEffect(recallVectorQueryStateSchema)(current.value);
        expect(closing.readiness).toBe('current');
        if (closing.readiness === 'current') expect(closing.state.generation).not.toBe(proof.state.generation);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: compiledWorkerExampleMilliseconds},
  );
  effectIt.effect(
    'rejects a replaced vector generation and a newly published lexical corpus',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const bundled = yield* bundledReadyWorker(f);
        // These are independent requests separated by explicit fixture writes.
        // Each keeps the production allowance; fixture publication is not read work.
        const read = (request: RecallReadyReadRequest) =>
          Effect.gen(function* () {
            const boundary = yield* functionalReadBoundary().pipe(Effect.provideService(SystemInfo, bundled.system));
            return yield* boundary.read(request);
          });
        const reply = yield* read({operation: 'vector-state', config: f.config, options: {model}});
        const proof = yield* Schema.decodeUnknownEffect(recallVectorQueryStateSchema)(reply.value);
        if (proof.readiness !== 'current') return yield* Effect.die('Missing opening proof');
        yield* Effect.sync(() => {
          const db = new Database(f.database);
          try {
            db.exec('PRAGMA foreign_keys=OFF; BEGIN');
            for (const table of ['vector_generations', 'vector_chunks', 'vector_aliases', 'vector_pointer'])
              db.query(`UPDATE ${table} SET generation = generation || '-abcdef' WHERE generation = ?`).run(
                proof.state.generation,
              );
            db.exec('COMMIT');
          } finally {
            db.close();
          }
        });
        const request: RecallReadyReadRequest = {
          operation: 'vector-scores',
          config: f.config,
          options: {model, state: proof.state, queryVector: vector},
        };
        const staleVector = yield* read(request);
        expect(staleVector.outcome).toBe('success');
        expect(staleVector.value).toBeUndefined();
        const reopened = yield* read({operation: 'vector-state', config: f.config, options: {model}});
        const current = yield* Schema.decodeUnknownEffect(recallVectorQueryStateSchema)(reopened.value);
        if (current.readiness !== 'current') return yield* Effect.die('Missing replacement proof');
        yield* advanceCanonicalMutationGeneration(f.fs, f.path, f.home, 'local');
        const published = yield* loadRecallIndexData(f.config, {includeInactive: false, validateNow: true});
        expect(published.generation).not.toBe(current.corpusGeneration);
        // Omission of corpusGeneration must still bind to the opening state's corpus.
        const staleCorpus = yield* read({...request, options: {...request.options, state: current.state}});
        expect(staleCorpus.outcome).toBe('failed');
        expect(staleCorpus.value).toBeUndefined();
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: slowPlatformTimeout(15_000)},
  );

  effectIt.effect(
    'revokes actual external-source authorization after an opening proof',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const source = {
          type: 'superhuman' as const,
          id: 'fixture-source',
          enabled: true,
          credentialEnv: 'UNUSED_FIXTURE_TOKEN',
          project: 'alpha',
          documents: [{id: 'doc'}],
          includeHidden: false,
          refreshIntervalMinutes: 15,
          maxStaleHours: 24,
        };
        yield* writeSourceConfiguration(f.config, {version: 2, sources: [source], projections: []});
        const metadata = {
          version: 1 as const,
          sourceId: source.id,
          documentId: 'doc',
          pageId: 'page',
          chunkId: 'line',
          project: 'alpha',
          title: 'Private fixture',
          rendererVersion: '1',
          scrubberVersion: '1',
          coverage: 'canvas-plain-text' as const,
        };
        const uri = externalResourceUri(metadata);
        const content = renderExternalResource(metadata, 'PRIVATE_EXTERNAL_VECTOR_CONTENT');
        const document = f.path.join(f.home, 'data/local/resources/external/superhuman/fixture-source/docs/doc');
        yield* f.fs.makeDirectory(f.path.join(document, 'pages/page'), {recursive: true});
        yield* f.fs.writeFileString(f.path.join(document, 'pages/page/line.md'), content);
        yield* f.fs.writeFileString(
          f.path.join(document, '.manifest.json'),
          serializeExternalDocumentManifest({
            version: 1,
            sourceId: source.id,
            documentId: 'doc',
            configFingerprint: sourceConfigurationFingerprint(source),
            status: 'active',
            fetchedAt: yield* Clock.currentTimeMillis,
            maxStaleMilliseconds: 3600000,
            chunks: {[uri]: sha256HexSync(content)},
          }),
        );
        const lexical = yield* loadRecallIndexData(f.config, {includeInactive: false, forceRefresh: true});
        expect(EffectArray.some(lexical.candidates, candidate => candidate.uri === uri)).toBe(true);
        yield* rebuildVectorIndex(f.config, manifest, lexical.candidates, {corpusGeneration: lexical.generation}).pipe(
          Effect.provideService(LocalModelRuntime, f.runtime),
          Effect.provideService(LocalModelStore, f.store),
        );
        const bundled = yield* bundledReadyWorker(f);
        const command = yield* CommandExecutor;
        const readMilliseconds: number[] = [];
        let readOrdinal = 0;
        const read = (request: RecallReadyReadRequest) =>
          Effect.gen(function* () {
            readOrdinal++;
            const boundary = yield* functionalReadBoundary().pipe(
              Effect.provideService(SystemInfo, bundled.system),
              Effect.provideService(
                CommandExecutor,
                CommandExecutor.of({
                  ...command,
                  execute: (executable, arguments_, options) =>
                    command.execute(executable, arguments_, options).pipe(
                      Effect.tapError(() =>
                        Effect.logError('Vector revocation worker failed', {
                          readOrdinal,
                          timeoutMilliseconds: options?.timeoutMs,
                          completedReadMilliseconds: [...readMilliseconds],
                        }).pipe(Effect.provideService(Console.Console, globalThis.console)),
                      ),
                    ),
                }),
              ),
            );
            return yield* boundary.read(request).pipe(
              Effect.timed,
              Effect.map(([duration, response]) => {
                readMilliseconds.push(Duration.toMillis(duration));
                return response;
              }),
            );
          });
        const reply = yield* read({operation: 'vector-state', config: f.config, options: {model}});
        const proof = yield* Schema.decodeUnknownEffect(recallVectorQueryStateSchema)(reply.value);
        if (proof.readiness !== 'current') return yield* Effect.die('Missing authorized opening proof');
        const request: RecallReadyReadRequest = {
          operation: 'vector-scores',
          config: f.config,
          options: {model, state: proof.state, queryVector: vector, allowedUriScopes: [uri]},
        };
        expect((yield* read(request)).value).toEqual([[uri, 1]]);
        yield* writeSourceConfiguration(f.config, {
          version: 2,
          sources: [{...source, enabled: false}],
          projections: [],
        });
        expect(yield* loadRecallVectorAuthorizationKey(f.config)).not.toBe(proof.state.authorizationKey);
        const revoked = yield* read(request);
        expect(revoked.outcome).toBe('success');
        expect(revoked.value).toBeUndefined();
        expect(JSON.stringify(revoked)).not.toContain(uri);
        expect(JSON.stringify(revoked)).not.toContain('PRIVATE_EXTERNAL_VECTOR_CONTENT');
        expect(readMilliseconds).toHaveLength(3);
        yield* Effect.logInfo('Vector revocation fixture measurements', {
          setupMilliseconds: bundled.setupMilliseconds,
          bundleBytes: bundled.bundleBytes,
          bundleSha256: bundled.bundleSha256,
          readMilliseconds,
        });
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: slowPlatformTimeout(15_000)},
  );

  const scopePropertyRuns = 8;
  // Each draw builds its own fixture; this guards only against hangs, since reads run under caller cancellation.
  // Hosted Windows runners exceeded 15 s on fixture setup in 2 of 3 runs.
  const scopePropertyExampleMilliseconds = slowPlatformTimeout(15_000);
  let scopeWorker: Effect.Success<ReturnType<typeof bundledReadyWorker>> | undefined;
  fcEffectProp(
    effectIt,
    'score export is the intersection of independent project and URI scopes',
    [fc.constantFrom('alpha', 'beta'), fc.subarray(['alpha', 'beta'], {minLength: 1})],
    ([project, selected]) =>
      Effect.gen(function* () {
        const f = yield* fixture;
        // Opening is setup for this authorization oracle; only the actual Rust
        // scoring child is under test.
        const state = yield* readSelectedSemanticVectorState(f.config, model, {
          corpusGeneration: f.lexical.generation,
        });
        if (state === undefined) return yield* Effect.die('Missing property opening proof');
        // Every draw runs the same release executable: validate it once. An
        // optional source worker is compiled into each draw's scoped home.
        const bundled = nativeVectorTestsRequired
          ? (scopeWorker ??= yield* bundledReadyWorker(f))
          : yield* bundledReadyWorker(f);
        const command = yield* CommandExecutor;
        let commandOutcome: 'not-invoked' | 'running' | 'completed' | 'failed' = 'not-invoked';
        let allowance: number | undefined;
        let commandFailure:
          {tag: CommandExecutionError['_tag']; elapsedMilliseconds: number; exitCode?: number} | undefined;
        const boundary = yield* functionalReadBoundary().pipe(
          Effect.provideService(SystemInfo, bundled.system),
          Effect.provideService(
            CommandExecutor,
            CommandExecutor.of({
              ...command,
              execute: (executable, arguments_, options) =>
                Effect.gen(function* () {
                  commandOutcome = 'running';
                  allowance = options?.timeoutMs;
                  const started = yield* Clock.currentTimeMillis;
                  return yield* command.execute(executable, arguments_, options).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        commandOutcome = 'completed';
                      }),
                    ),
                    Effect.tapError(error =>
                      Effect.gen(function* () {
                        commandOutcome = 'failed';
                        commandFailure = {
                          tag: error._tag,
                          elapsedMilliseconds: Math.max(0, (yield* Clock.currentTimeMillis) - started),
                          ...(error._tag === 'CommandFailed' ? {exitCode: error.exitCode} : {}),
                        };
                      }),
                    ),
                  );
                }),
            }),
          ),
        );
        const allowedUriScopes = EffectArray.map(
          selected,
          name => `threadnote://user/test/memories/durable/projects/${name}`,
        );
        const result = yield* boundary
          .read({
            operation: 'vector-scores',
            config: f.config,
            options: {
              model,
              state,
              queryVector: vector,
              allowedUriScopes,
              eligibility: deriveRecallEligibilityPolicy({explicitProject: project, originalQuery: 'private vector'}),
            },
          })
          .pipe(
            Effect.tapError(error =>
              Effect.logError('Native scope property worker failed', {
                reason: error.reason,
                commandOutcome,
                timeoutMilliseconds: allowance,
                commandFailure,
                setupMilliseconds: bundled.setupMilliseconds,
                bundleBytes: bundled.bundleBytes,
                bundleSha256: bundled.bundleSha256,
              }).pipe(Effect.provideService(Console.Console, globalThis.console)),
            ),
          );
        expect(result.outcome).toBe('success');
        expect(result.value).toEqual(
          selected.includes(project)
            ? [[`threadnote://user/test/memories/durable/projects/${project}/entry.md`, 1]]
            : [],
        );
      }).pipe(provideTestLayer(ApplicationLayer), Effect.timeout(scopePropertyExampleMilliseconds), TestClock.withLive),
    {
      fastCheck: {numRuns: scopePropertyRuns},
      // Each draw owns its fixture and scoped cleanup.
      timeout: scopePropertyRuns * scopePropertyExampleMilliseconds,
    },
  );

  effectIt.effect(
    'malformed private vectors remain redacted in errors and production logs without waking maintenance',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        let wakes = 0;
        const bundled = yield* bundledReadyWorker(f);
        const read = (request: RecallReadyReadRequest) =>
          Effect.gen(function* () {
            const boundary = yield* functionalReadBoundary().pipe(
              Effect.provideService(SystemInfo, bundled.system),
              Effect.provideService(RecallEmbeddingWakePort, () =>
                Effect.sync(() => {
                  wakes++;
                }),
              ),
            );
            return yield* boundary.read(request);
          });
        const reply = yield* read({operation: 'vector-state', config: f.config, options: {model}});
        const proof = yield* Schema.decodeUnknownEffect(recallVectorQueryStateSchema)(reply.value);
        if (proof.readiness !== 'current') return yield* Effect.die('Missing private opening proof');
        yield* f.fs.writeFileString(
          f.path.join(f.home, 'layout.json'),
          JSON.stringify({createdBy: 'threadnote', version: 2}),
        );
        const result = yield* captureConsole(
          withProductionLogging(
            f.home,
            {component: 'mcp', operation: 'recall_context'},
            read({
              operation: 'vector-scores',
              config: f.config,
              options: {
                model: {...model, promptPrefixes: {query: 'PRIVATE_QUERY_SENTINEL'}},
                state: proof.state,
                queryVector: [Number.NaN, 0.3141592653589793],
                allowedUriScopes: ['threadnote://resources/PRIVATE_SCOPE_SENTINEL'],
              },
            }),
          ),
        ).pipe(Effect.result);
        expect(result._tag).toBe('Failure');
        const logs = yield* productionLogSupportExcerpt(f.home, 16000);
        const rendered = JSON.stringify({result, logs});
        for (const secret of [f.home, 'PRIVATE_QUERY_SENTINEL', 'PRIVATE_SCOPE_SENTINEL', '0.3141592653589793'])
          expect(rendered).not.toContain(secret);
        expect(logs.includedEntries).toBeGreaterThan(0);
        expect(wakes).toBe(0);
        expect(yield* f.fs.exists(f.path.join(f.home, 'models'))).toBe(false);
        expect(yield* f.fs.exists(f.path.join(f.home, 'indexes/code-graph'))).toBe(false);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: slowPlatformTimeout(15_000)},
  );

  effectIt.effect(
    'readonly vector validation preserves the existing fifty-millisecond SQLite cap',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const timeout = yield* recallVectorStorage.read(
          f.database,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* recallVectorStorage.validate(sql, 50);
            return yield* sql.unsafe('PRAGMA busy_timeout');
          }),
        );
        expect(timeout).toEqual([{timeout: 50}]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    {timeout: slowPlatformTimeout(15_000)},
  );
  effectIt.effect(
    'exports only current canonical eligible URI scores and refuses logical-scope/source changes',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const bundled = yield* bundledReadyWorker(f);
        const command = yield* CommandExecutor;
        let readOrdinal = 0;
        const read = (request: RecallReadyReadRequest) =>
          Effect.gen(function* () {
            const ordinal = ++readOrdinal;
            let commandOutcome: 'not-invoked' | 'running' | 'completed' | 'failed' = 'not-invoked';
            let commandTimeoutMilliseconds: number | undefined;
            let commandElapsedMilliseconds: number | undefined;
            let commandFailureTag: CommandExecutionError['_tag'] | undefined;
            const boundary = yield* functionalReadBoundary().pipe(
              Effect.provideService(SystemInfo, bundled.system),
              Effect.provideService(
                CommandExecutor,
                CommandExecutor.of({
                  ...command,
                  execute: (executable, arguments_, options) =>
                    Effect.gen(function* () {
                      const started = yield* Clock.monotonicTimeNanos;
                      commandTimeoutMilliseconds = options?.timeoutMs;
                      commandOutcome = 'running';
                      return yield* command.execute(executable, arguments_, options).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            commandOutcome = 'completed';
                          }),
                        ),
                        Effect.tapError(error =>
                          Effect.gen(function* () {
                            commandOutcome = 'failed';
                            commandFailureTag = error._tag;
                            commandElapsedMilliseconds =
                              Number((yield* Clock.monotonicTimeNanos) - started) / 1_000_000;
                          }),
                        ),
                      );
                    }),
                }),
              ),
            );
            const readStarted = yield* Clock.monotonicTimeNanos;
            return yield* boundary.read(request).pipe(
              Effect.tapError(error =>
                Effect.gen(function* () {
                  const ended = yield* Clock.monotonicTimeNanos;
                  yield* Effect.logError('Native URI scope boundary timing diagnostic', {
                    operation: request.operation,
                    readOrdinal: ordinal,
                    boundaryReason: error.reason,
                    elapsedMilliseconds: Number(ended - readStarted) / 1_000_000,
                    commandOutcome,
                    ...(commandTimeoutMilliseconds === undefined ? {} : {commandTimeoutMilliseconds}),
                    ...(commandElapsedMilliseconds === undefined ? {} : {commandElapsedMilliseconds}),
                    ...(commandFailureTag === undefined ? {} : {commandFailureTag}),
                  }).pipe(Effect.provideService(Console.Console, globalThis.console));
                }),
              ),
            );
          });
        const opened = yield* read({operation: 'vector-state', config: f.config, options: {model}});
        expect(opened.outcome).toBe('success');
        const proof = yield* Schema.decodeUnknownEffect(recallVectorQueryStateSchema)(opened.value);
        expect(proof.readiness).toBe('current');
        if (proof.readiness !== 'current') return;
        const request: RecallReadyReadRequest = {
          operation: 'vector-scores',
          config: f.config,
          options: {
            model,
            state: proof.state,
            corpusGeneration: proof.corpusGeneration,
            queryVector: vector,
            eligibility: f.scope,
            allowedUriScopes: ['threadnote://user/test/memories'],
            limit: 12,
          },
        };
        const scores = yield* read(request);
        expect(scores.outcome).toBe('success');
        expect(scores.value).toEqual([[f.uris[0], 1]]);
        expect(JSON.stringify(scores)).not.toContain('PRIVATE_VECTOR');
        const wrong = yield* read({
          ...request,
          config: {...f.config, user: 'other'},
        });
        expect(wrong.outcome).toBe('failed');
        expect(JSON.stringify(wrong)).not.toContain(f.uris[0]);
        yield* f.fs.writeFileString(
          f.files[0],
          formatMemoryDocument(
            'MEMORY',
            {
              kind: 'durable',
              status: 'archived',
              project: 'beta',
              memoryId: 'tn_vector_alpha',
              sourceAgentClient: 'test',
              timestamp: '2026-11-04T00:00:00.000Z',
            },
            'PRIVATE_CHANGED_SOURCE',
          ),
        );
        const changed = yield* read(request);
        expect(changed.outcome).toBe('success');
        expect(changed.value).toEqual([]);
        expect(JSON.stringify(changed)).not.toContain('PRIVATE_CHANGED_SOURCE');
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: slowPlatformTimeout(15_000)},
  );

  effectIt.effect(
    'a real vector SQLite stall is reaped inside the original request deadline',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        // Prepare opening metadata before the measured stalled scoring request.
        // Cold opening-process startup is covered by the separate worker examples.
        const state = yield* readSelectedSemanticVectorState(f.config, model, {
          corpusGeneration: f.lexical.generation,
        });
        if (state === undefined) return yield* Effect.die('Vector opening proof unavailable.');
        yield* installSynchronousScoringStall(f.database);
        const observed = yield* observedWorker(f);
        const deadline = yield* makeReadDeadline(RECALL_READY_READ_MILLISECONDS);
        const boundary = yield* makeReadyRecallReadBoundary(deadline).pipe(
          Effect.provideService(SystemInfo, observed.system),
        );
        const start = yield* Clock.monotonicTimeNanos;
        const result = yield* boundary
          .read({
            operation: 'vector-scores',
            config: f.config,
            options: {
              model,
              state,
              corpusGeneration: f.lexical.generation,
              queryVector: vector,
              limit: 12,
            },
          })
          .pipe(Effect.result);
        expect(result._tag).toBe('Failure');
        if (result._tag === 'Failure')
          expect(Schema.is(RecallReadyReadBoundaryError)(result.failure) && result.failure.reason).toBe(
            'budget-exhausted',
          );
        const requestElapsedMilliseconds = Number((yield* Clock.monotonicTimeNanos) - start) / 1_000_000;
        expect(requestElapsedMilliseconds).toBeLessThan(RECALL_READY_READ_MILLISECONDS);
        if (!(yield* f.fs.exists(observed.entered))) {
          const stages = yield* Effect.gen(function* () {
            const stat = yield* f.fs.stat(observed.stageFile);
            if (Number(stat.size) > 4096) return [];
            return yield* Schema.decodeEffect(
              Schema.fromJsonString(
                Schema.Array(
                  Schema.Struct({
                    stage: Schema.Literals([
                      'entry',
                      'imports-complete',
                      'dlopen-start',
                      'dlopen-complete',
                      'native-call',
                      'native-settled',
                    ]),
                    atMilliseconds: Schema.Finite,
                    elapsedMilliseconds: Schema.Finite,
                  }),
                ).check(Schema.isMaxLength(8)),
              ),
            )(yield* f.fs.readFileString(observed.stageFile));
          }).pipe(Effect.orElseSucceed(() => []));
          yield* Effect.logError('Native SQLite stall dispatch diagnostic', {
            nativeDispatchObserved: EffectArray.some(stages, stage => stage.stage === 'native-call'),
            boundaryReason:
              result._tag === 'Failure' && Schema.is(RecallReadyReadBoundaryError)(result.failure)
                ? result.failure.reason
                : 'unexpected-failure',
            requestElapsedMilliseconds,
            stages: EffectArray.map(stages, stage => ({
              stage: stage.stage,
              elapsedMilliseconds: stage.elapsedMilliseconds,
            })),
          }).pipe(Effect.provideService(Console.Console, globalThis.console));
        }
        const pid = yield* awaitNativePid(f, observed.entered);
        expect(observed.system.isProcessRunning(pid)).toBe(false);
        // Native SQL views assert the actual connection timeout inside the query.
        if (!observed.native)
          expect(JSON.parse(yield* f.fs.readFileString(observed.timeoutFile))).toEqual({timeout: 50});
        const later = yield* boundary
          .read({operation: 'generation', config: f.config, options: {includeInactive: false}})
          .pipe(Effect.result);
        expect(later._tag).toBe('Failure');
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: compiledWorkerExampleMilliseconds},
  );

  effectIt.effect(
    'caller cancellation joins the actual model-free worker stalled inside vector scoring',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture;
        const bundled = yield* bundledReadyWorker(f);
        const proofReply = yield* (yield* functionalReadBoundary().pipe(
          Effect.provideService(SystemInfo, bundled.system),
        )).read({
          operation: 'vector-state',
          config: f.config,
          options: {model},
        });
        const proof = yield* Schema.decodeUnknownEffect(recallVectorQueryStateSchema)(proofReply.value);
        if (proof.readiness !== 'current') return yield* Effect.die('Vector opening proof unavailable.');
        yield* installSynchronousScoringStall(f.database);
        const observed = yield* observedWorker(f);
        const boundary = yield* makeReadyRecallReadBoundary(
          yield* makeReadDeadline(RECALL_READY_READ_MILLISECONDS),
        ).pipe(Effect.provideService(SystemInfo, observed.system));
        const child = yield* boundary
          .read({
            operation: 'vector-scores',
            config: f.config,
            options: {
              model,
              state: proof.state,
              corpusGeneration: proof.corpusGeneration,
              queryVector: vector,
              limit: 12,
            },
          })
          .pipe(Effect.forkScoped);
        const pid = yield* Effect.raceFirst(
          Effect.gen(function* () {
            while (!(yield* f.fs.exists(observed.entered))) yield* Effect.sleep(5);
            return yield* awaitNativePid(f, observed.entered);
          }),
          Fiber.join(child).pipe(
            Effect.andThen(
              TestError.make({message: 'Owned vector worker completed before native scoring could be cancelled.'}),
            ),
          ),
        );
        yield* Fiber.interrupt(child);
        expect(observed.system.isProcessRunning(pid)).toBe(false);
        // Native SQL views assert the actual connection timeout inside the query.
        if (!observed.native)
          expect(JSON.parse(yield* f.fs.readFileString(observed.timeoutFile))).toEqual({timeout: 50});
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    {timeout: compiledWorkerExampleMilliseconds},
  );
});
