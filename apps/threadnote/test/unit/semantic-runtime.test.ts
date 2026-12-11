import {type FFIFunction} from 'bun:ffi';
import * as EffectArray from 'effect/Array';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {it as effectIt} from '@effect/vitest';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import * as BunServices from '@effect/platform-bun/BunServices';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Queue,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  Result,
  Scope,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, it, vi} from 'vitest';
import fc from 'fast-check';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {SystemInfo} from '@threadnote/platform/system';
import * as platformSystem from '@threadnote/platform/system';
import {TestClock as SemanticTestClock} from 'effect/testing';
import {CommandCleanupUnconfirmed, CommandExecutor} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {nativeTypeScriptAssetPins} from '@threadnote/graph/typescript_native_asset_pins';
import * as nativeTypeScriptRuntime from '@threadnote/graph/typescript_runtime';
import {semanticSessionLimits} from '../../src/semantic/admission.js';
import {semanticTreeDigest} from '../../src/semantic/fingerprint.js';
import * as fingerprint from '../../src/semantic/fingerprint.js';
import {Observation, type QueryOutcome} from '@threadnote/semantic/contracts';
import {
  makeSemanticReadinessJobs,
  makeSemanticStartupBinding,
  runSemanticSelectedVerification,
} from '../../src/semantic/readiness_jobs.js';
import {makeReadDeadline, ReadDeadlineContext} from '@threadnote/platform/read_deadline';
import {makeSemanticAgentDiskQueries} from '../../src/semantic/agent_query_store.js';
import {semanticAgentQueryKey} from '../../src/semantic/agent_query_protocol.js';
import {
  makeWindowsSemanticSources,
  takeSemanticPrepared,
  SemanticPrivateSourceEvidence,
  SemanticSessionFault,
  SemanticJavaRuntimeVerifier,
  SemanticSetupFault,
  type SemanticSession,
  type DiagnosticDelta,
} from '../../src/semantic/provider.js';
import {
  makeSemanticAdmission,
  makeSemanticCoordinator,
  ensureSemanticEndpoint,
  serveSemanticEndpoint,
  requestSemanticEndpoint,
  semanticCatalogKey,
  semanticBootstrapCatalog,
  runSemanticCoordinatorWorker,
  verifyJavaSemanticCandidate,
  type JavaHostCandidate,
} from '../../src/semantic/coordinator.js';
import * as javaProvider from '../../src/semantic/providers/java.js';
import * as javaRuntime from '../../src/semantic/providers/java_runtime.js';
import * as typescriptProvider from '../../src/semantic/providers/typescript.js';
import {TestCommandExecutorLayer, TestSystemInfoLayer} from '../helpers/system-layer.js';
import {testRuntimePolicyLayer} from '../helpers/runtime-policy.js';
import * as semanticTransport from '../../src/semantic/lsp_transport.js';
import {
  LspFrameDecoder,
  LspFault,
  encodeLspFrame,
  makeLspClient,
  runWindowsProjectProbe,
  spawnLspWire,
  spawnSemanticProcess,
  PreparationRelativePath,
  SemanticUntrackedContent,
  SemanticWireStartup,
  type LspWire,
  type UntrackedContentNote,
  type WireStop,
} from '../../src/semantic/lsp_transport.js';
// Intercept only libraries opened in the panic fixture's scope, using the same native seam as provider-process tests.
const nativeWait4Sample = vi.hoisted(() => ({
  active: undefined as ((symbols: object) => void) | undefined,
}));
vi.mock('bun:ffi', async importOriginal => {
  const real = await importOriginal<typeof import('bun:ffi')>();
  return {
    ...real,
    dlopen: <Fns extends Record<string, FFIFunction>>(name: Parameters<typeof real.dlopen>[0], symbols: Fns) => {
      const library = real.dlopen(name, symbols);
      nativeWait4Sample.active?.(library.symbols);
      return library;
    },
  };
});

type Message = Parameters<LspWire['send']>[0];
const fakeWire = Effect.gen(function* () {
  const incoming = yield* Queue.bounded<Message, Cause.Done>(64);
  const sent = yield* Queue.bounded<Message>(128);
  let finishes = 0;
  const wire: LspWire = {
    pid: 1,
    messages: Stream.fromQueue(incoming),
    failure: () => undefined,
    beginClosing: Effect.void,
    send: message =>
      Effect.sync(() => {
        if (message.method === 'shutdown') Queue.offerUnsafe(incoming, {jsonrpc: '2.0', id: message.id, result: null});
        else Queue.offerUnsafe(sent, message);
      }),
    finish: Effect.gen(function* () {
      finishes++;
      yield* Queue.end(incoming);
      return {code: 0, drained: true, forced: false, stdioClosed: true, fault: undefined};
    }),
  };
  return {wire, sent, incoming, finishes: () => finishes};
});
const admissionLayer = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, cryptoLayer, TestSystemInfoLayer);
const javaCandidate = (): JavaHostCandidate => ({
  runtimeCandidate: {
    serverDirectory: '/qualified/jdtls',
    serverTreeDigest: javaRuntime.javaRuntimeQualification.serverTreeDigest,
    runtimeJavaHome: '/qualified/jdk25',
    runtimeSdkDigest: javaRuntime.javaRuntimeQualification.runtimeSdkDigest,
    projectJavaHome: '/qualified/jdk21',
    projectSdkDigest: javaRuntime.javaRuntimeQualification.projectSdkDigest,
  },
  environments: [
    {id: 'prepared-main', metadataFile: '/prepared/model.json', metadataDigest: sha256HexSync('prepared')},
  ],
});
const CoordinatorTestLayer = Layer.effectContext(
  Layer.build(
    Layer.mergeAll(
      admissionLayer,
      Layer.succeed(ChildEnvironmentPolicy, {sanitizeExternal: () => ({}), preserveIntendedChild: () => ({})}),
      Layer.succeed(CommandExecutor, {
        execute: () => Effect.die('Java analysis must not run a host version/build command'),
        executeStreaming: () => Effect.die('Java analysis must not stream a build'),
      }),
    ),
  ).pipe(TestClock.withLive),
);
const javaCoordinatorFixture = Effect.fn('test.javaCoordinatorFixture')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'tn-java-coordinator-'}));
  const project = path.join(root, 'source');
  const home = path.join(root, 'home');
  for (const directory of [project, home]) yield* fs.makeDirectory(directory, {mode: 0o700});
  const text = 'class Main {}\n';
  const file = path.join(project, 'Main.java');
  yield* fs.writeFileString(file, text);
  const projectUri = (yield* path.toFileUrl(project)).href;
  const basis: Observation = {
    version: 1,
    repository: 'java-coordinator-test',
    worktree: projectUri,
    project: projectUri,
    configuration: sha256HexSync('initial'),
    toolchain: sha256HexSync('initial SDK'),
    provider: {id: 'jdtls', version: javaRuntime.javaRuntimeQualification.serverVersion, generation: 0},
    view: {kind: 'overlay', id: 'main', owner: 'test-owner', epoch: 0},
    uri: (yield* path.toFileUrl(file)).href,
    content: sha256HexSync(text),
    documentVersion: 1,
    projectEpoch: 0,
  };
  const defaultCandidate = javaCandidate();
  const sdkDirectory = path.join(root, 'sdk');
  const candidate = {
    ...defaultCandidate,
    runtimeCandidate: {
      ...defaultCandidate.runtimeCandidate,
      serverDirectory: path.join(sdkDirectory, 'jdtls'),
      runtimeJavaHome: path.join(sdkDirectory, 'jdk25'),
      projectJavaHome: path.join(sdkDirectory, 'jdk21'),
    },
  };
  yield* fs.makeDirectory(sdkDirectory, {mode: 0o700});
  for (const directory of [
    candidate.runtimeCandidate.serverDirectory,
    candidate.runtimeCandidate.runtimeJavaHome,
    candidate.runtimeCandidate.projectJavaHome,
  ])
    yield* fs.makeDirectory(directory, {mode: 0o700});
  const events: string[] = [];
  const upsertMilliseconds: number[] = [];
  const diagnosticMilliseconds: number[] = [];
  const upsertStarted = yield* Deferred.make<void>();
  const terminated = yield* Deferred.make<void>();
  const control: {
    failAfterPid: boolean;
    rejectSdk: boolean;
    crash: boolean;
    graceful: boolean;
    available: boolean;
    afterCommit: Effect.Effect<void, unknown>;
    blockUpsert: boolean;
    beforeUpsert: Effect.Effect<void>;
    beforeProject: Effect.Effect<void>;
    terminations: number;
    beforeSourceCapture: Effect.Effect<void>;
  } = {
    failAfterPid: false,
    rejectSdk: false,
    crash: false,
    graceful: true,
    available: true,
    afterCommit: Effect.void,
    blockUpsert: false,
    beforeUpsert: Effect.void,
    beforeProject: Effect.void,
    terminations: 0,
    beforeSourceCapture: Effect.void,
  };
  const constructions: {options: javaProvider.JavaAnalysisOptions; isActive: () => boolean}[] = [];
  let finishes = 0;
  // SDK/process construction are mocked; coordinator admission, selection, fingerprints and closure are real.
  const sdk = vi.spyOn(javaRuntime, 'makeJavaRuntime').mockImplementation(() =>
    Effect.suspend(() => {
      events.push('verify-sdk');
      return control.rejectSdk
        ? Effect.fail(
            SemanticSetupFault.make({
              providerId: 'jdtls',
              component: 'sdk',
              reason: 'incompatible',
              requiredVersion: javaRuntime.javaRuntimeQualification.serverVersion,
              requiredSdkVersion: javaRuntime.javaRuntimeQualification.runtimeVersion,
              nextAction: 'Restore the qualified fixture SDK',
            }),
          )
        : Effect.succeed({
            identity: sha256HexSync('fixture SDK'),
            projectJavaHome: candidate.runtimeCandidate.projectJavaHome,
            verify: Effect.sync((): undefined => {}),
            analysis: () => Effect.die('The coordinator must use the analysis factory'),
            preparation: () => Effect.die('The coordinator must never import or build'),
          });
    }),
  );
  const factory = vi
    .spyOn(javaProvider, 'makeJavaAnalysis')
    .mockImplementation((options, started, active, captureEditSource) =>
      Effect.gen(function* () {
        yield* Schema.decodeEffect(Observation)(options.basis);
        const startup = yield* SemanticWireStartup;
        const sourceEvidence = yield* SemanticPrivateSourceEvidence;
        const mutations = yield* Semaphore.make(1);
        startup?.termination(
          Effect.gen(function* () {
            control.terminations++;
            yield* Deferred.succeed(terminated, undefined);
          }),
        );
        const isActive = active ?? (() => true);
        constructions.push({options: structuredClone(options), isActive});
        let ended = false;
        const finish = Effect.sync(() => {
          if (!ended) finishes++;
          ended = true;
          startup?.cleanup('drained');
          return {code: 0, drained: true, stdioClosed: true, forced: false, fault: undefined};
        });
        yield* started(process.pid, finish);
        events.push('pid-bound');
        if (control.failAfterPid) return yield* LspFault.make({code: 'protocol'});
        const documents = new Map<string, Observation>();
        const outcome = (observation: Observation): Extract<QueryOutcome, {status: 'ok'}> => ({
          version: 1,
          status: 'ok',
          items: [],
          evidence: {
            basis: 'semantic',
            observation,
            scope: 'project:fixture',
            completeness: 'partial',
            limitations: [],
          },
        });
        const api = {
          upsert: (observation: Observation, _text: string, language: string, milliseconds: number) =>
            mutations.withPermit(
              Effect.gen(function* () {
                events.push('source-upsert');
                upsertMilliseconds.push(milliseconds);
                yield* control.beforeUpsert;
                if (control.blockUpsert) {
                  yield* Deferred.succeed(upsertStarted, undefined);
                  return yield* Effect.never.pipe(Effect.ensuring(Deferred.await(terminated)));
                }
                expect(language).toBe('java');
                if (sourceEvidence && observation.documentVersion === null) {
                  if (!captureEditSource) return yield* SemanticSessionFault.make({reason: 'stale'});
                  yield* control.beforeSourceCapture;
                  const captured = yield* captureEditSource(observation.uri);
                  yield* sourceEvidence.beforeUpsert(captured, documents.get(observation.uri));
                  yield* sourceEvidence.bind(captured, observation);
                }
                documents.set(observation.uri, structuredClone(observation));
                return observation;
              }),
            ),
          query: (_operation: Parameters<SemanticSession['query']>[0], observation: Observation) =>
            Effect.suspend(() => {
              if (control.crash) return LspFault.make({code: 'exit'});
              if (control.rejectSdk) {
                control.available = false;
                return LspFault.make({code: 'prerequisite'});
              }
              return Effect.succeed(outcome(observation));
            }),
          diagnostics: (observation: Observation, milliseconds: number) =>
            Effect.gen(function* () {
              if (!isActive()) return yield* LspFault.make({code: 'closing'});
              events.push('diagnostic-committed');
              diagnosticMilliseconds.push(milliseconds);
              const delta: DiagnosticDelta = {
                observation,
                evidence: outcome(observation).evidence,
                items: [],
                added: [],
                remaining: [],
                resolved: [],
              };
              yield* control.afterCommit;
              return delta;
            }),
          prepare: (_operation: Parameters<NonNullable<SemanticSession['prepare']>>[0], observation: Observation) =>
            Effect.succeed(outcome(observation)),
          observation: (uri: string) => Effect.succeed(documents.get(uri)),
          project: () =>
            control.beforeProject.pipe(
              Effect.as({
                configuration: options.basis.configuration,
                profile: {kind: 'prepared-java' as const, build: 'maven' as const},
              }),
            ),
          available: Effect.sync(() => !ended && control.available),
          invalidate: Effect.gen(function* () {
            expect((yield* mutations.withPermitsIfAvailable(1)(Effect.void))._tag).toBe('Some');
            expect(isActive()).toBe(false);
            events.push('invalidate');
          }),
          close: finish.pipe(Effect.map(receipt => ({...receipt, graceful: control.graceful}))),
        };
        return {pid: process.pid, api};
      }),
    );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      sdk.mockRestore();
      factory.mockRestore();
    }),
  );
  return {
    fs,
    path,
    root,
    project,
    home,
    text,
    file,
    basis,
    candidate,
    events,
    upsertMilliseconds,
    diagnosticMilliseconds,
    control,
    upsertStarted,
    terminated,
    constructions,
    factory,
    sdk,
    finishes: () => finishes,
    make: () => makeSemanticCoordinator({enabled: true, dataHome: home, java: candidate, worktree: basis.worktree}),
  };
});

describe.skipIf(process.platform === 'win32')('Java coordinator registration', () => {
  effectIt.layer(CoordinatorTestLayer, {buildPerTest: true})(layerIt => {
    // Positive delegation requires actual source-owned host pins; this is not all-platform SDK proof.
    layerIt.effect.skipIf(javaRuntime.javaRuntimePinsForHost() === undefined)(
      'Java runtime delegates repeated proof to the host port and retains the original refusing default',
      () =>
        Effect.gen(function* () {
          const f = yield* javaCoordinatorFixture();
          f.sdk.mockRestore();
          let proofs = 0;
          const runtime = yield* javaRuntime.makeJavaRuntime(f.candidate.runtimeCandidate).pipe(
            Effect.provideService(SemanticJavaRuntimeVerifier, candidate =>
              Effect.sync(() => {
                expect(candidate).toEqual(f.candidate.runtimeCandidate);
                proofs++;
              }),
            ),
          );
          expect(proofs).toBe(1);
          yield* runtime.verify;
          expect(proofs).toBe(2);
          // These authored directories contain no SDK; absence of a trusted host port must still refuse them.
          const refused = yield* javaRuntime.makeJavaRuntime(f.candidate.runtimeCandidate).pipe(Effect.result);
          expect(refused._tag).toBe('Failure');
          const original = yield* verifyJavaSemanticCandidate(f.candidate).pipe(
            Effect.provideService(SemanticJavaRuntimeVerifier, () => Effect.void),
            Effect.result,
          );
          expect(original._tag).toBe('Failure');
          expect(f.factory).not.toHaveBeenCalled();
        }).pipe(TestClock.withLive),
    );
    layerIt.effect.skipIf(javaRuntime.javaRuntimePinsForHost() !== undefined)(
      'Java runtime refuses an unvetted host before invoking the host verifier port',
      () =>
        Effect.gen(function* () {
          const f = yield* javaCoordinatorFixture();
          f.sdk.mockRestore();
          let proofs = 0;
          const refused = yield* javaRuntime.makeJavaRuntime(f.candidate.runtimeCandidate).pipe(
            Effect.provideService(SemanticJavaRuntimeVerifier, () =>
              Effect.sync(() => {
                proofs++;
              }),
            ),
            Effect.result,
          );
          expect(refused).toMatchObject({
            _tag: 'Failure',
            failure: {_tag: 'SemanticSetupFault', providerId: 'jdtls', reason: 'incompatible', component: 'provider'},
          });
          expect(proofs).toBe(0);
          const original = yield* javaRuntime.makeJavaRuntime(f.candidate.runtimeCandidate).pipe(Effect.result);
          expect(original._tag).toBe('Failure');
          const candidate = yield* verifyJavaSemanticCandidate(f.candidate).pipe(
            Effect.provideService(SemanticJavaRuntimeVerifier, () => Effect.void),
            Effect.result,
          );
          expect(candidate._tag).toBe('Failure');
          expect(f.factory).not.toHaveBeenCalled();
        }).pipe(TestClock.withLive),
    );
    layerIt.effect('interrupts a blocked owned semantic query when its HTTP client aborts', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        let delegated = 0;
        const original = f.factory.getMockImplementation();
        if (!original) throw new Error('Expected the owned analysis fixture');
        f.factory.mockImplementation((...arguments_) =>
          original(...arguments_).pipe(
            Effect.map(analysis => ({
              ...analysis,
              api: {
                ...analysis.api,
                query: (...request: Parameters<SemanticSession['query']>) =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(entered, undefined);
                    // Block before any query result or Java diagnostic publication commits.
                    yield* Deferred.await(release).pipe(
                      Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                    );
                    delegated++;
                    return yield* analysis.api.query(...request);
                  }),
              },
            })),
          ),
        );
        const coordinator = yield* f.make();
        const directory = yield* f.fs.realPath(
          yield* f.fs.makeTempDirectoryScoped({prefix: 'tn-abort-', directory: '/tmp'}),
        );
        const token = sha256HexSync('owned-http-abort');
        const endpoint = yield* serveSemanticEndpoint(coordinator, {directory, token, worktree: f.basis.worktree});
        const attachedReply = yield* requestSemanticEndpoint(endpoint.socket, token, {
          operation: 'attach',
          observation: f.basis,
          text: f.text,
          language: 'java',
          environment: 'prepared-main',
        });
        const attachment = Schema.Struct({observation: Observation, capability: Schema.String});
        const refusal = Schema.decodeUnknownResult(
          Schema.Struct({
            status: Schema.Literals(['unavailable', 'experimental', 'ok']),
            reason: Schema.optionalKey(
              Schema.Literals([
                'protocol',
                'prerequisite',
                'rejected',
                'setup',
                'capacity',
                'conflict',
                'closing',
                'stale',
              ]),
            ),
            setup: Schema.optionalKey(
              Schema.Struct({
                component: Schema.Literals(['provider', 'sdk', 'runtime', 'project']),
                reason: Schema.Literals(['missing', 'incompatible', 'unavailable']),
              }),
            ),
          }),
        )(attachedReply);
        const safeRefusal =
          refusal._tag === 'Success'
            ? {
                status: refusal.success.status,
                reason: refusal.success.reason,
                kind: refusal.success.setup?.component,
                code: refusal.success.setup?.reason,
              }
            : {status: 'unrecognized-refusal'};
        expect(Schema.is(attachment)(attachedReply), JSON.stringify(safeRefusal)).toBe(true);
        const attached = yield* Schema.decodeUnknownEffect(attachment)(attachedReply);
        const query = () =>
          requestSemanticEndpoint(
            endpoint.socket,
            token,
            {
              operation: 'query',
              observation: attached.observation,
              query: 'symbols',
              milliseconds: 10000,
            },
            attached.capability,
          );
        yield* Effect.gen(function* () {
          const client = yield* Effect.forkChild(query());
          yield* Deferred.await(entered);
          expect(delegated).toBe(0);
          yield* Fiber.interrupt(client);
          const clientExit = yield* Fiber.await(client);
          expect(clientExit._tag).toBe('Failure');
          // Real loopback synchronization only; this is not a250ms cancellation/native-drain benchmark.
          const cancelled = yield* Deferred.await(interrupted).pipe(Effect.timeoutOption(1000));
          expect(cancelled._tag, 'The server query must observe client abort before the release gate opens').toBe(
            'Some',
          );
          expect(delegated).toBe(0);
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        expect(yield* query()).toMatchObject({status: 'ok'});
        expect(delegated).toBe(1);
        expect(yield* f.fs.readFileString(f.file)).toBe(f.text);
        expect(f.control.terminations).toBe(0);
        yield* requestSemanticEndpoint(
          endpoint.socket,
          token,
          {operation: 'close', observation: attached.observation},
          attached.capability,
        );
        expect(f.finishes()).toBe(1);
        expect(yield* coordinator.status).toMatchObject({providers: 0, queued: 0, quarantined: 0});
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('read timeouts keep the session until consecutive ones retire it, and none quarantine it', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const basis = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
        const attached = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        const timeout = () => Effect.fail(LspFault.make({code: 'timeout'}));
        const read = (observation: typeof attached.observation, milliseconds = 1000) =>
          coordinator.use(observation, milliseconds, api => api.query('symbols', observation, undefined, 1000));
        const timedOut = (observation: typeof attached.observation) =>
          Effect.flip(coordinator.use(observation, 1000, timeout));
        const awaitFinishes = (count: number) =>
          Effect.gen(function* () {
            for (let attempt = 0; attempt < 100 && f.finishes() < count; attempt++) yield* Effect.sleep(10);
            expect(f.finishes()).toBe(count);
          });
        // Navigation reads only attach: a timeout in its short budget must not retire the session it found.
        expect(yield* Effect.flip(coordinator.use(attached.observation, 1000, timeout, 'attach-read'))).toMatchObject({
          code: 'timeout',
        });
        expect(yield* coordinator.status).toMatchObject({providers: 1, quarantined: 0, failures: []});
        expect(f.finishes()).toBe(0);
        expect(yield* read(attached.observation)).toMatchObject({status: 'ok'});
        // A deadline that ends while the read waits for a query permit says nothing about the provider.
        const gate = yield* Deferred.make<void>();
        const entered = yield* Queue.unbounded<void>();
        const holders = yield* Effect.forkChild(
          Effect.forEach(
            EffectArray.range(1, semanticSessionLimits.queriesPerSession),
            () =>
              coordinator.use(attached.observation, 5000, () =>
                Queue.offer(entered, undefined).pipe(Effect.andThen(Deferred.await(gate))),
              ),
            {concurrency: 'unbounded'},
          ),
        );
        // Every permit is held once each holder runs inside the provider call.
        yield* Effect.forEach(EffectArray.range(1, semanticSessionLimits.queriesPerSession), () => Queue.take(entered));
        for (let attempt = 0; attempt < 3; attempt++)
          expect(yield* Effect.flip(read(attached.observation, 20))).toMatchObject({code: 'timeout'});
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(holders);
        expect(f.finishes()).toBe(0);
        // A read past its caller's deadline was cancelled on the wire: the warm session stays and nothing counts
        // toward the restart quarantine, so a later attach (readiness included) reuses it. An answered read resets
        // the count of consecutive read timeouts.
        expect(yield* timedOut(attached.observation)).toMatchObject({code: 'timeout'});
        expect(yield* read(attached.observation)).toMatchObject({status: 'ok'});
        expect(yield* timedOut(attached.observation)).toMatchObject({code: 'timeout'});
        expect(yield* timedOut(attached.observation)).toMatchObject({code: 'timeout'});
        expect(yield* coordinator.status).toMatchObject({providers: 1, quarantined: 0, failures: []});
        expect(f.finishes()).toBe(0);
        const again = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        expect(again.observation.provider.generation).toBe(attached.observation.provider.generation);
        // A third read timeout in a row means the provider stopped answering: it is retired, still not quarantined.
        expect(yield* timedOut(again.observation)).toMatchObject({code: 'timeout'});
        yield* awaitFinishes(1);
        expect(yield* coordinator.status).toMatchObject({quarantined: 0, failures: []});
        // A timeout for any other purpose retires the session at once, and it is not quarantined either.
        const replaced = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        expect(yield* Effect.flip(coordinator.use(replaced.observation, 1000, timeout, 'prepare'))).toMatchObject({
          code: 'timeout',
        });
        yield* awaitFinishes(2);
        expect(yield* coordinator.status).toMatchObject({quarantined: 0, failures: []});
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('a client that ends its attach request keeps the provider session', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const basis = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
        const first = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        const entered = yield* Deferred.make<void>();
        f.control.beforeProject = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
        // Navigation attaches inside a short budget and interrupts the attach when its deadline ends.
        const attaching = yield* Effect.forkChild(
          coordinator.attach(basis, f.text, 'java', 'prepared-main', undefined, true),
        );
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(attaching);
        f.control.beforeProject = Effect.void;
        expect(yield* coordinator.status).toMatchObject({sessions: 1, quarantined: 0, failures: []});
        expect(f.finishes()).toBe(0);
        const again = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main', undefined, true);
        expect(again.observation.provider.generation).toBe(first.observation.provider.generation);
        expect(f.constructions).toHaveLength(1);
        yield* coordinator.closeView(again.observation);
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('replaces an invalidated provider session within the same attach request', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const basis = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
        const first = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        // An interrupted write or check leaves the provider registered but unavailable.
        f.control.available = false;
        const upserts = EffectArray.filter(f.events, event => event === 'source-upsert').length;
        const replaced = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        expect(replaced.observation.provider.generation).toBeGreaterThan(first.observation.provider.generation);
        expect(f.constructions).toHaveLength(2);
        expect(f.finishes()).toBe(1);
        expect(EffectArray.filter(f.events, event => event === 'source-upsert')).toHaveLength(upserts + 1);
        f.control.available = true;
        const reused = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        expect(reused.observation.provider.generation).toBe(replaced.observation.provider.generation);
        expect(f.constructions).toHaveLength(2);
        yield* coordinator.closeView(reused.observation);
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('old generations cannot poison or retire a healthy replacement source session', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const native = yield* privateNativeSourceOracle(f.text);
        // Construct real POSIX admission before selecting the synthetic Windows source issuer.
        const coordinator = yield* f.make();
        const platform = vi.spyOn(platformSystem, 'runtimePlatform', 'get').mockReturnValue('win32');
        yield* Effect.addFinalizer(() => Effect.sync(() => platform.mockRestore()));
        const basis = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
        const previous = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        yield* coordinator.closeView(previous.observation);
        const current = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        expect(current.observation.provider.generation).toBeGreaterThan(previous.observation.provider.generation);
        const captures = native.capture.mock.calls.length;
        expect(yield* Effect.flip(coordinator.use(previous.observation, 1000, () => Effect.void))).toMatchObject({
          _tag: 'SemanticSessionFault',
          reason: 'stale',
        });
        expect(native.capture.mock.calls.length).toBe(captures);
        expect(f.finishes()).toBe(1);
        expect(f.constructions[1].isActive()).toBe(true);
        expect(
          yield* coordinator.use(current.observation, 1000, api =>
            api.query('symbols', current.observation, undefined, 1000),
          ),
        ).toMatchObject({status: 'ok'});
        expect(yield* coordinator.status).toMatchObject({providers: 1, quarantined: 0, failures: []});
        yield* coordinator.closeView(current.observation);
        expect(f.finishes()).toBe(2);
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('an in-flight prepared result cannot poison a replacement source issuer', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const native = yield* privateNativeSourceOracle(f.text);
        // Construct real POSIX admission before selecting the synthetic Windows source issuer.
        const coordinator = yield* f.make();
        const platform = vi.spyOn(platformSystem, 'runtimePlatform', 'get').mockReturnValue('win32');
        yield* Effect.addFinalizer(() => Effect.sync(() => platform.mockRestore()));
        const original = f.factory.getMockImplementation();
        if (!original) throw new Error('Missing owned provider fixture');
        f.factory.mockImplementation((options, started, active, capture) =>
          Effect.gen(function* () {
            const source = yield* SemanticPrivateSourceEvidence;
            const managed = yield* original(options, started, active, capture);
            return {
              ...managed,
              api: {
                ...managed.api,
                prepare: (_operation, observation) =>
                  Effect.gen(function* () {
                    if (!source || !capture) return yield* SemanticSessionFault.make({reason: 'stale'});
                    const captured = yield* capture(observation.uri);
                    const outcome: QueryOutcome = {
                      version: 1,
                      status: 'ok',
                      evidence: {
                        basis: 'semantic',
                        observation,
                        scope: 'project',
                        completeness: 'complete',
                        limitations: [],
                      },
                      items: [
                        {
                          kind: 'prepared-edit',
                          operation: 'rename',
                          sourceBasis: 'pre-request-synchronized-text-v1',
                          files: [{uri: observation.uri, content: observation.content, source: 'disk', observation}],
                        },
                      ],
                    };
                    yield* source.prepared(outcome, [{capture: captured, observation}]);
                    return outcome;
                  }),
              },
            };
          }),
        );
        const basis = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
        const previous = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        let replacement: Observation | undefined;
        let beforeJoin = 0;
        const refused = yield* coordinator
          .usePrepared(previous.observation, 1000, api =>
            Effect.gen(function* () {
              if (!api.prepare) return yield* SemanticSessionFault.make({reason: 'stale'});
              const produced = yield* api.prepare(
                'rename',
                previous.observation,
                {line: 0, character: 0},
                'Next',
                1000,
              );
              // The producing adapter has returned. Retire/install while the old host query is still in flight.
              yield* coordinator.closeView(previous.observation);
              replacement = (yield* coordinator.attach(basis, f.text, 'java', 'prepared-main')).observation;
              beforeJoin = native.capture.mock.calls.length;
              return produced;
            }),
          )
          .pipe(Effect.flip);
        expect(refused).toMatchObject({_tag: 'SemanticSessionFault', reason: 'stale'});
        expect(native.capture.mock.calls.length).toBe(beforeJoin);
        expect(f.finishes()).toBe(1);
        expect(f.factory).toHaveBeenCalledTimes(2);
        expect(f.constructions[1].isActive()).toBe(true);
        if (!replacement) throw new Error('Missing replacement observation');
        const current = replacement;
        const prepared = yield* coordinator.usePrepared(current, 1000, api => {
          if (!api.prepare) return SemanticSessionFault.make({reason: 'stale'});
          return api.prepare('rename', current, {line: 0, character: 0}, 'Next', 1000);
        });
        if (prepared.kind !== 'writer-prepared') throw new Error('Expected current issuer proof');
        prepared.assertCurrentSync();
        expect(yield* coordinator.status).toMatchObject({providers: 1, quarantined: 0, failures: []});
        expect(f.finishes()).toBe(1);
        yield* coordinator.closeView(current);
        expect(f.finishes()).toBe(2);
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('two initial source races keep stale classification and leave a stable attach available', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const native = yield* privateNativeSourceOracle(f.text);
        // Construct real POSIX admission before selecting the synthetic Windows source issuer.
        const coordinator = yield* f.make();
        const platform = vi.spyOn(platformSystem, 'runtimePlatform', 'get').mockReturnValue('win32');
        yield* Effect.addFinalizer(() => Effect.sync(() => platform.mockRestore()));
        const basis = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
        native.text(f.text + '\n');
        expect(yield* Effect.flip(coordinator.attach(basis, f.text, 'java', 'prepared-main'))).toMatchObject({
          _tag: 'SemanticSessionFault',
          reason: 'stale',
        });
        expect(f.factory).not.toHaveBeenCalled();
        expect(yield* coordinator.status).toMatchObject({providers: 0, quarantined: 0, failures: []});
        native.text(f.text);
        f.control.beforeSourceCapture = Effect.sync(() => native.text(f.text + '\n'));
        expect(yield* Effect.flip(coordinator.attach(basis, f.text, 'java', 'prepared-main'))).toMatchObject({
          _tag: 'SemanticSessionFault',
          reason: 'stale',
        });
        expect(f.factory).toHaveBeenCalledOnce();
        expect(f.finishes()).toBe(1); // The post-launch race released only after the original owned finish.
        expect(yield* coordinator.status).toMatchObject({providers: 0, quarantined: 0, failures: []});
        native.text(f.text);
        f.control.beforeSourceCapture = Effect.void;
        const stable = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        expect(stable.observation.provider.generation).toBe(2);
        expect(f.factory).toHaveBeenCalledTimes(2);
        expect(yield* coordinator.status).toMatchObject({providers: 1, quarantined: 0, failures: []});
        yield* coordinator.closeView(stable.observation);
        expect(f.finishes()).toBe(2);
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('a current native mismatch retires only after the adapter mutation permit unwinds', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const native = yield* privateNativeSourceOracle(f.text);
        // Construct real POSIX admission before selecting the synthetic Windows source issuer.
        const coordinator = yield* f.make();
        const platform = vi.spyOn(platformSystem, 'runtimePlatform', 'get').mockReturnValue('win32');
        yield* Effect.addFinalizer(() => Effect.sync(() => platform.mockRestore()));
        const basis = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
        const previous = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        native.change('replaced-native-object', 0);
        expect(yield* Effect.flip(coordinator.attach(basis, f.text, 'java', 'prepared-main'))).toMatchObject({
          _tag: 'SemanticSessionFault',
          reason: 'stale',
        });
        expect(f.events).toContain('invalidate'); // invalidate independently reacquires the actual test semaphore.
        expect(f.constructions[0].isActive()).toBe(false);
        expect(f.finishes()).toBe(1);
        expect(yield* coordinator.status).toMatchObject({providers: 0, quarantined: 0, failures: []});
        native.change('original', 0);
        const next = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
        expect(next.observation.provider.generation).toBeGreaterThan(previous.observation.provider.generation);
        expect(f.constructions[1].isActive()).toBe(true);
        yield* coordinator.closeView(next.observation);
      }).pipe(TestClock.withLive),
    );
    layerIt.effect(
      'cold saved-disk creation supplies the computed configuration digest to the real provider basis boundary',
      () =>
        Effect.gen(function* () {
          const f = yield* javaCoordinatorFixture();
          const coordinator = yield* f.make();
          const basis = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
          const result = yield* coordinator.attach(basis, f.text, 'java', 'prepared-main');
          const expected = yield* semanticTreeDigest(f.project);
          expect(f.constructions[0].options.basis.configuration).toBe(expected);
          expect(result.observation.configuration).toBe(expected);
          expect(Schema.is(Observation)(result.observation)).toBe(true);
          yield* coordinator.closeView(result.observation);
        }).pipe(TestClock.withLive),
    );
    layerIt.effect('Java saved-disk diagnostics share the request deadline with the warm source attachment', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const secondFile = f.path.join(f.project, 'ActionCase.java');
        const secondText = 'class ActionCase {}\n';
        yield* f.fs.writeFileString(secondFile, secondText);
        const secondUri = (yield* f.path.toFileUrl(secondFile)).href;
        const runtime = sha256HexSync('runtime');
        const profile = sha256HexSync('profile');
        const disk = yield* makeSemanticAgentDiskQueries(coordinator, f.basis.worktree, runtime);
        const request = {
          worktree: f.basis.worktree,
          project: f.basis.project,
          uri: f.basis.uri,
          language: 'java' as const,
          environment: 'prepared-main',
          operation: 'diagnostics' as const,
          maxItems: 32,
          maxBytes: 8192,
          milliseconds: 45000,
          profile,
        };
        const first = yield* disk.query({...request, query: semanticAgentQueryKey(runtime, profile, request)});
        expect(first.status).toBe('ok');
        expect(f.upsertMilliseconds).toEqual([10000]);
        f.diagnosticMilliseconds.length = 0;

        const clock = yield* Clock.Clock;
        let elapsed = 0n;
        const now = () => elapsed;
        f.control.beforeUpsert = Effect.sync(() => {
          elapsed = 12_000_000_000n;
        });
        const warm = {...request, uri: secondUri};
        const diagnostic = yield* disk.query({...warm, query: semanticAgentQueryKey(runtime, profile, warm)}).pipe(
          Effect.provideService(Clock.Clock, {
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeMillis: clock.currentTimeMillis,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            monotonicTimeNanosUnsafe: now,
            monotonicTimeNanos: Effect.sync(now),
            sleep: duration => clock.sleep(duration),
          }),
        );
        expect(diagnostic).toMatchObject({
          status: 'ok',
          evidence: {observation: {uri: secondUri, content: sha256HexSync(secondText)}},
        });
        expect(f.upsertMilliseconds).toEqual([10000, 45000]);
        expect(f.diagnosticMilliseconds).toEqual([33000]);

        const references = {...warm, operation: 'references' as const, position: {line: 0, character: 6}};
        const navigation = yield* disk.query({
          ...references,
          query: semanticAgentQueryKey(runtime, profile, references),
        });
        expect(navigation.status).toBe('ok');
        const attachOnly = {...warm, attachOnly: true as const};
        const attached = yield* disk.query({...attachOnly, query: semanticAgentQueryKey(runtime, profile, attachOnly)});
        expect(attached.status).toBe('ok');
        expect(f.upsertMilliseconds).toEqual([10000, 45000, 10000, 10000]);
        expect(f.diagnosticMilliseconds).toEqual([33000, 45000]);
        expect(f.constructions).toHaveLength(1);
      }).pipe(TestClock.withLive),
    );
    layerIt.effect(
      'configuration verification cleanup uncertainty quarantines admitted creation with or without startup control',
      () =>
        Effect.gen(function* () {
          for (const supplied of [false, true]) {
            const f = yield* javaCoordinatorFixture();
            let unknown = false;
            const deadline = yield* makeReadDeadline(120000);
            const error = CommandCleanupUnconfirmed.make({
              executable: 'fixture',
              args: [],
              message: 'Owned cleanup unconfirmed',
            });
            const coordinator = yield* makeSemanticCoordinator({
              enabled: true,
              dataHome: f.home,
              java: f.candidate,
              worktree: f.basis.worktree,
              verifySelected: (_id, _candidate, _runtime, configurationOnly) =>
                configurationOnly ? Effect.fail(error) : Effect.succeed(sha256HexSync('verified')),
            });
            const result = yield* Effect.exit(
              coordinator.attach(
                f.basis,
                f.text,
                'java',
                'prepared-main',
                supplied
                  ? {
                      deadline,
                      remaining: Effect.succeed(118000),
                      stage: () => Effect.void,
                      termination: () => {},
                      cleanup: disposition => {
                        unknown ||= disposition === 'unknown';
                      },
                      cleanupUnknown: () => unknown,
                    }
                  : undefined,
              ),
            );
            expect(result._tag).toBe('Failure');
            if (result._tag === 'Failure')
              expect(Cause.findErrorOption(result.cause)).toMatchObject({value: {_tag: 'CommandCleanupUnconfirmed'}});
            expect(unknown).toBe(supplied);
            expect(f.factory).not.toHaveBeenCalled();
            expect(yield* coordinator.status).toMatchObject({providers: 1, quarantined: 1, imports: 0});
          }
        }).pipe(TestClock.withLive),
    );
    layerIt.effect(
      'an uncertain warm configuration worker also conserves the original session reservation on close',
      () =>
        Effect.gen(function* () {
          const f = yield* javaCoordinatorFixture();
          let uncertain = false;
          const configuration = yield* semanticTreeDigest(f.project);
          const error = CommandCleanupUnconfirmed.make({
            executable: 'fixture',
            args: [],
            message: 'Owned cleanup unconfirmed',
          });
          const coordinator = yield* makeSemanticCoordinator({
            enabled: true,
            dataHome: f.home,
            java: f.candidate,
            worktree: f.basis.worktree,
            verifySelected: (_id, _candidate, _runtime, configurationOnly) =>
              !configurationOnly
                ? Effect.succeed(sha256HexSync('verified'))
                : uncertain
                  ? Effect.fail(error)
                  : Effect.succeed(configuration),
          });
          const attached = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
          uncertain = true;
          const result = yield* coordinator.use(attached.observation, 1000, () => Effect.void).pipe(Effect.exit);
          expect(result._tag).toBe('Failure');
          if (result._tag === 'Failure')
            expect(Cause.findErrorOption(result.cause)).toMatchObject({value: {_tag: 'CommandCleanupUnconfirmed'}});
          yield* coordinator.closeView(attached.observation);
          expect(yield* coordinator.status).toMatchObject({providers: 1, imports: 0, quarantined: 1});
          expect(f.finishes()).toBe(1);
        }).pipe(TestClock.withLive),
    );
    layerIt.effect('an existing-only attach starts no provider session and reuses a running one', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const refused = yield* coordinator
          .attach(f.basis, f.text, 'java', 'prepared-main', undefined, true)
          .pipe(Effect.exit);
        expect(refused._tag).toBe('Failure');
        if (refused._tag === 'Failure')
          expect(Cause.findErrorOption(refused.cause)).toMatchObject({value: {_tag: 'SemanticProviderNotRunning'}});
        expect(f.factory).not.toHaveBeenCalled();
        yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
        expect(f.factory).toHaveBeenCalledTimes(1);
        yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main', undefined, true);
        expect(f.factory).toHaveBeenCalledTimes(1);
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('an existing-only attach never retires a running session whose configuration drifted', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        let configuration = yield* semanticTreeDigest(f.project);
        const coordinator = yield* makeSemanticCoordinator({
          enabled: true,
          dataHome: f.home,
          java: f.candidate,
          worktree: f.basis.worktree,
          verifySelected: (_id, _candidate, _runtime, configurationOnly) =>
            Effect.sync(() => (configurationOnly ? configuration : sha256HexSync('verified'))),
        });
        yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
        configuration = sha256HexSync('drifted configuration');
        const refused = yield* coordinator
          .attach(f.basis, f.text, 'java', 'prepared-main', undefined, true)
          .pipe(Effect.exit);
        expect(refused._tag).toBe('Failure');
        if (refused._tag === 'Failure')
          expect(Cause.findErrorOption(refused.cause)).toMatchObject({value: {_tag: 'SemanticProviderNotRunning'}});
        expect(f.finishes()).toBe(0);
        expect(f.factory).toHaveBeenCalledTimes(1);
      }).pipe(TestClock.withLive),
    );
    layerIt.effect(
      'saved-disk preview attachment reuses the ready provider and refuses drift without granting preparation',
      () =>
        Effect.gen(function* () {
          const f = yield* javaCoordinatorFixture();
          const coordinator = yield* f.make();
          const disk = yield* makeSemanticAgentDiskQueries(coordinator, f.basis.worktree, sha256HexSync('runtime'));
          const seed = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
          const source = {
            worktree: seed.worktree,
            project: seed.project,
            uri: seed.uri,
            language: 'java' as const,
            environment: 'prepared-main',
            profile: sha256HexSync('profile'),
            principal: sha256HexSync('principal'),
          };
          const deadline = yield* makeReadDeadline(120000);
          const prepared = yield* disk.prepare(source, seed.content, {
            deadline,
            remaining: Effect.succeed(120000),
            stage: () => Effect.void,
            termination: () => {},
            cleanup: () => {},
            cleanupUnknown: () => false,
          });
          const checks = EffectArray.filter(f.events, event => event === 'source-upsert').length;
          const attached = yield* disk.attachDisk(seed, f.text, 'java', 'prepared-main');
          expect(attached.observation.view).toEqual(prepared.view);
          expect(attached.observation.provider.generation).toBe(prepared.provider.generation);
          expect(f.constructions).toHaveLength(1);
          expect(EffectArray.filter(f.events, event => event === 'source-upsert').length).toBeGreaterThan(checks);
          const used = yield* coordinator.usePrepared(attached.observation, 1000, api =>
            api.prepare!('rename', attached.observation, {line: 0, character: 6}, 'Renamed', 1000),
          );
          // An ordinary read outcome is not a nominal source-before-request prepared proof.
          expect(used.kind).toBe('ordinary');
          expect(used).not.toHaveProperty('rows');
          expect((yield* disk.attachDisk(f.basis, f.text, 'java', 'prepared-main').pipe(Effect.result))._tag).toBe(
            'Failure',
          );
          expect((yield* disk.attachDisk(seed, f.text, 'java', 'foreign').pipe(Effect.result))._tag).toBe('Failure');
          yield* f.fs.writeFileString(f.file, 'class Changed {}\n');
          expect((yield* disk.attachDisk(seed, f.text, 'java', 'prepared-main').pipe(Effect.result))._tag).toBe(
            'Failure',
          );
          expect(f.constructions).toHaveLength(1);
          yield* f.fs.writeFileString(f.file, f.text);
          f.control.rejectSdk = true;
          expect(
            (yield* coordinator
              .use(attached.observation, 1000, api => api.query('symbols', attached.observation, undefined, 1000))
              .pipe(Effect.result))._tag,
          ).toBe('Failure');
          expect(f.constructions).toHaveLength(1);
        }).pipe(TestClock.withLive),
    );
    layerIt.effect.prop(
      'saved-disk attachment order shares one actual provider per selected project and environment',
      [
        Schema.Array(
          Schema.Struct({environment: Schema.Literals(['prepared-main', 'prepared-other']), nested: Schema.Boolean}),
        ).check(Schema.isBetweenLength(1, 4)),
      ],
      ([requests]) =>
        Effect.gen(function* () {
          const f = yield* javaCoordinatorFixture();
          f.candidate.environments = [
            ...f.candidate.environments,
            {...f.candidate.environments[0], id: 'prepared-other'},
          ];
          const coordinator = yield* f.make();
          const disk = yield* makeSemanticAgentDiskQueries(coordinator, f.basis.worktree, sha256HexSync('runtime'));
          const seed = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
          const nested = f.path.join(f.project, 'nested');
          yield* f.fs.makeDirectory(nested);
          const nestedFile = f.path.join(nested, 'Main.java');
          yield* f.fs.writeFileString(nestedFile, f.text);
          const nestedSeed = {
            ...seed,
            project: (yield* f.path.toFileUrl(nested)).href,
            uri: (yield* f.path.toFileUrl(nestedFile)).href,
          };
          const generations = new Map<string, number>();
          for (const request of requests) {
            const key = JSON.stringify([request.nested, request.environment]);
            const checks = EffectArray.filter(f.events, event => event === 'source-upsert').length;
            const attached = yield* disk.attachDisk(
              request.nested ? nestedSeed : seed,
              f.text,
              'java',
              request.environment,
            );
            const prior = generations.get(key);
            if (prior !== undefined) expect(attached.observation.provider.generation).toBe(prior);
            generations.set(key, attached.observation.provider.generation);
            expect(f.constructions).toHaveLength(new Set(generations.keys()).size);
            expect(EffectArray.filter(f.events, event => event === 'source-upsert').length).toBeGreaterThan(checks);
          }
          expect(new Set(generations.values()).size).toBe(generations.size);
        }).pipe(TestClock.withLive),
      {arbitrary: {runs: 8}},
    );
    layerIt.effect('warm saved-disk startup binds its cancellation to the retained session capability', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture().pipe(TestClock.withLive);
        const coordinator = yield* f.make().pipe(TestClock.withLive);
        const basis = {...f.basis, view: {...f.basis.view, kind: 'disk' as const}, documentVersion: null};
        yield* coordinator.attach(basis, f.text, 'java', 'prepared-main').pipe(TestClock.withLive);
        f.control.blockUpsert = true;
        const source = {
          worktree: basis.worktree,
          project: basis.project,
          uri: basis.uri,
          language: 'java' as const,
          environment: 'prepared-main',
          profile: sha256HexSync('profile'),
          principal: sha256HexSync('principal'),
        };
        const jobs = yield* makeSemanticReadinessJobs({
          worktree: basis.worktree,
          prepare: (_source, _content, control) =>
            coordinator
              .attach(basis, f.text, 'java', 'prepared-main', control)
              .pipe(Effect.map(result => result.observation)),
          current: () => Effect.succeed(true),
          close: coordinator.closeView,
        });
        const started = yield* jobs.start(source, basis.content);
        if (started.status !== 'ok' || !started.job) throw new Error('Missing startup job');
        yield* Deferred.await(f.upsertStarted);
        const scope = [source.profile, source.principal, source.worktree] as const;
        const cancelled = yield* jobs.cancel(started.job, ...scope);
        expect(cancelled).toMatchObject({status: 'ok', progress: {state: 'cancelling', cleanup: 'pending'}});
        expect(f.control.terminations).toBe(0);
        yield* TestClock.adjust(2000);
        yield* Deferred.await(f.terminated);
        yield* Effect.yieldNow;
        expect(f.control.terminations).toBe(1);
        expect(f.constructions).toHaveLength(1);
        const terminal = yield* jobs.status(started.job, ...scope).pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({until: result => result.status === 'ok' && result.progress.state === 'cancelled'}),
        );
        expect(terminal).toMatchObject({
          status: 'ok',
          progress: {state: 'cancelled', cleanup: 'drained'},
        });
        expect(yield* coordinator.status.pipe(TestClock.withLive)).toMatchObject({providers: 0, quarantined: 0});
      }),
    );
    layerIt.effect('reports separate Java SDK requirements without starting a provider', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const first = yield* coordinator.status;
        const pins = javaRuntime.javaRuntimePinsForHost();
        const runtimeVersion = pins?.runtimeVersion ?? '25.0.5+8';
        const projectVersion = pins?.projectVersion ?? '21.0.13+9';
        const expected = {
          platform: pins?.platform ?? 'unavailable',
          runtimeSdk: {language: 'java', version: runtimeVersion},
          projectSdk: {language: 'java', version: projectVersion},
          nextAction: expect.stringContaining(
            `server Java ${runtimeVersion} and separate project Java ${projectVersion} SDKs with their qualified full-tree digests`,
          ),
        };
        expect(first).toMatchObject({
          providers: 0,
          imports: 0,
          sessions: 0,
          providerProfiles: [
            {
              id: 'jdtls',
              version: '1.63.0-202610191322',
              status: 'experimental',
              prerequisites: 'host-qualified-candidate',
              requirements: expected,
              license: {qualification: 'pending', redistribution: 'release-gated'},
              capabilities: {apply: 'unsupported', commands: 'unsupported'},
            },
          ],
        });
        const requirements = first.providerProfiles[0].requirements;
        if (requirements) Reflect.set(requirements.runtimeSdk, 'version', 'caller mutation');
        expect((yield* coordinator.status).providerProfiles[0].requirements).toEqual(expected);
        expect(f.factory).not.toHaveBeenCalled();
      }).pipe(TestClock.withLive),
    );

    layerIt.effect('refuses existing semantic-parent links before they can redirect writes into source or SDKs', () =>
      Effect.gen(function* () {
        for (const role of ['source', 'serverDirectory', 'runtimeJavaHome', 'projectJavaHome', 'missing'] as const)
          yield* Effect.scoped(
            Effect.gen(function* () {
              const f = yield* javaCoordinatorFixture();
              const target = role === 'source' ? f.project : f.path.join(f.root, 'protected');
              if (role !== 'source' && role !== 'missing') {
                yield* f.fs.makeDirectory(target, {mode: 0o700});
                yield* f.fs.writeFileString(f.path.join(target, 'protected.txt'), 'unchanged');
              }
              const semantic = f.path.join(f.home, 'semantic');
              yield* f.fs.symlink(target, semantic);
              const before = role === 'missing' ? undefined : yield* semanticTreeDigest(target);
              const entries = role === 'missing' ? undefined : yield* f.fs.readDirectory(target);
              const options = {
                enabled: true,
                dataHome: f.home,
                worktree: f.basis.worktree,
                java:
                  role === 'source' || role === 'missing'
                    ? f.candidate
                    : {...f.candidate, runtimeCandidate: {...f.candidate.runtimeCandidate, [role]: target}},
                runtimeIdentity: sha256HexSync('private fixture runtime'),
              };
              for (const endpoint of [false, true]) {
                expect(
                  yield* Effect.flip(
                    endpoint
                      ? ensureSemanticEndpoint(options).pipe(Effect.asVoid)
                      : makeSemanticCoordinator(options).pipe(Effect.asVoid),
                  ),
                ).toMatchObject({code: 'prerequisite'});
                expect(yield* f.fs.readLink(semantic)).toBe(target);
                expect(yield* f.fs.readDirectory(f.home)).toEqual(['semantic']);
                if (role === 'missing') expect(yield* f.fs.exists(target)).toBe(false);
                else {
                  expect(yield* f.fs.readDirectory(target)).toEqual(entries);
                  expect(yield* semanticTreeDigest(target)).toBe(before);
                }
                expect(f.sdk).not.toHaveBeenCalled();
                expect(f.factory).not.toHaveBeenCalled();
              }
            }),
          );
      }).pipe(TestClock.withLive),
    );
    layerIt.effect.prop(
      'refuses shared output overlapping source or any SDK before creating admission, endpoint or lock files',
      [
        Schema.Literals(['source', 'serverDirectory', 'runtimeJavaHome', 'projectJavaHome']),
        Schema.Literals(['same', 'child', 'parent']),
      ],
      ([role, relation]) =>
        Effect.gen(function* () {
          for (const endpoint of [false, true])
            yield* Effect.scoped(
              Effect.gen(function* () {
                const f = yield* javaCoordinatorFixture();
                const protectedRoot = f.path.join(
                  f.root,
                  relation === 'child' ? 'protected' : relation === 'same' ? 'semantic' : 'semantic/protected',
                );
                yield* f.fs.makeDirectory(protectedRoot, {recursive: true, mode: 0o700});
                yield* f.fs.writeFileString(f.path.join(protectedRoot, 'protected.txt'), 'unchanged');
                const home = relation === 'child' ? protectedRoot : f.root;
                const semantic = f.path.join(home, 'semantic');
                const entries = (yield* f.fs.exists(semantic)) ? yield* f.fs.readDirectory(semantic) : undefined;
                const before = yield* semanticTreeDigest(f.root);
                const options = {
                  enabled: true,
                  dataHome: home,
                  worktree: role === 'source' ? (yield* f.path.toFileUrl(protectedRoot)).href : f.basis.worktree,
                  java:
                    role === 'source'
                      ? f.candidate
                      : {
                          ...f.candidate,
                          runtimeCandidate: {...f.candidate.runtimeCandidate, [role]: protectedRoot},
                        },
                  runtimeIdentity: sha256HexSync('private fixture runtime'),
                };
                expect(
                  yield* Effect.flip(
                    endpoint
                      ? ensureSemanticEndpoint(options).pipe(Effect.asVoid)
                      : makeSemanticCoordinator(options).pipe(Effect.asVoid),
                  ),
                ).toMatchObject({code: 'prerequisite'});
                expect(yield* semanticTreeDigest(f.root)).toBe(before);
                expect((yield* f.fs.exists(semantic)) ? yield* f.fs.readDirectory(semantic) : undefined).toEqual(
                  entries,
                );
                expect(f.factory).not.toHaveBeenCalled();
              }),
            );
        }).pipe(TestClock.withLive),
      {arbitrary: {runs: 24}},
    );
    layerIt.effect('requires a canonical Java worktree before any shared write and binds later attachments to it', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const options = {enabled: true, dataHome: f.home, java: f.candidate};
        expect(yield* Effect.flip(makeSemanticCoordinator(options))).toMatchObject({code: 'prerequisite'});
        expect(yield* f.fs.readDirectory(f.home)).toEqual([]);
        const alias = f.path.join(f.root, 'source-alias');
        yield* f.fs.symlink(f.project, alias);
        const worktree = (yield* f.path.toFileUrl(alias)).href;
        for (const endpoint of [false, true]) {
          const launch = {...options, worktree, runtimeIdentity: sha256HexSync('private fixture runtime')};
          expect(
            yield* Effect.flip(
              endpoint
                ? ensureSemanticEndpoint(launch).pipe(Effect.asVoid)
                : makeSemanticCoordinator(launch).pipe(Effect.asVoid),
            ),
          ).toMatchObject({code: 'prerequisite'});
          expect(yield* f.fs.readDirectory(f.home)).toEqual([]);
        }
        const coordinator = yield* f.make();
        expect(
          yield* Effect.flip(coordinator.attach({...f.basis, worktree}, f.text, 'java', 'prepared-main')),
        ).toMatchObject({code: 'prerequisite'});
        expect(f.factory).not.toHaveBeenCalled();
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('checks physical SDK spellings before a shared write can bypass a lexical overlap check', () =>
      Effect.gen(function* () {
        for (const role of ['serverDirectory', 'runtimeJavaHome', 'projectJavaHome'] as const)
          yield* Effect.scoped(
            Effect.gen(function* () {
              const f = yield* javaCoordinatorFixture();
              f.sdk.mockRestore();
              const runtimeCandidate = {...f.candidate.runtimeCandidate};
              const digests = new Map<string, string>();
              for (const [key, digest] of [
                ['serverDirectory', javaRuntime.javaRuntimeQualification.serverTreeDigest],
                ['runtimeJavaHome', javaRuntime.javaRuntimeQualification.runtimeSdkDigest],
                ['projectJavaHome', javaRuntime.javaRuntimeQualification.projectSdkDigest],
              ] as const) {
                const directory = f.path.join(f.root, key);
                yield* f.fs.makeDirectory(directory, {mode: 0o700});
                yield* f.fs.writeFileString(f.path.join(directory, 'protected.txt'), 'unchanged');
                runtimeCandidate[key] = directory;
                digests.set(directory, digest);
              }
              const home = runtimeCandidate[role];
              const alias = f.path.join(f.root, 'sdk-alias');
              yield* f.fs.symlink(home, alias);
              runtimeCandidate[role] = alias;
              // Only SDK bytes are mocked: production canonical-path validation still runs for every role.
              const hashing = vi
                .spyOn(fingerprint, 'semanticSdkDigest')
                .mockImplementation(root => Effect.succeed(digests.get(root) ?? sha256HexSync('unqualified')));
              yield* Effect.addFinalizer(() => Effect.sync(() => hashing.mockRestore()));
              const protectedRoots = [f.project, ...digests.keys()];
              const before = yield* Effect.forEach(protectedRoots, root => semanticTreeDigest(root));
              const options = {
                enabled: true,
                dataHome: home,
                worktree: f.basis.worktree,
                java: {...f.candidate, runtimeCandidate},
                runtimeIdentity: sha256HexSync('private fixture runtime'),
              };
              for (const endpoint of [false, true]) {
                expect(
                  yield* Effect.flip(
                    endpoint
                      ? ensureSemanticEndpoint(options).pipe(Effect.asVoid)
                      : makeSemanticCoordinator(options).pipe(Effect.asVoid),
                  ),
                ).toMatchObject({_tag: 'SemanticSetupFault', reason: 'incompatible'});
                expect(yield* f.fs.readDirectory(home)).toEqual(['protected.txt']);
                expect(yield* Effect.forEach(protectedRoots, root => semanticTreeDigest(root))).toEqual(before);
                expect(f.factory).not.toHaveBeenCalled();
              }
            }),
          );
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('rejects malformed catalogs before SDK access and preserves typed SDK setup failures', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        for (const candidate of [
          {...f.candidate, environments: []},
          {...f.candidate, environments: [f.candidate.environments[0], f.candidate.environments[0]]},
          {...f.candidate, preparation: {build: 'maven'}},
          {...f.candidate, runtimeCandidate: {...f.candidate.runtimeCandidate, commands: ['build']}},
          {...f.candidate, environments: [{...f.candidate.environments[0], policy: 'trusted'}]},
        ])
          expect(yield* Effect.flip(verifyJavaSemanticCandidate(candidate))).toMatchObject({code: 'prerequisite'});
        expect(f.sdk).not.toHaveBeenCalled();
        f.control.rejectSdk = true;
        const coordinator = yield* f.make();
        expect(f.sdk).not.toHaveBeenCalled();
        expect(yield* Effect.flip(coordinator.attach(f.basis, f.text, 'java', 'prepared-main'))).toMatchObject({
          _tag: 'SemanticSetupFault',
          component: 'sdk',
          reason: 'incompatible',
        });
        expect(yield* coordinator.status).toMatchObject({providers: 0, imports: 0, quarantined: 0});
        expect(yield* f.fs.exists(f.path.join(f.home, 'semantic', 'environments'))).toBe(false);
        expect(f.factory).not.toHaveBeenCalled();
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('selects an explicit sealed environment and binds PID before exposing the session', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const attached = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
        expect(f.constructions).toHaveLength(1);
        expect(f.constructions[0].options.candidate).toEqual(f.candidate.runtimeCandidate);
        expect(f.constructions[0].options.environment).toEqual(f.candidate.environments[0]);
        expect((yield* coordinator.status).providers).toBe(1);
        expect((yield* coordinator.status).imports).toBe(0);
        expect(attached.observation.provider.id).toBe('jdtls');
        expect(attached.edits).toBe('preparation-only');
        yield* coordinator.closeView(attached.observation);
        expect(f.constructions[0].isActive()).toBe(false);
        expect(f.finishes()).toBe(1);
        expect(yield* coordinator.status).toMatchObject({providers: 0, imports: 0, quarantined: 0});
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('unknown or omitted environment selection cannot launch or reserve a provider', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        for (const environment of [undefined, 'unknown']) {
          expect((yield* Effect.exit(coordinator.attach(f.basis, f.text, 'java', environment)))._tag).toBe('Failure');
          expect(yield* coordinator.status).toMatchObject({providers: 0, imports: 0, quarantined: 0});
        }
        expect(f.factory).not.toHaveBeenCalled();
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('initialization failure uses the captured stop receipt to release shared admission', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        f.control.failAfterPid = true;
        expect((yield* Effect.exit(coordinator.attach(f.basis, f.text, 'java', 'prepared-main')))._tag).toBe('Failure');
        expect(f.events).toContain('pid-bound');
        expect(f.finishes()).toBe(1);
        expect(yield* coordinator.status).toMatchObject({providers: 0, imports: 0, quarantined: 0});
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('returns the Java committed diagnostic delta without another asynchronous SDK rejection', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const attached = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
        f.control.afterCommit = Effect.sync(() => {
          f.control.rejectSdk = true;
        });
        const delta = yield* coordinator.use(attached.observation, 1000, api =>
          api.diagnostics(attached.observation, 1000),
        );
        expect(delta.observation).toEqual(attached.observation);
        expect(f.events.at(-1)).toBe('diagnostic-committed');
        f.control.rejectSdk = false;
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('source changes retire the old Java view without starting setup', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const attached = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
        yield* f.fs.writeFileString(f.file, 'class Changed {}\n');
        expect(
          (yield* Effect.exit(
            coordinator.use(attached.observation, 1000, api =>
              api.query('definition', attached.observation, {line: 0, character: 1}, 1000),
            ),
          ))._tag,
        ).toBe('Failure');
        expect(f.finishes()).toBe(1);
        expect(f.factory).toHaveBeenCalledOnce();
        expect(yield* coordinator.status).toMatchObject({providers: 0, imports: 0, quarantined: 0});
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('a retired Java API releases the provider before returning its prerequisite failure', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const attached = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
        f.control.rejectSdk = true;
        expect(
          yield* Effect.flip(
            coordinator.use(attached.observation, 1000, api =>
              api.query('definition', attached.observation, {line: 0, character: 1}, 1000),
            ),
          ),
        ).toMatchObject({code: 'prerequisite'});
        expect(f.finishes()).toBe(1);
        expect(yield* coordinator.status).toMatchObject({providers: 0, imports: 0, quarantined: 0});
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('switching prepared Java environments retires the old session before reattachment', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const second = {...f.candidate.environments[0], id: 'prepared-second', metadataDigest: sha256HexSync('second')};
        const coordinator = yield* makeSemanticCoordinator({
          enabled: true,
          dataHome: f.home,
          worktree: f.basis.worktree,
          java: {...f.candidate, environments: [...f.candidate.environments, second]},
        });
        const first = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
        expect(yield* Effect.flip(coordinator.attach(f.basis, f.text, 'java', 'prepared-second'))).toMatchObject({
          code: 'rejected',
        });
        expect(f.constructions[0].isActive()).toBe(false);
        expect((yield* coordinator.status).providers).toBe(0);
        const other = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-second');
        expect(first.observation.toolchain).not.toBe(other.observation.toolchain);
        expect(f.constructions[1].options.environment).toEqual(second);
        expect((yield* coordinator.status).providers).toBe(1);
        yield* coordinator.closeView(other.observation);
        expect(f.finishes()).toBe(2);
        expect(yield* coordinator.status).toMatchObject({providers: 0, imports: 0, quarantined: 0});
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('Java reads renew the idle lease before the original attachment becomes ten minutes old', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        const attached = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
        yield* TestClock.adjust(590000);
        yield* coordinator.use(attached.observation, 1000, api =>
          api.query('definition', attached.observation, {line: 0, character: 1}, 1000),
        );
        yield* TestClock.adjust(11000);
        expect(f.finishes()).toBe(0);
        expect((yield* coordinator.status.pipe(TestClock.withLive)).providers).toBe(1);
        yield* coordinator.closeView(attached.observation).pipe(TestClock.withLive);
        expect(f.finishes()).toBe(1);
        expect(yield* coordinator.status.pipe(TestClock.withLive)).toMatchObject({
          providers: 0,
          imports: 0,
          quarantined: 0,
        });
      }),
    );
    layerIt.effect('two crashes bound restart attempts and leave no admitted provider', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        const coordinator = yield* f.make();
        for (let attempt = 0; attempt < 2; attempt++) {
          const attached = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
          f.control.crash = true;
          expect(
            yield* Effect.flip(
              coordinator.use(attached.observation, 1000, api =>
                api.query('definition', attached.observation, {line: 0, character: 1}, 1000),
              ),
            ),
          ).toMatchObject({_tag: 'LspFault', code: 'exit'});
          yield* coordinator.closeView(attached.observation);
          f.control.crash = false;
          expect(yield* coordinator.status).toMatchObject({
            providers: 0,
            imports: 0,
            quarantined: 0,
            failures: [
              {
                attempts: attempt + 1,
                cause: 'exit',
                nextAction:
                  attempt === 0
                    ? 'Reattach an explicit view once prerequisites are ready'
                    : 'Correct prerequisites and restart the idle coordinator explicitly',
              },
            ],
          });
        }
        expect(yield* Effect.flip(coordinator.attach(f.basis, f.text, 'java', 'prepared-main'))).toMatchObject({
          _tag: 'LspFault',
          code: 'prerequisite',
        });
        expect(f.factory).toHaveBeenCalledTimes(2);
        expect(f.finishes()).toBe(2);
        expect(yield* coordinator.status).toMatchObject({providers: 0, imports: 0, quarantined: 0});
      }).pipe(TestClock.withLive),
    );
    layerIt.effect('failed graceful Java shutdowns retain their cause and exhaust the same restart budget', () =>
      Effect.gen(function* () {
        const f = yield* javaCoordinatorFixture();
        f.control.graceful = false;
        const coordinator = yield* f.make();
        for (let attempt = 0; attempt < 2; attempt++) {
          const attached = yield* coordinator.attach(f.basis, f.text, 'java', 'prepared-main');
          yield* coordinator.closeView(attached.observation);
          expect(yield* coordinator.status).toMatchObject({
            providers: 0,
            imports: 0,
            quarantined: 0,
            failures: [
              {
                attempts: attempt + 1,
                cause: 'shutdown',
                nextAction:
                  attempt === 0
                    ? 'Reattach an explicit view once prerequisites are ready'
                    : 'Correct prerequisites and restart the idle coordinator explicitly',
              },
            ],
          });
          expect(f.finishes()).toBe(attempt + 1);
        }
        expect(yield* Effect.flip(coordinator.attach(f.basis, f.text, 'java', 'prepared-main'))).toMatchObject({
          code: 'prerequisite',
        });
        expect(f.factory).toHaveBeenCalledTimes(2);
      }).pipe(TestClock.withLive),
    );
  });
});
effectIt.layer(CoordinatorTestLayer, {buildPerTest: true})(layerIt => {
  if (process.platform === 'win32') return;
  layerIt.effect.each([false, true])(
    'checks native saved-disk context closing once and retires on configuration drift or owner loss (paired=%s)',
    paired =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({directory: '/tmp', prefix: 'tn-context-closing-'}),
        );
        const project = path.join(root, 'project');
        const home = path.join(root, 'home');
        const executable = path.join(root, 'tsc');
        const sdkDirectory = path.join(root, 'sdk');
        yield* fs.makeDirectory(project, {mode: 0o700});
        yield* fs.makeDirectory(home, {mode: 0o700});
        yield* fs.makeDirectory(sdkDirectory, {mode: 0o700});
        yield* fs.writeFileString(executable, 'fixture compiler');
        const file = path.join(project, 'a.ts');
        const text = 'export const example = 1;\n';
        yield* fs.writeFileString(file, text);
        const worktree = (yield* path.toFileUrl(project)).href;
        const uri = (yield* path.toFileUrl(file)).href;
        const events: string[] = [];
        let configuration = sha256HexSync('original configuration');
        let ownerCurrent = true;
        let candidateChanges = false;
        const assertOriginalCurrent = () => {
          events.push('owner');
          if (!ownerCurrent) throw new Error('Original provider owner lost');
        };
        const mocks = [
          vi.spyOn(nativeTypeScriptRuntime, 'recheckNativeTypeScriptExecutable').mockResolvedValue(undefined),
          vi
            .spyOn(semanticTransport, 'spawnLspWire')
            .mockReturnValue(
              fakeWire.pipe(
                Effect.map(({wire}) => ({...wire, identity: 'fixture-native-owner', assertOriginalCurrent})),
              ),
            ),
          vi.spyOn(typescriptProvider, 'makeTypeScriptSession').mockImplementation((client, options) =>
            Effect.sync(() => {
              expect(options.native?.assertOriginalCurrent).toBe(assertOriginalCurrent);
              let observation: Observation | undefined;
              const unsupported = () => Effect.die('Closing observation must only read the saved observation');
              return {
                upsert: (fixed: Observation) => Effect.sync(() => (observation = fixed)),
                query: unsupported,
                diagnostics: unsupported,
                prepare: unsupported,
                actions: unsupported,
                verifyPolicy: options.verifyPolicy,
                available: Effect.sync(() => observation !== undefined),
                project: () =>
                  Effect.succeed({configuration: options.basis.configuration, fileCount: 1, files: [file]}),
                invalidate: Effect.sync(() => {
                  observation = undefined;
                }),
                close: client.close,
                observation: (target: string) =>
                  Effect.sync(() => {
                    events.push('observation');
                    return observation?.uri === target ? observation : undefined;
                  }),
              };
            }),
          ),
        ];
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const mock of mocks) mock.mockRestore();
          }),
        );
        const coordinator = yield* makeSemanticCoordinator({
          enabled: true,
          dataHome: home,
          worktree,
          nativeCandidate: {
            executable,
            executableDigest: sha256HexSync('fixture compiler'),
            version: nativeTypeScriptAssetPins.version,
            sdkDirectory,
            sdkTreeDigest: sha256HexSync('fixture SDK'),
            sourceCommit: nativeTypeScriptAssetPins.provenance.sourceCommit,
            sourceTree: nativeTypeScriptAssetPins.provenance.sourceTree,
            overlaySha256: nativeTypeScriptAssetPins.provenance.overlaySha256,
          },
          verifySelected: (_id, _candidate, _runtime, configurationOnly) =>
            Effect.sync(() => {
              events.push(configurationOnly ? 'configuration' : 'candidate');
              return configurationOnly ? configuration : sha256HexSync('fixture verification');
            }),
          ...(paired
            ? {
                verifySelectedPair: (_candidate, mode) =>
                  Effect.gen(function* () {
                    events.push(mode);
                    if (candidateChanges) yield* fs.writeFileString(executable, 'fixture compiler changed during pair');
                    return configuration;
                  }),
              }
            : {}),
        });
        const disk = yield* makeSemanticAgentDiskQueries(coordinator, worktree, sha256HexSync('fixture runtime'));
        const seed: Observation = {
          version: 1,
          repository: 'fixture',
          worktree,
          project: worktree,
          configuration,
          toolchain: sha256HexSync('fixture toolchain'),
          provider: {id: 'typescript-native', version: nativeTypeScriptAssetPins.version, generation: 0},
          view: {kind: 'disk', id: 'fixture', owner: 'fixture owner', epoch: 0},
          uri,
          content: sha256HexSync(text),
          documentVersion: null,
          projectEpoch: 0,
        };
        let {observation} = yield* disk.attachDisk(seed, text, 'typescript');
        if (paired) {
          expect(yield* coordinator.observe(observation, 1000, 'disk-publication')).toEqual(observation);
          events.length = 0;
          candidateChanges = true;
          expect(yield* coordinator.observe(observation, 1000, 'disk-publication').pipe(Effect.flip)).toMatchObject({
            code: 'rejected',
          });
          expect(events).toEqual(['candidate-then-configuration']);
          expect(yield* coordinator.status).toMatchObject({sessions: 0, providers: 0});
          candidateChanges = false;
          ({observation} = yield* disk.attachDisk(seed, text, 'typescript'));
        }

        events.length = 0;
        expect(yield* coordinator.observe(observation, 1000, 'disk-publication')).toEqual(observation);
        expect(events).toEqual(
          paired
            ? ['candidate-then-configuration', 'owner', 'observation']
            : ['candidate', 'configuration', 'owner', 'observation'],
        );

        events.length = 0;
        expect(yield* disk.observe(observation, 1000)).toEqual(observation);
        expect(events).toEqual(['configuration', 'candidate', 'candidate', 'configuration', 'observation']);

        events.length = 0;
        expect(yield* disk.observe(observation, 1000, 'context-close')).toEqual(observation);
        expect(events).toEqual(['candidate', 'configuration', 'owner', 'observation']);

        if (paired) {
          events.length = 0;
          yield* coordinator.usePrepared(observation, 1000, () =>
            Effect.sync(() => {
              events.push('prepare');
              return {version: 1, status: 'unsupported', reason: 'Fixture', evidence: null};
            }),
          );
          expect(events).toEqual([
            'configuration-then-candidate',
            'owner',
            'prepare',
            'candidate-then-configuration',
            'owner',
          ]);
        }

        events.length = 0;
        configuration = sha256HexSync('changed configuration');
        expect(yield* coordinator.observe(observation, 1000, 'disk-publication').pipe(Effect.flip)).toMatchObject({
          code: 'rejected',
        });
        expect(events).toEqual(paired ? ['candidate-then-configuration'] : ['candidate', 'configuration']);
        expect(yield* coordinator.status).toMatchObject({sessions: 0, providers: 0});

        configuration = seed.configuration;
        const reattached = yield* disk.attachDisk(seed, text, 'typescript');
        events.length = 0;
        ownerCurrent = false;
        expect(
          yield* coordinator.observe(reattached.observation, 1000, 'disk-publication').pipe(Effect.flip),
        ).toMatchObject({
          code: 'exit',
        });
        expect(events).toEqual(
          paired ? ['candidate-then-configuration', 'owner'] : ['candidate', 'configuration', 'owner'],
        );
        const retired = yield* coordinator.status.pipe(
          Effect.repeat({
            until: status => status.sessions === 0 && status.providers === 0,
            schedule: Schedule.spaced(10),
          }),
          Effect.timeout(1000),
        );
        expect(retired).toMatchObject({sessions: 0, providers: 0});

        if (paired) {
          ownerCurrent = true;
          const overlay = yield* coordinator.attach(
            {...seed, view: {...seed.view, kind: 'overlay'}, documentVersion: 1},
            text,
            'typescript',
          );
          events.length = 0;
          expect(yield* coordinator.observe(overlay.observation, 1000)).toEqual(overlay.observation);
          expect(events).toEqual(['configuration', 'candidate', 'candidate', 'configuration', 'observation']);
        }
      }).pipe(TestClock.withLive),
  );
});

describe('Java catalog identity', () => {
  it('catalog identity is deterministic under environment order and binds each SDK role without mutation', () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.integer({min: 0, max: 32}), {minLength: 1, maxLength: 8}), ids => {
        const candidate = javaCandidate();
        const environments = EffectArray.map(ids, id => ({
          id: 'env-' + id,
          metadataFile: '/models/' + id + '.json',
          metadataDigest: sha256HexSync(String(id)),
        }));
        const java = {...candidate, environments};
        const before = JSON.stringify(java);
        const key = semanticCatalogKey({java});
        expect(semanticCatalogKey({java: {...java, environments: EffectArray.reverse(environments)}})).toBe(key);
        for (const field of [
          'serverDirectory',
          'serverTreeDigest',
          'runtimeJavaHome',
          'runtimeSdkDigest',
          'projectJavaHome',
          'projectSdkDigest',
        ] as const)
          expect(
            semanticCatalogKey({
              java: {...java, runtimeCandidate: {...java.runtimeCandidate, [field]: sha256HexSync(field)}},
            }),
          ).not.toBe(key);
        expect(
          semanticCatalogKey({
            java: {
              ...java,
              environments: [
                {...environments[0], metadataDigest: sha256HexSync('changed')},
                ...EffectArray.drop(environments, 1),
              ],
            },
          }),
        ).not.toBe(key);
        expect(JSON.stringify(java)).toBe(before);
      }),
      {numRuns: 24},
    );
  });
});
const admissionFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'semantic-admission-'});
  const directory = path.join(yield* fs.realPath(home), 'semantic');
  const first = yield* makeSemanticAdmission({directory});
  const second = yield* makeSemanticAdmission({directory});
  return {first, second, fs, path, directory};
});
describe.skipIf(process.platform === 'win32')('shared semantic admission', () => {
  effectIt.effect(
    'enforces the aggregate provider cap and preserves monotonic generations after release',
    () =>
      Effect.gen(function* () {
        const {first, second} = yield* admissionFixture;
        const held = [];
        for (let i = 0; i < 8; i++) {
          const reservation = yield* (i % 2 ? first : second).acquire(EffectString.repeat(64)(i < 4 ? 'a' : 'b'), 2000);
          yield* reservation.finishImport;
          held.push(reservation);
        }
        expect(yield* first.acquire(EffectString.repeat(64)('c'), 100).pipe(Effect.flip)).toMatchObject({
          code: 'timeout',
        });
        expect(yield* second.status).toMatchObject({providers: 8, imports: 0, queued: 0});
        const generation = held.at(-1)!.generation;
        for (const reservation of held) yield* reservation.release(true);
        const next = yield* second.acquire(EffectString.repeat(64)('c'), 2000);
        expect(next.generation).toBeGreaterThan(generation);
        yield* next.release(true);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow filesystem/process lease test entrypoint.
        Effect.provide(admissionLayer),
        TestClock.withLive,
      ),
    10000,
  );
  effectIt.effect(
    'never reclaims an uncertain instance and quarantines an unregistered child after owner reuse',
    () =>
      Effect.gen(function* () {
        const {fs, path, directory} = yield* admissionFixture;
        const system = yield* SystemInfo;
        let observed: string | undefined = 'known-instance';
        const admission = yield* makeSemanticAdmission({directory, processGroupPresent: () => false}).pipe(
          Effect.provideService(SystemInfo, {
            ...system,
            isProcessRunning: () => true,
            canonicalProcessStartIdentity: () => Effect.succeed(observed),
          }),
        );
        const reservation = yield* admission.acquire(EffectString.repeat(64)('a'), 2000);
        observed = undefined;
        expect(yield* admission.status).toMatchObject({providers: 1, quarantined: 0});
        observed = 'new-instance';
        expect(yield* admission.status).toMatchObject({providers: 1, quarantined: 1});
        const ledger = JSON.parse(yield* fs.readFileString(path.join(directory, 'admission-v1.json')));
        expect(ledger.slots[0].owner.identity).toBe('known-instance');
        yield* reservation.release(false);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow filesystem/process lease test entrypoint.
        Effect.provide(admissionLayer),
        TestClock.withLive,
      ),
    10000,
  );
  effectIt.effect(
    'bounds imports across two worktree coordinators and releases FIFO capacity',
    () =>
      Effect.gen(function* () {
        const {first, second} = yield* admissionFixture;
        const a = yield* first.acquire(EffectString.repeat(64)('a'), 2000);
        const b = yield* second.acquire(EffectString.repeat(64)('b'), 2000);
        const waiting = yield* Effect.forkChild(second.acquire(EffectString.repeat(64)('c'), 2000));
        yield* Effect.sleep(50);
        expect(yield* first.status).toMatchObject({providers: 2, imports: 2, queued: 1});
        yield* a.finishImport;
        const c = yield* Fiber.join(waiting);
        expect(yield* second.status).toMatchObject({providers: 3, imports: 2, queued: 0});
        yield* Effect.all([a.release(true), b.release(true), c.release(true)], {concurrency: 3});
        expect(yield* first.status).toMatchObject({providers: 0, imports: 0, queued: 0});
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow filesystem/process lease test entrypoint.
        Effect.provide(admissionLayer),
        TestClock.withLive,
      ),
    10000,
  );
  effectIt.effect(
    'lets an unrelated workspace pass a saturated workspace and removes cancelled tickets',
    () =>
      Effect.gen(function* () {
        const {first, second} = yield* admissionFixture;
        const held = [];
        for (let i = 0; i < 4; i++) {
          const reservation = yield* first.acquire(EffectString.repeat(64)('a'), 2000);
          yield* reservation.finishImport;
          held.push(reservation);
        }
        const blocked = yield* Effect.forkChild(first.acquire(EffectString.repeat(64)('a'), 2000));
        yield* Effect.sleep(50);
        const unrelated = yield* second.acquire(EffectString.repeat(64)('b'), 2000);
        expect(yield* second.status).toMatchObject({providers: 5, queued: 1});
        yield* Fiber.interrupt(blocked);
        expect(yield* first.status).toMatchObject({providers: 5, queued: 0});
        yield* unrelated.release(true);
        for (const reservation of held) yield* reservation.release(true);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow filesystem/process lease test entrypoint.
        Effect.provide(admissionLayer),
        TestClock.withLive,
      ),
    10000,
  );
  effectIt.effect(
    'keeps uncertain cleanup occupied and refuses corrupt ledgers',
    () =>
      Effect.gen(function* () {
        const {first, second, fs, path, directory} = yield* admissionFixture;
        const reservation = yield* first.acquire(EffectString.repeat(64)('a'), 2000);
        yield* reservation.release(false);
        expect(yield* second.status).toMatchObject({providers: 1, imports: 0, quarantined: 1});
        yield* fs.writeFileString(path.join(directory, 'admission-v1.json'), '{', {mode: 0o600});
        expect(yield* second.status.pipe(Effect.flip)).toMatchObject({code: 'protocol'});
        expect(yield* fs.readFileString(path.join(directory, 'admission-v1.json'))).toBe('{');
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow filesystem/process lease test entrypoint.
        Effect.provide(admissionLayer),
        TestClock.withLive,
      ),
    10000,
  );
});
describe('semantic LSP framing', () => {
  it('preserves multiple Unicode frames under arbitrary chunk boundaries', () => {
    fc.assert(
      fc.property(
        fc.jsonValue(),
        fc.array(fc.integer({min: 1, max: 64}), {minLength: 1, maxLength: 20}),
        (value, widths) => {
          const expected = [
            {jsonrpc: '2.0', id: 1, method: 'query', params: {value, text: '🧵\r\n'}},
            {jsonrpc: '2.0', id: 1, result: value},
          ];
          const parts = EffectArray.map(expected, encodeLspFrame);
          const bytes = new Uint8Array(EffectArray.reduce(parts, 0, (size, part) => size + part.length));
          let offset = 0;
          for (const part of parts) {
            bytes.set(part, offset);
            offset += part.length;
          }
          const decoder = new LspFrameDecoder();
          const actual: Message[] = [];
          for (let i = 0, part = 0; i < bytes.length; part++) {
            const end = Math.min(bytes.length, i + widths[part % widths.length]);
            actual.push(...decoder.push(bytes.subarray(i, end)));
            i = end;
          }
          decoder.finish();
          expect(actual).toEqual(JSON.parse(JSON.stringify(expected)));
        },
      ),
      {numRuns: 100},
    );
  });
  it.each([
    'Content-Length: 1\r\nContent-Length: 1\r\n\r\n0',
    'Content-Length: -1\r\n\r\n',
    'Content-Length: 9999999999999\r\n\r\n',
    'Content-Length: 2\r\n\r\n[]',
    'Content-Length: 1\r\n\r\n{',
  ])('rejects malformed frames', text => {
    expect(() => new LspFrameDecoder().push(new TextEncoder().encode(text))).toThrow();
  });
  it.each([
    {jsonrpc: '2.0', id: {}, result: null},
    {jsonrpc: '2.0', id: 1, method: 'query', result: null},
    {jsonrpc: '2.0', id: 1},
    {jsonrpc: '1.0', id: 1, result: null},
  ])('rejects ambiguous or invalid JSON-RPC envelopes', message => {
    expect(() => new LspFrameDecoder().push(encodeLspFrame(message))).toThrow(LspFault);
  });
  it('rejects incomplete frames at EOF and excessive headers', () => {
    const decoder = new LspFrameDecoder();
    decoder.push(new TextEncoder().encode('Content-Length: 30\r\n\r\n{'));
    expect(() => decoder.finish()).toThrow(LspFault);
    expect(() => new LspFrameDecoder().push(new Uint8Array(8193).fill(65))).toThrow(LspFault);
  });
});
describe('semantic LSP request lifecycle', () => {
  effectIt.effect('bounds cancellation even when the provider stops draining stdin', () =>
    Effect.gen(function* () {
      const fake = yield* fakeWire;
      let stalled = true;
      const client = yield* makeLspClient({
        ...fake.wire,
        send: message =>
          fake.wire.send(message).pipe(Effect.andThen(Effect.suspend(() => (stalled ? Effect.never : Effect.void)))),
      });
      const pending = yield* Effect.forkChild(client.request('slow', {}, 20).pipe(Effect.flip));
      expect((yield* Queue.take(fake.sent)).method).toBe('slow');
      yield* TestClock.adjust(20);
      expect((yield* Queue.take(fake.sent)).method).toBe('$/cancelRequest');
      yield* TestClock.adjust(100);
      expect(yield* Fiber.join(pending)).toMatchObject({code: 'timeout'});
      stalled = false;
      expect((yield* client.close).graceful).toBe(true);
    }),
  );
  effectIt.effect('correlates out-of-order responses without sharing pending requests', () =>
    Effect.gen(function* () {
      const fake = yield* fakeWire;
      const client = yield* makeLspClient(fake.wire);
      const first = yield* Effect.forkChild(client.request('first', {}, 1000));
      const a = yield* Queue.take(fake.sent);
      const second = yield* Effect.forkChild(client.request('second', {}, 1000));
      const b = yield* Queue.take(fake.sent);
      yield* Queue.offer(fake.incoming, {jsonrpc: '2.0', id: b.id, result: 'second'});
      yield* Queue.offer(fake.incoming, {jsonrpc: '2.0', id: a.id, result: 'first'});
      expect(yield* Fiber.join(first)).toBe('first');
      expect(yield* Fiber.join(second)).toBe('second');
    }),
  );
  effectIt.effect('expires one request, sends cancellation and ignores its late response', () =>
    Effect.gen(function* () {
      const fake = yield* fakeWire;
      const client = yield* makeLspClient(fake.wire);
      const old = yield* Effect.forkChild(client.request('old', {}, 100).pipe(Effect.flip));
      const a = yield* Queue.take(fake.sent);
      yield* TestClock.adjust(100);
      expect((yield* Fiber.join(old)).code).toBe('timeout');
      expect(yield* Queue.take(fake.sent)).toEqual({jsonrpc: '2.0', method: '$/cancelRequest', params: {id: a.id}});
      const current = yield* Effect.forkChild(client.request('current', {}, 1000));
      const b = yield* Queue.take(fake.sent);
      yield* Queue.offer(fake.incoming, {jsonrpc: '2.0', id: a.id, result: 'obsolete'});
      yield* Queue.offer(fake.incoming, {jsonrpc: '2.0', id: b.id, result: 'current'});
      expect(yield* Fiber.join(current)).toBe('current');
    }),
  );
  effectIt.effect('releases bounded pending slots after interruption', () =>
    Effect.gen(function* () {
      const fake = yield* fakeWire;
      const client = yield* makeLspClient(fake.wire);
      const fibers = [];
      for (let i = 0; i < 32; i++) {
        fibers.push(yield* Effect.forkChild(client.request('hold', {}, 1000)));
        yield* Queue.take(fake.sent);
      }
      expect((yield* client.request('overflow', {}, 1000).pipe(Effect.flip)).code).toBe('capacity');
      yield* Effect.forEach(fibers, fiber => Fiber.interrupt(fiber), {concurrency: 'unbounded'});
      for (let i = 0; i < 32; i++) expect((yield* Queue.take(fake.sent)).method).toBe('$/cancelRequest');
      const next = yield* Effect.forkChild(client.request('next', {}, 1000));
      const message = yield* Queue.take(fake.sent);
      yield* Queue.offer(fake.incoming, {jsonrpc: '2.0', id: message.id, result: true});
      expect(yield* Fiber.join(next)).toBe(true);
    }),
  );
  effectIt.effect('denies provider edits and performs shutdown exactly once', () =>
    Effect.gen(function* () {
      const fake = yield* fakeWire;
      const client = yield* makeLspClient(fake.wire);
      yield* Queue.offer(fake.incoming, {
        jsonrpc: '2.0',
        id: 'server-1',
        method: 'workspace/applyEdit',
        params: {edit: {}},
      });
      expect(yield* Queue.take(fake.sent)).toMatchObject({id: 'server-1', result: {applied: false}});
      const results = yield* Effect.all([client.close, client.close], {concurrency: 2});
      expect(EffectArray.every(results, result => result.graceful)).toBe(true);
      expect(fake.finishes()).toBe(1);
      expect((yield* Queue.take(fake.sent)).method).toBe('exit');
      expect((yield* client.request('late', {}, 1000).pipe(Effect.flip)).code).toBe('closing');
    }),
  );
});
describe('semantic owned-tree uncertainty', () => {
  effectIt.effect('cleans up native acquisition interrupted before the wire can return', () =>
    Effect.gen(function* () {
      const minted = yield* Deferred.make<void>();
      let owner: Fiber.Fiber<unknown, unknown> | undefined;
      let inputClosed = false,
        observed = 0,
        closed = 0;
      const eof = [false, false];
      const reads = [0, 0];
      const streams = EffectArray.map(
        eof,
        (_value, index) =>
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (reads[index]++ === 0) controller.enqueue(new Uint8Array());
              else {
                eof[index] = true;
                controller.close();
              }
            },
          }),
      );
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The synthetic capability is consumed only by mocked platform functions.
      const handle = {} as platformSystem.RuntimeOwnedProviderTree;
      const mocks = [
        vi.spyOn(platformSystem, 'runtimeSpawnOwnedProviderTree').mockImplementation(() => {
          owner!.interruptUnsafe();
          Deferred.doneUnsafe(minted, Effect.void);
          return {
            handle,
            pid: 42,
            identity: 'acquisition-instance',
            stdout: streams[0],
            stderr: streams[1],
            write: async () => {},
            closeInput: async () => {
              inputClosed = true;
            },
          };
        }),
        vi.spyOn(platformSystem, 'runtimeObserveOwnedProviderTree').mockImplementation(() => {
          observed++;
          return {
            state: inputClosed && EffectArray.every(eof, Boolean) ? 'drained' : 'running',
            leaderExitCode: 0,
            stdioClosed: EffectArray.every(eof, Boolean),
          };
        }),
        vi.spyOn(platformSystem, 'runtimeTerminateOwnedProviderTree').mockImplementation(() => {}),
        vi.spyOn(platformSystem, 'runtimeCloseOwnedProviderTree').mockImplementation(() => {
          closed++;
        }),
      ];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const mock of mocks) mock.mockRestore();
        }),
      );
      const startup = yield* Effect.forkChild(
        Effect.scoped(
          Effect.withFiber(fiber => {
            owner = fiber;
            return spawnLspWire({command: '/trusted/server', args: [], cwd: '/project', environment: {}});
          }),
        ),
      );
      yield* Deferred.await(minted);
      yield* SemanticTestClock.adjust(6000);
      expect((yield* Fiber.await(startup))._tag).toBe('Failure');
      expect(inputClosed).toBe(true);
      expect(observed).toBeGreaterThan(0);
      expect(reads).toEqual([2, 2]);
      expect(closed).toBe(1);
    }).pipe(
      Effect.provideService(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
    ),
  );
  effectIt.effect('preserves malformed-frame failure while draining finite remaining bytes through EOF', () =>
    Effect.gen(function* () {
      const chunks = [encodeLspFrame({}), new Uint8Array([1]), new Uint8Array([2, 3]), new Uint8Array([4])];
      let pulled = 0,
        stdoutEof = false,
        stderrEof = false,
        dead = false,
        closed = 0;
      const modes: string[] = [];
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The synthetic capability is consumed only by mocked platform functions.
      const handle = {} as platformSystem.RuntimeOwnedProviderTree;
      const mocks = [
        vi.spyOn(platformSystem, 'runtimeSpawnOwnedProviderTree').mockReturnValue({
          handle,
          pid: 42,
          identity: 'malformed-output-instance',
          stdout: new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (pulled < chunks.length) controller.enqueue(chunks[pulled++]);
                else {
                  stdoutEof = true;
                  controller.close();
                }
              },
            },
            {highWaterMark: 1},
          ),
          stderr: new ReadableStream<Uint8Array>({
            start(controller) {
              stderrEof = true;
              controller.close();
            },
          }),
          write: async () => {},
          closeInput: async () => {},
        }),
        vi.spyOn(platformSystem, 'runtimeObserveOwnedProviderTree').mockImplementation(() => ({
          state: dead && stdoutEof && stderrEof ? 'drained' : 'running',
          leaderExitCode: dead ? 0 : null,
          stdioClosed: stdoutEof && stderrEof,
        })),
        vi.spyOn(platformSystem, 'runtimeTerminateOwnedProviderTree').mockImplementation((_handle, mode) => {
          modes.push(mode);
          dead = true;
        }),
        vi.spyOn(platformSystem, 'runtimeCloseOwnedProviderTree').mockImplementation(() => {
          closed++;
        }),
      ];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const mock of mocks) mock.mockRestore();
        }),
      );
      const wire = yield* spawnLspWire({command: '/trusted/server', args: [], cwd: '/project', environment: {}});
      const finishing = yield* Effect.forkChild(wire.finish);
      yield* SemanticTestClock.adjust(6000);
      expect(yield* Fiber.join(finishing)).toMatchObject({drained: true, stdioClosed: true, fault: {code: 'protocol'}});
      expect(pulled).toBe(chunks.length);
      expect(stdoutEof).toBe(true);
      expect(modes).toEqual(['terminate']);
      expect(closed).toBe(1);
    }).pipe(
      Effect.provideService(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
    ),
  );
  effectIt.effect('retains unknown whole-tree ownership despite leader exit and stream EOF', () =>
    Effect.gen(function* () {
      const signals: string[] = [];
      const closed = vi.fn();
      const observation = (state: 'unknown' | 'running' | 'drained') => ({
        state,
        leaderExitCode: 0,
        stdioClosed: true,
      });
      const observe = vi
        .spyOn(platformSystem, 'runtimeObserveOwnedProviderTree')
        .mockReturnValue(observation('unknown'));
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Synthetic capability is used exclusively by the mocked platform functions below.
      const handle = {} as platformSystem.RuntimeOwnedProviderTree;
      const mocks = [
        vi.spyOn(platformSystem, 'runtimeSpawnOwnedProviderTree').mockImplementation(() => ({
          handle,
          pid: 42,
          identity: 'original-instance',
          stdout: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
          stderr: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
          write: async () => {},
          closeInput: async () => {},
        })),
        observe,
        vi.spyOn(platformSystem, 'runtimeTerminateOwnedProviderTree').mockImplementation((_handle, mode) => {
          signals.push(mode);
        }),
        vi.spyOn(platformSystem, 'runtimeCloseOwnedProviderTree').mockImplementation(closed),
      ];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const mock of mocks) mock.mockRestore();
        }),
      );
      const wire = yield* spawnLspWire({command: '/trusted/server', args: [], cwd: '/project', environment: {}});
      const finishing = yield* Effect.forkChild(wire.finish);
      yield* Effect.yieldNow;
      yield* SemanticTestClock.adjust(6000);
      const stop = yield* Fiber.join(finishing);
      expect(stop).toMatchObject({code: 0, drained: false, stdioClosed: true, forced: true, fault: {code: 'exit'}});
      expect(signals).toEqual(['terminate', 'kill']);
      expect(closed).not.toHaveBeenCalled();
      const goProbe = {
        label: 'go' as const,
        executable: '/trusted/go',
        args: ['list', '-m', '-json', 'all'],
        cwd: '/project',
        environment: {},
        milliseconds: 10000,
        maxOutputBytes: 4 * 1024 * 1024,
      };
      observe.mockImplementation(() => observation(signals.length === 2 ? 'running' : 'unknown'));
      const startup = makeSemanticStartupBinding();
      const projectDeadline = yield* makeReadDeadline(goProbe.milliseconds);
      const probe = yield* Effect.forkChild(
        runWindowsProjectProbe({
          ...goProbe,
          label: 'cargo',
          executable: '/trusted/cargo',
          args: ['metadata', '--offline', '--locked'],
          deadline: projectDeadline,
        }).pipe(Effect.provideService(SemanticWireStartup, startup.wire), Effect.timeout(1000)),
      );
      yield* SemanticTestClock.adjust(1000);
      expect((yield* Fiber.await(probe))._tag).toBe('Failure');
      expect(startup.cleanupUnknown()).toBe(true);
      expect(signals).toEqual(['terminate', 'kill', 'kill']);
      expect(closed).not.toHaveBeenCalled();

      let afterKill = 0;
      observe.mockImplementation(() => observation(signals.length === 3 || afterKill++ === 0 ? 'running' : 'drained'));
      const deadline = yield* makeReadDeadline(3000);
      const bounded = yield* Effect.forkChild(
        runWindowsProjectProbe({...goProbe, deadline: projectDeadline}).pipe(
          Effect.provideService(ReadDeadlineContext, deadline),
          Effect.flip,
        ),
      );
      yield* SemanticTestClock.adjust(1000);
      expect(signals).toEqual(['terminate', 'kill', 'kill', 'kill']);
      expect(closed).not.toHaveBeenCalled();
      yield* SemanticTestClock.adjust(20);
      expect(yield* Fiber.join(bounded)).toMatchObject({_tag: 'LspFault', code: 'timeout'});
      expect(closed).toHaveBeenCalledOnce();
    }).pipe(
      Effect.provideService(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
    ),
  );
});
describe.skipIf(process.platform === 'win32')('semantic real process transport', () => {
  effectIt.effect.each([
    {mode: 'graceful-exit', graceful: true},
    {mode: 'panic-on-exit', graceful: false},
    {mode: 'close-input-on-shutdown', graceful: false},
  ])(
    'observes actual owned process cleanup for $mode',
    ({mode, graceful}) =>
      Effect.gen(function* () {
        let failureEvidence: ((stop: WireStop & {graceful: boolean}) => string) | undefined;
        let assertNativeRecorder: ((evidence: string | undefined) => void) | undefined;
        if (mode === 'panic-on-exit') {
          const observe = platformSystem.runtimeObserveOwnedProviderTree;
          const terminate = platformSystem.runtimeTerminateOwnedProviderTree;
          const close = platformSystem.runtimeCloseOwnedProviderTree;
          const faultReason = Schema.Literals([
            'unsupported-platform',
            'identity',
            'path',
            'readonly',
            'source-changed',
            'private-storage',
            'io',
          ]);
          const state = Schema.Literals(['running', 'drained', 'unknown']);
          const own = (value: object, key: string): unknown => Object.getOwnPropertyDescriptor(value, key)?.value;
          const exitCode = (value: unknown): number | null | 'unavailable' =>
            value === null
              ? null
              : typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255
                ? value
                : 'unavailable';
          type ErrorCode = typeof faultReason.Type | 'not-thrown' | 'unavailable';
          const reason = (error: unknown): ErrorCode => {
            const value = error !== null && typeof error === 'object' ? own(error, 'reason') : undefined;
            return Schema.is(faultReason)(value) ? value : 'unavailable';
          };
          type Sample = {
            state: 'running' | 'drained' | 'unknown' | 'unavailable';
            code: ReturnType<typeof exitCode>;
            stdioClosed: boolean | 'unavailable';
          };
          let first: Sample | undefined, last: Sample | undefined;
          type Call =
            | 'observe-returned'
            | 'observe-threw'
            | 'terminate-returned'
            | 'terminate-threw'
            | 'kill-returned'
            | 'kill-threw'
            | 'close-returned'
            | 'close-threw';
          const changes: Sample[] = [],
            order: Call[] = [];
          const trace: {
            observeCalls: number;
            terminateCalls: number;
            closeCalls: number;
            changesTruncated: boolean;
            orderTruncated: boolean;
            observerIncomplete: boolean;
            observeError: ErrorCode;
            terminateError: ErrorCode;
            closeError: ErrorCode;
            closeOutcome: 'not-called' | 'returned' | 'threw';
          } = {
            observeCalls: 0,
            terminateCalls: 0,
            closeCalls: 0,
            changesTruncated: false,
            orderTruncated: false,
            observerIncomplete: false,
            observeError: 'not-thrown',
            terminateError: 'not-thrown',
            closeOutcome: 'not-called',
            closeError: 'not-thrown',
          };
          // Observation failure must never replace a native result/exception or suppress its real cleanup.
          const capture = (record: () => void) => {
            try {
              record();
            } catch {
              trace.observerIncomplete = true;
            }
          };
          const recordOrder = (event: Call) => {
            if (order.length < 16) order.push(event);
            else {
              order[15] = event;
              trace.orderTruncated = true;
            }
          };
          // Record only outcomes of the backend's own calls. No errno reads, additional probes or status bytes.
          const wait4Counts = new Uint32Array(4),
            groupCounts = new Uint32Array(4);
          const restorations: (() => void)[] = [];
          // Register before interception: a failed acquisition must still restore every changed descriptor.
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (let index = restorations.length - 1; index >= 0; index--) restorations[index]();
            }),
          );
          const previousSample = nativeWait4Sample.active;
          restorations.push(() => {
            nativeWait4Sample.active = previousSample;
          });
          nativeWait4Sample.active = symbols => {
            const waitDescriptor = Object.getOwnPropertyDescriptor(symbols, 'wait4');
            const wait4: unknown = waitDescriptor?.value;
            if (!waitDescriptor || typeof wait4 !== 'function') return;
            restorations.push(() => Object.defineProperty(symbols, 'wait4', waitDescriptor));
            Object.defineProperty(symbols, 'wait4', {
              ...waitDescriptor,
              value(pid: number, status: Int32Array, options: number, usage: Uint8Array) {
                const result: unknown = wait4(pid, status, options, usage);
                // Only comparisons and preallocated typed-array writes occur before returning to the caller.
                // In particular, no allocation, callback, FFI or other native operation can overwrite errno.
                const index = result === pid ? 0 : result === 0 ? 1 : result === -1 ? 2 : 3;
                if (wait4Counts[index] < 0xffff_ffff) wait4Counts[index]++;
                return result;
              },
            });
          };
          const assertGroup = platformSystem.runtimeAssertProcessGroupExistsSync;
          const groupMock = vi.spyOn(platformSystem, 'runtimeAssertProcessGroupExistsSync');
          restorations.push(() => groupMock.mockRestore());
          groupMock.mockImplementation(group => {
            try {
              const result = assertGroup(group);
              if (groupCounts[0] < 0xffff_ffff) groupCounts[0]++;
              return result;
            } catch (error) {
              // process.kill has already captured errno into its exception before this JS boundary.
              capture(() => {
                const code = error !== null && typeof error === 'object' ? own(error, 'code') : undefined;
                const index = code === 'ESRCH' ? 1 : code === 'EPERM' ? 2 : 3;
                if (groupCounts[index] < 0xffff_ffff) groupCounts[index]++;
              });
              throw error;
            }
          });
          const mocks = [
            vi.spyOn(platformSystem, 'runtimeObserveOwnedProviderTree').mockImplementation(handle => {
              try {
                const result = observe(handle);
                capture(() => {
                  trace.observeCalls++;
                  recordOrder('observe-returned');
                  const nativeState = own(result, 'state'),
                    stdio = own(result, 'stdioClosed');
                  const sample: Sample = {
                    state: Schema.is(state)(nativeState) ? nativeState : 'unavailable',
                    code: exitCode(own(result, 'leaderExitCode')),
                    stdioClosed: typeof stdio === 'boolean' ? stdio : 'unavailable',
                  };
                  if (
                    sample.state === 'unavailable' ||
                    sample.code === 'unavailable' ||
                    sample.stdioClosed === 'unavailable'
                  )
                    trace.observerIncomplete = true;
                  first ??= sample;
                  if (
                    !last ||
                    last.state !== sample.state ||
                    last.code !== sample.code ||
                    last.stdioClosed !== sample.stdioClosed
                  ) {
                    if (changes.length < 8) changes.push(sample);
                    else trace.changesTruncated = true;
                  }
                  last = sample;
                });
                return result;
              } catch (error) {
                capture(() => {
                  trace.observeCalls++;
                  trace.observeError = reason(error);
                  recordOrder('observe-threw');
                });
                throw error;
              }
            }),
            vi.spyOn(platformSystem, 'runtimeTerminateOwnedProviderTree').mockImplementation((handle, signal) => {
              try {
                const result = terminate(handle, signal);
                capture(() => {
                  trace.terminateCalls++;
                  recordOrder(signal === 'kill' ? 'kill-returned' : 'terminate-returned');
                });
                return result;
              } catch (error) {
                capture(() => {
                  trace.terminateCalls++;
                  trace.terminateError = reason(error);
                  recordOrder(signal === 'kill' ? 'kill-threw' : 'terminate-threw');
                });
                throw error;
              }
            }),
            vi.spyOn(platformSystem, 'runtimeCloseOwnedProviderTree').mockImplementation(handle => {
              try {
                const result = close(handle);
                capture(() => {
                  trace.closeCalls++;
                  trace.closeOutcome = 'returned';
                  recordOrder('close-returned');
                });
                return result;
              } catch (error) {
                capture(() => {
                  trace.closeCalls++;
                  trace.closeOutcome = 'threw';
                  trace.closeError = reason(error);
                  recordOrder('close-threw');
                });
                throw error;
              }
            }),
          ];
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const mock of mocks) mock.mockRestore();
            }),
          );
          assertNativeRecorder = evidence => {
            // A real successful drain crosses both seams; this also detects an ineffective module interception.
            expect(wait4Counts[0], evidence).toBeGreaterThan(0);
            expect(groupCounts[1], evidence).toBeGreaterThan(0);
          };
          failureEvidence = stop => {
            try {
              const fault = own(stop, 'fault');
              const faultCode = fault !== null && typeof fault === 'object' ? own(fault, 'code') : undefined;
              const boolean = (key: string) => {
                const value = own(stop, key);
                return typeof value === 'boolean' ? value : 'unavailable';
              };
              return JSON.stringify({
                stop: {
                  graceful: boolean('graceful'),
                  drained: boolean('drained'),
                  stdioClosed: boolean('stdioClosed'),
                  forced: boolean('forced'),
                  code: exitCode(own(stop, 'code')),
                  faultCode:
                    fault === undefined ? null : Schema.is(LspFault.fields.code)(faultCode) ? faultCode : 'unavailable',
                },
                first,
                changes,
                last,
                order,
                ...trace,
                posixCalls: {
                  wait4: {
                    originalChild: wait4Counts[0],
                    zero: wait4Counts[1],
                    error: wait4Counts[2],
                    other: wait4Counts[3],
                  },
                  groupAssertion: {
                    returned: groupCounts[0],
                    ESRCH: groupCounts[1],
                    EPERM: groupCounts[2],
                    other: groupCounts[3],
                  },
                },
              });
            } catch {
              return '{"observerIncomplete":true}';
            }
          };
        }
        const wire = yield* spawnLspWire({
          command: process.execPath,
          args: ['apps/threadnote/test/fixtures/semantic/fake-provider.ts', mode],
          cwd: process.cwd(),
          environment: process.env,
        });
        const client = yield* makeLspClient(wire);
        // The first echo includes startup of the Bun fixture and its imports.
        expect(yield* client.request('echo', {text: '🧵\r\n'}, 3000)).toEqual({text: '🧵\r\n'});
        const stopped = yield* client.close;
        const evidence = failureEvidence?.(stopped);
        expect(stopped.graceful, evidence).toBe(graceful);
        expect(stopped.drained, evidence).toBe(true);
        expect(stopped.stdioClosed, evidence).toBe(true);
        assertNativeRecorder?.(evidence);
      }).pipe(
        TestClock.withLive,
        Effect.provideService(ChildEnvironmentPolicy, {
          sanitizeExternal: environment =>
            EffectRecord.fromEntries(
              EffectArray.filter(EffectRecord.toEntries(environment), ([key]) =>
                ['PATH', 'TMPDIR', 'LANG', 'SYSTEMROOT', 'SystemRoot', 'WINDIR'].includes(key),
              ),
            ),
          preserveIntendedChild: environment => environment,
        }),
      ),
    15000,
  );
});

const verifierProcessIo = Layer.mergeAll(BunServices.layer, cryptoLayer, TestSystemInfoLayer, testRuntimePolicyLayer);
const verifierProcessLayer = Layer.merge(
  verifierProcessIo,
  TestCommandExecutorLayer.pipe(Layer.provide(verifierProcessIo)),
);
const verifierOwners =
  process.platform === 'win32'
    ? (['native'] as const)
    : platformSystem.runtimeNativePlatformSupport().providerTree
      ? (['group', 'native'] as const)
      : (['group'] as const);
effectIt.layer(verifierProcessLayer)(layerIt => {
  layerIt.effect.each(verifierOwners)(
    'keeps status and cancel responsive during real child hashing with the selected verifier %s owner',
    owner =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'tn-readiness-cpu-'});
        const entrypoint = path.join(root, 'verifier.ts');
        const descendant = path.join(root, 'hash.ts');
        const ready = path.join(root, 'hashed.json');
        const bytes = new Uint8Array(8 * 1024 * 1024).fill(23);
        const expected = sha256HexSync(bytes);
        yield* fs.writeFileString(
          descendant,
          `import {createHash} from 'node:crypto';
import {renameSync,writeFileSync} from 'node:fs';
const bytes=new Uint8Array(8*1024*1024).fill(23);
const digest=createHash('sha256').update(bytes).digest('hex');
writeFileSync(${JSON.stringify(ready + '.tmp')},JSON.stringify({pid:process.ppid,descendant:process.pid,digest}));
renameSync(${JSON.stringify(ready + '.tmp')},${JSON.stringify(ready)});
const until=Date.now()+5000;
while(Date.now()<until)createHash('sha256').update(bytes).digest('hex');
`,
        );
        yield* fs.writeFileString(
          entrypoint,
          `import {spawn} from 'node:child_process';
spawn(process.execPath,[${JSON.stringify(descendant)}],{detached:false,stdio:'ignore'});
setTimeout(()=>{},6000);
`,
        );
        const basis: Observation = {
          version: 1,
          repository: 'verifier-test',
          worktree: 'file:///verifier-test',
          project: 'file:///verifier-test',
          configuration: expected,
          toolchain: expected,
          provider: {id: 'gopls', version: 'fixture', generation: 1},
          view: {kind: 'disk', id: 'fixture', owner: 'host', epoch: 0},
          uri: 'file:///verifier-test/a.go',
          content: expected,
          documentVersion: null,
          projectEpoch: 1,
        };
        const source = {...basis, language: 'go' as const, profile: expected, principal: expected};
        const verify = runSemanticSelectedVerification(
          path.join(root, 'private-fixture.json'),
          'gopls',
          expected,
          false,
          false,
        ).pipe(
          Effect.provideService(SystemInfo, {
            ...system,
            platform: owner === 'native' ? 'win32' : system.platform,
            executablePath: process.execPath,
            developmentEntrypoint: entrypoint,
          }),
        );
        const jobs = yield* makeSemanticReadinessJobs({
          worktree: source.worktree,
          prepare: () => verify.pipe(Effect.as(basis)),
          current: () => Effect.succeed(true),
          close: () => Effect.void,
        });
        const start = yield* jobs.start(source, expected);
        if (start.status !== 'ok' || !start.job) throw new Error('Missing test job');
        yield* fs.exists(ready).pipe(Effect.repeat({while: present => !present, schedule: Schedule.spaced(10)}));
        const child = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Struct({pid: Schema.Int, descendant: Schema.Int, digest: Schema.String})),
        )(yield* fs.readFileString(ready));
        expect(child.digest).toBe(expected);
        expect(system.isProcessRunning(child.pid)).toBe(true);
        expect(system.isProcessRunning(child.descendant)).toBe(true);
        const nativePosix = owner === 'native' && (system.platform === 'darwin' || system.platform === 'linux');
        const linuxLeaderIdentity = fs.readFileString(`/proc/${child.pid}/stat`).pipe(
          Effect.map(stat => {
            const identity = platformSystem.parseLinuxProcessStartIdentity(stat);
            if (!identity) throw new Error('Invalid verifier process start identity');
            return identity;
          }),
          Effect.catchIf(
            error => error.reason._tag === 'NotFound',
            () => Effect.void,
          ),
        );
        const leaderIdentity =
          system.platform === 'darwin'
            ? Effect.try(() => platformSystem.runtimeReadWriterProcessIdentity(child.pid)).pipe(
                Effect.catchIf(
                  error =>
                    Schema.is(platformSystem.RuntimeWriterFault)(error.cause) &&
                    error.cause.reason === 'identity' &&
                    !system.isProcessRunning(child.pid),
                  () => Effect.void,
                ),
              )
            : linuxLeaderIdentity;
        const originalLeader = nativePosix ? yield* leaderIdentity : undefined;
        if (nativePosix) expect(originalLeader).toBeDefined();
        const scope = [source.profile, source.principal, source.worktree] as const;
        expect(yield* jobs.status(start.job, ...scope)).toMatchObject({status: 'ok', progress: {state: 'accepted'}});
        expect(system.isProcessRunning(child.descendant)).toBe(true);
        const before = yield* Clock.monotonicTimeNanos;
        expect(yield* jobs.cancel(start.job, ...scope)).toMatchObject({status: 'ok', progress: {state: 'cancelling'}});
        expect(Number((yield* Clock.monotonicTimeNanos) - before) / 1_000_000).toBeLessThan(250);
        const terminal = yield* jobs.status(start.job, ...scope).pipe(
          Effect.repeat({
            until: result => result.status === 'ok' && result.progress.state === 'cancelled',
            schedule: Schedule.spaced(10),
          }),
        );
        expect(Number((yield* Clock.monotonicTimeNanos) - before) / 1_000_000).toBeLessThanOrEqual(2000);
        expect(terminal).toMatchObject({status: 'ok', progress: {cleanup: 'drained'}});
        // Native wait4 releases the PID reservation. Check the original leader's start identity.
        if (nativePosix) expect((yield* leaderIdentity) === originalLeader).toBe(false);
        else expect(system.isProcessRunning(child.pid)).toBe(false);
        expect(system.isProcessRunning(child.descendant)).toBe(false);
        if (owner === 'group') expect(system.isProcessGroupRunning?.(child.pid)).toBe(false);
        if (owner === 'native') {
          yield* fs.writeFileString(entrypoint, "process.stderr.write('x'.repeat(2049));setTimeout(()=>{},6000);");
          const overflowStarted = yield* Clock.monotonicTimeNanos;
          expect(yield* Effect.flip(verify)).toMatchObject({_tag: 'LspFault', code: 'protocol'});
          expect(Number((yield* Clock.monotonicTimeNanos) - overflowStarted) / 1_000_000).toBeLessThan(5000);
        }
      }).pipe(TestClock.withLive),
  );
});

// Native identity is an independent fixture oracle here; actual HANDLE/security capture is exercised on Windows.
const privateNativeSourceOracle = Effect.fn('test.privateNativeSourceOracle')(function* (text: string) {
  const ids = new WeakMap<
    platformSystem.RuntimeWindowsSourceEvidence,
    {object: string; snapshot: number; content: string}
  >();
  let object = 'original',
    snapshot = 0,
    capturedText = text;
  const capture = vi.spyOn(platformSystem, 'runtimeCaptureWindowsSource').mockImplementation(() => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Isolated native-capture token oracle; actual HANDLE authenticity is tested on Windows.
    const evidence = Object.freeze({}) as platformSystem.RuntimeWindowsSourceEvidence;
    ids.set(evidence, {object, snapshot, content: sha256HexSync(capturedText)});
    return {bytes: new TextEncoder().encode(capturedText), physicalIdentity: '["same","pair"]', evidence};
  });
  const compare = vi.spyOn(platformSystem, 'runtimeSameWindowsSourceEvidence').mockImplementation((a, b, exact) => {
    const first = ids.get(a),
      second = ids.get(b);
    return (
      !!first &&
      !!second &&
      first.object === second.object &&
      (!exact || (first.snapshot === second.snapshot && first.content === second.content))
    );
  });
  const exported = vi.spyOn(platformSystem, 'runtimeExportWindowsSourceWitness').mockImplementation(evidence => {
    const first = ids.get(evidence);
    if (!first) throw new Error('Unissued oracle evidence');
    return Object.freeze({object: first.object, snapshot: JSON.stringify([first.snapshot, first.content])});
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      capture.mockRestore();
      compare.mockRestore();
      exported.mockRestore();
    }),
  );
  return {
    capture,
    change: (nextObject: string, nextSnapshot: number) => {
      object = nextObject;
      snapshot = nextSnapshot;
    },
    text: (next: string) => {
      capturedText = next;
    },
  };
});

// These oracle-only paths intentionally use a POSIX Path layer on every host. Native Windows coverage is separate.
const privateSourceFixture = Effect.gen(function* () {
  const text = 'const target = 1;';
  const seed: Observation = {
    version: 1,
    repository: 'source-proof',
    worktree: 'file:///test',
    project: 'file:///test',
    configuration: sha256HexSync('config'),
    toolchain: sha256HexSync('tools'),
    provider: {id: 'typescript-language-server', version: '6.0.2', generation: 7},
    view: {kind: 'disk', id: 'disk', owner: 'host', epoch: 0},
    uri: 'file:///test/a.ts',
    content: sha256HexSync(text),
    documentVersion: null,
    projectEpoch: 7,
  };
  const oracle = yield* privateNativeSourceOracle(text);
  const sources = yield* makeWindowsSemanticSources('/test', seed, text);
  const firstUpsert = yield* sources.capture(seed.uri);
  yield* sources.port.beforeUpsert(firstUpsert, undefined);
  yield* sources.port.bind(firstUpsert, seed);
  const outcome = (observation: Observation = seed): QueryOutcome => ({
    version: 1,
    status: 'ok',
    evidence: {
      basis: 'semantic',
      observation,
      scope: 'project',
      completeness: 'complete',
      limitations: [],
    },
    items: [
      {
        kind: 'prepared-edit',
        operation: 'rename',
        sourceBasis: 'pre-request-synchronized-text-v1',
        files: [{uri: observation.uri, content: observation.content, source: 'disk', observation}],
      },
    ],
  });
  return {
    seed,
    text,
    sources,
    firstUpsert,
    outcome,
    capture: oracle.capture,
    change: oracle.change,
  };
});
effectIt.effect(
  'joins only the original prepared result, retains FIRST evidence, and keeps ordinary results proofless',
  () =>
    Effect.gen(function* () {
      const f = yield* privateSourceFixture;
      const listed: QueryOutcome = {
        version: 1,
        status: 'ok',
        evidence: {basis: 'semantic', observation: f.seed, scope: 'project', completeness: 'complete', limitations: []},
        items: [{kind: 'action-choice'}],
      };
      expect(f.sources.take(listed)).toEqual({kind: 'ordinary', outcome: listed});
      const closing = yield* f.sources.capture(f.seed.uri);
      yield* f.sources.port.bind(closing, f.seed);
      const result = f.outcome();
      yield* f.sources.port.prepared(result, [{capture: f.firstUpsert, observation: f.seed}]);
      const taken = takeSemanticPrepared(result, f.sources, () => true);
      expect(taken.kind).toBe('writer-prepared');
      if (taken.kind !== 'writer-prepared') throw new Error('Missing private proof');
      expect(taken.outcome).toBe(result);
      expect(taken.privateSourceRows[0].capture).not.toBe(f.firstUpsert);
      expect(taken.privateSourceRows[0].capture).not.toBe(closing);
      expect(JSON.stringify(result)).not.toMatch(/privateSource|certificate|volumeId|fileId/u);
      taken.assertCurrentSync();
      expect(() => takeSemanticPrepared(structuredClone(result), f.sources, () => true)).toThrow();
      expect(() => taken.assertCurrentSync()).toThrow();
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Scoped host evidence boundary test provides only Path.
      Effect.provide(BunPath.layerPosix),
    ),
);
effectIt.effect.prop(
  'superseded prepared rows and observations refuse without changing a healthy newer source epoch',
  [Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 16}))],
  ([advance]) =>
    Effect.gen(function* () {
      const f = yield* privateSourceFixture;
      const oldResult = f.outcome();
      yield* f.sources.port.prepared(oldResult, [{capture: f.firstUpsert, observation: f.seed}]);
      const old = takeSemanticPrepared(oldResult, f.sources, () => true);
      if (old.kind !== 'writer-prepared') throw new Error('Expected retained private rows');
      const next = {...f.seed, projectEpoch: f.seed.projectEpoch + advance};
      yield* f.sources.port.bind(f.firstUpsert, next);
      // A validation begun at the old epoch can reach this atomic bind after a newer upsert.
      expect((yield* f.sources.port.bind(f.firstUpsert, f.seed).pipe(Effect.exit))._tag).toBe('Failure');
      expect(f.sources.poisoned()).toBe(false);
      expect(() => old.assertCurrentSync()).toThrow(SemanticSessionFault);
      expect(() => f.sources.assertObservation(f.seed)).toThrow(SemanticSessionFault);
      expect(
        (yield* f.sources.port.prepared(f.outcome(), [{capture: f.firstUpsert, observation: f.seed}]).pipe(Effect.exit))
          ._tag,
      ).toBe('Failure');
      expect(f.sources.poisoned()).toBe(false);
      f.sources.assertObservation(next);
      const result = f.outcome(next);
      yield* f.sources.port.prepared(result, [{capture: f.firstUpsert, observation: next}]);
      const current = takeSemanticPrepared(result, f.sources, () => true);
      if (current.kind !== 'writer-prepared') throw new Error('Expected current private rows');
      current.assertCurrentSync();
      expect(current.privateSourceRows[0].observation.projectEpoch).toBe(next.projectEpoch);
      expect(f.sources.poisoned()).toBe(false);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Scoped source-state property provides only Path.
      Effect.provide(BunPath.layerPosix),
    ),
);
effectIt.effect.prop(
  'same-byte compatibility collisions cannot upgrade native object or same-key metadata evidence',
  [Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 32})), Schema.Boolean],
  ([highBit, metadataOnly]) =>
    Effect.gen(function* () {
      const f = yield* privateSourceFixture;
      f.change(metadataOnly ? 'original' : String(1n << BigInt(64 + highBit)), metadataOnly ? 1 : 0);
      const changed = yield* f.sources.capture(f.seed.uri);
      const failed = metadataOnly ? f.sources.port.bind(changed, f.seed) : f.sources.port.beforeUpsert(changed, f.seed);
      expect((yield* failed.pipe(Effect.exit))._tag).toBe('Failure');
      f.change('original', 0);
      const restored = yield* f.sources.capture(f.seed.uri);
      expect((yield* f.sources.port.bind(restored, {...f.seed, projectEpoch: 8}).pipe(Effect.exit))._tag).toBe(
        'Failure',
      );
      expect(f.sources.poisoned()).toBe(true);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Scoped host evidence boundary test provides only Path.
      Effect.provide(BunPath.layerPosix),
    ),
);
effectIt.effect('rejects forged capture objects, mixed prepared batches, and foreign session generations', () =>
  Effect.gen(function* () {
    for (const failure of ['capture', 'mixed', 'generation'])
      yield* Effect.scoped(
        Effect.gen(function* () {
          const f = yield* privateSourceFixture;
          if (failure === 'mixed') {
            const result = f.outcome();
            if (result.status !== 'ok') throw new Error('Expected prepared fixture');
            expect(() => f.sources.take({...result, items: [...result.items, {kind: 'action-choice'}]})).toThrow();
          } else {
            const effect =
              failure === 'capture'
                ? f.sources.port.bind({...f.firstUpsert}, f.seed)
                : f.sources.port.bind(f.firstUpsert, {...f.seed, provider: {...f.seed.provider, generation: 8}});
            expect((yield* effect.pipe(Effect.exit))._tag).toBe('Failure');
          }
          expect(f.sources.poisoned()).toBe(true);
        }),
      );
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Scoped host evidence boundary test provides only Path.
    Effect.provide(BunPath.layerPosix),
  ),
);

describe('production original Gradle transport and operation joins', () => {
  it('decodes UTF8 readiness independently of arbitrary byte partitions and bounds each ready line', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({min: 1, max: 35}), {minLength: 1, maxLength: 20}), sizes => {
        const line = 'THREADNOTE_OWNED_READY_V1 nonce uid hash données';
        const bytes = new TextEncoder().encode('log é\n' + line + '\n');
        const frames: string[] = [];
        const decoder = javaRuntime.makeJavaGradleFrameDecoder(frame => frames.push(frame));
        let at = 0,
          part = 0;
        while (at < bytes.length) {
          const end = Math.min(bytes.length, at + sizes[part++ % sizes.length]);
          decoder.push(bytes.slice(at, end));
          at = end;
        }
        decoder.finish();
        expect(frames).toEqual([line]);
      }),
      {numRuns: 32},
    );
    const frames: string[] = [];
    const decoder = javaRuntime.makeJavaGradleFrameDecoder(frame => frames.push(frame));
    decoder.push(new TextEncoder().encode(EffectString.repeat(5)(EffectString.repeat(4000)('x') + '\n')));
    expect(frames).toEqual([]);
    expect(() =>
      decoder.push(new TextEncoder().encode('THREADNOTE_OWNED_READY_V1 ' + EffectString.repeat(12288)('x') + '\n')),
    ).toThrow();
  });
  it('seals bootstrap properties before import with the exact foreground JVM arguments', () => {
    const properties = javaRuntime.javaGradleBootstrapProperties('/sdk/java21', '/private/tmp');
    expect(properties).toContain('org.gradle.java.installations.auto-download=false\n');
    expect(properties).toContain('org.gradle.java.installations.paths=/sdk/java21\n');
    expect(properties).toContain('org.gradle.jvmargs="-Xms64m" "-Xmx256m"');
    expect(properties).toContain('"-Djava.io.tmpdir=/private/tmp"');
    expect(javaRuntime.javaGradleBootstrapProperties('/sdk/é', '/private/space "quote"')).toContain(
      'org.gradle.java.installations.paths=/sdk/\\u00e9',
    );
  });
  it('binds readiness to every immutable foreground context field rather than UID or nonce alone', () => {
    const expected = {
      nonce: EffectString.repeat(64)('a'),
      javaHome: '/fixed/java21',
      baseDirectory: '/private/gradle/daemon',
      temporary: '/private/tmp',
      pid: 42,
    };
    const uid = '12345678-1234-1234-1234-123456789abc';
    const values = [
      uid,
      expected.javaHome,
      '21',
      'Eclipse Adoptium',
      expected.baseDirectory,
      '42',
      '10800000',
      'NORMAL',
      'true',
      'ENABLED',
      ...[
        '-Xms64m',
        '-Xmx256m',
        '-Dfile.encoding=UTF-8',
        '-Duser.country',
        '-Duser.language=en',
        '-Duser.variant',
        '-Djava.io.tmpdir=' + expected.temporary,
      ].sort(),
    ];
    const frame = (parts: readonly string[]) => {
      const image = EffectArray.join(
        EffectArray.map(parts, value => value.length + ':' + value),
        '',
      );
      return (
        'THREADNOTE_OWNED_READY_V1 ' +
        expected.nonce +
        ' ' +
        uid +
        ' ' +
        sha256HexSync(image) +
        ' ' +
        Buffer.from(image).toString('base64url')
      );
    };
    expect(javaRuntime.decodeJavaGradleReady(frame(values), expected).uid).toBe(uid);
    for (const at of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]) {
      const changed = [...values];
      changed[at] += '-different';
      expect(() => javaRuntime.decodeJavaGradleReady(frame(changed), expected)).toThrow();
    }
  });
  it('requires every actual operation to join connected and success with conserved attempt identity', () => {
    const expected = {
      attempt: EffectString.repeat(64)('a'),
      launch: EffectString.repeat(64)('b'),
      uid: '12345678-1234-1234-1234-123456789abc',
      contextHash: EffectString.repeat(64)('c'),
    };
    const frame = (id: string, status: string) =>
      EffectArray.join(
        [
          'THREADNOTE_OWNED_OPERATION_V1',
          expected.attempt,
          expected.launch,
          id,
          expected.uid,
          expected.contextHash,
          status,
        ],
        ' ',
      ) + '\n';
    fc.assert(
      fc.property(fc.uniqueArray(fc.uuid(), {minLength: 1, maxLength: 8}), ids => {
        const events = new Map<string, string>();
        for (const id of ids) {
          events.set(id + '.connected', frame(id, 'connected'));
          events.set(id + '.success', frame(id, 'success'));
        }
        expect(javaRuntime.verifyJavaGradleOperationFrames(events, expected, true)).toBe(ids.length);
        events.delete(ids[0] + '.success');
        expect(() => javaRuntime.verifyJavaGradleOperationFrames(events, expected, true)).toThrow();
        events.set(ids[0] + '.failure', frame(ids[0], 'failure'));
        expect(() => javaRuntime.verifyJavaGradleOperationFrames(events, expected, false)).toThrow();
        expect(() =>
          javaRuntime.verifyJavaGradleOperationFrames(
            events,
            {...expected, launch: EffectString.repeat(64)('d')},
            false,
          ),
        ).toThrow();
      }),
      {numRuns: 32},
    );
    expect(() => javaRuntime.verifyJavaGradleOperationFrames(new Map(), expected, true)).toThrow();
  });
  effectIt.effect('raw adapter closeInput refusal still attempts original native cleanup and retains unknown', () =>
    Effect.gen(function* () {
      const modes: string[] = [];
      const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
      const stream = () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
          },
        });
      let dead = false;
      const closed = vi.fn();
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only mocked native functions consume this synthetic opaque capability.
      const handle = {} as platformSystem.RuntimeOwnedProviderTree;
      const mocks = [
        vi.spyOn(platformSystem, 'runtimeSpawnOwnedProviderTree').mockReturnValue({
          handle,
          pid: 42,
          identity: 'original',
          stdout: stream(),
          stderr: stream(),
          write: async () => {},
          closeInput: async () => {
            throw new Error('closed input fault');
          },
        }),
        vi.spyOn(platformSystem, 'runtimeObserveOwnedProviderTree').mockImplementation(() => ({
          state: dead ? 'drained' : 'running',
          leaderExitCode: dead ? 0 : null,
          stdioClosed: dead,
        })),
        vi.spyOn(platformSystem, 'runtimeTerminateOwnedProviderTree').mockImplementation((actual, mode) => {
          expect(actual).toBe(handle);
          modes.push(mode);
          if (mode === 'kill') {
            dead = true;
            for (const controller of controllers) controller.close();
          }
        }),
        vi.spyOn(platformSystem, 'runtimeCloseOwnedProviderTree').mockImplementation(closed),
      ];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const mock of mocks) mock.mockRestore();
        }),
      );
      const wire = yield* spawnSemanticProcess(
        {command: '/fixed/java', args: [], cwd: '/private/project', environment: {}},
        {stdout: () => {}, stderr: () => {}, end: () => {}, failed: () => {}},
      );
      const finishing = yield* Effect.forkChild(wire.finish);
      yield* TestClock.adjust(10000);
      expect(yield* Fiber.join(finishing)).toMatchObject({drained: false, stdioClosed: true});
      expect(modes).toEqual(['terminate', 'kill']);
      expect(closed).not.toHaveBeenCalled();
      expect(yield* wire.finish).toMatchObject({drained: false});
      expect(modes).toEqual(['terminate', 'kill']);
    }).pipe(
      Effect.provideService(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
    ),
  );
});

it('starts the coordinator with every provider slot of its bootstrap, the native TypeScript candidate included', () => {
  const nativeCandidate = {
    executable: '/candidate/runtime/typescript/tsc',
    executableDigest: sha256HexSync('tsc'),
    version: nativeTypeScriptAssetPins.version,
    sdkDirectory: '/candidate/runtime/typescript/sdk',
    sdkTreeDigest: sha256HexSync('sdk'),
    sourceCommit: nativeTypeScriptAssetPins.provenance.sourceCommit,
    sourceTree: nativeTypeScriptAssetPins.provenance.sourceTree,
    overlaySha256: nativeTypeScriptAssetPins.provenance.overlaySha256,
  };
  const catalog = semanticBootstrapCatalog({
    version: 1,
    runtimeIdentity: sha256HexSync('runtime'),
    token: sha256HexSync('token'),
    worktree: 'file:///worktree',
    dataHome: '/home',
    nativeCandidate,
  });
  expect(catalog).toEqual({nativeCandidate});
  expect(semanticCatalogKey(catalog)).toBe(semanticCatalogKey({nativeCandidate}));
});

effectIt.effect(
  'replaces a bootstrap whose host catalog changed and restarts its idle coordinator',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // The socket path limit needs a short root.
      const root = yield* fs
        .makeTempDirectoryScoped({directory: '/tmp', prefix: 'tn-catalog-'})
        .pipe(Effect.flatMap(fs.realPath));
      const dataHome = path.join(root, 'home');
      const source = path.join(root, 'source');
      yield* fs.makeDirectory(dataHome, {mode: 0o700});
      yield* fs.makeDirectory(source, {mode: 0o700});
      const worktree = (yield* path.toFileUrl(source)).href;
      const runtimeIdentity = sha256HexSync('private fixture runtime');
      const nativeCandidate = (pin: string) => ({
        executable: path.join(root, 'runtime', pin, 'tsc'),
        executableDigest: sha256HexSync(pin),
        version: nativeTypeScriptAssetPins.version,
        sdkDirectory: path.join(root, 'runtime', pin, 'sdk'),
        sdkTreeDigest: sha256HexSync('sdk'),
        sourceCommit: nativeTypeScriptAssetPins.provenance.sourceCommit,
        sourceTree: nativeTypeScriptAssetPins.provenance.sourceTree,
        overlaySha256: nativeTypeScriptAssetPins.provenance.overlaySha256,
      });
      const scope = yield* Scope.Scope;
      const workerContext =
        yield* Effect.context<
          Exclude<Effect.Services<ReturnType<typeof runSemanticCoordinatorWorker>>, CommandExecutor>
        >();
      const configs: string[] = [];
      const workers: Fiber.Fiber<unknown, unknown>[] = [];
      const command = CommandExecutor.of({
        execute: () => Effect.die('The endpoint must not execute tools'),
        executeStreaming: () => Effect.die('The endpoint must not execute tools'),
        // The detached coordinator process runs in this test as a fiber with the same worker entrypoint.
        spawnDetached: (_executable, args) =>
          Effect.gen(function* () {
            const config = args.at(-1)!;
            configs.push(config);
            workers.push(
              yield* runSemanticCoordinatorWorker(['--config', config]).pipe(
                Effect.provideService(CommandExecutor, command),
                Effect.provideContext(workerContext),
                Effect.forkIn(scope),
              ),
            );
            return true;
          }),
      });
      const ensure = (pin: string, overrides: {worktree?: string; runtimeIdentity?: string} = {}) =>
        ensureSemanticEndpoint({
          enabled: true,
          dataHome,
          worktree,
          runtimeIdentity,
          nativeCandidate: nativeCandidate(pin),
          ...overrides,
        }).pipe(Effect.provideService(CommandExecutor, command));
      const readBootstrap = (file: string) =>
        fs
          .readFileString(file)
          .pipe(
            Effect.flatMap(text =>
              Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))(JSON.parse(text)),
            ),
          );
      const old = yield* ensure('old');
      expect(yield* old.request({operation: 'status'})).toMatchObject({experimental: true, sessions: 0});
      expect(configs).toHaveLength(1);
      const before = yield* readBootstrap(configs[0]);
      const current = yield* ensure('current');
      expect(configs).toEqual([configs[0], configs[0]]);
      // The coordinator of the old catalog accepted shutdown and its worker ended before the replacement.
      expect(Exit.isSuccess(workers[0].pollUnsafe()!)).toBe(true);
      const after = yield* readBootstrap(configs[0]);
      expect(after.token).not.toBe(before.token);
      expect(after).toMatchObject({worktree, runtimeIdentity, dataHome, nativeCandidate: nativeCandidate('current')});
      expect(EffectRecord.keys(after).sort()).toEqual([
        'dataHome',
        'nativeCandidate',
        'runtimeIdentity',
        'token',
        'version',
        'worktree',
      ]);
      expect(((yield* fs.stat(configs[0])).mode & 0o777).toString(8)).toBe('600');
      expect(yield* current.request({operation: 'status'})).toMatchObject({experimental: true, sessions: 0});
      // The old token no longer authorizes requests.
      expect(yield* old.request({operation: 'status'})).toEqual({status: 'unavailable'});
      // A stale bootstrap with no running coordinator is replaced as well.
      expect(yield* current.request({operation: 'shutdown'})).toEqual({status: 'shutting-down'});
      yield* Fiber.await(workers[1]);
      const next = yield* ensure('next');
      expect(yield* readBootstrap(configs[0])).toMatchObject({nativeCandidate: nativeCandidate('next')});
      expect(yield* next.request({operation: 'status'})).toMatchObject({experimental: true});
      expect(
        EffectArray.filter(yield* fs.readDirectory(path.dirname(configs[0])), EffectString.startsWith('.pending-')),
      ).toEqual([]);
      // The identity fence still refuses a bootstrap of another worktree in the same directory.
      yield* fs.writeFileString(configs[0], JSON.stringify({...after, worktree: 'file:///elsewhere'}));
      expect(yield* Effect.flip(ensure('last'))).toMatchObject({code: 'prerequisite'});
      expect(configs).toHaveLength(3);
    }).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Narrow endpoint process-boundary test entrypoint.
      Effect.provide(verifierProcessIo),
      Effect.provideService(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
      TestClock.withLive,
    ),
  30000,
);

effectIt.layer(verifierProcessLayer)(layerIt => {
  layerIt.effect('keeps the project check fault code that the selected verifier reports', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const system = yield* SystemInfo;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'tn-verifier-fault-'});
      const entrypoint = path.join(root, 'verifier.ts');
      yield* fs.writeFileString(
        entrypoint,
        `console.log(JSON.stringify({version:1,provider:'typescript-native',fault:'capacity'}));\n`,
      );
      const failure = yield* runSemanticSelectedVerification(
        path.join(root, 'private-fixture.json'),
        'typescript-native',
        sha256HexSync('fixture'),
        false,
        true,
      ).pipe(
        Effect.provideService(SystemInfo, {
          ...system,
          executablePath: process.execPath,
          developmentEntrypoint: entrypoint,
        }),
        Effect.flip,
      );
      expect(failure).toMatchObject({_tag: 'LspFault', code: 'capacity'});
    }),
  );
  layerIt.effect('passes the refusal diagnostic and the untracked-content note across the verifier boundary', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const system = yield* SystemInfo;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'tn-verifier-note-'});
      const verify = (reply: unknown) =>
        Effect.gen(function* () {
          const entrypoint = path.join(root, 'verifier.ts');
          yield* fs.writeFileString(entrypoint, `console.log(${JSON.stringify(JSON.stringify(reply))});\n`);
          const notes: UntrackedContentNote[] = [];
          const result = yield* runSemanticSelectedVerification(
            path.join(root, 'private-fixture.json'),
            'typescript-native',
            sha256HexSync('fixture'),
            false,
            true,
          ).pipe(
            Effect.provideService(SystemInfo, {
              ...system,
              executablePath: process.execPath,
              developmentEntrypoint: entrypoint,
            }),
            Effect.provideService(SemanticUntrackedContent, note => {
              notes.push(note);
            }),
            Effect.result,
          );
          return {result, notes};
        });
      const diagnostic = {reason: 'symlink-to-worktree-or-ancestor', relativePath: 'tools/loop'};
      const refused = yield* verify({version: 1, provider: 'typescript-native', fault: 'prerequisite', diagnostic});
      expect(refused.result).toMatchObject({failure: {code: 'prerequisite', preparationDiagnostic: diagnostic}});
      const note = {count: 3, paths: ['tools/shared']};
      const digest = sha256HexSync('basis');
      const ready = yield* verify({
        version: 1,
        provider: 'typescript-native',
        candidate: sha256HexSync('fixture'),
        mode: 'configuration',
        digest,
        runtimeVersion: false,
        untrackedContent: note,
      });
      expect(Result.getOrUndefined(ready.result)).toBe(digest);
      expect(ready.notes).toEqual([note]);
      // Escaped quotes count toward the path bound, so the largest note still fits the 2048-byte verifier output.
      const widest = EffectString.repeat(255)('"');
      expect(Schema.is(PreparationRelativePath)(widest)).toBe(true);
      expect(Schema.is(PreparationRelativePath)(widest + '"')).toBe(false);
      const largest = JSON.stringify({
        version: 1,
        provider: 'typescript-native',
        candidate: sha256HexSync('fixture'),
        mode: 'candidate-then-configuration',
        digest,
        runtimeVersion: false,
        untrackedContent: {count: Number.MAX_SAFE_INTEGER, paths: [widest, widest]},
      });
      expect(new TextEncoder().encode(largest).length).toBeLessThanOrEqual(2048);
    }),
  );
});
