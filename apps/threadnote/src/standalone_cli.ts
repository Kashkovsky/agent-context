import {signalTransparentTeardown} from './process/signal_transparent_main.js';
import {compiledHandoffSaveIdentity, HANDOFF_SAVE_WORKER_ARGUMENT} from './memory/handoff_save_contract.js';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {Array as EffectArray} from 'effect';
import type {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import {runtimeEntrypointLayer} from './effect/runtime-entrypoint.js';
import {awaitDetachedRecallWakes} from './recall/detached_wakes.js';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import * as BunServices from '@effect/platform-bun/BunServices';
import {Cause, Console, Effect, Layer, Option, Runtime} from 'effect';
import {withCliDiagnostics, withCliOutputConsole} from './effect/cli/output.js';
import {inspectMcpServerInvocation, mcpServerHelp} from './mcp/launcher.js';
import type {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {fromPromise, fromPromiseInterruptibleAwaiting} from '@threadnote/platform/errors';
import {telemetryChildEnvironmentPolicyLayer} from './telemetry/session.js';
import {
  CONTEXT_MAINTENANCE_WORKER_ARGUMENT,
  decodeContextMaintenanceWorkerRequest,
  runContextMaintenanceWorker,
} from './memory/context/maintenance_worker.js';
import {ContextMaintenanceWorkerMode} from './memory/context/maintenance_worker_mode.js';
import {
  CODE_GRAPH_EMBEDDING_WORKER_ARGUMENT,
  CODE_GRAPH_EMBEDDING_WORKER_PROTOCOL_VERSION,
  RECALL_EMBEDDING_WORKER_ARGUMENT,
  RECALL_EMBEDDING_WORKER_PROTOCOL_VERSION,
  CONTEXT_BRIEF_NATIVE_READ_WORKER_ARGUMENT,
  CODE_GRAPH_ANALYSIS_WORKER_ARGUMENT,
  CODE_GRAPH_COMPACTION_WORKER_ARGUMENT,
  CODE_GRAPH_DEEP_DIAGNOSTICS_WORKER_ARGUMENT,
  CODE_GRAPH_GIT_WORKTREE_REGISTRATION_WORKER_ARGUMENT,
  CODE_GRAPH_IMPACT_QUERY_WORKER_ARGUMENT,
  CODE_GRAPH_PARSER_WORKER_ARGUMENT,
  LOCAL_MODEL_WORKER_ARGUMENT,
  INTEGRATION_SYNC_WORKER_ARGUMENT,
  WINDOWS_DISK_CAPACITY_WORKER_ARGUMENT,
} from './worker_protocol.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {MemoryPreviewRead} from './preview/server.js';

const executableName = Effect2.pipe(
  Effect2.pipe(process.execPath, EffectString.replaceAll('\\', '/'), EffectString.split('/')).at(-1),
  effectOptionalString =>
    effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
);
const arguments_ = process.argv.slice(2);
const isModelSetupWorker = arguments_[0] === 'model-setup-worker';
const isContextMaintenanceWorker = arguments_[0] === CONTEXT_MAINTENANCE_WORKER_ARGUMENT;
const isModelSetupRequest = arguments_[0] === 'model-setup-request';
const isHandoffSaveWorker = arguments_[0] === HANDOFF_SAVE_WORKER_ARGUMENT;
const isLocalModelWorker = arguments_[0] === LOCAL_MODEL_WORKER_ARGUMENT;
const isCodeGraphEmbeddingWorker = arguments_[0] === CODE_GRAPH_EMBEDDING_WORKER_ARGUMENT;
const isRecallEmbeddingWorker = arguments_[0] === RECALL_EMBEDDING_WORKER_ARGUMENT;
const isContextBriefNativeReadWorker = arguments_[0] === CONTEXT_BRIEF_NATIVE_READ_WORKER_ARGUMENT;
const isIntegrationSyncWorker = arguments_[0] === INTEGRATION_SYNC_WORKER_ARGUMENT;
const isSemanticCoordinator = arguments_[0] === '__semantic-coordinator';
const isCodeGraphParserWorker = arguments_[0] === CODE_GRAPH_PARSER_WORKER_ARGUMENT;
const isCodeGraphCompactionWorker = arguments_[0] === CODE_GRAPH_COMPACTION_WORKER_ARGUMENT;
const isCodeGraphDeepDiagnosticsWorker = arguments_[0] === CODE_GRAPH_DEEP_DIAGNOSTICS_WORKER_ARGUMENT;
const isCodeGraphAnalysisWorker = arguments_[0] === CODE_GRAPH_ANALYSIS_WORKER_ARGUMENT;
const isCodeGraphImpactQueryWorker = arguments_[0] === CODE_GRAPH_IMPACT_QUERY_WORKER_ARGUMENT;
const isGitWorktreeRegistrationWorker = arguments_[0] === CODE_GRAPH_GIT_WORKTREE_REGISTRATION_WORKER_ARGUMENT;
const isWindowsDiskCapacityWorker = arguments_[0] === WINDOWS_DISK_CAPACITY_WORKER_ARGUMENT;
const isMcpBroker = arguments_[0] === 'mcp-broker';
const isRemoteMemoryOperator = arguments_[0] === 'remote-memory-operator';
const isRemoteMemoryService = arguments_[0] === 'remote-memory-service';
const isOAuthM2MGraphCredentialHelper =
  arguments_[0] === '__credential-auth0-m2m' || arguments_[0] === '__credential-oauth-m2m';
const isOAuthM2MRegistryCredentialHelper =
  arguments_[0] === '__credential-registry-auth0-m2m' || arguments_[0] === '__credential-registry-oauth-m2m';
const isOAuthM2MPublisherRegistryCredentialHelper =
  arguments_[0] === '__credential-registry-auth0-publisher-m2m' ||
  arguments_[0] === '__credential-registry-oauth-publisher-m2m';
const isGraphOAuthUserHelper = arguments_[0] === '__graph-auth0-helper' || arguments_[0] === '__graph-oauth-helper';
const isOAuthUserRegistryCredentialHelper =
  arguments_[0] === '__credential-registry-auth0-user' || arguments_[0] === '__credential-registry-oauth-user';
const mcpServerInvocation = inspectMcpServerInvocation(arguments_, executableName);
const isMcpServer = mcpServerInvocation.selected;
const oauthM2MHelperIO = {
  stdin: process.stdin,
  writeStderr: (text: string) => {
    process.stderr.write(text);
  },
  writeStdout: (text: string) => {
    process.stdout.write(text);
  },
};

const runSignalTransparentMain = Runtime.makeRunMain(signalTransparentTeardown);

if (
  isCodeGraphDeepDiagnosticsWorker ||
  isCodeGraphCompactionWorker ||
  isCodeGraphImpactQueryWorker ||
  isCodeGraphAnalysisWorker ||
  isWindowsDiskCapacityWorker ||
  isContextBriefNativeReadWorker
) {
  // These operations perform synchronous native work. Keep the OS default
  // signal behavior so their lock-owning or deadline-owning parents can stop
  // them without waiting for the native call to return.
  const selectedNativeWorkerProgram: Effect.Effect<void, unknown, ChildEnvironmentPolicy | RuntimeEntrypoint> =
    isContextBriefNativeReadWorker
      ? await contextBriefNativeReadWorkerProgram()
      : isWindowsDiskCapacityWorker
        ? await windowsDiskCapacityWorkerProgram()
        : isCodeGraphCompactionWorker
          ? await codeGraphAutomaticCompactionWorkerProgram()
          : isCodeGraphAnalysisWorker
            ? await codeGraphAnalysisWorkerProgram()
            : isCodeGraphImpactQueryWorker
              ? await codeGraphImpactQueryWorkerProgram()
              : await codeGraphDeepDiagnosticsWorkerProgram();
  const nativeWorkerProgram: Effect.Effect<void, unknown, never> = selectedNativeWorkerProgram.pipe(
    Effect.provide(Layer.merge(telemetryChildEnvironmentPolicyLayer, runtimeEntrypointLayer)),
    withCliDiagnostics,
  );
  runSignalTransparentMain(nativeWorkerProgram, {disableErrorReporting: true});
} else {
  const selectedProgram: Effect.Effect<void, unknown, ChildEnvironmentPolicy | RuntimeEntrypoint> = isHandoffSaveWorker
    ? await handoffSaveWorkerProgram()
    : isModelSetupRequest
      ? await automaticModelSetupProgram(arguments_.slice(1))
      : isModelSetupWorker
        ? await modelSetupWorkerProgram(arguments_.slice(1))
        : isCodeGraphEmbeddingWorker
          ? await graphEmbeddingWorkerProgram(arguments_.slice(1))
          : isRecallEmbeddingWorker
            ? await recallEmbeddingWorkerProgram(arguments_.slice(1))
            : isIntegrationSyncWorker
              ? await integrationSyncWorkerProgram(arguments_.slice(1))
              : isSemanticCoordinator
                ? await semanticCoordinatorWorkerProgram(arguments_.slice(1))
                : isRemoteMemoryService
                  ? await remoteMemoryServiceProgram()
                  : isOAuthM2MGraphCredentialHelper
                    ? await oauthM2MGraphCredentialHelperProgram(arguments_.slice(1))
                    : isOAuthM2MRegistryCredentialHelper
                      ? await oauthM2MRegistryCredentialHelperProgram(arguments_.slice(1))
                      : isOAuthM2MPublisherRegistryCredentialHelper
                        ? await oauthM2MPublisherRegistryCredentialHelperProgram(arguments_.slice(1))
                        : isOAuthUserRegistryCredentialHelper
                          ? await oauthUserRegistryCredentialHelperProgram(arguments_.slice(1))
                          : isGraphOAuthUserHelper
                            ? await graphOAuthHelperProgram(arguments_.slice(1))
                            : isRemoteMemoryOperator
                              ? await remoteMemoryOperatorProgram(arguments_.slice(1))
                              : isLocalModelWorker
                                ? await localModelWorkerProgram(arguments_)
                                : isCodeGraphParserWorker
                                  ? await codeGraphParserWorkerProgram(arguments_)
                                  : isGitWorktreeRegistrationWorker
                                    ? await gitWorktreeRegistrationWorkerProgram()
                                    : isContextMaintenanceWorker
                                      ? await contextMaintenanceWorkerProgram(arguments_.slice(1))
                                      : await applicationProgram(arguments_, isMcpServer, isMcpBroker);
  const program: Effect.Effect<void, unknown, never> = selectedProgram.pipe(
    // runMain exits at once on a failure; first let accepted recall maintenance wakes launch their worker.
    Effect.ensuring(awaitDetachedRecallWakes),
    Effect.provide(Layer.merge(telemetryChildEnvironmentPolicyLayer, runtimeEntrypointLayer)),
    withCliDiagnostics,
  );

  BunRuntime.runMain(program, {
    disableErrorReporting:
      isHandoffSaveWorker ||
      isModelSetupRequest ||
      isModelSetupWorker ||
      isLocalModelWorker ||
      isIntegrationSyncWorker ||
      isSemanticCoordinator ||
      isCodeGraphEmbeddingWorker ||
      isRecallEmbeddingWorker ||
      isCodeGraphParserWorker ||
      isGitWorktreeRegistrationWorker ||
      isGraphOAuthUserHelper ||
      isOAuthUserRegistryCredentialHelper ||
      (!isMcpServer && !isMcpBroker),
  });
}

async function contextMaintenanceWorkerProgram(args: readonly string[]) {
  const runtime = await import('./effect/runtime-bootstrap.js');
  return Effect.gen(function* () {
    const {config, owner} = yield* decodeContextMaintenanceWorkerRequest(args);
    const work = Effect.gen(function* () {
      // Started imports must settle on interruption before releasing the lease.
      const maintenance = yield* fromPromiseInterruptibleAwaiting(
        () => import('./memory/context/maintenance_control.js'),
        cause => cause,
      );
      if ((yield* maintenance.readContextMaintenanceControl(config)).paused) return;
      const command = yield* fromPromiseInterruptibleAwaiting(
        () =>
          applicationProgram(
            [
              '--home',
              config.agentContextHome,
              '--manifest',
              config.manifestPath,
              'context',
              'maintain',
              '--max-records',
              '16',
              '--json',
            ],
            false,
            false,
          ),
        cause => cause,
      );
      yield* command;
      const backoff = yield* fromPromiseInterruptibleAwaiting(
        () => import('./memory/context/maintenance_backoff.js'),
        cause => cause,
      );
      yield* backoff.recordContextMaintenanceWorkerTick(config, process.exitCode);
    }).pipe(Effect.provideService(ContextMaintenanceWorkerMode, true));
    const status = yield* runContextMaintenanceWorker(config.agentContextHome, owner, work);
    if (status === 'deadline') process.exitCode = 1;
  }).pipe(Effect.provide(runtime.StandaloneBrokerLayer));
}

async function automaticModelSetupProgram(arguments_: readonly string[]) {
  const [setup, runtime] = await Promise.all([
    import('./models/setup_lifecycle.js'),
    import('./effect/model-setup-runtime.js'),
  ]);
  return setup.runAutomaticModelSetupChild(arguments_).pipe(Effect.provide(runtime.ModelSetupRequestLayer));
}

async function modelSetupWorkerProgram(arguments_: readonly string[]) {
  const [setup, runtime] = await Promise.all([import('./models/setup.js'), import('./effect/model-setup-runtime.js')]);
  const parsed = setup.parseModelSetupWorkerArguments(arguments_);
  return parsed === undefined
    ? Effect.void
    : setup
        .runModelSetupWorker(parsed.home, parsed.intentEpoch, parsed.nonce)
        .pipe(Effect.provide(runtime.ModelSetupWorkerLayer));
}

async function oauthM2MGraphCredentialHelperProgram(arguments_: readonly string[]) {
  const helper = await import('@threadnote/graph/sharing/oauth/m2m_graph_credential');
  return fromPromise('run OAuth graph credential helper', () =>
    helper.runOAuthM2MGraphCredentialHelper(arguments_, process.env, oauthM2MHelperIO),
  ).pipe(
    Effect.tap(code =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
  );
}

async function oauthM2MRegistryCredentialHelperProgram(arguments_: readonly string[]) {
  const helper = await import('@threadnote/graph/sharing/oauth/m2m_registry_credential');
  return fromPromise('run OAuth registry credential helper', () =>
    helper.runOAuthM2MRegistryCredentialHelper(arguments_, process.env, oauthM2MHelperIO),
  ).pipe(
    Effect.tap(code =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
  );
}

async function oauthM2MPublisherRegistryCredentialHelperProgram(arguments_: readonly string[]) {
  const helper = await import('@threadnote/graph/sharing/oauth/m2m_registry_credential');
  return fromPromise('run OAuth publisher registry credential helper', () =>
    helper.runOAuthM2MPublisherRegistryCredentialHelper(arguments_, process.env, oauthM2MHelperIO),
  ).pipe(
    Effect.tap(code =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
  );
}

async function graphOAuthHelperProgram(arguments_: readonly string[]) {
  const [helper, command, system] = await Promise.all([
    import('@threadnote/graph/sharing/oauth/user_helper'),
    import('@threadnote/platform/command'),
    import('@threadnote/platform/system'),
  ]);
  return helper.runGraphOAuthUserHelper(arguments_, oauthM2MHelperIO).pipe(
    Effect.tap(code =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
    Effect.provide(
      Layer.merge(
        system.SystemInfo.layer,
        command.CommandExecutor.layer.pipe(Layer.provide(system.SystemInfo.layer)),
      ).pipe(Layer.provideMerge(Layer.merge(BunServices.layer, cryptoLayer))),
    ),
  );
}

async function oauthUserRegistryCredentialHelperProgram(arguments_: readonly string[]) {
  const [helper, command, system] = await Promise.all([
    import('@threadnote/graph/sharing/oauth/user_registry_credential'),
    import('@threadnote/platform/command'),
    import('@threadnote/platform/system'),
  ]);
  return helper.runOAuthUserRegistryCredentialHelper(arguments_, oauthM2MHelperIO).pipe(
    Effect.tap(code =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
    Effect.provide(
      Layer.merge(
        system.SystemInfo.layer,
        command.CommandExecutor.layer.pipe(Layer.provide(system.SystemInfo.layer)),
      ).pipe(Layer.provideMerge(Layer.merge(BunServices.layer, cryptoLayer))),
    ),
  );
}

async function windowsDiskCapacityWorkerProgram() {
  const worker = await import('@threadnote/platform/windows_system');
  return worker
    .serveWindowsDiskCapacityWorker({
      input: process.stdin,
      writeLine: line => {
        const {promise, reject, resolve} = Promise.withResolvers<void>();
        process.stdout.write(`${line}\n`, error => (error ? reject(error) : resolve()));
        return promise;
      },
    })
    .pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (!process.stdin.destroyed) process.stdin.pause();
        }),
      ),
    );
}

async function remoteMemoryOperatorProgram(arguments_: readonly string[]) {
  const operator = await import('./remote_memory/operator/main.js');
  return operator
    .runRemoteMemoryOperator(arguments_, process.env, operator.createRemoteMemoryOperatorRuntime(process.execPath))
    .pipe(
      Effect.flatMap(code =>
        Effect.sync(() => {
          process.exitCode = code;
        }),
      ),
      Effect.provide(Layer.merge(BunServices.layer, cryptoLayer)),
    );
}

async function remoteMemoryServiceProgram() {
  if (arguments_[1] === '--help' || arguments_[1] === '-h') return remoteMemoryServiceHelpProgram();

  const [service, locks, system] = await Promise.all([
    import('./remote_memory/main.js'),
    import('./effect/git_worktree_lock.js'),
    import('@threadnote/platform/system'),
  ]);
  return Effect.scoped(
    Effect.gen(function* () {
      const worktreeLock = yield* locks.makeGitWorktreeLock();
      yield* Console.consoleWith(output =>
        fromPromiseInterruptibleAwaiting(
          signal =>
            service.runRemoteMemoryService(process.env, {
              error: message => output.error(message),
              executablePath: process.execPath,
              shutdownSignal: () => remoteMemoryShutdownSignal(signal),
              worktreeLock,
            }),
          cause => cause,
        ).pipe(
          Effect.catch(cause =>
            Console.error(`Remote memory service failed: ${service.remoteMemoryFailureClass(cause)}.`).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  process.exitCode = 1;
                }),
              ),
            ),
          ),
        ),
      );
    }),
  ).pipe(Effect.provide(Layer.merge(system.SystemInfo.layer, Layer.merge(BunServices.layer, cryptoLayer))));
}

function remoteMemoryServiceHelpProgram(): Effect.Effect<void, never, never> {
  return Effect.sync(() => {
    process.stdout.write(
      EffectArray.join(
        [
          'Threadnote remote memory service',
          '',
          'Usage: threadnote remote-memory-service',
          '',
          'Starts the remote memory HTTP service using THREADNOTE_REMOTE_* environment variables.',
        ],
        '\n',
      ) + '\n',
    );
  });
}

function remoteMemoryShutdownSignal(effectSignal: AbortSignal): {
  readonly dispose: () => void;
  readonly promise: Promise<string>;
} {
  const {promise, resolve} = Promise.withResolvers<string>();
  const onAbort = () => resolve('runtime interruption');
  const onSigint = () => resolve('SIGINT');
  const onSigterm = () => resolve('SIGTERM');
  effectSignal.addEventListener('abort', onAbort, {once: true});
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  if (effectSignal.aborted) onAbort();
  return {
    dispose: () => {
      effectSignal.removeEventListener('abort', onAbort);
      process.removeListener('SIGINT', onSigint);
      process.removeListener('SIGTERM', onSigterm);
    },
    promise,
  };
}

async function codeGraphDeepDiagnosticsWorkerProgram() {
  const [worker, system, processDiagnostics, processLease] = await Promise.all([
    import('@threadnote/graph/deep_diagnostics'),
    import('@threadnote/platform/system'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
  ]);
  const processHome = normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess);
  return processHome.pipe(
    Effect.flatMap(home =>
      processLease.withStandaloneProcessLease(
        processDiagnostics.withSignalTransparentThreadnoteWorkerRegistration(
          home,
          'graph-diagnostics-worker',
          'deep-graph-diagnostics',
          worker.codeGraphDeepDiagnosticsWorkerProgram,
        ),
      ),
    ),
    Effect.provide(Layer.merge(system.SystemInfo.layer, Layer.merge(BunServices.layer, cryptoLayer))),
  );
}

async function codeGraphAutomaticCompactionWorkerProgram() {
  const [worker, system, processDiagnostics, processLease] = await Promise.all([
    import('@threadnote/graph/automatic/compaction'),
    import('@threadnote/platform/system'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
  ]);
  const processHome = normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess);
  return processHome.pipe(
    Effect.flatMap(home =>
      processLease.withStandaloneProcessLease(
        processDiagnostics.withSignalTransparentThreadnoteWorkerRegistration(
          home,
          'graph-compaction-worker',
          'compact-graph-storage',
          worker.codeGraphAutomaticCompactionWorkerProgram,
        ),
      ),
    ),
    Effect.provide(Layer.merge(system.SystemInfo.layer, Layer.merge(BunServices.layer, cryptoLayer))),
  );
}

async function codeGraphImpactQueryWorkerProgram() {
  const [worker, runtime, processDiagnostics, processLease] = await Promise.all([
    import('@threadnote/graph/isolated/impact_query'),
    import('./effect/runtime.js'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
  ]);
  const processHome = normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess);
  return processHome.pipe(
    Effect.flatMap(home =>
      processLease.withStandaloneProcessLease(
        processDiagnostics.withSignalTransparentThreadnoteWorkerRegistration(
          home,
          'graph-query-worker',
          'impact-query',
          worker.codeGraphImpactQueryWorkerProgram(home),
        ),
      ),
    ),
    Effect.provide(runtime.ApplicationLayer),
  );
}

async function contextBriefNativeReadWorkerProgram() {
  const [worker, processDiagnostics, processLease, system] = await Promise.all([
    import('./context_brief/native_read_worker.js'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
    import('@threadnote/platform/system'),
  ]);
  return normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess).pipe(
    Effect.flatMap(home =>
      processLease.withStandaloneProcessLease(
        processDiagnostics.withSignalTransparentThreadnoteWorkerRegistration(
          home,
          'graph-query-worker',
          'context-read',
          worker.contextBriefNativeReadWorkerProgram,
        ),
      ),
    ),
    Effect.provide(Layer.mergeAll(BunServices.layer, cryptoLayer, system.SystemInfo.layer)),
  );
}

async function codeGraphAnalysisWorkerProgram() {
  const [worker, runtime, processDiagnostics, processLease] = await Promise.all([
    import('@threadnote/graph/isolated/analysis'),
    import('./effect/runtime.js'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
  ]);
  const processHome = normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess);
  return processHome.pipe(
    Effect.flatMap(home =>
      processLease.withStandaloneProcessLease(
        processDiagnostics.withSignalTransparentThreadnoteWorkerRegistration(
          home,
          'graph-query-worker',
          'analysis',
          worker.codeGraphAnalysisWorkerProgram(home),
        ),
      ),
    ),
    Effect.provide(runtime.ApplicationLayer),
  );
}

async function gitWorktreeRegistrationWorkerProgram() {
  const [worker, system] = await Promise.all([
    import('@threadnote/graph/git/worktree/registration_worker'),
    import('@threadnote/platform/system'),
  ]);
  return worker.gitWorktreeRegistrationWorkerProgram.pipe(
    Effect.provide(Layer.merge(system.SystemInfo.layer, Layer.merge(BunServices.layer, cryptoLayer))),
  );
}

async function localModelWorkerProgram(arguments_: readonly string[]) {
  const [isolatedModel, model, systemModule, processDiagnostics, processLease, admission] = await Promise.all([
    import('./effect/ai/isolated-local-model-runtime.js'),
    import('@threadnote/inference/engine/local-model-runtime'),
    import('@threadnote/platform/system'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
    import('@threadnote/inference/background/admission'),
  ]);
  const processHome = normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess);
  return processHome.pipe(
    Effect.flatMap(home =>
      processLease.withStandaloneProcessLease(
        processDiagnostics.withThreadnoteProcessRegistration(
          home,
          'local-model-worker',
          Effect.scoped(
            isolatedModel.localModelWorkerServer.pipe(
              Effect.provide(Layer.merge(model.localModelRuntimeLayer(), admission.BackgroundInferenceAdmission.layer)),
            ),
          ),
          'model-stdio',
        ),
      ),
    ),
    Effect.provide(Layer.merge(systemModule.SystemInfo.layer, Layer.merge(BunServices.layer, cryptoLayer))),
  );
}

async function codeGraphParserWorkerProgram(arguments_: readonly string[]) {
  const [parser, treeSitter, systemModule, processDiagnostics, processLease] = await Promise.all([
    import('@threadnote/graph/parser_worker'),
    import('@threadnote/graph/tree_sitter/runtime'),
    import('@threadnote/platform/system'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
  ]);
  const processHome = normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess);
  return processHome.pipe(
    Effect.flatMap(home =>
      processLease.withStandaloneProcessLease(
        processDiagnostics.withThreadnoteProcessRegistration(
          home,
          'graph-parser-worker',
          Effect.scoped(parser.codeGraphParserWorkerServer),
          'parser-stdio',
        ),
      ),
    ),
    Effect.provide(
      treeSitter.TreeSitterRuntime.layer.pipe(
        Layer.provideMerge(Layer.merge(systemModule.SystemInfo.layer, Layer.merge(BunServices.layer, cryptoLayer))),
      ),
    ),
  );
}

async function semanticCoordinatorWorkerProgram(arguments_: readonly string[]) {
  const [coordinator, system, command] = await Promise.all([
    import('./semantic/coordinator.js'),
    import('@threadnote/platform/system'),
    import('@threadnote/platform/command'),
  ]);
  const ports = command.CommandExecutor.layer.pipe(
    Layer.provideMerge(system.SystemInfo.layer),
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(cryptoLayer),
  );
  return coordinator.runSemanticCoordinatorWorker(arguments_).pipe(
    Effect.provide(ports),
    Effect.tapCause(cause =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Console.error('Semantic coordinator unavailable; inspect semantic prerequisites.'),
    ),
  );
}

async function integrationSyncWorkerProgram(arguments_: readonly string[]) {
  const [runtime, coordinator, runtimeConfig, processDiagnostics, processLease] = await Promise.all([
    import('./effect/runtime.js'),
    import('./integrations/coordinator.js'),
    import('./runtime.js'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
  ]);
  return normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess).pipe(
    Effect.flatMap(home =>
      processLease.withStandaloneProcessLease(
        processDiagnostics.withThreadnoteProcessRegistration(
          home,
          'integration-sync-worker',
          runtimeConfig.getRuntimeConfig({home}).pipe(Effect.flatMap(coordinator.runIntegrationSyncWorker)),
          'integration-sync',
        ),
      ),
    ),
    Effect.provide(runtime.ApplicationLayer),
    Effect.tapCause(cause =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Console.error(
            coordinator.coordinatorWorkerFailureMessage(Option.getOrUndefined(Cause.findErrorOption(cause))),
          ),
    ),
  );
}

async function applicationProgram(arguments_: readonly string[], isMcpServer: boolean, isMcpBroker: boolean) {
  if (arguments_[0] === 'memory-preview') {
    const {validMemoryPreviewArguments} = await import('./preview/dispatch.js');
    if (!validMemoryPreviewArguments(arguments_))
      return Effect.sync(() => {
        process.stderr.write(
          'Invalid memory preview invocation. Retry the memory link, or run threadnote memory-preview <launch-uri> with exactly one launch URI.\n',
        );
        process.exitCode = 1;
      });
  }
  if ((isMcpServer || isMcpBroker) && mcpServerInvocation.help) {
    return Effect.sync(() => {
      process.stdout.write(mcpServerHelp);
    });
  }
  if (isMcpBroker) {
    const [runtime, {mcpBrokerEffect}, processDiagnostics, processLease] = await Promise.all([
      import('./effect/runtime-bootstrap.js'),
      import('./effect/mcp_broker_process.js'),
      import('./process/diagnostics.js'),
      import('./process/standalone_lease.js'),
    ]);
    const processHome = normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess);
    return processHome.pipe(
      Effect.flatMap(home =>
        processLease
          .withStandaloneProcessLease(
            processDiagnostics.withThreadnoteProcessRegistration(
              home,
              'mcp-broker',
              Effect.scoped(mcpBrokerEffect),
              'mcp-broker',
            ),
            {retirementPolicy: 'preserve-session'},
          )
          .pipe(Effect.provide(runtime.standaloneBrokerLayerForHome(home))),
      ),
      Effect.provide(runtime.StandaloneBrokerLayer),
    );
  }
  const [runtime, processDiagnostics, processLease, runtimeBootstrap] = await Promise.all([
    import('./effect/runtime.js'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
    import('./effect/runtime-bootstrap.js'),
  ]);
  if (isMcpServer) {
    const {mcpServerEffect} = await import('./mcp/server/index.js');
    const processHome = normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess);
    return processHome.pipe(
      Effect.flatMap(home =>
        Effect.flatMap(SystemInfo, system => {
          // The telemetry layer also marks direct MCP processes for graph diagnostics.
          const brokerChild = system.environment().THREADNOTE_MCP_BROKER_CHILD === '1';
          return processLease
            .withStandaloneProcessLease(
              processDiagnostics.withThreadnoteProcessRegistration(
                home,
                'mcp',
                Effect.scoped(mcpServerEffect(brokerChild)),
                'mcp-server',
              ),
            )
            .pipe(Effect.provide(runtime.applicationLayerForHome(home, 'mcp')));
        }),
      ),
      Effect.provide(runtime.StandaloneBrokerLayer),
    );
  }

  const [{inspectCliInvocation}, {cliEffect}] = await Promise.all([
    import('./effect/cli.js'),
    import('./threadnote.js'),
  ]);
  const invocation = inspectCliInvocation(arguments_);
  if (
    invocation.operation === 'dev-skills' ||
    invocation.operation === 'memory-archive' ||
    invocation.observationalUpdate === true ||
    invocation.observationalCodexRefresh === true
  ) {
    // The lifecycle service owns mutation locks after validation. Read-only and
    // rejected requests must not create process registrations or release leases.
    // Bundle loading captures verified bytes before staging, so installation
    // never depends on reopening a release that a concurrent update may prune.
    return Effect.scoped(withCliOutputConsole(cliEffect(arguments_))).pipe(Effect.provide(runtime.ApplicationLayer));
  }
  if (invocation.offline === true) {
    const {withPilotDiagnostics} = await import('./value_report/pilot/commands.js');
    return Effect.scoped(withCliOutputConsole(withPilotDiagnostics(cliEffect(arguments_)))).pipe(
      Effect.provide(runtime.ApplicationLayer),
    );
  }
  const {isModelSetupCommand} = await import('./models/setup.js');
  if (isModelSetupCommand(arguments_) || invocation.operation === 'uninstall') {
    return processLease
      .withStandaloneProcessLease(withCliOutputConsole(cliEffect(arguments_)))
      .pipe(Effect.provide(runtime.ApplicationLayer));
  }
  const cliOperation = invocation.operation;
  if (cliOperation === 'memory-preview' && arguments_[0] !== 'memory-preview')
    return Effect.sync(() => {
      process.stderr.write(
        'Invalid memory preview invocation. Retry the memory link, or run threadnote memory-preview <launch-uri> with exactly one launch URI.\n',
      );
      process.exitCode = 1;
    });
  const isWatchCollector = arguments_[0] === 'workflow-automation' && arguments_[1] === 'watch-collector';
  const previewMemory = cliOperation === 'memory-preview' ? await import('./manager/server.js') : undefined;
  const previewResolver = cliOperation === 'memory-preview' ? await import('./manager/memory/read.js') : undefined;
  const processRole = cliOperation === 'manage' ? 'manager' : 'cli';
  const processOperation = isWatchCollector
    ? 'workflow-watch-collector'
    : cliOperation === 'manage'
      ? 'manager-ui'
      : cliOperation;
  const isStaticVersionRequest = arguments_.length === 1 && (arguments_[0] === '--version' || arguments_[0] === '-v');
  const isLogsRequest = cliOperation === 'logs';
  const processHome = normalizedProcessHome(arguments_, processDiagnostics.threadnoteHomeForProcess);
  return processHome.pipe(
    Effect.flatMap(home => {
      const cliCommand = previewMemory
        ? Effect.gen(function* () {
            const context = yield* Effect.context<Layer.Success<typeof runtime.ApplicationLayer>>();
            return yield* withCliOutputConsole(cliEffect(arguments_)).pipe(
              Effect.provideService(MemoryPreviewRead, {
                prepare: async (config, uri, signal, grant) => {
                  if (!previewResolver) throw new Error('Private memory resolver is unavailable.');
                  const resolved = await Effect.runPromiseWith(context)(
                    previewResolver.resolvePreviewMemoryIdentity(config, uri, {grant}),
                    {signal},
                  );
                  return () =>
                    Effect.runPromiseWith(context)(
                      previewMemory.readManagedMemory(config, uri, {preview: true, resolved}),
                      {signal},
                    ).then(document => {
                      const source = document.record?.metadata;
                      const metadata = source
                        ? {
                            kind: source.kind,
                            project: source.project,
                            sourceAgentClient: source.sourceAgentClient,
                            status: source.status,
                            timestamp: source.timestamp,
                            topic: source.topic,
                          }
                        : undefined;
                      return {
                        content: document.content,
                        node: {...document.node, metadata},
                        memoryId: source?.memoryId,
                      };
                    });
                },
              }),
            );
          })
        : withCliOutputConsole(cliEffect(arguments_));
      // Filesystem-only support diagnostics must remain usable when inference coordination is unavailable.
      const command = isLogsRequest
        ? cliCommand
        : processDiagnostics.withThreadnoteProcessRegistration(home, processRole, cliCommand, processOperation);
      const applicationLayer = isLogsRequest
        ? runtimeBootstrap.telemetryLayerForHome(home, 'invocation').pipe(Layer.provideMerge(runtime.ApplicationLayer))
        : previewMemory
          ? runtime.ApplicationLayer
          : runtime.applicationLayerForHome(home, 'cli');
      return (
        isStaticVersionRequest
          ? Effect.scoped(command)
          : processLease.withStandaloneProcessLease(command, {
              // A PR watch collector serves an idle session and stops only on terminal completion or an explicit
              // stop, so retiring superseded processes after an install must not kill it.
              retirementPolicy: isWatchCollector ? 'preserve-session' : 'terminate',
            })
      ).pipe(Effect.provide(applicationLayer));
    }),
    Effect.provide(runtime.StandaloneBrokerLayer),
  );
}

function normalizedProcessHome(
  arguments_: readonly string[],
  resolveHome: typeof import('./process/diagnostics.js').threadnoteHomeForProcess,
) {
  return resolveHome(arguments_, process.env).pipe(
    Effect.tap(home =>
      Effect.sync(() => {
        // Normalize CLI-only --home into the environment inherited by the
        // crash-isolated model worker and by the direct MCP entrypoint. Runtime
        // diagnostics and model storage must remain in the same Threadnote home.
        setInheritedProcessEnvironment('THREADNOTE_HOME', home);
      }),
    ),
  );
}

function setInheritedProcessEnvironment(name: string, value: string): void {
  process.env[name] = value;
}

async function graphEmbeddingWorkerProgram(arguments_: readonly string[]) {
  const [runtime, worker, diagnostics, lease, version] = await Promise.all([
    import('./effect/runtime.js'),
    import('./code_graph/embedding_worker.js'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
    import('@threadnote/workspace/runtime-version'),
  ]);
  return normalizedProcessHome(arguments_, diagnostics.threadnoteHomeForProcess).pipe(
    Effect.flatMap(home =>
      Effect.gen(function* () {
        const protocolIndex = arguments_.indexOf('--protocol');
        const versionIndex = arguments_.indexOf('--version');
        const nonceIndex = arguments_.indexOf('--launch-nonce');
        const nonce = nonceIndex < 0 ? undefined : arguments_[nonceIndex + 1];
        if (
          nonce === undefined ||
          !/^[a-f0-9-]{36}$/u.test(nonce) ||
          arguments_[protocolIndex + 1] !== String(CODE_GRAPH_EMBEDDING_WORKER_PROTOCOL_VERSION) ||
          arguments_[versionIndex + 1] !== (yield* version.getThreadnoteVersion())
        )
          return;
        yield* lease.withStandaloneProcessLease(
          diagnostics.withThreadnoteProcessRegistration(
            home,
            'graph-embedding-worker',
            worker.codeGraphEmbeddingWorkerProgram(home, nonce),
            'graph-embedding',
          ),
        );
      }),
    ),
    Effect.provide(runtime.GraphEmbeddingWorkerLayer),
  );
}

async function recallEmbeddingWorkerProgram(arguments_: readonly string[]) {
  const [runtime, worker, diagnostics, lease, version] = await Promise.all([
    import('./effect/runtime.js'),
    import('./recall/embedding_worker_process.js'),
    import('./process/diagnostics.js'),
    import('./process/standalone_lease.js'),
    import('@threadnote/workspace/runtime-version'),
  ]);
  return normalizedProcessHome(arguments_, diagnostics.threadnoteHomeForProcess).pipe(
    Effect.flatMap(home =>
      Effect.gen(function* () {
        const protocolIndex = arguments_.indexOf('--protocol');
        const versionIndex = arguments_.indexOf('--version');
        const nonceIndex = arguments_.indexOf('--launch-nonce');
        const nonce = nonceIndex < 0 ? undefined : arguments_[nonceIndex + 1];
        if (
          nonce === undefined ||
          !/^[a-f0-9-]{36}$/u.test(nonce) ||
          arguments_[protocolIndex + 1] !== String(RECALL_EMBEDDING_WORKER_PROTOCOL_VERSION) ||
          arguments_[versionIndex + 1] !== (yield* version.getThreadnoteVersion())
        )
          return;
        yield* lease.withStandaloneProcessLease(
          diagnostics.withThreadnoteProcessRegistration(
            home,
            'cli',
            worker.recallEmbeddingWorkerHomeProgram(home, nonce),
            'recall-embedding',
          ),
        );
      }),
    ),
    Effect.provide(runtime.RecallEmbeddingWorkerLayer),
  );
}

async function handoffSaveWorkerProgram() {
  if (!compiledHandoffSaveIdentity()) return Effect.void;
  const [runtime, worker, admission] = await Promise.all([
    import('./effect/runtime.js'),
    import('./memory/handoff_save_operation.js'),
    import('@threadnote/inference/background/admission'),
  ]);
  const [systemModule, lease] = await Promise.all([
    import('@threadnote/platform/system'),
    import('./process/standalone_lease.js'),
  ]);
  // A static layer has no boot-time graph/model maintenance. The owned writer is foreground work.
  return Effect.gen(function* () {
    const home = (yield* systemModule.SystemInfo).environment().THREADNOTE_HANDOFF_SAVE_HOME;
    if (!home) return;
    yield* lease.withStandaloneProcessLease(
      admission.withForegroundBestEffort(
        yield* admission.BackgroundInferenceAdmission,
        home,
        worker.runHandoffSaveWorker(),
        {existingHomeOnly: true, nativeFree: true},
      ),
    );
  }).pipe(Effect.provide(runtime.HandoffSaveWorkerLayer));
}
