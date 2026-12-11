import {
  completeRecallEmbeddingDemand,
  readRecallEmbeddingDemand,
  recallEmbeddingModelIdentity,
  requestRecallEmbeddings,
  recallEmbeddingObservedState,
} from '@threadnote/recall/background/demand';
import {
  RECALL_LEXICAL_DEMAND_DIRECTORY,
  readRecallLexicalScope,
  requestRecallLexicalRefresh,
} from '@threadnote/recall/background/lexical-demand';
import {recallEmbeddingWorkerControlState} from './recall/embedding_worker_process.js';
import {Array as EffectArray} from 'effect';
import {queueAutomaticModelSetup} from './models/setup_lifecycle.js';
import {stopModelSetup} from './models/setup.js';
import {hasManagedCursorHooks} from './cursor/hooks.js';
import {Cause, Clock, Console, Effect, FileSystem, Option, Path, Result, Schema} from 'effect';
import {
  repairRegisteredAgentAdapters,
  removeRegisteredAgentAdaptersInTransaction,
} from './agent_integration/adapter_actions.js';
import {agentAdapterDoctorChecks} from './agent_integration/adapter_actions.js';
import {
  migrateLegacyAgentIntegrations,
  readAgentIntegrationRegistry,
  registeredAgentClients,
  repairableAgentClients,
  removeAgentIntegrationsInTransaction,
  repairAgentIntegrations,
} from './agent_integration/index.js';
import {type AgentIntegrationRegistry, withAgentIntegrationLock} from './agent_integration/registry.js';
import {startProgress, withProgressLine} from './cli_ui.js';
import {commandShimCheck, installCommandShim, removeCommandShim} from './command-shim.js';
import {sha256FileHex} from '@threadnote/platform/digest';
import {hasManagedClaudeHooks, runHooksInstall} from './hooks.js';
import {removeOwnedDevSkills, withDevSkillsRemovalLease} from './dev_skills/index.js';
import type {DevSkillsMutationLease} from './dev_skills/index.js';
import {hasManagedOmpHooks} from './omp_hooks.js';
import {localAiDoctorCheck} from './effect/local-ai.js';
import {SystemInfo} from '@threadnote/platform/system';
import {ensurePrivateHome, privateHomeDirectories, reportPrivateHome} from './home_privacy.js';
import {loadNativeVectorReader} from '@threadnote/recall/vector/native-reader-payload';
import {fromPromise} from '@threadnote/platform/errors';
import {
  activeInstalledRelease,
  activeInstalledVersion,
  activateStandaloneRelease,
  pruneStandaloneReleases,
  withStandaloneInstallationLock,
} from './installations.js';
import {
  inferConfiguredMcpClients,
  isPersonalThreadnoteHome,
  mcpConfigurationChecks,
  removeMcpConfigs,
  removeMcpSnippets,
  resolveMcpClients,
  runMcpInstall,
} from './mcp/index.js';
import {reconcileActivatedCodexMcp} from './mcp/codex_broker_activation.js';
import {legacyProcessDoctorCheck} from './process/diagnostics.js';
import {maybeRunPostUpdateAfterRepair} from './release/index.js';
import {imageProjectionDoctorCheck} from './image_projection/config.js';
import {
  TELEMETRY_CONSENT_VERSION,
  readTelemetryConfiguration,
  readTelemetryConsentRenewal,
  telemetryEnvironmentOptOut,
} from './telemetry/config.js';
import {
  currentRecallCorpusGeneration,
  loadRecallIndexData,
  RecallIndexSourceChanged,
  recallIndexStatus,
  type RecallIndexProgress,
  type RecallIndexStatus,
} from '@threadnote/recall/index';
import {readSeedManifest, uriSegment} from '@threadnote/workspace/manifest';
import {lexicalRefreshDisposition} from '@threadnote/recall/mcp/refresh';
import {deferredCodeAnchorDoctorCheck} from './memory/deferred/code_anchor.js';
import {migrateThreadnoteStorageLayout} from './migration/layout.js';
import {applyLegacyInstallationCleanup, planLegacyInstallationCleanup} from './migration/legacy-installations.js';
import {stopVerifiedLegacyLocalAi} from './migration/legacy-runtime.js';
import {migrateLegacyLocalModels} from './migration/models.js';
import {provisionCoreEmbedding} from './models/core-embedding.js';
import {LocalModelCatalog, type LocalModelManifest} from '@threadnote/inference/models/catalog';
import {readModelSelection, selectedEmbeddingModelId} from '@threadnote/inference/models/selection';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {
  loadRecallVectorAuthorizationKey,
  readLastRecallVectorRefresh,
  rebuildVectorIndex,
  VectorCorpusGenerationChanged,
  vectorIndexStatus,
  type VectorIndexProgress,
  type VectorIndexStatus,
} from '@threadnote/recall/vector-index';
import {
  readVectorIndexReport,
  type VectorIndexGenerationReadiness,
  type VectorIndexReadReport,
  vectorIndexGenerationReadiness,
} from '@threadnote/recall/vector/semantic-read';
import type {RecallVectorRefreshRecord} from '@threadnote/recall/diagnostics';
import {
  codeGraphDoctorCheck,
  type CodeGraphMaintenanceProgress,
  type CodeGraphRepairCompletion,
  repairCodeGraphIndexes,
} from '@threadnote/graph/maintenance';
import {formatCodeGraphDoctorProgressLine, formatCodeGraphRepairProgressLine} from '@threadnote/graph/cli/progress';
import {
  isThreadnoteStorageLayoutReceipt,
  threadnoteStorageLayout,
  THREADNOTE_STORAGE_LAYOUT_VERSION,
} from '@threadnote/store/layout';
import type {
  AgentClient,
  DoctorCheck,
  DoctorOptions,
  ForgetOptions,
  InstallOptions,
  RepairOptions,
  StartOptions,
  UninstallOptions,
} from './types.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {assertSafeThreadnoteHomeForErase, formatStatus} from './utils.js';
import {errorMessage} from '@threadnote/platform/errors';
import {isSqlError} from 'effect/sql/SqlError';
import {anonymousTelemetryDiagnosticFromError} from './telemetry/diagnostic.js';
import {EmbeddingFailed} from '@threadnote/inference/engine/errors';
import {
  LocalModelWorkerTransportError,
  projectLocalModelWorkerExitObservation,
} from './effect/ai/isolated-local-model-runtime.js';
import {memoryFrontmatterField, memoryUriProjectSegment} from '@threadnote/recall/results';
import {toolRoot} from '@threadnote/workspace/installation';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

class LifecycleOperationError extends Schema.TaggedError<LifecycleOperationError, {readonly brand: unique symbol}>()(
  'LifecycleOperationError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    message: Schema.String,
  },
) {}

const LAYOUT_RECEIPT = 'layout.json';
export const RECALL_INDEX_MAINTENANCE_GENERATION_RETRY_LIMIT = 4;
/** Foreground recall preparation finished, or rebuilt indexes wait for queued background catch-up. */
export type RecallPreparationOutcome = 'ready' | 'catching-up';

const formatDuration = (milliseconds: number) => {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
};

/** Vector rebuild progress with an ETA from the embedding rate since the first progress report. */
export function vectorProgressMessage(
  progress: VectorIndexProgress,
  first: {readonly at: number; readonly completed: number} | undefined,
  now: number,
): string {
  if (progress.phase === 'activating') return `Activating vector recall index with ${progress.chunkCount} chunk(s).`;
  const percentage = progress.total === 0 ? 100 : Math.floor((progress.completed / progress.total) * 100);
  const done = first === undefined ? 0 : progress.completed - first.completed;
  const eta =
    first !== undefined && done > 0 && now > first.at
      ? `; about ${formatDuration(((now - first.at) / done) * (progress.total - progress.completed))} left`
      : '';
  return `Embedding recall chunks: ${progress.completed}/${progress.total} (${percentage}%; ${progress.reused} reused${eta}).`;
}

// Only typed metadata crosses this error boundary; driver messages and SQL do not.
const RECALL_REPAIR_SQL_REASONS = new Set([
  'ConnectionError',
  'AuthenticationError',
  'AuthorizationError',
  'SqlSyntaxError',
  'UniqueViolation',
  'ConstraintError',
  'DeadlockError',
  'SerializationError',
  'LockTimeoutError',
  'StatementTimeoutError',
  'UnknownError',
]);
const RECALL_REPAIR_SQLITE_CODES = new Set([
  'SQLITE_ERROR',
  'SQLITE_INTERNAL',
  'SQLITE_PERM',
  'SQLITE_ABORT',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_NOMEM',
  'SQLITE_READONLY',
  'SQLITE_INTERRUPT',
  'SQLITE_IOERR',
  'SQLITE_CORRUPT',
  'SQLITE_NOTFOUND',
  'SQLITE_FULL',
  'SQLITE_CANTOPEN',
  'SQLITE_PROTOCOL',
  'SQLITE_EMPTY',
  'SQLITE_SCHEMA',
  'SQLITE_TOOBIG',
  'SQLITE_CONSTRAINT',
  'SQLITE_MISMATCH',
  'SQLITE_MISUSE',
  'SQLITE_NOLFS',
  'SQLITE_AUTH',
  'SQLITE_FORMAT',
  'SQLITE_RANGE',
  'SQLITE_NOTADB',
  'SQLITE_BUSY_RECOVERY',
  'SQLITE_BUSY_SNAPSHOT',
  'SQLITE_BUSY_TIMEOUT',
  'SQLITE_LOCKED_SHAREDCACHE',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_FOREIGNKEY',
]);

export function recallIndexRepairFailureDiagnostic(error: unknown) {
  try {
    if (isSqlError(error)) {
      const sqlReason = RECALL_REPAIR_SQL_REASONS.has(error.reason._tag) ? error.reason._tag : 'UnknownError';
      const driver = error.reason.cause;
      const code: unknown =
        typeof driver === 'object' && driver !== null
          ? Object.getOwnPropertyDescriptor(driver, 'code')?.value
          : undefined;
      return {
        errorType: 'SqlError',
        sqlReason,
        ...(typeof code === 'string' && RECALL_REPAIR_SQLITE_CODES.has(code) ? {sqliteCode: code} : {}),
      };
    }
    const diagnostic = anonymousTelemetryDiagnosticFromError(error);
    const exitObservation =
      Schema.is(EmbeddingFailed)(error) && Schema.is(LocalModelWorkerTransportError)(error.cause)
        ? projectLocalModelWorkerExitObservation(error.cause.exitObservation)
        : undefined;
    return diagnostic?.domain === 'model-worker'
      ? {
          errorType: diagnostic.errorType,
          domain: diagnostic.domain,
          operation: diagnostic.operation,
          reason: diagnostic.reason,
          ...(exitObservation === undefined ? {} : {exitObservation}),
        }
      : {errorType: diagnostic?.errorType ?? 'UnknownError'};
  } catch {
    return {errorType: 'UnknownError'};
  }
}

/** The isolated local AI worker timed out during embedding after its own retry. */
export const isLocalAiEmbeddingTimeout = (error: unknown): error is EmbeddingFailed =>
  Schema.is(EmbeddingFailed)(error) &&
  Schema.is(LocalModelWorkerTransportError)(error.cause) &&
  error.cause.reason === 'timeout';

const isConcurrentRecallCorpusChange = (error: unknown) =>
  Schema.is(VectorCorpusGenerationChanged)(error) || Schema.is(RecallIndexSourceChanged)(error);

export function recallIndexMaintenanceShouldRetry(error: unknown, completedRetries: number): boolean {
  return (
    Number.isSafeInteger(completedRetries) &&
    completedRetries >= 0 &&
    completedRetries < RECALL_INDEX_MAINTENANCE_GENERATION_RETRY_LIMIT &&
    isConcurrentRecallCorpusChange(error)
  );
}

/**
 * Other sessions kept writing memories through every bounded catch-up pass. The rebuilt indexes
 * are sound and only behind by those writes, so queue background maintenance for them instead
 * of failing. A structurally unsafe lexical index still fails.
 */
const queueRecallCatchUpAfterConcurrentWrites = Effect.fn('lifecycle.queueRecallCatchUpAfterConcurrentWrites')(
  function* (config: RuntimeConfig) {
    if (lexicalRefreshDisposition(yield* recallIndexStatus(config, false)) === 'unsafe') return false;
    yield* requestRecallLexicalRefresh({...config, includeInactive: false});
    yield* requestRecallEmbeddings(config, true);
    yield* Console.log(
      'Recall indexes were rebuilt. Other sessions are still writing memories; background maintenance indexes their changes.',
    );
    return true;
  },
  Effect.catchCauseIf(
    cause => !Cause.hasInterrupts(cause),
    () => Effect.succeed(false),
  ),
);

export const verifyRecallIndexMaintenanceReadiness = Effect.fn('lifecycle.verifyRecallIndexMaintenanceReadiness')(
  function* <VectorError, VectorRequirements, LexicalError, LexicalRequirements>(input: {
    readonly manifestId: string;
    readonly readLexicalStatus: () => Effect.Effect<RecallIndexStatus, LexicalError, LexicalRequirements>;
    readonly readVectorReadiness: () => Effect.Effect<VectorIndexGenerationReadiness, VectorError, VectorRequirements>;
    readonly requestedGeneration: string;
  }) {
    const vectorReadiness = yield* input.readVectorReadiness();
    if (vectorReadiness !== 'current') {
      return yield* LifecycleOperationError.make({
        message: `The vector recall index is ${vectorReadiness} after maintenance.`,
      });
    }
    const lexicalStatus = yield* input.readLexicalStatus();
    if (lexicalStatus.ready && lexicalStatus.generation === input.requestedGeneration) return;
    if (
      lexicalStatus.reason === 'canonical documents changed; run `threadnote repair`' ||
      (lexicalStatus.ready && lexicalStatus.generation !== input.requestedGeneration)
    ) {
      return yield* VectorCorpusGenerationChanged.make({
        message: 'The lexical recall corpus changed while vector work was in progress.',
        modelId: input.manifestId,
        requestedGeneration: input.requestedGeneration,
      });
    }
    return yield* LifecycleOperationError.make({
      message: `The lexical recall index is not ready after maintenance: ${lexicalStatus.reason ?? 'unknown state'}.`,
    });
  },
);

/**
 * Repair reuses a lexical index that is ready or behind only canonical document changes: the incremental
 * refresh re-indexes just the changed documents. A missing, policy-changed, or unsafe index is rebuilt in full.
 */
export function repairForcesLexicalRebuild(status: RecallIndexStatus): boolean {
  return !(
    lexicalRefreshDisposition(status) === 'current' ||
    status.reason === 'canonical documents changed; run `threadnote repair`'
  );
}

/** Foreground preparation shared by explicit repair and index rebuild. */
export const prepareRecallIndexes = Effect.fn('lifecycle.prepareRecallIndexes')(function* <E, R>(
  config: RuntimeConfig,
  manifest: LocalModelManifest,
  authorizationKey: string,
  verifyInputs: Effect.Effect<void, E, R>,
  options: {readonly repair?: boolean} = {},
) {
  // A build of the selected model for this configuration settles demand that existed before it,
  // including a blocked one. Completion is fenced by revision, so a write during the build stays queued.
  const settled = Option.getOrUndefined(yield* readRecallEmbeddingDemand(config).pipe(Effect.option))?.desired;
  const covers = settled !== undefined && settled.manifestPath === config.manifestPath;
  // `index rebuild` always forces one full lexical pass. Repair reuses a reusable index and catches it up
  // incrementally; an unreadable status counts as not reusable. Later passes always catch up incrementally.
  const initialLexical = options.repair ? yield* recallIndexStatus(config, false).pipe(Effect.option) : Option.none();
  let lexicalPublished = Option.exists(initialLexical, status => !repairForcesLexicalRebuild(status));
  for (let completedRetries = 0; ; completedRetries += 1) {
    const attempt = yield* Effect.gen(function* () {
      yield* Console.log(
        !lexicalPublished
          ? 'Preparing lexical recall from canonical documents.'
          : 'Catching up lexical recall with changed canonical documents.',
      );
      const index = yield* Effect.acquireUseRelease(
        startProgress('Rebuilding lexical recall index from canonical documents.'),
        progress =>
          loadRecallIndexData(config, {
            forceRefresh: !lexicalPublished,
            includeInactive: false,
            // Repair always scans every source, so a reused index still picks up files edited outside Threadnote.
            scanSources: options.repair === true,
            onProgress: state => progress.update(recallProgressMessage(state)).pipe(Effect.ignore),
          }),
        progress => progress.stop,
      );
      lexicalPublished = true;
      yield* verifyInputs;
      yield* Console.log(`Lexical recall prepared: ${index.corpusStatistics.documentCount} canonical document(s).`);
      yield* Console.log(`Embedding ${index.candidates.length} canonical document(s) with ${manifest.id}.`);
      const result = yield* Effect.acquireUseRelease(
        startProgress('Embedding recall chunks.'),
        progress => {
          let first: {readonly at: number; readonly completed: number} | undefined;
          return rebuildVectorIndex(config, manifest, index.candidates, {
            corpusGeneration: index.generation,
            currentCorpusGeneration: () => verifyInputs.pipe(Effect.andThen(currentRecallCorpusGeneration(config))),
            onProgress: state =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                if (state.phase === 'embedding') first ??= {at: now, completed: state.completed};
                yield* progress.update(vectorProgressMessage(state, first, now));
              }).pipe(Effect.ignore),
          });
        },
        progress => progress.stop,
      );
      yield* verifyRecallIndexMaintenanceReadiness({
        manifestId: manifest.id,
        readLexicalStatus: () => recallIndexStatus(config, false),
        readVectorReadiness: () =>
          vectorIndexGenerationReadiness(config.agentContextHome, manifest, index.generation, authorizationKey),
        requestedGeneration: index.generation,
      });
      yield* verifyInputs;
      yield* Console.log(
        `Activated vector generation ${result.generation}: ${result.chunkCount} chunk(s), ${result.dimensions} dimensions.`,
      );
      yield* Console.log(`Lexical and vector recall indexes are ready for ${manifest.id}.`);
    }).pipe(Effect.result);
    if (Result.isSuccess(attempt)) {
      if (
        covers &&
        selectedEmbeddingModelId(yield* readModelSelection(config.agentContextHome), 'recall') === manifest.id
      )
        yield* completeRecallEmbeddingDemand(config, settled.token, settled.revision).pipe(
          Effect.catchCauseIf(
            cause => !Cause.hasInterrupts(cause),
            () => Console.error('Background recall demand could not be cleared; run `threadnote repair`.'),
          ),
        );
      return 'ready';
    }
    if (recallIndexMaintenanceShouldRetry(attempt.failure, completedRetries)) continue;
    if (
      lexicalPublished &&
      isConcurrentRecallCorpusChange(attempt.failure) &&
      (yield* queueRecallCatchUpAfterConcurrentWrites(config))
    )
      return 'catching-up';
    // Under load the isolated worker can time out after its retry. Embedded values stay stored by vector
    // key, so background maintenance reuses them when it continues the embedding.
    if (options.repair && lexicalPublished && isLocalAiEmbeddingTimeout(attempt.failure)) {
      yield* requestRecallEmbeddings(config, true);
      yield* Console.log(
        `Recall embedding stopped: ${attempt.failure.message} Background maintenance continues the embedding.`,
      );
      return 'catching-up';
    }
    return yield* Effect.fail(attempt.failure);
  }
});

interface RunInstallOptions extends InstallOptions {
  readonly skipRecallIndexes?: boolean;
  readonly skipReleaseLifecycle?: boolean;
}

interface RunRepairOptions extends RepairOptions {
  readonly skipAgentIntegrations?: boolean;
  /** Caller already owns the standalone installation lock. */
  readonly skipReleaseLifecycle?: boolean;
}

interface RunDoctorOptions extends DoctorOptions {
  readonly codeGraphCheck?: DoctorCheck;
}

interface CollectDoctorOptions extends RunDoctorOptions {
  readonly onCodeGraphProgress?: (progress: CodeGraphMaintenanceProgress) => Effect.Effect<void, unknown>;
  readonly withCodeGraphProgressLine?: boolean;
}

export const runDoctor = Effect.fn('lifecycle.doctor')(function* (config: RuntimeConfig, options: RunDoctorOptions) {
  const system = yield* SystemInfo;
  yield* Console.log('Running Threadnote doctor checks.');
  const checks = yield* collectDoctorChecks(
    config,
    {
      ...options,
      withCodeGraphProgressLine: true,
    },
    system.platform,
  );
  for (const check of checks) {
    yield* Console.log(`${formatStatus(check.status)} ${check.name}: ${check.detail}`);
  }
  const failureCount = EffectArray.filter(checks, check => check.status === 'fail').length;
  const warningCount = EffectArray.filter(checks, check => check.status === 'warn').length;
  yield* Console.log(`\nSummary: ${failureCount} failure(s), ${warningCount} warning(s)`);
  if (options.strict === true && failureCount > 0) {
    yield* Effect.sync(() => system.setExitCode(1));
  }
});

export const collectDoctorChecks = Effect.fn('lifecycle.collectDoctorChecks')(function* (
  config: RuntimeConfig,
  options: CollectDoctorOptions = {},
  currentPlatform?: NodeJS.Platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const platform = currentPlatform ?? system.platform;
  const layout = threadnoteStorageLayout(path, config.agentContextHome, config.account, uriSegment(config.user));
  const lexicalStatus = yield* recallIndexStatus(config, false).pipe(
    Effect.catch(cause =>
      Effect.succeed({
        documentCount: 0,
        ready: false,
        reason: errorMessage(cause),
      } satisfies RecallIndexStatus),
    ),
  );
  const lexicalCatchUp = yield* recallLexicalCatchUpState(config, lexicalStatus);
  const checks: DoctorCheck[] = [
    {detail: options.dryRun ? 'dry run; no writes' : 'read-only checks', name: 'mode', status: 'ok'},
    {
      detail: platform,
      name: 'platform',
      status: ['darwin', 'linux', 'win32'].includes(platform) ? 'ok' : 'warn',
    },
    {
      detail: `v${system.runtimeVersion}; embedded in the Threadnote executable`,
      name: 'bun runtime',
      status: 'ok',
    },
  ];
  checks.push(yield* safeDoctorCheck('threadnote shim', commandShimCheck(config.agentContextHome)));
  checks.push(yield* safeDoctorCheck('standalone process lifecycle', legacyProcessDoctorCheck(config)));
  checks.push(
    yield* safeDoctorCheck(
      'native vector reader',
      fromPromise('doctor.nativeVectorReader', () => loadNativeVectorReader(system)).pipe(
        Effect.map(() => ({
          detail: 'verified required native vector reader',
          name: 'native vector reader',
          status: 'ok' as const,
        })),
      ),
    ),
  );
  checks.push(
    yield* safeDoctorCheck(
      'Threadnote home',
      fs.exists(config.agentContextHome).pipe(
        Effect.map(exists => ({
          detail: config.agentContextHome,
          name: 'Threadnote home',
          status: exists ? ('ok' as const) : ('warn' as const),
        })),
      ),
    ),
  );
  checks.push(
    yield* safeDoctorCheck('storage layout', layoutReceiptCheck(fs, path, config.agentContextHome)),
    yield* safeDoctorCheck('seed manifest', manifestCheck(config.manifestPath)),
    yield* safeDoctorCheck('local generation model', localAiDoctorCheck(config)),
    yield* telemetryDoctorCheck(config),
    yield* imageProjectionDoctorCheck(config),
  );
  const inferredMcpClients = yield* inferConfiguredMcpClients(config).pipe(Effect.orElseSucceed(() => []));
  checks.push(...(yield* safeDoctorChecks('MCP configuration', mcpConfigurationChecks(config, inferredMcpClients))));
  checks.push(
    recallIndexCheck(lexicalStatus, lexicalCatchUp),
    yield* safeDoctorCheck('embedding model', embeddingModelCheck(config)),
    yield* safeDoctorCheck('vector recall index', vectorRecallIndexCheck(config, lexicalStatus, lexicalCatchUp)),
    yield* safeDoctorCheck(
      'native code graph',
      options.withCodeGraphProgressLine === true && options.codeGraphCheck === undefined
        ? withProgressLine(formatCodeGraphDoctorProgressLine({current: 0, phase: 'checking', total: 1}), update =>
            codeGraphDoctorCheck(
              config.agentContextHome,
              progress => update(formatCodeGraphDoctorProgressLine(progress)),
              options.codeGraphCheck,
            ),
          )
        : codeGraphDoctorCheck(config.agentContextHome, options.onCodeGraphProgress, options.codeGraphCheck),
    ),
    yield* safeDoctorCheck('memory project consistency', memoryProjectConsistencyCheck(config)),
    yield* safeDoctorCheck('deferred code anchors', deferredCodeAnchorDoctorCheck(config)),
  );
  checks.push(...(yield* safeDoctorChecks('agent integrations', agentAdapterDoctorChecks(config, inferredMcpClients))));
  if (Effect2.pipe(config.agentContextHome, EffectString.endsWith('.openviking'))) {
    checks.push({
      detail: 'THREADNOTE_HOME still targets a legacy .openviking directory; run `threadnote migrate`',
      name: 'legacy home override',
      status: 'fail',
    });
  }
  checks.push(
    yield* safeDoctorCheck(
      'canonical store',
      fs.exists(layout.canonicalRoot).pipe(
        Effect.map(exists => ({
          detail: layout.canonicalRoot,
          name: 'canonical store',
          status: exists ? ('ok' as const) : ('warn' as const),
        })),
      ),
    ),
  );
  return checks;
});

/** Read-only and fail-soft: doctor never creates consent state or contacts the configured endpoint. */
export const telemetryDoctorCheck = Effect.fn('lifecycle.telemetryDoctorCheck')(function* (
  config: Pick<RuntimeConfig, 'agentContextHome'>,
) {
  const system = yield* SystemInfo;
  const loaded = yield* Effect.result(readTelemetryConfiguration(config));
  if (Result.isFailure(loaded)) {
    const renewal = yield* readTelemetryConsentRenewal(config).pipe(Effect.orElseSucceed(() => undefined));
    if (renewal !== undefined) {
      return {
        detail: `disabled; consent v${renewal.consentVersion} needs explicit renewal for v${TELEMETRY_CONSENT_VERSION}; run \`threadnote telemetry enable\`, then \`threadnote telemetry enable --apply\` after review`,
        name: 'anonymous telemetry',
        status: 'warn' as const,
      };
    }
    return {
      detail: 'invalid or unreadable configuration; telemetry fails closed',
      name: 'anonymous telemetry',
      status: 'warn' as const,
    };
  }
  if (loaded.success?.enabled !== true) {
    return {
      detail: 'disabled; no telemetry is sent',
      name: 'anonymous telemetry',
      status: 'ok' as const,
    };
  }
  const optOut = telemetryEnvironmentOptOut(system.environment());
  return {
    detail:
      optOut === undefined
        ? `enabled by explicit consent${loaded.success.autoAccept === true ? ' with automatic future scope acceptance' : ''}; endpoint ${loaded.success.endpoint}`
        : `persisted consent enabled but suppressed by ${optOut}`,
    name: 'anonymous telemetry',
    status: 'ok' as const,
  };
});

function safeDoctorCheck<R>(
  name: string,
  check: Effect.Effect<DoctorCheck, unknown, R>,
): Effect.Effect<DoctorCheck, never, R> {
  return check.pipe(
    Effect.catch(cause =>
      Effect.succeed({
        detail: errorMessage(cause),
        name,
        status: 'fail' as const,
      }),
    ),
  );
}

function safeDoctorChecks<R>(
  name: string,
  checks: Effect.Effect<readonly DoctorCheck[], unknown, R>,
): Effect.Effect<readonly DoctorCheck[], never, R> {
  return checks.pipe(
    Effect.catch(cause => Effect.succeed([{detail: errorMessage(cause), name, status: 'fail' as const}])),
  );
}

export const runInstall = Effect.fn('lifecycle.install')(function* (config: RuntimeConfig, options: RunInstallOptions) {
  const dryRun = options.dryRun === true;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const releaseRoot = options.skipReleaseLifecycle === true ? undefined : yield* toolRoot();
  if (releaseRoot !== undefined) {
    const legacyCleanup = yield* planLegacyInstallationCleanup();
    const committed = yield* withStandaloneInstallationLock(
      Effect.gen(function* () {
        yield* activateStandaloneRelease(releaseRoot, dryRun);
        yield* applyLegacyInstallationCleanup(legacyCleanup, dryRun);
        yield* installCommandShim(dryRun, releaseRoot, config.agentContextHome);
        const active = dryRun ? undefined : yield* activeInstalledRelease();
        const candidate = dryRun
          ? undefined
          : yield* fs.realPath(releaseRoot).pipe(Effect.orElseSucceed(() => undefined));
        return active && active.releaseRoot === candidate ? active.version : undefined;
      }),
      dryRun,
    );
    if (committed !== undefined) yield* reconcileActivatedCodexMcp(config, committed);
  }
  const layoutMigration = yield* migrateThreadnoteStorageLayout({
    apply: !dryRun,
    home: config.agentContextHome,
  });
  if (layoutMigration.action === 'dry_run') {
    yield* Console.log(
      `Would migrate ${layoutMigration.accounts} account(s) from the beta.1 canonical-store layout into ~/.threadnote/data.`,
    );
  } else if (layoutMigration.action === 'would_repair_marker') {
    yield* Console.log('Would restore the current Threadnote storage layout marker from its completed receipt.');
  } else if (layoutMigration.action === 'migrated' || layoutMigration.action === 'resumed') {
    yield* Console.log(
      `${layoutMigration.action === 'resumed' ? 'Resumed' : 'Migrated'} ${layoutMigration.accounts} account(s) into the Threadnote storage layout.`,
    );
  } else if (layoutMigration.action === 'repaired_marker') {
    yield* Console.log('Restored the current Threadnote storage layout marker from its completed receipt.');
  }
  const modelMigration = yield* migrateLegacyLocalModels({
    apply: !dryRun,
    home: config.agentContextHome,
  });
  if (modelMigration.action === 'dry_run') {
    yield* Console.log(`Would preserve installed local model(s): ${EffectArray.join(modelMigration.models, ', ')}.`);
  } else if (modelMigration.action === 'migrated' || modelMigration.action === 'resumed') {
    yield* Console.log(`Preserved installed local model(s): ${EffectArray.join(modelMigration.models, ', ')}.`);
  }
  yield* stopVerifiedLegacyLocalAi({dryRun});
  if (dryRun)
    for (const directory of privateHomeDirectories(path, config))
      yield* Console.log(`Would ensure private directory: ${directory}`);
  yield* reportPrivateHome(yield* ensurePrivateHome(config, {dryRun}), dryRun);
  if (dryRun) yield* Console.log(`Would write storage layout v${THREADNOTE_STORAGE_LAYOUT_VERSION} receipt.`);
  else yield* writeLayoutReceipt(fs, path, config.agentContextHome);
  const embedding = yield* provisionCoreEmbedding(config, {dryRun});
  const recallSelection = yield* readModelSelection(config.agentContextHome);
  const recallModelId = selectedEmbeddingModelId(recallSelection, 'recall') ?? embedding.manifest.id;
  const recallManifest = yield* (yield* LocalModelCatalog).get(recallModelId);
  if (dryRun && options.skipRecallIndexes !== true) {
    yield* Console.log(
      `Would build the lexical SQLite index and queue ${recallManifest.id} document embeddings for idle background work.`,
    );
  } else if (!dryRun && options.skipRecallIndexes !== true) {
    const {documentCount, vectors} = yield* maintainRecallIndexes(config, recallManifest);
    yield* Console.log(
      `Recall lexical index ready: ${documentCount} document(s). ${vectors.queued ? `Document embeddings queued for idle background work. Model: ${recallManifest.id}.` : 'Vector index current.'}`,
    );
  }
  if (options.start !== false) {
    yield* Console.log(
      'Threadnote 4 uses local storage and a supervised on-demand inference worker; no background server is required.',
    );
  }
  if (options.printNextSteps !== false) {
    yield* Console.log(
      dryRun
        ? 'Dry run complete. Run without --dry-run to initialize the Threadnote home.'
        : 'Install complete. Document embeddings run when idle. Next: `threadnote seed` to add repository resources.',
    );
  }
  if (releaseRoot !== undefined) {
    yield* withStandaloneInstallationLock(
      pruneStandaloneReleases(releaseRoot, dryRun, config.agentContextHome),
      dryRun,
    );
  }
  yield* queueAutomaticModelSetup(config.agentContextHome, {dryRun, modelSetup: options.modelSetup});
  return embedding;
});

export const runRepair = Effect.fn('lifecycle.repair')(function* (config: RuntimeConfig, options: RunRepairOptions) {
  const dryRun = options.dryRun === true;
  yield* Console.log('Repairing the self-contained Threadnote home.');
  const embedding = yield* runInstall(config, {
    dryRun,
    printNextSteps: false,
    modelSetup: false,
    skipRecallIndexes: true,
    // Repair restores routing to the installed owner. Only install/update may
    // activate or prune standalone releases.
    skipReleaseLifecycle: true,
    start: false,
  });
  const repairLaunchers = Effect.gen(function* () {
    const activeRelease = yield* activeInstalledRelease();
    if (activeRelease) {
      yield* installCommandShim(dryRun, activeRelease.releaseRoot, config.agentContextHome);
      return activeRelease.version;
    } else {
      yield* Console.warn('WARN no validated active standalone release; command launchers were not changed');
    }
  });
  const repairRelease = yield* withStandaloneInstallationLock(
    repairLaunchers,
    dryRun || options.skipReleaseLifecycle === true,
  );
  let recall: RecallPreparationOutcome | undefined;
  if (!dryRun) {
    const authorizationKey = yield* loadRecallVectorAuthorizationKey(config);
    const selection = yield* readModelSelection(config.agentContextHome);
    const recallModelId = selectedEmbeddingModelId(selection, 'recall') ?? embedding.manifest.id;
    const recallManifest = yield* (yield* LocalModelCatalog).get(recallModelId);
    const verifyInputs = Effect.gen(function* () {
      if (
        selectedEmbeddingModelId(yield* readModelSelection(config.agentContextHome), 'recall') !== recallModelId ||
        (yield* loadRecallVectorAuthorizationKey(config)) !== authorizationKey
      ) {
        return yield* LifecycleOperationError.make({
          message: 'Recall inputs changed during preparation. Run `threadnote repair` again.',
        });
      }
    });
    recall = yield* prepareRecallIndexes(config, recallManifest, authorizationKey, verifyInputs, {repair: true}).pipe(
      Effect.tapError(cause =>
        Console.error(`Recall repair failure diagnostic: ${JSON.stringify(recallIndexRepairFailureDiagnostic(cause))}`),
      ),
      Effect.mapError(cause =>
        LifecycleOperationError.make({message: `Recall index repair failed: ${errorMessage(cause)}`}),
      ),
    );
  } else {
    yield* Console.log('Would synchronously rebuild lexical and vector recall indexes from canonical documents.');
  }
  if (options.coreOnly === true) {
    yield* Console.log('Skipping host instructions, hooks, and MCP client repair (--core-only).');
  }
  if (options.skipAgentIntegrations !== true && options.coreOnly !== true) {
    const inferredMcpClients = yield* inferConfiguredMcpClients(config);
    yield* migrateLegacyAgentIntegrations(config, inferredMcpClients, dryRun);
    const repairedIntegrationClients = yield* repairAgentIntegrations(config, dryRun);
    if (
      options.mcp === undefined ||
      ['all', 'available'].includes(Effect2.pipe(options.mcp, EffectString.trim, EffectString.toLowerCase))
    ) {
      yield* repairRegisteredAgentAdapters(config, dryRun, {skipCodexMcp: true});
    }
    const registry = yield* readAgentIntegrationRegistry(config);
    const registeredClients = registry === undefined ? inferredMcpClients : registeredAgentClients(registry);
    const repairableClients = repairableAgentClients(registry);
    const defaultMcpClients =
      registeredClients.includes('codex') && !repairableClients.includes('codex')
        ? [...repairableClients, 'codex']
        : repairableClients;
    const receipts = EffectRecord.fromEntries(
      EffectArray.flatMap(registeredClients, agent =>
        registry?.hosts[agent]?.mcp === undefined ? [] : [[agent, registry.hosts[agent].mcp]],
      ),
    );
    const requestedMcpClients =
      options.mcp ?? (defaultMcpClients.length === 0 ? 'none' : EffectArray.join(defaultMcpClients, ','));
    const mcpClients = yield* resolveMcpClients(requestedMcpClients, 'repair', receipts);
    yield* repairRegisteredMcpClients(config, registry, mcpClients, dryRun, repairRelease ?? null);
    if (
      repairedIntegrationClients.length === 0 &&
      registeredClients.length === 0 &&
      EffectRecord.keys(registry?.surfaces ?? {}).length === 0
    ) {
      yield* Console.log('No agent integrations are registered; skipping host-specific repair.');
    }
    if (yield* hasManagedClaudeHooks()) {
      yield* runHooksInstall(config, 'claude', {apply: !dryRun, dryRun});
    }
    const ompHostRoot = registry?.hosts.omp?.mcp.hostRoot;
    if (yield* hasManagedOmpHooks(ompHostRoot)) {
      yield* runHooksInstall(config, 'omp', {apply: !dryRun, dryRun, hostRoot: ompHostRoot});
    }
  }
  let completion: CodeGraphRepairCompletion | undefined;
  yield* withProgressLine(
    formatCodeGraphRepairProgressLine({current: 0, phase: 'checking', total: 1}, dryRun),
    update =>
      repairCodeGraphIndexes(
        config.agentContextHome,
        dryRun,
        progress => update(formatCodeGraphRepairProgressLine(progress, dryRun)),
        result => Effect.sync(() => void (completion = result)),
        {migrateSchema: true, mode: options.deep === true ? 'deep' : 'quick'},
      ),
  ).pipe(
    Effect.mapError(cause =>
      LifecycleOperationError.make({message: `Native code graph repair failed: ${errorMessage(cause)}`}),
    ),
  );
  if (completion !== undefined) {
    yield* Console.log(codeGraphRepairSummaryMessage(completion.summary, dryRun));
    yield* runDoctor(config, {codeGraphCheck: completion.doctorCheck, dryRun, strict: false});
  }
  if (options.postUpdate !== false) {
    yield* maybeRunPostUpdateAfterRepair(config, {dryRun});
  }
  return {recall};
});

export const repairRegisteredMcpClients = Effect.fn('lifecycle.repairRegisteredMcpClients')(function* (
  config: RuntimeConfig,
  registry: AgentIntegrationRegistry | undefined,
  mcpClients: readonly AgentClient[],
  dryRun: boolean,
  /** null means the locked launcher-restoration step found no eligible release. */
  expectedRelease?: string | null,
) {
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const personalHome = isPersonalThreadnoteHome(config.agentContextHome, system.homeDirectory, (...parts) =>
    path.resolve(...parts),
  );
  for (const client of mcpClients) {
    const receipt = registry?.hosts[client];
    if (client === 'codex') {
      if (expectedRelease === null && !dryRun) {
        yield* Console.warn('Codex MCP configuration deferred. No validated active Threadnote release is available.');
      } else {
        yield* reconcileActivatedCodexMcp(config, expectedRelease ?? undefined, {dryRun});
      }
      continue;
    }
    if (!personalHome && (client === 'cursor' || client === 'copilot')) {
      yield* Console.log(`Skipping ${client} MCP repair for non-personal THREADNOTE_HOME.`);
      continue;
    }
    if (receipt?.mcp.repair !== true || receipt.mcp.toolset === undefined) {
      yield* Console.log(
        `WARN ${client} MCP settings predate repair receipts; run threadnote mcp-install ${client} --apply to manage them.`,
      );
      continue;
    }
    yield* runMcpInstall(
      config,
      client,
      {
        apply: !dryRun,
        cwd: receipt.mcp.cwd,
        dryRunApplyCommand: 'threadnote repair',
        hostRoot: receipt.mcp.hostRoot,
        name: receipt.mcp.name,
        project: client === 'cursor' || client === 'copilot' || client === 'omp' ? receipt.mcp.cwd : undefined,
        scope: receipt.mcp.scope,
        toolset: receipt.mcp.toolset,
      },
      'repair',
    );
  }
});

export const runDevelopmentInstallIntegrationActivation = Effect.fn(
  'lifecycle.developmentInstallIntegrationActivation',
)(function* (config: RuntimeConfig, expectedVersion: string) {
  const requireExpectedActive = Effect.gen(function* () {
    if ((yield* activeInstalledVersion()) !== expectedVersion) {
      return yield* LifecycleOperationError.make({
        message: 'The active release changed during development integration activation.',
      });
    }
  });
  yield* requireExpectedActive;
  const inferredMcpClients = yield* inferConfiguredMcpClients(config);
  yield* migrateLegacyAgentIntegrations(config, inferredMcpClients, false);
  yield* repairAgentIntegrations(config, false);
  yield* repairRegisteredAgentAdapters(config, false, {skipCodexMcp: true});
  const incomplete = EffectArray.filter(
    yield* agentAdapterDoctorChecks(config, inferredMcpClients, {
      includeRetainedUnsupported: false,
    }),
    check => check.status !== 'ok',
  );
  if (incomplete.length > 0) {
    return yield* LifecycleOperationError.make({
      message: `Development agent integration activation remains incomplete: ${EffectArray.join(
        EffectArray.map(incomplete, check => check.name),
        ', ',
      )}.`,
    });
  }
  yield* requireExpectedActive;
});

/**
 * Repairs version-derived state while the development installer owns the
 * installation lock. Unlike ordinary repair, this never activates or prunes a
 * release, changes no host integration, and fails if the installer's exact
 * target is not active.
 */
export const runDevelopmentInstallRepair = Effect.fn('lifecycle.developmentInstallRepair')(function* (
  config: RuntimeConfig,
  expectedVersion: string,
) {
  const requireExpectedActive = Effect.gen(function* () {
    if ((yield* activeInstalledVersion()) !== expectedVersion) {
      return yield* LifecycleOperationError.make({
        message: 'The active release changed during development installer repair.',
      });
    }
  });
  yield* requireExpectedActive;
  const result = yield* runRepair(config, {
    mcp: 'none',
    skipAgentIntegrations: true,
    postUpdate: false,
    skipReleaseLifecycle: true,
  });
  yield* requireExpectedActive;
  return result.recall;
});

export function runDevelopmentInstallMaintenance(
  config: RuntimeConfig,
  expectedVersion: string,
  activateIntegrations: boolean,
) {
  return activateIntegrations
    ? runDevelopmentInstallIntegrationActivation(config, expectedVersion)
    : runDevelopmentInstallRepair(config, expectedVersion);
}

const maintainRecallIndexes = Effect.fn('lifecycle.maintainRecallIndexes')(function* (
  config: RuntimeConfig,
  manifest: LocalModelManifest,
) {
  return yield* Effect.acquireUseRelease(
    startProgress('Building lexical recall index from canonical documents.'),
    progress =>
      Effect.gen(function* () {
        const index = yield* loadRecallIndexData(config, {
          includeInactive: false,
          memoryIds: [],
          onProgress: state => progress.update(recallProgressMessage(state)).pipe(Effect.ignore),
        });
        const current =
          (yield* vectorIndexGenerationReadiness(
            config.agentContextHome,
            manifest,
            index.generation,
            yield* loadRecallVectorAuthorizationKey(config),
          )) === 'current';
        if (!current) yield* requestRecallEmbeddings(config);
        return {documentCount: index.corpusStatistics.documentCount, vectors: {queued: !current}};
      }),
    progress => progress.stop,
  );
});

function recallProgressMessage(progress: RecallIndexProgress): string {
  if (progress.phase === 'activating') {
    return `Activating lexical recall index with ${progress.documentCount} document(s).`;
  }
  const percentage = progress.total === 0 ? 100 : Math.floor((progress.completed / progress.total) * 100);
  if (progress.phase === 'indexing') {
    return `Building lexical recall index: ${progress.completed}/${progress.total} changed document(s) indexed (${percentage}%; ${progress.scanned} canonical document(s) scanned).`;
  }
  return `Writing lexical recall postings: ${progress.completed}/${progress.total} changed document(s) (${percentage}%), ${progress.removed} stale document(s) removed.`;
}

function codeGraphRepairSummaryMessage(
  summary: {
    readonly databases: number;
    readonly deferredDatabases: number;
    readonly discarded: number;
    readonly migratedDatabases: number;
    readonly obsoleteStoreBytes: number;
    readonly obsoleteStoreCheckouts: number;
    readonly obsoleteStoreFiles: number;
    readonly removedIncompleteSnapshots: number;
    readonly removedTemporaryFiles: number;
    readonly unsafeObsoleteEntries: number;
  },
  dryRun: boolean,
): string {
  return (
    `${dryRun ? 'Would repair' : 'Repaired'} ${summary.databases} native code graph database(s): ` +
    (summary.deferredDatabases > 0 ? `${summary.deferredDatabases} deferred, ` : '') +
    (summary.migratedDatabases > 0 ? `${summary.migratedDatabases} schema migration(s), ` : '') +
    `${summary.discarded} disposable rebuild(s), ` +
    `${summary.removedIncompleteSnapshots} incomplete snapshot(s), ` +
    `${summary.removedTemporaryFiles} temporary graph file(s).` +
    (summary.obsoleteStoreFiles > 0
      ? ` Preserved ${summary.obsoleteStoreFiles} obsolete store file(s), ${summary.obsoleteStoreBytes} byte(s), ` +
        `across ${summary.obsoleteStoreCheckouts} checkout(s); remove explicitly with \`threadnote graph purge --obsolete\`.`
      : '') +
    (summary.unsafeObsoleteEntries > 0
      ? ` ${summary.unsafeObsoleteEntries} unsafe obsolete-shaped entry/entries require manual review.`
      : '')
  );
}

export const runStart = Effect.fn('lifecycle.start')(function* (_config: RuntimeConfig, options: StartOptions) {
  yield* Console.log(
    options.dryRun
      ? 'Would verify the self-contained runtime; no daemon would be started.'
      : 'Threadnote is self-contained and starts on demand; no daemon is required.',
  );
});

export const runStop = Effect.fn('lifecycle.stop')(function* (_config: RuntimeConfig, options: ForgetOptions) {
  yield* Console.log(
    options.dryRun
      ? 'Would stop no services; Threadnote owns no daemon.'
      : 'No Threadnote daemon is running. Native resources exit with their CLI, MCP, or manager process.',
  );
});

export const runUninstall = Effect.fn('lifecycle.uninstall')(function* (
  config: RuntimeConfig,
  options: UninstallOptions,
) {
  const dryRun = options.dryRun === true;
  yield* dryRun
    ? runUninstallInTransaction(config, options)
    : withDevSkillsRemovalLease(config, lease =>
        withAgentIntegrationLock(config, runUninstallInTransaction(config, options, lease)),
      );
});

const runUninstallInTransaction = Effect.fn('lifecycle.uninstallInTransaction')(function* (
  config: RuntimeConfig,
  options: UninstallOptions,
  lease?: DevSkillsMutationLease,
) {
  const dryRun = options.dryRun === true;
  if (options.eraseMemories === true && options.preserveMemories === true) {
    return yield* LifecycleOperationError.make({
      message: 'Use either --erase-memories or --preserve-memories, not both.',
    });
  }
  if (!dryRun) yield* stopModelSetup(config.agentContextHome);
  const registry = yield* readAgentIntegrationRegistry(config);
  const registeredClients = registeredAgentClients(registry);
  if (
    EffectRecord.keys(registry?.surfaces ?? {}).length > 0 &&
    options.mcp !== undefined &&
    !['all', 'available'].includes(Effect2.pipe(options.mcp, EffectString.trim, EffectString.toLowerCase))
  ) {
    return yield* LifecycleOperationError.make({
      message:
        'Managed agent surfaces remain outside the requested MCP selection; remove them with threadnote agents remove <surface> --apply first, or uninstall without --mcp.',
    });
  }
  const selectedMcpClients =
    options.mcp ?? (registeredClients.length === 0 ? 'available' : EffectArray.join(registeredClients, ','));
  const receipts = EffectRecord.fromEntries(
    EffectArray.flatMap(registeredClients, agent =>
      registry?.hosts[agent]?.mcp === undefined ? [] : [[agent, registry.hosts[agent].mcp]],
    ),
  );
  const removedClients = yield* removeMcpConfigs(selectedMcpClients, dryRun, receipts);
  const retainedClients = EffectArray.filter(registeredClients, client => !removedClients.includes(client));
  if (retainedClients.length > 0) {
    const message =
      `Could not remove MCP configuration for ${EffectArray.join(retainedClients, ', ')}; ` +
      'preserving command launchers, host artifacts, and receipts for retry.';
    if (dryRun) {
      yield* Console.log(`WARN ${message}`);
      return;
    }
    return yield* LifecycleOperationError.make({message: message});
  }
  yield* removeMcpSnippets(config, dryRun);
  if (yield* hasManagedClaudeHooks()) {
    yield* runHooksInstall(config, 'claude', {apply: !dryRun, dryRun, remove: true, setupLockHeld: !dryRun});
  }
  if (yield* hasManagedCursorHooks()) {
    yield* runHooksInstall(config, 'cursor', {apply: !dryRun, dryRun, remove: true, setupLockHeld: !dryRun});
  }
  const ompHostRoot = registry?.hosts.omp?.mcp.hostRoot;
  if (yield* hasManagedOmpHooks(ompHostRoot)) {
    yield* runHooksInstall(config, 'omp', {
      apply: !dryRun,
      dryRun,
      hostRoot: ompHostRoot,
      remove: true,
      setupLockHeld: !dryRun,
    });
  }
  yield* removeRegisteredAgentAdaptersInTransaction(config, dryRun, true);
  const workflows = yield* removeOwnedDevSkills(config, {dryRun, lease});
  for (const workflow of workflows) {
    yield* Console.log(
      `${dryRun ? 'Would remove' : 'Removed enrollment for'} development workflows: ${workflow.target.surfaceId} (${workflow.target.skillRoot})`,
    );
    if ('retainedPaths' in workflow && workflow.retainedPaths.length > 0)
      yield* Console.log(`Preserved modified workflow files: ${EffectArray.join(workflow.retainedPaths, ', ')}`);
  }
  yield* removeCommandShim(dryRun);
  yield* removeAgentIntegrationsInTransaction(config, dryRun);
  if (options.eraseMemories === true) {
    yield* eraseThreadnoteHome(config.agentContextHome, dryRun);
  } else {
    yield* Console.log(`Preserving Threadnote home: ${config.agentContextHome}`);
  }
  yield* Console.log('Uninstall complete. Remove versioned standalone release directories separately if desired.');
});

export const memoryProjectConsistencyCheck = Effect.fn('lifecycle.memoryProjectConsistencyCheck')(function* (
  config: RuntimeConfig,
) {
  const name = 'memory project consistency';
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const layout = threadnoteStorageLayout(path, config.agentContextHome, config.account, uriSegment(config.user));
  if (!(yield* fs.exists(layout.userMemoriesRoot))) {
    return {detail: 'no memories directory yet', name, status: 'ok' as const};
  }
  return yield* Effect.gen(function* () {
    const entries = yield* fs.readDirectory(layout.userMemoriesRoot, {recursive: true});
    const mismatches: string[] = [];
    let checked = 0;
    for (const entry of entries) {
      if (
        !Effect2.pipe(entry, EffectString.endsWith('.md')) ||
        Effect2.pipe(entry, EffectString.endsWith('.summary.md')) ||
        Effect2.pipe(entry, EffectString.endsWith('.overview.md'))
      )
        continue;
      const uri = `threadnote://user/${uriSegment(config.user)}/memories/${EffectArray.join(Effect2.pipe(entry, EffectString.split(path.sep)), '/')}`;
      const pathProject = memoryUriProjectSegment(uri);
      if (!pathProject) continue;
      const content = yield* fs
        .readFileString(path.join(layout.userMemoriesRoot, entry))
        .pipe(Effect.orElseSucceed(() => undefined));
      if (content === undefined) continue;
      checked += 1;
      const frontProject = memoryFrontmatterField(content, 'project');
      if (frontProject && uriSegment(frontProject) !== pathProject) {
        mismatches.push(`${uri} (frontmatter "${frontProject}" vs path "${pathProject}")`);
      }
    }
    if (mismatches.length === 0) {
      return {detail: `${checked} project-scoped memories consistent`, name, status: 'ok' as const};
    }
    const sample = EffectArray.join(mismatches.slice(0, 3), '; ');
    const extra = Math.max(0, mismatches.length - 3);
    return {
      detail:
        `${mismatches.length} memory(ies) whose frontmatter project differs from their storage path: ` +
        `${sample}${extra > 0 ? `, +${extra} more` : ''}`,
      name,
      status: 'warn' as const,
    };
  }).pipe(Effect.catch(cause => Effect.succeed({detail: errorMessage(cause), name, status: 'warn' as const})));
});

function manifestCheck(manifestPath: string) {
  return readSeedManifest(manifestPath).pipe(
    Effect.as({detail: manifestPath, name: 'seed manifest', status: 'ok' as const}),
    Effect.catch(cause =>
      Effect.succeed({
        detail: errorMessage(cause),
        name: 'seed manifest',
        status: 'warn' as const,
      }),
    ),
  );
}

type RecallLexicalCatchUp = 'none' | 'queued' | 'blocked';

/**
 * A lexical index behind concurrent canonical writes converges while durable demand for its
 * active scope is pending and the background worker can run. Read-only: no wake or new demand.
 */
export const recallLexicalCatchUpState = Effect.fn('lifecycle.recallLexicalCatchUpState')(
  function* (config: RuntimeConfig, status: RecallIndexStatus) {
    // Only an index that exists and is behind canonical writes is catching up; a missing one is not.
    if (status.ready || status.reason !== 'canonical documents changed; run `threadnote repair`')
      return 'none' as const;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.realPath(config.agentContextHome);
    const directory = path.join(home, 'recall', RECALL_LEXICAL_DEMAND_DIRECTORY);
    if (!(yield* fs.exists(directory))) return 'none' as const;
    let pending = false;
    for (const filename of yield* fs.readDirectory(directory)) {
      // Only demand with retry budget left; exhausted demand is not converging.
      const scope = yield* readRecallLexicalScope(home, filename).pipe(Effect.orElseSucceed(() => undefined));
      if (
        scope !== undefined &&
        scope.account === config.account &&
        scope.user === config.user &&
        !scope.includeInactive &&
        scope.work === undefined
      )
        pending = true;
    }
    if (!pending) return 'none' as const;
    const control = yield* recallEmbeddingWorkerControlState(home);
    return control.state === 'legacy-owner' || control.state === 'unavailable'
      ? ('blocked' as const)
      : ('queued' as const);
  },
  Effect.catchCauseIf(
    cause => !Cause.hasInterrupts(cause),
    () => Effect.succeed('none' as const),
  ),
);

export function recallIndexCheck(status: RecallIndexStatus, catchUp: RecallLexicalCatchUp): DoctorCheck {
  if (!status.ready && catchUp === 'queued') {
    return {
      detail: `${status.documentCount} canonical document(s); catching up with concurrent memory changes; background maintenance queued`,
      name: 'lexical recall index',
      status: 'warn',
    };
  }
  if (!status.ready) {
    return {
      detail: status.reason ?? 'not ready; run `threadnote repair`',
      name: 'lexical recall index',
      status: 'fail',
    };
  }
  const skipped = status.skippedOversizedDocumentCount ?? 0;
  return {
    detail:
      `${status.documentCount} canonical document(s); generation ${status.generation ?? 'unknown'}` +
      (skipped > 0 ? `; ${skipped} document(s) over 512 KiB omitted` : ''),
    name: 'lexical recall index',
    status: skipped > 0 ? 'warn' : 'ok',
  };
}

function embeddingModelCheck(config: RuntimeConfig) {
  return Effect.gen(function* () {
    const selection = yield* readModelSelection(config.agentContextHome);
    const modelId = selectedEmbeddingModelId(selection, 'graph');
    if (!modelId) {
      return {
        detail: 'missing; run `threadnote repair` to install the core embedding model',
        name: 'embedding model',
        status: 'fail' as const,
      };
    }
    const catalog = yield* LocalModelCatalog;
    const manifest = yield* catalog.get(modelId);
    if (manifest.role !== 'embedding') {
      return {detail: `${modelId} is not an embedding model`, name: 'embedding model', status: 'fail' as const};
    }
    const store = yield* LocalModelStore;
    const installed = yield* store.status(config.agentContextHome, manifest);
    if (!installed.installed || installed.bytes !== manifest.size) {
      return {
        detail: `${manifest.id} is not installed or has an unexpected size; run \`threadnote repair\``,
        name: 'embedding model',
        status: 'fail' as const,
      };
    }
    if ((yield* sha256FileHex(installed.path)) !== manifest.sha256) {
      return {
        detail: `${manifest.id} failed verification; run \`threadnote repair\``,
        name: 'embedding model',
        status: 'fail' as const,
      };
    }
    return {
      detail: `${manifest.id}; ${manifest.dimensions ?? 0} dimensions; verified`,
      name: 'embedding model',
      status: 'ok' as const,
    };
  });
}

function formatRecallVectorStatusDetails(report: VectorIndexReadReport, refresh?: RecallVectorRefreshRecord): string {
  const detail = `read state ${report.state}; waiting ${report.waitingCount ?? 'unknown'}`;
  const reason =
    report.reason === undefined
      ? ''
      : `; ${report.state === 'unknown' ? 'inspection reason' : 'lexical-only reason'} ${report.reason}`;
  if (refresh === undefined) return `${detail}${reason}; last refresh none`;
  const stale = refresh.staleDurationMilliseconds === undefined ? 'unknown' : `${refresh.staleDurationMilliseconds} ms`;
  return (
    `${detail}${reason}; last refresh ${refresh.kind}, changed ${refresh.changedCount}, ` +
    `copied chunks ${refresh.copiedChunkCount}, reused chunks ${refresh.reusedChunkCount}, ` +
    `embedded chunks ${refresh.embeddedChunkCount}, build ${refresh.durationMilliseconds} ms, stale ${stale}`
  );
}

export const readRecallVectorStatusDetails = Effect.fn('lifecycle.recallVectorStatusDetails')(function* (
  config: RuntimeConfig,
  manifest: LocalModelManifest,
  lexical: RecallIndexStatus,
  vector: VectorIndexStatus,
) {
  const report: VectorIndexReadReport =
    lexical.ready && lexical.generation !== undefined
      ? yield* readVectorIndexReport(config, manifest, {...lexical, generation: lexical.generation}, vector)
      : {
          state: lexicalRefreshDisposition(lexical) === 'refreshable' ? 'refreshable' : 'structurally-unavailable',
          reason: 'lexical index unavailable',
        };
  const refresh = yield* readLastRecallVectorRefresh(config.agentContextHome, manifest);
  return {state: report.state, detail: formatRecallVectorStatusDetails(report, refresh)};
});

function vectorRecallIndexCheck(
  config: RuntimeConfig,
  lexicalStatus: RecallIndexStatus,
  lexicalCatchUp: RecallLexicalCatchUp,
) {
  return Effect.gen(function* () {
    const selection = yield* readModelSelection(config.agentContextHome);
    const modelId = selectedEmbeddingModelId(selection, 'recall');
    if (!modelId) {
      const detail =
        lexicalStatus.ready && lexicalStatus.generation
          ? 'unavailable until the core embedding model is installed'
          : 'unavailable until the lexical recall index is ready';
      return {
        detail: `${detail}\n  ${formatRecallVectorStatusDetails({state: 'structurally-unavailable', reason: 'no embedding model selected'})}`,
        name: 'vector recall index',
        status: 'fail' as const,
      };
    }
    const catalog = yield* LocalModelCatalog;
    const manifest = yield* catalog.get(modelId);
    const status = yield* vectorIndexStatus(config.agentContextHome, manifest);
    const read = yield* readRecallVectorStatusDetails(config, manifest, lexicalStatus, status);
    // Keep the primary check line stable for the development installer's failure classifier.
    const check = (detail: string, severity: DoctorCheck['status']): DoctorCheck => ({
      detail: `${detail}\n  ${read.detail}`,
      name: 'vector recall index',
      status: severity,
    });
    if (!lexicalStatus.ready && lexicalCatchUp === 'queued')
      return check(`${manifest.id}; waits for the queued lexical catch-up`, 'warn');
    if (!lexicalStatus.ready || !lexicalStatus.generation)
      return check('unavailable until the lexical recall index is ready', 'fail');
    if (read.state === 'current')
      return check(`${status.chunkCount} chunk(s); ${manifest.id}; generation ${status.generation ?? 'unknown'}`, 'ok');
    if (read.state === 'unknown') return check(`${manifest.id}; run \`threadnote doctor\` again`, 'warn');
    if (read.state === 'compaction') return check(`${manifest.id}; lexical recall available during compaction`, 'warn');
    const demand = yield* readRecallEmbeddingDemand(config).pipe(Effect.option);
    const queued = Option.isSome(demand) && demand.value?.desired !== undefined;
    if (queued && read.state !== 'structurally-unavailable') {
      const observed = yield* recallEmbeddingObservedState(config, recallEmbeddingModelIdentity(manifest));
      const control = yield* recallEmbeddingWorkerControlState(config.agentContextHome);
      if (control.state === 'legacy-owner' || control.state === 'unavailable')
        return check(
          `${manifest.id}; ${control.state === 'legacy-owner' ? 'blocked by a legacy or unverified worker; wait for its owner to release it and restart the compatible runtime' : 'worker control unavailable; run `threadnote repair`'}; lexical recall available`,
          'fail',
        );
      const detail =
        observed.state === 'running'
          ? 'background embeddings running'
          : observed.state === 'preparing'
            ? 'background embeddings preparing'
            : observed.state === 'deferred-cpu'
              ? 'deferred until spare CPU capacity'
              : observed.state === 'deferred-foreground'
                ? 'deferred until a safe background capacity slot'
                : observed.state === 'blocked' || observed.state === 'corrupt'
                  ? `${observed.state}: ${observed.reason ?? 'inspect embedding demand'}; run \`threadnote repair\``
                  : 'queued for a safe background capacity slot';
      return check(
        `${manifest.id}; ${detail}; lexical recall available`,
        observed.state === 'blocked' || observed.state === 'corrupt' ? 'fail' : 'warn',
      );
    }
    if (read.state === 'serving-older')
      return check(`${manifest.id}; semantic recall serves an older generation`, 'warn');
    if (status.ready)
      return check(`${manifest.id}; stale; canonical documents changed; run \`threadnote repair\``, 'fail');
    return check(`${manifest.id}; ${status.reason ?? 'not built'}; run \`threadnote index rebuild\``, 'fail');
  });
}

function layoutReceiptCheck(fs: FileSystem.FileSystem, path: Path.Path, home: string) {
  return Effect.gen(function* () {
    const receiptPath = path.join(home, LAYOUT_RECEIPT);
    if (!(yield* fs.exists(receiptPath))) {
      return {
        detail: 'missing; run `threadnote install`',
        name: 'storage layout',
        status: 'warn',
      } satisfies DoctorCheck;
    }
    const raw = yield* fs.readFileString(receiptPath);
    const parsed = Result.try(() => JSON.parse(raw) as unknown);
    return Result.isSuccess(parsed) && isThreadnoteStorageLayoutReceipt(parsed.success)
      ? ({
          detail: `version ${THREADNOTE_STORAGE_LAYOUT_VERSION}`,
          name: 'storage layout',
          status: 'ok',
        } satisfies DoctorCheck)
      : ({
          detail: 'invalid or unsupported receipt',
          name: 'storage layout',
          status: 'fail',
        } satisfies DoctorCheck);
  });
}

function writeLayoutReceipt(fs: FileSystem.FileSystem, path: Path.Path, home: string) {
  return Effect.gen(function* () {
    const system = yield* SystemInfo;
    const target = path.join(home, LAYOUT_RECEIPT);
    const temporary = path.join(home, `.${LAYOUT_RECEIPT}.${system.processId}.tmp`);
    yield* fs.writeFileString(
      temporary,
      `${JSON.stringify({createdBy: 'threadnote', version: THREADNOTE_STORAGE_LAYOUT_VERSION}, undefined, 2)}\n`,
      {mode: 0o600},
    );
    yield* fs.rename(temporary, target);
  });
}

function eraseThreadnoteHome(home: string, dryRun: boolean) {
  return Effect.gen(function* () {
    const ownedHome = yield* assertSafeThreadnoteHomeForErase(home);
    if (dryRun) {
      yield* Console.log(`Would erase Threadnote home: ${ownedHome}`);
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(ownedHome, {recursive: true});
    yield* Console.log(`Erased Threadnote home: ${ownedHome}`);
  });
}
