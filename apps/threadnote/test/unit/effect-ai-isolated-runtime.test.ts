import {CallerReadCancellation, hasReadCleanupUnconfirmed} from '@threadnote/platform/read_deadline';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {TestError} from '@threadnote/testing/test-error';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {expect, it as effectIt} from '@effect/vitest';
import {Cause, Effect, Exit, Fiber, Layer, Schema} from 'effect';
import {describe, it, vi} from 'vitest';
import {
  isolatedLocalModelRuntimeLayer,
  localModelWorkerSpawnOptions,
  serveWorker,
  LocalModelWorkerTransportError,
  projectLocalModelWorkerExitObservation,
  type LocalModelWorkerProcess,
  type LocalModelWorkerSpawnOptions,
  type LocalModelWorkerSpawner,
} from '@threadnote/threadnote/effect/ai/isolated-local-model-runtime';
import {EmbeddingFailed} from '@threadnote/inference/engine/errors';
import {
  BACKGROUND_INFERENCE_ENV,
  BACKGROUND_INFERENCE_INPUT_LIMIT,
  BackgroundInferenceDeferred,
  BackgroundInferenceAdmission,
  CurrentBackgroundBatchAuthority,
} from '@threadnote/inference/background/admission';
import {LocalModelRuntime} from '@threadnote/inference/engine/local-model-runtime';
import {SystemInfo} from '@threadnote/platform/system';
import {BUILTIN_MODEL_MANIFESTS} from '@threadnote/inference/models/builtin';
import {fatalLocalModelWorkerHarness} from '../helpers/fatal-local-model-worker.js';
import {anonymousTelemetryDiagnosticFromError} from '@threadnote/threadnote/telemetry/diagnostic';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const embeddingManifest = {
  ...EffectOption.getOrUndefined(
    EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'embedding'),
  )!,
  dimensions: 2,
};
const generationManifest = EffectOption.getOrUndefined(
  EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'generation'),
)!;

const backgroundAuthority = {
  home: '/fixture-home',
  domain: 'recall' as const,
  owner: {
    processId: 101,
    identityKind: 'canonical' as const,
    startIdentity: 'fixture-parent',
    token: '00000000-0000-4000-8000-000000000001',
  },
};

describe('isolated local model runtime', () => {
  it('projects only bounded OS exit facts and finite transport stages', () => {
    expect(
      projectLocalModelWorkerExitObservation({
        stage: 'process-exit',
        exitCode: -1073741819,
        signal: null,
        body: 'PRIVATE_BODY',
      }),
    ).toEqual({stage: 'process-exit', exitCode: -1073741819, signal: null});
    expect(
      projectLocalModelWorkerExitObservation({stage: 'process-exit', exitCode: 3221225477, signal: 'SIGABRT'}),
    ).toEqual({stage: 'process-exit', exitCode: 3221225477, signal: 'SIGABRT'});
    expect(projectLocalModelWorkerExitObservation({stage: 'stdout-eof', signal: 9})).toEqual({
      stage: 'stdout-eof',
      signal: 9,
    });
    expect(
      projectLocalModelWorkerExitObservation({
        stage: 'PRIVATE_STAGE',
        exitCode: 4294967296,
        signal: 'PRIVATE_SIGNAL',
        stderr: 'PRIVATE_STDERR',
      }),
    ).toBeUndefined();
    expect(projectLocalModelWorkerExitObservation({exitCode: -2147483649, signal: 65})).toBeUndefined();
    expect(projectLocalModelWorkerExitObservation({exitCode: NaN, signal: 1.5})).toBeUndefined();
  });
  effectIt.effect('bounded transport timeout survives clean exit and response arrival while write is unsettled', () => {
    const written = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const worker = new FakeWorkerProcess(
      request => {
        worker.exit(0);
        worker.respond(request, {backend: 'pending-write', buildType: 'prebuilt', cpuMathCores: 1});
        written.resolve();
      },
      () => writing.promise,
    );
    return Effect.acquireUseRelease(
      Effect.sync(() => vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']})),
      () =>
        Effect.gen(function* () {
          const runtime = yield* LocalModelRuntime;
          const reader = yield* runtime.diagnostics.pipe(Effect.forkScoped);
          yield* Effect.promise(() => written.promise);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(9));
          expect(reader.pollUnsafe()).toBeUndefined();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
          expect(Exit.isFailure(yield* Fiber.await(reader))).toBe(true);
          expect(worker.killed).toBe(true);
          writing.resolve();
        }).pipe(provideTestLayer(runtimeLayer(() => worker, 10))),
      () =>
        Effect.sync(() => {
          writing.resolve();
          vi.useRealTimers();
        }),
    );
  });

  effectIt.effect('drains a large buffered reply after clean exit and replaces the retired worker', () => {
    const processes: FakeWorkerProcess[] = [];
    let responseBytes = 0;
    const manifest = {...embeddingManifest, dimensions: 384};
    const spawn: LocalModelWorkerSpawner = () => {
      const worker = new FakeWorkerProcess(request => {
        const response = `${JSON.stringify({
          id: request.id,
          protocol: request.protocol,
          ok: true,
          result: EffectArray.map(fakeRequestInputs(request), () => new Array<number>(384).fill(0.1234567890123456)),
        })}\n`;
        responseBytes = response.length;
        worker.exit(0);
        queueMicrotask(() => {
          for (let start = 0; start < response.length; start += 8192)
            worker.stdoutFeed.push(EffectString.slice(start, start + 8192)(response));
          worker.stdoutFeed.end();
          worker.stderrFeed.end();
        });
      });
      processes.push(worker);
      return worker;
    };
    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      const vectors = yield* runtime.embedMany({
        inputs: new Array<string>(32).fill('synthetic'),
        manifest,
        modelPath: '/fixture/model.gguf',
      });
      expect(responseBytes).toBeGreaterThan(65_536);
      expect(vectors).toHaveLength(32);
      expect(vectors[31]).toEqual(new Array<number>(384).fill(0.1234567890123456));
      expect(yield* runtime.embedMany({inputs: ['later'], manifest, modelPath: '/fixture/model.gguf'})).toHaveLength(1);
      expect(processes).toHaveLength(2);
    }).pipe(provideTestLayer(runtimeLayer(spawn, 1000, 1024 * 1024)));
  });

  effectIt.effect('lets a complete EOF reply await its write before retiring the connection', () => {
    const written = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const worker = new FakeWorkerProcess(
      request => {
        worker.respond(request, [[1, 2]]);
        worker.stdoutFeed.end();
        worker.stderrFeed.end();
        written.resolve();
      },
      () => writing.promise,
    );
    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      const reader = yield* runtime
        .embedMany({inputs: ['synthetic'], manifest: embeddingManifest, modelPath: '/fixture/model.gguf'})
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => written.promise);
      yield* Effect.yieldNow;
      expect(reader.pollUnsafe()).toBeUndefined();
      expect(worker.killed).toBe(false);
      writing.resolve();
      expect(yield* Fiber.join(reader)).toEqual([[1, 2]]);
      expect(worker.killed).toBe(true);
    }).pipe(provideTestLayer(runtimeLayer(() => worker)), Effect.ensuring(Effect.sync(() => writing.resolve())));
  });

  for (const scenario of ['nonzero', 'missing', 'truncated', 'malformed'] as const) {
    effectIt.effect(`rejects ${scenario} worker termination without accepting buffered output`, () => {
      const processes: FakeWorkerProcess[] = [];
      const spawn: LocalModelWorkerSpawner = () => {
        const worker = new FakeWorkerProcess(request => {
          worker.exit(scenario === 'nonzero' ? 3221225477 : 0, scenario === 'nonzero' ? 'SIGABRT' : null);
          queueMicrotask(() => {
            if (scenario === 'nonzero') worker.respond(request, [[1, 2]]);
            if (scenario === 'truncated') worker.stdoutFeed.push('{"id":');
            if (scenario === 'malformed') worker.stdoutFeed.push('{"invalid":true}\n');
            worker.stdoutFeed.end();
            worker.stderrFeed.end();
          });
        });
        processes.push(worker);
        return worker;
      };
      return Effect.gen(function* () {
        const runtime = yield* LocalModelRuntime;
        const result = yield* Effect.exit(
          runtime.embedMany({inputs: ['synthetic'], manifest: embeddingManifest, modelPath: '/fixture/model.gguf'}),
        );
        expect(Exit.isFailure(result)).toBe(true);
        if (Exit.isFailure(result))
          expect(anonymousTelemetryDiagnosticFromError(Cause.squash(result.cause))).toMatchObject({
            errorType: 'EmbeddingFailed',
            reason: scenario === 'nonzero' || scenario === 'missing' ? 'exit' : 'protocol',
          });
        if (Exit.isFailure(result) && (scenario === 'nonzero' || scenario === 'missing')) {
          const failure = Cause.squash(result.cause);
          expect(Schema.is(EmbeddingFailed)(failure)).toBe(true);
          if (Schema.is(EmbeddingFailed)(failure)) {
            expect(Schema.is(LocalModelWorkerTransportError)(failure.cause)).toBe(true);
            if (Schema.is(LocalModelWorkerTransportError)(failure.cause)) {
              expect(failure.cause.exitObservation).toEqual(
                scenario === 'nonzero'
                  ? {stage: 'process-exit', exitCode: 3221225477, signal: 'SIGABRT'}
                  : {stage: 'stdout-eof', exitCode: 0, signal: null},
              );
              expect(Object.getOwnPropertyDescriptor(failure.cause, 'exitObservation')?.enumerable).toBe(false);
              expect(JSON.stringify(failure.cause)).not.toContain('exitObservation');
            }
          }
        }
        expect(processes).toHaveLength(2);
      }).pipe(provideTestLayer(runtimeLayer(spawn)));
    });
  }

  effectIt.effect('cancelling a caller waiting for the permit does not cancel the active owner', () => {
    const received = Promise.withResolvers<FakeRequest>();
    let calls = 0;
    const worker = new FakeWorkerProcess(request => {
      calls++;
      if (calls === 1) received.resolve(request);
      else worker.respond(request, {backend: 'next', buildType: 'prebuilt', cpuMathCores: 1});
    });
    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      const active = yield* runtime.diagnostics.pipe(Effect.forkScoped);
      const request = yield* Effect.promise(() => received.promise);
      const waiting = yield* runtime.diagnostics.pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(waiting);
      expect(Exit.isFailure(yield* Fiber.await(waiting))).toBe(true);
      expect(active.pollUnsafe()).toBeUndefined();
      expect(worker.killed).toBe(false);
      expect(worker.writes).toHaveLength(1);
      worker.respond(request, {backend: 'active', buildType: 'prebuilt', cpuMathCores: 1});
      expect((yield* Fiber.join(active)).backend).toBe('active');
      expect((yield* runtime.diagnostics).backend).toBe('next');
    }).pipe(
      provideTestLayer(runtimeLayer(() => worker, 1000, 1024, 60_000)),
      Effect.provideService(CallerReadCancellation, true),
    );
  });

  effectIt.effect('caller mode has no transport stopwatch even after former command and model limits', () => {
    const received = Promise.withResolvers<FakeRequest>();
    const worker = new FakeWorkerProcess(request => received.resolve(request));
    return Effect.acquireUseRelease(
      Effect.sync(() => vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']})),
      () =>
        Effect.gen(function* () {
          const runtime = yield* LocalModelRuntime;
          const reader = yield* runtime.diagnostics.pipe(Effect.forkScoped);
          const request = yield* Effect.promise(() => received.promise);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(600_001));
          expect(reader.pollUnsafe()).toBeUndefined();
          expect(worker.killed).toBe(false);
          worker.respond(request, {backend: 'fake', buildType: 'prebuilt', cpuMathCores: 1});
          expect((yield* Fiber.join(reader)).backend).toBe('fake');
        }).pipe(provideTestLayer(runtimeLayer(() => worker)), Effect.provideService(CallerReadCancellation, true)),
      () => Effect.sync(() => vi.useRealTimers()),
    );
  });

  effectIt.effect(
    'caller cancellation retires an asynchronous acquisition before any write and permits the next request',
    () => {
      const spawning = Promise.withResolvers<void>();
      const acquired = Promise.withResolvers<LocalModelWorkerProcess>();
      const late = new FakeWorkerProcess(() => {});
      let starts = 0;
      const spawn = () => {
        starts++;
        if (starts === 1) {
          spawning.resolve();
          return acquired.promise;
        }
        const worker = new FakeWorkerProcess(request =>
          worker.respond(request, {backend: 'next', buildType: 'prebuilt', cpuMathCores: 1}),
        );
        return worker;
      };
      return Effect.gen(function* () {
        const runtime = yield* LocalModelRuntime;
        const reader = yield* runtime.diagnostics.pipe(Effect.forkScoped);
        yield* Effect.promise(() => spawning.promise);
        const cancellation = yield* Fiber.interrupt(reader).pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        expect(cancellation.pollUnsafe()).toBeUndefined();
        acquired.resolve(late);
        yield* Fiber.join(cancellation);
        expect(Exit.isFailure(yield* Fiber.await(reader))).toBe(true);
        expect(late.writes).toEqual([]);
        expect(late.killed).toBe(true);
        expect(late.inputClosed).toBe(true);
        expect((yield* runtime.diagnostics).backend).toBe('next');
        expect(starts).toBe(2);
      }).pipe(provideTestLayer(runtimeLayer(spawn)), Effect.provideService(CallerReadCancellation, true));
    },
  );

  effectIt.effect(
    'unsettled caller acquisition reports cleanup-unconfirmed and retires a subsequently returned process',
    () => {
      const spawning = Promise.withResolvers<void>();
      const acquired = Promise.withResolvers<LocalModelWorkerProcess>();
      const late = new FakeWorkerProcess(() => {});
      return Effect.acquireUseRelease(
        Effect.sync(() => vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']})),
        () =>
          Effect.gen(function* () {
            const runtime = yield* LocalModelRuntime;
            const reader = yield* runtime.diagnostics.pipe(Effect.forkScoped);
            yield* Effect.promise(() => spawning.promise);
            const cancellation = yield* Fiber.interrupt(reader).pipe(Effect.forkScoped);
            yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1000));
            yield* Fiber.join(cancellation);
            const exit = yield* Fiber.await(reader);
            expect(Exit.isFailure(exit) && hasReadCleanupUnconfirmed(exit.cause)).toBe(true);
            acquired.resolve(late);
            yield* Effect.promise(() => late.exited);
            expect(late.killed).toBe(true);
            expect(late.writes).toEqual([]);
          }).pipe(
            provideTestLayer(
              runtimeLayer(() => {
                spawning.resolve();
                return acquired.promise;
              }),
            ),
            Effect.provideService(CallerReadCancellation, true),
          ),
        () => Effect.sync(() => vi.useRealTimers()),
      );
    },
  );

  for (const confirmsWrite of [true, false])
    effectIt.effect(
      `caller cancellation ${confirmsWrite ? 'awaits' : 'reports unconfirmed'} pending write even after response arrival`,
      () => {
        const written = Promise.withResolvers<void>();
        const writing = Promise.withResolvers<void>();
        const worker = new FakeWorkerProcess(
          request => {
            worker.exit(0);
            worker.respond(request, {backend: 'late', buildType: 'prebuilt', cpuMathCores: 1});
            written.resolve();
          },
          () => writing.promise,
        );
        return Effect.acquireUseRelease(
          Effect.sync(() => vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']})),
          () =>
            Effect.gen(function* () {
              const runtime = yield* LocalModelRuntime;
              let returned = false;
              const reader = yield* runtime.diagnostics.pipe(
                Effect.tap(() => Effect.sync(() => (returned = true))),
                Effect.forkScoped,
              );
              yield* Effect.promise(() => written.promise);
              yield* Effect.promise(() => vi.advanceTimersByTimeAsync(600_001));
              expect(reader.pollUnsafe()).toBeUndefined();
              const cancellation = yield* Fiber.interrupt(reader).pipe(Effect.forkScoped);
              yield* Effect.yieldNow;
              if (confirmsWrite) writing.resolve();
              else yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1000));
              yield* Fiber.join(cancellation);
              const exit = yield* Fiber.await(reader);
              expect(Exit.isFailure(exit)).toBe(true);
              if (Exit.isFailure(exit)) expect(hasReadCleanupUnconfirmed(exit.cause)).toBe(!confirmsWrite);
              expect(returned).toBe(false);
              expect(worker.killed).toBe(true);
              expect(worker.inputClosed).toBe(true);
              writing.resolve();
            }).pipe(provideTestLayer(runtimeLayer(() => worker)), Effect.provideService(CallerReadCancellation, true)),
          () => Effect.sync(() => vi.useRealTimers()),
        );
      },
    );

  effectIt.effect('enforces the production background deadline when a caller asks for a longer one', () => {
    const requested = Promise.withResolvers<void>();
    const worker = new FakeWorkerProcess(() => requested.resolve());
    const layer = isolatedLocalModelRuntimeLayer({
      background: true,
      requestDeadlineMs: 120_000,
      idleTimeoutMs: 0,
      spawnWorker: () => worker,
    }).pipe(Layer.provide(TestSystemInfoLayer));
    return Effect.acquireUseRelease(
      Effect.sync(() => vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']})),
      () =>
        Effect.gen(function* () {
          const runtime = yield* LocalModelRuntime;
          const request = yield* runtime
            .embedMany({
              inputs: ['bounded'],
              manifest: embeddingManifest,
              modelPath: '/models/embedding.gguf',
            })
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => requested.promise);
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(9_999));
          expect(request.pollUnsafe()).toBeUndefined();
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1));
          expect(Exit.isFailure(yield* Fiber.await(request))).toBe(true);
          expect(worker.killed).toBe(true);
        }).pipe(provideTestLayer(layer), Effect.provideService(CurrentBackgroundBatchAuthority, backgroundAuthority)),
      () => Effect.sync(() => vi.useRealTimers()),
    );
  });

  effectIt.effect('waits for native background exit acknowledgment after cancellation', () => {
    const stopped = Promise.withResolvers<number>();
    const killed = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    const worker = new FakeWorkerProcess(() => requested.resolve());
    const layer = isolatedLocalModelRuntimeLayer({
      background: true,
      idleTimeoutMs: 0,
      spawnWorker: () => ({
        exited: stopped.promise,
        stderr: worker.stderr,
        stdout: worker.stdout,
        write: line => worker.write(line),
        closeInput: () => worker.closeInput(),
        kill: () => {
          worker.kill();
          killed.resolve();
        },
      }),
    }).pipe(Layer.provide(TestSystemInfoLayer));
    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      const request = yield* runtime
        .embedMany({
          inputs: ['cancel'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => requested.promise);
      const interruption = yield* Fiber.interrupt(request).pipe(Effect.forkChild);
      yield* Effect.promise(() => killed.promise);
      yield* Effect.yieldNow;
      expect(request.pollUnsafe()).toBeUndefined();
      stopped.resolve(137);
      yield* Fiber.join(interruption);
      expect(Exit.isFailure(yield* Fiber.await(request))).toBe(true);
    }).pipe(
      Effect.ensuring(Effect.sync(() => stopped.resolve(137))),
      provideTestLayer(layer),
      Effect.provideService(CurrentBackgroundBatchAuthority, backgroundAuthority),
    );
  });

  effectIt.effect('isolates the background profile from inherited foreground worker environments', () =>
    Effect.gen(function* () {
      const system = yield* SystemInfo;
      const inherited = {...system, environment: () => ({[BACKGROUND_INFERENCE_ENV]: '1'})};
      expect(localModelWorkerSpawnOptions(inherited).environment[BACKGROUND_INFERENCE_ENV]).toBeUndefined();
      expect(localModelWorkerSpawnOptions(inherited, {background: true}).environment[BACKGROUND_INFERENCE_ENV]).toBe(
        '1',
      );
    }).pipe(provideTestLayer(TestSystemInfoLayer)),
  );

  effectIt.effect('rejects oversized background batches before starting a worker', () => {
    let starts = 0;
    const layer = isolatedLocalModelRuntimeLayer({
      background: true,
      spawnWorker: () => {
        starts += 1;
        return new FakeWorkerProcess(() => {});
      },
    }).pipe(Layer.provide(TestSystemInfoLayer));
    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      const exit = yield* Effect.exit(
        runtime.embedMany({
          inputs: Array.from({length: BACKGROUND_INFERENCE_INPUT_LIMIT + 1}, (_, index) => `input ${index}`),
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(starts).toBe(0);
    }).pipe(provideTestLayer(layer), Effect.provideService(CurrentBackgroundBatchAuthority, backgroundAuthority));
  });

  effectIt.effect('bounds a background request to one attempt even when a caller requests retries', () => {
    const workers: FakeWorkerProcess[] = [];
    const layer = isolatedLocalModelRuntimeLayer({
      background: true,
      maximumRequestAttempts: 2,
      requestDeadlineMs: 10,
      idleTimeoutMs: 0,
      spawnWorker: options => {
        expect(options.environment[BACKGROUND_INFERENCE_ENV]).toBe('1');
        const worker = new FakeWorkerProcess(() => {});
        workers.push(worker);
        return worker;
      },
    }).pipe(Layer.provide(TestSystemInfoLayer));
    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      expect(
        Exit.isFailure(
          yield* Effect.exit(
            runtime.embedMany({
              inputs: ['bounded'],
              manifest: embeddingManifest,
              modelPath: '/models/embedding.gguf',
            }),
          ),
        ),
      ).toBe(true);
      expect(workers).toHaveLength(1);
      expect(workers[0].killed).toBe(true);
    }).pipe(provideTestLayer(layer), Effect.provideService(CurrentBackgroundBatchAuthority, backgroundAuthority));
  });

  effectIt.effect('does not spawn a background native worker without current batch authority', () => {
    let starts = 0;
    const layer = isolatedLocalModelRuntimeLayer({
      background: true,
      spawnWorker: () => {
        starts++;
        return new FakeWorkerProcess(() => {});
      },
    }).pipe(Layer.provide(TestSystemInfoLayer));
    return Effect.gen(function* () {
      const result = yield* (yield* LocalModelRuntime)
        .embedMany({inputs: ['bounded'], manifest: embeddingManifest, modelPath: '/fake/model.gguf'})
        .pipe(Effect.result);
      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure') expect(Schema.is(BackgroundInferenceDeferred)(result.failure)).toBe(true);
      expect(starts).toBe(0);
    }).pipe(provideTestLayer(layer));
  });
  for (const capacityMode of [undefined, 'spare-cpu-v2'] as const)
    effectIt.effect(
      `uses a distinct ${capacityMode ?? 'idle'} opcode and never downgrades after old-worker rejection`,
      () => {
        const operation = capacityMode ? 'embedManyCapacityV2' : 'embedManyIdleV1';
        const worker = new FakeWorkerProcess(request => {
          worker.stdoutFeed.push(
            JSON.stringify({protocol: 1, id: 'invalid', ok: false, error: {tag: 'WorkerProtocolInvalid'}}) + '\n',
          );
          expect(request.operation).toBe(operation);
          expect(request.payload).toMatchObject({
            authority: {...backgroundAuthority, ...(capacityMode ? {capacityMode} : {})},
          });
        });
        const layer = isolatedLocalModelRuntimeLayer({
          background: true,
          idleTimeoutMs: 0,
          spawnWorker: () => worker,
        }).pipe(Layer.provide(TestSystemInfoLayer));
        return Effect.gen(function* () {
          const result = yield* (yield* LocalModelRuntime)
            .embedMany({inputs: ['bounded'], manifest: embeddingManifest, modelPath: '/fake/model.gguf'})
            .pipe(Effect.result);
          expect(result._tag).toBe('Failure');
          expect(worker.writes).toHaveLength(1);
          expect(worker.writes[0]?.operation).toBe(operation);
        }).pipe(
          provideTestLayer(layer),
          Effect.provideService(CurrentBackgroundBatchAuthority, {
            ...backgroundAuthority,
            ...(capacityMode ? {capacityMode} : {}),
          }),
        );
      },
    );

  effectIt.effect('rejects both opcode/authority mode mismatches before entering admission or inference', () =>
    Effect.gen(function* () {
      const input = new AsyncFeed<string | Uint8Array>();
      const output: string[] = [];
      let admissions = 0;
      for (const operation of ['embedManyIdleV1', 'embedManyCapacityV2'])
        input.push(
          JSON.stringify({
            protocol: 1,
            id: operation,
            operation,
            payload: {
              authority: {
                ...backgroundAuthority,
                ...(operation === 'embedManyIdleV1' ? {capacityMode: 'spare-cpu-v2'} : {}),
              },
              request: {inputs: ['bounded'], manifest: embeddingManifest, modelPath: '/fake/model.gguf'},
            },
          }) + '\n',
        );
      input.end();
      const system = yield* SystemInfo;
      yield* serveWorker(
        LocalModelRuntime.of({
          diagnostics: Effect.die('must not execute'),
          embedMany: () => Effect.die('must not execute'),
          generate: () => Effect.die('must not execute'),
          rerank: () => Effect.die('must not execute'),
        }),
        {
          input,
          writeLine: line => {
            output.push(line);
            return Promise.resolve();
          },
        },
      ).pipe(
        Effect.provideService(SystemInfo, {...system, environment: () => ({[BACKGROUND_INFERENCE_ENV]: '1'})}),
        Effect.provideService(BackgroundInferenceAdmission, {
          withForeground: (_home, program) => program,
          runBatch: () => Effect.die('must not select a batch'),
          withExecution: (_authority, program) =>
            Effect.sync(() => {
              admissions++;
            }).pipe(Effect.andThen(program)),
        }),
      );
      expect(admissions).toBe(0);
      expect(output).toHaveLength(2);
      for (const line of output)
        expect(JSON.parse(line)).toMatchObject({ok: false, error: {tag: 'WorkerProtocolInvalid'}});
    }).pipe(provideTestLayer(TestSystemInfoLayer)),
  );
  effectIt.effect('maps child execution deferral without exposing authority or treating it as a model failure', () => {
    const worker = new FakeWorkerProcess(request =>
      worker.stdoutFeed.push(
        JSON.stringify({protocol: 1, id: request.id, ok: false, error: {tag: 'BackgroundInferenceDeferred'}}) + '\n',
      ),
    );
    const layer = isolatedLocalModelRuntimeLayer({background: true, idleTimeoutMs: 0, spawnWorker: () => worker}).pipe(
      Layer.provide(TestSystemInfoLayer),
    );
    return Effect.gen(function* () {
      const result = yield* (yield* LocalModelRuntime)
        .embedMany({inputs: ['bounded'], manifest: embeddingManifest, modelPath: '/fake/model.gguf'})
        .pipe(Effect.result);
      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure') {
        expect(Schema.is(BackgroundInferenceDeferred)(result.failure)).toBe(true);
        expect(JSON.stringify(result.failure)).not.toContain(backgroundAuthority.owner.token);
      }
      expect(worker.writes).toHaveLength(1);
    }).pipe(provideTestLayer(layer), Effect.provideService(CurrentBackgroundBatchAuthority, backgroundAuthority));
  });
  effectIt.effect('rejects unauthorised idle frames and foreground opcodes in a private background child', () =>
    Effect.gen(function* () {
      const input = new AsyncFeed<string | Uint8Array>();
      const output: string[] = [];
      let inference = 0;
      for (const operation of ['embedMany', 'generate', 'rerank', 'embedManyIdleV1'])
        input.push(
          JSON.stringify({
            protocol: 1,
            id: operation,
            operation,
            payload:
              operation === 'embedManyIdleV1'
                ? {
                    authority: backgroundAuthority,
                    request: {inputs: ['bounded'], manifest: embeddingManifest, modelPath: '/fake/model.gguf'},
                  }
                : {inputs: ['bounded'], manifest: embeddingManifest, modelPath: '/fake/model.gguf'},
          }) + '\n',
        );
      input.end();
      const system = yield* SystemInfo;
      yield* serveWorker(
        LocalModelRuntime.of({
          diagnostics: Effect.succeed({backend: 'fake', buildType: 'prebuilt', cpuMathCores: 1}),
          embedMany: () =>
            Effect.sync(() => {
              inference++;
              return [[1, 0]];
            }),
          generate: () => Effect.die('must not infer'),
          rerank: () => Effect.die('must not infer'),
        }),
        {
          input,
          writeLine: line => {
            output.push(line);
            return Promise.resolve();
          },
        },
      ).pipe(Effect.provideService(SystemInfo, {...system, environment: () => ({[BACKGROUND_INFERENCE_ENV]: '1'})}));
      expect(inference).toBe(0);
      expect(output).toHaveLength(4);
      expect(JSON.parse(output[3])).toMatchObject({ok: false, error: {tag: 'BackgroundInferenceDeferred'}});
    }).pipe(provideTestLayer(TestSystemInfoLayer)),
  );

  effectIt.effect('round-trips the effective native embedding context plan in diagnostics', () => {
    const spawn: LocalModelWorkerSpawner = () => {
      const worker = new FakeWorkerProcess(request => {
        worker.respond(request, {
          backend: 'metal',
          buildType: 'prebuilt',
          cpuMathCores: 10,
          embeddingContextPlan: {
            effectiveContexts: 4,
            modelGpuLayers: 0,
            requestedContexts: 4,
            threadCounts: [3, 3, 2, 2],
          },
        });
      });
      return worker;
    };

    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      expect(yield* runtime.diagnostics).toEqual({
        backend: 'metal',
        buildType: 'prebuilt',
        cpuMathCores: 10,
        embeddingContextPlan: {
          effectiveContexts: 4,
          modelGpuLayers: 0,
          requestedContexts: 4,
          threadCounts: [3, 3, 2, 2],
        },
      });
    }).pipe(provideTestLayer(runtimeLayer(spawn)));
  });

  effectIt.effect('round-trips three effective contexts under the existing requested cap', () => {
    const expected = {
      backend: 'metal',
      buildType: 'prebuilt',
      cpuMathCores: 3,
      embeddingContextPlan: {
        effectiveContexts: 3,
        modelGpuLayers: 0,
        requestedContexts: 8,
        threadCounts: [1, 1, 1],
      },
    };
    const spawn: LocalModelWorkerSpawner = () => {
      const worker = new FakeWorkerProcess(request => worker.respond(request, expected));
      return worker;
    };
    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      expect(yield* runtime.diagnostics).toEqual(expected);
    }).pipe(provideTestLayer(runtimeLayer(spawn)));
  });

  for (const plan of [
    {effectiveContexts: 3, requestedContexts: 3, threadCounts: [1, 1, 1]},
    {effectiveContexts: 3, requestedContexts: 2, threadCounts: [1, 1, 1]},
    {effectiveContexts: 3, requestedContexts: 8, threadCounts: [1, 1]},
    {effectiveContexts: 3, requestedContexts: 8, threadCounts: []},
    {effectiveContexts: 3, requestedContexts: 8, threadCounts: [1, 1, 0]},
    {effectiveContexts: 0, requestedContexts: 8, threadCounts: []},
    {effectiveContexts: 2.5, requestedContexts: 8, threadCounts: [1, 1]},
    {effectiveContexts: 9, requestedContexts: 8, threadCounts: [1, 1, 1]},
  ]) {
    effectIt.effect(`rejects invalid effective context diagnostics ${JSON.stringify(plan)}`, () => {
      const spawn: LocalModelWorkerSpawner = () => {
        const worker = new FakeWorkerProcess(request =>
          worker.respond(request, {
            backend: 'metal',
            buildType: 'prebuilt',
            cpuMathCores: 3,
            embeddingContextPlan: {...plan, modelGpuLayers: 0},
          }),
        );
        return worker;
      };
      return Effect.gen(function* () {
        const runtime = yield* LocalModelRuntime;
        expect(Exit.isFailure(yield* Effect.exit(runtime.diagnostics))).toBe(true);
      }).pipe(provideTestLayer(runtimeLayer(spawn)));
    });
  }

  effectIt.effect('boots the standalone source worker when called from a Bun development script', () =>
    Effect.gen(function* () {
      const system = yield* SystemInfo;
      const options = localModelWorkerSpawnOptions({
        ...system,
        environment: () => ({
          ...system.environment(),
          THREADNOTE_TELEMETRY_SESSION_ID: 'tns_000102030405060708090a0b0c0d0e0f',
          THREADNOTE_TELEMETRY_CONSENT_GENERATION: 'tng_000102030405060708090a0b0c0d0e0f',
        }),
        executablePath: '/runtime/bun',
        processArguments: ['/runtime/bun', '/checkout/scripts/evaluate-recall-models.ts'],
      });

      expect(options.executable).toBe('/runtime/bun');
      expect(options.arguments.at(-1)).toBe('--threadnote-local-model-worker');
      expect(
        Effect2.pipe(options.arguments.at(-2), effectOptionalString =>
          effectOptionalString == null
            ? undefined
            : Effect2.pipe(effectOptionalString, EffectString.replaceAll('\\', '/')),
        ),
      ).toMatch(/\/src\/standalone\.ts$/);
      expect(options.environment.THREADNOTE_TELEMETRY_SESSION_ID).toBe('tns_000102030405060708090a0b0c0d0e0f');
      expect(options.environment.THREADNOTE_TELEMETRY_CONSENT_GENERATION).toBe('tng_000102030405060708090a0b0c0d0e0f');
      expect(options.environment.THREADNOTE_TELEMETRY_CHILD).toBe('local-model-worker');
    }).pipe(provideTestLayer(TestSystemInfoLayer)),
  );

  effectIt.effect('contains repeated fatal generation-child crashes as a typed failure', () => {
    const fatalWorker = fatalLocalModelWorkerHarness();

    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      const exit = yield* Effect.exit(
        runtime.generate({
          jsonSchema: {type: 'object'},
          manifest: generationManifest,
          maxTokens: 32,
          modelPath: '/models/generation.gguf',
          prompt: 'Generate safe search metadata.',
          seed: 0,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.cause.toString()).toContain('GenerationFailed');
        expect(exit.cause.toString()).toContain('worker retry was exhausted');
        expect(anonymousTelemetryDiagnosticFromError(Cause.squash(exit.cause))).toMatchObject({
          domain: 'model-worker',
          errorType: 'GenerationFailed',
          operation: 'generate',
          reason: 'crash',
        });
      }
      expect(fatalWorker.spawnCount()).toBe(2);
    }).pipe(provideTestLayer(runtimeLayer(fatalWorker.spawnWorker)));
  });

  effectIt.effect('kills a crash-banner worker, restarts it, and retries the current request once', () => {
    const processes: FakeWorkerProcess[] = [];
    const spawn: LocalModelWorkerSpawner = () => {
      const worker = new FakeWorkerProcess(request => {
        if (processes.length === 1) {
          worker.stderrFeed.push('panic(main thread): Segmentation fault SECRET_INPUT_MUST_NOT_LEAK\n');
          return;
        }
        worker.respond(
          request,
          EffectArray.map(fakeRequestInputs(request), (input: string) => [input.length, 1]),
        );
      });
      processes.push(worker);
      return worker;
    };

    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      expect(
        yield* runtime.embedMany({
          inputs: ['alpha'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        }),
      ).toEqual([[5, 1]]);
      expect(processes).toHaveLength(2);
      expect(processes[0].killed).toBe(true);
      expect(processes[0].writes).toHaveLength(1);
      expect(processes[1].writes).toHaveLength(1);
    }).pipe(provideTestLayer(runtimeLayer(spawn)));
  });

  effectIt.effect('retries one transient worker spawn failure', () => {
    const processes: FakeWorkerProcess[] = [];
    let attempts = 0;
    const spawn: LocalModelWorkerSpawner = () => {
      attempts += 1;
      if (attempts === 1) throw TestError.make({message: 'synthetic spawn failure'});
      const worker = new FakeWorkerProcess(request => {
        worker.respond(
          request,
          EffectArray.map(fakeRequestInputs(request), (input: string) => [input.length, 6]),
        );
      });
      processes.push(worker);
      return worker;
    };

    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      expect(
        yield* runtime.embedMany({
          inputs: ['spawn'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        }),
      ).toEqual([[5, 6]]);
      expect(attempts).toBe(2);
      expect(processes).toHaveLength(1);
    }).pipe(provideTestLayer(runtimeLayer(spawn)));
  });

  effectIt.effect(
    'applies the deadline to each attempt, kills both hung workers, and returns a sanitized typed error',
    () => {
      const processes: FakeWorkerProcess[] = [];
      const spawn: LocalModelWorkerSpawner = () => {
        const worker = new FakeWorkerProcess(() => {});
        processes.push(worker);
        return worker;
      };

      return Effect.gen(function* () {
        const runtime = yield* LocalModelRuntime;
        const exit = yield* Effect.exit(
          runtime.embedMany({
            inputs: ['SECRET_INPUT_MUST_NOT_LEAK'],
            manifest: embeddingManifest,
            modelPath: '/models/embedding.gguf',
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(exit.cause.toString()).toContain('EmbeddingFailed');
          expect(exit.cause.toString()).toContain('retry was exhausted');
          expect(exit.cause.toString()).not.toContain('SECRET_INPUT_MUST_NOT_LEAK');
        }
        expect(processes).toHaveLength(2);
        expect(EffectArray.every(processes, worker => worker.killed)).toBe(true);
      }).pipe(provideTestLayer(runtimeLayer(spawn, 10)));
    },
  );

  effectIt.effect('bounds a worker write whose pipe never settles', () => {
    const processes: FakeWorkerProcess[] = [];
    const spawn: LocalModelWorkerSpawner = () => {
      const worker = new FakeWorkerProcess(
        () => {},
        () => new Promise<void>(() => {}),
      );
      processes.push(worker);
      return worker;
    };

    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      const exit = yield* Effect.exit(
        runtime.embedMany({
          inputs: ['bounded-write'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(processes).toHaveLength(2);
      expect(EffectArray.every(processes, worker => worker.killed)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        if (Schema.is(EmbeddingFailed)(failure) && Schema.is(LocalModelWorkerTransportError)(failure.cause))
          expect(failure.cause.exitObservation).toBeUndefined();
        else expect.fail('Expected the typed transport cause');
      }
      expect(processes[0].readExitStatus()).toEqual({exitCode: 137, signal: 'SIGKILL'});
    }).pipe(provideTestLayer(runtimeLayer(spawn, 10)));
  });

  effectIt.effect('kills and retries a worker whose protocol line exceeds the response budget', () => {
    const processes: FakeWorkerProcess[] = [];
    const spawn: LocalModelWorkerSpawner = () => {
      const worker = new FakeWorkerProcess(() => {
        worker.stdoutFeed.push(Effect2.pipe('x', EffectString.repeat(33)));
        worker.stdoutFeed.push(Effect2.pipe('y', EffectString.repeat(33)));
      });
      processes.push(worker);
      return worker;
    };

    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      const exit = yield* Effect.exit(
        runtime.embedMany({
          inputs: ['bounded-response'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(processes).toHaveLength(2);
      expect(EffectArray.every(processes, worker => worker.killed)).toBe(true);
    }).pipe(provideTestLayer(runtimeLayer(spawn, 1_000, 64)));
  });

  effectIt.effect(
    'reuses live workers across embedding batches and replaces an idle exited worker before pipe EOF',
    () => {
      const processes: FakeWorkerProcess[] = [];
      const spawn: LocalModelWorkerSpawner = (_options: LocalModelWorkerSpawnOptions) => {
        const worker = new FakeWorkerProcess(request => {
          worker.respond(
            request,
            EffectArray.map(fakeRequestInputs(request), (input: string) => [input.length, 2]),
          );
        });
        processes.push(worker);
        return Promise.resolve(worker);
      };
      const inputs = Array.from({length: 40}, (_, index) => `input-${index}`);

      return Effect.gen(function* () {
        const runtime = yield* LocalModelRuntime;
        const first = yield* runtime.embedMany({
          embeddingContextPoolSize: 8,
          inputs,
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        });
        const second = yield* runtime.embedMany({
          inputs: ['later'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        });

        expect(first).toHaveLength(40);
        expect(second).toEqual([[5, 2]]);
        expect(processes).toHaveLength(1);
        expect(EffectArray.map(processes[0].writes, request => fakeRequestInputs(request).length)).toEqual([32, 8, 1]);
        expect(EffectArray.map(processes[0].writes, request => request.payload.embeddingContextPoolSize)).toEqual([
          8,
          8,
          undefined,
        ]);
        expect(new Set(EffectArray.map(processes[0].writes, request => request.id)).size).toBe(3);
        processes[0].exit(0);
        yield* Effect.yieldNow;
        expect(
          yield* runtime.embedMany({
            inputs: ['after-exit'],
            manifest: embeddingManifest,
            modelPath: '/models/embedding.gguf',
          }),
        ).toEqual([[10, 2]]);
        expect(processes).toHaveLength(2);
      }).pipe(provideTestLayer(runtimeLayer(spawn)));
    },
  );

  effectIt.effect('evicts an idle worker and lazily respawns exactly one worker for concurrent requests', () => {
    const processes: FakeWorkerProcess[] = [];
    const spawn: LocalModelWorkerSpawner = () => {
      const generation = processes.length + 1;
      const worker = new FakeWorkerProcess(request => {
        worker.respond(
          request,
          EffectArray.map(fakeRequestInputs(request), (input: string) => [input.length, generation]),
        );
      });
      processes.push(worker);
      return worker;
    };

    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      expect(
        yield* runtime.embedMany({
          inputs: ['first'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        }),
      ).toEqual([[5, 1]]);

      yield* Effect.promise(() => new Promise(resolve => setTimeout(resolve, 30)));
      expect(processes).toHaveLength(1);
      expect(processes[0].inputClosed).toBe(true);

      const results = yield* Effect.forEach(
        ['second', 'third'],
        input =>
          runtime.embedMany({
            inputs: [input],
            manifest: embeddingManifest,
            modelPath: '/models/embedding.gguf',
          }),
        {concurrency: 'unbounded'},
      );
      expect(results).toEqual([[[6, 2]], [[5, 2]]]);
      expect(processes).toHaveLength(2);
      expect(processes[1].writes).toHaveLength(2);
    }).pipe(provideTestLayer(runtimeLayer(spawn, 1_000, 1_024, 10)));
  });

  effectIt.effect('waits for idle eviction to release native resources before spawning a replacement', () => {
    const processes: FakeWorkerProcess[] = [];
    let releaseEviction = () => {};
    const evictionGate = new Promise<void>(resolve => {
      releaseEviction = resolve;
    });
    const spawn: LocalModelWorkerSpawner = () => {
      const generation = processes.length + 1;
      const worker = new FakeWorkerProcess(
        request => {
          worker.respond(
            request,
            EffectArray.map(fakeRequestInputs(request), (input: string) => [input.length, generation]),
          );
        },
        undefined,
        generation === 1 ? () => evictionGate : undefined,
      );
      processes.push(worker);
      return worker;
    };

    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      yield* runtime.embedMany({
        inputs: ['first'],
        manifest: embeddingManifest,
        modelPath: '/models/embedding.gguf',
      });
      yield* Effect.promise(() => new Promise(resolve => setTimeout(resolve, 30)));
      expect(processes[0]?.inputClosed).toBe(true);

      const pending = yield* runtime
        .embedMany({
          inputs: ['second'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => new Promise(resolve => setTimeout(resolve, 20)));
      expect(processes).toHaveLength(1);

      releaseEviction();
      expect(yield* Fiber.join(pending)).toEqual([[6, 2]]);
      expect(processes).toHaveLength(2);
    }).pipe(provideTestLayer(runtimeLayer(spawn, 1_000, 1_024, 10)));
  });

  effectIt.effect('serializes concurrent operations through the persistent worker', () => {
    const processes: FakeWorkerProcess[] = [];
    let active = 0;
    let maximumActive = 0;
    const spawn: LocalModelWorkerSpawner = () => {
      const worker = new FakeWorkerProcess(request => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        setTimeout(() => {
          active -= 1;
          worker.respond(
            request,
            EffectArray.map(fakeRequestInputs(request), (input: string) => [input.length, 3]),
          );
        }, 5);
      });
      processes.push(worker);
      return worker;
    };

    return Effect.gen(function* () {
      const runtime = yield* LocalModelRuntime;
      const results = yield* Effect.forEach(
        ['one', 'three', 'seven'],
        input =>
          runtime.embedMany({
            inputs: [input],
            manifest: embeddingManifest,
            modelPath: '/models/embedding.gguf',
          }),
        {concurrency: 'unbounded'},
      );
      expect(results).toEqual([[[3, 3]], [[5, 3]], [[5, 3]]]);
      expect(processes).toHaveLength(1);
      expect(maximumActive).toBe(1);
    }).pipe(provideTestLayer(runtimeLayer(spawn)));
  });

  effectIt.effect('gracefully closes the persistent worker when its layer scope ends', () => {
    const processes: FakeWorkerProcess[] = [];
    const spawn: LocalModelWorkerSpawner = () => {
      const worker = new FakeWorkerProcess(request => {
        worker.respond(
          request,
          EffectArray.map(fakeRequestInputs(request), (input: string) => [input.length, 4]),
        );
      });
      processes.push(worker);
      return worker;
    };

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const runtime = yield* LocalModelRuntime;
        yield* runtime.embedMany({
          inputs: ['scope'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        });
      }).pipe(provideTestLayer(runtimeLayer(spawn)));

      expect(processes).toHaveLength(1);
      expect(processes[0].inputClosed).toBe(true);
      expect(processes[0].killed).toBe(false);
    });
  });

  effectIt.effect('contains a synchronous broken-pipe error while closing a worker', () => {
    const processes: FakeWorkerProcess[] = [];
    const spawn: LocalModelWorkerSpawner = () => {
      const worker = new FakeWorkerProcess(
        request => {
          worker.respond(
            request,
            EffectArray.map(fakeRequestInputs(request), (input: string) => [input.length, 5]),
          );
        },
        undefined,
        () => {
          throw TestError.make({message: 'synthetic broken pipe'});
        },
      );
      processes.push(worker);
      return worker;
    };

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const runtime = yield* LocalModelRuntime;
        yield* runtime.embedMany({
          inputs: ['scope'],
          manifest: embeddingManifest,
          modelPath: '/models/embedding.gguf',
        });
      }).pipe(provideTestLayer(runtimeLayer(spawn)));

      expect(processes).toHaveLength(1);
      expect(processes[0].killed).toBe(true);
    });
  });

  effectIt.effect('serves JSON-lines failures as tags without exposing native errors or request payloads', () =>
    Effect.gen(function* () {
      const input = new AsyncFeed<string | Uint8Array>();
      const output: string[] = [];
      const secret = 'SECRET_NATIVE_DIAGNOSTIC_AND_INPUT';
      input.push(
        `${JSON.stringify({
          id: 'request-1',
          operation: 'embedMany',
          payload: {
            embeddingContextPoolSize: 8,
            inputs: [secret],
            manifest: embeddingManifest,
            modelPath: '/models/embedding.gguf',
          },
          protocol: 1,
        })}\n`,
      );
      input.end();

      yield* serveWorker(
        LocalModelRuntime.of({
          diagnostics: Effect.succeed({
            backend: 'fake',
            buildType: 'prebuilt',
            cpuMathCores: 4,
          }),
          embedMany: request =>
            Effect.sync(() => expect(request.embeddingContextPoolSize).toBe(8)).pipe(
              Effect.andThen(
                Effect.fail(
                  EmbeddingFailed.make({
                    cause: TestError.make({message: `${secret}:${request.inputs[0]}`}),
                    message: secret,
                    modelId: request.manifest.id,
                  }),
                ),
              ),
            ),
          generate: () => Effect.die(TestError.make({message: 'Unexpected generation request'})),
          rerank: () => Effect.die(TestError.make({message: 'Unexpected reranking request'})),
        }),
        {
          input,
          writeLine: line => {
            output.push(line);
            return Promise.resolve();
          },
        },
      );

      expect(output).toHaveLength(1);
      expect(JSON.parse(output[0])).toEqual({
        error: {tag: 'EmbeddingFailed'},
        id: 'request-1',
        ok: false,
        protocol: 1,
      });
      expect(output[0]).not.toContain(secret);
    }),
  );
});

function runtimeLayer(
  spawnWorker: LocalModelWorkerSpawner,
  requestDeadlineMs = 1_000,
  responseLimitBytes = 1024,
  idleTimeoutMs = 0,
) {
  return isolatedLocalModelRuntimeLayer({
    idleTimeoutMs,
    maxStderrBytes: 128,
    requestDeadlineMs,
    responseLimitBytes,
    spawnWorker,
  }).pipe(Layer.provide(TestSystemInfoLayer));
}

interface FakeRequest {
  readonly id: string;
  readonly operation: string;
  readonly payload: {
    readonly embeddingContextPoolSize?: 1 | 2 | 4 | 8;
    readonly inputs?: readonly string[];
  };
  readonly protocol: number;
}

const FakeRequestSchema = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.String,
    operation: Schema.String,
    payload: Schema.StructWithRest(
      Schema.Struct({
        embeddingContextPoolSize: Schema.optionalKey(Schema.Literals([1, 2, 4, 8])),
        inputs: Schema.optionalKey(Schema.String.pipe(Schema.Array)),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
    protocol: Schema.Finite,
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

function isFakeRequest(value: unknown): value is FakeRequest {
  return Schema.is(FakeRequestSchema)(value);
}

function fakeRequestInputs(request: FakeRequest): readonly string[] {
  if (!request.payload.inputs) throw TestError.make({message: 'Expected model inputs on a fake worker request.'});
  return request.payload.inputs;
}

class FakeWorkerProcess implements LocalModelWorkerProcess {
  readonly stderrFeed = new AsyncFeed<string | Uint8Array>();
  readonly stdoutFeed = new AsyncFeed<string | Uint8Array>();
  readonly stderr = this.stderrFeed;
  readonly stdout = this.stdoutFeed;
  readonly writes: FakeRequest[] = [];
  readonly exited: Promise<number>;
  inputClosed = false;
  killed = false;
  private resolveExit = (_code: number) => {};
  private exitStatus: {exitCode: number | null; signal: NodeJS.Signals | number | null} = {
    exitCode: null,
    signal: null,
  };
  readExitStatus = () => this.exitStatus;

  constructor(
    private readonly onWrite: (request: FakeRequest) => void,
    private readonly writeResult?: () => Promise<void>,
    private readonly closeInputResult?: () => Promise<void> | void,
  ) {
    this.exited = new Promise(resolve => {
      this.resolveExit = resolve;
    });
  }

  closeInput(): Promise<void> | void {
    this.inputClosed = true;
    const result = this.closeInputResult?.();
    this.stderrFeed.end();
    this.stdoutFeed.end();
    this.exit(0);
    return result;
  }

  exit(code: number, signal: NodeJS.Signals | number | null = null): void {
    if (this.exitStatus.exitCode === null && this.exitStatus.signal === null)
      this.exitStatus = {exitCode: code, signal};
    this.resolveExit(code);
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    this.stderrFeed.end();
    this.stdoutFeed.end();
    this.exit(137, 'SIGKILL');
  }

  respond(request: FakeRequest, result: unknown): void {
    this.stdoutFeed.push(
      `${JSON.stringify({
        id: request.id,
        ok: true,
        protocol: request.protocol,
        result,
      })}\n`,
    );
  }

  write(line: string): Promise<void> | void {
    const value: unknown = JSON.parse(line);
    if (!isFakeRequest(value)) throw TestError.make({message: 'Invalid fake worker request.'});
    const request = value;
    this.writes.push(request);
    this.onWrite(request);
    return this.writeResult?.();
  }
}

class AsyncFeed<A> implements AsyncIterable<A> {
  private ended = false;
  private readonly queued: A[] = [];
  private readonly waiters: Array<(result: IteratorResult<A>) => void> = [];

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({done: true, value: undefined});
  }

  push(value: A): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({done: false, value});
    else this.queued.push(value);
  }

  [Symbol.asyncIterator](): AsyncIterator<A> {
    return {
      next: () => {
        const value = this.queued.shift();
        if (value !== undefined) return Promise.resolve({done: false, value});
        if (this.ended) return Promise.resolve({done: true, value: undefined});
        return new Promise(resolve => this.waiters.push(resolve));
      },
    };
  }
}
