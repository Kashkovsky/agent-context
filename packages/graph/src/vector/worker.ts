import {SecureRandom} from 'effect/crypto';
import {Clock, Effect, Exit, FileSystem, Path, Schema} from 'effect';
import {
  BACKGROUND_INFERENCE_BATCH_MILLISECONDS,
  BACKGROUND_INFERENCE_INPUT_LIMIT,
  BackgroundInferenceAdmission,
  BackgroundInferenceDeferred,
} from '@threadnote/inference/background/admission';
import {
  BACKGROUND_WORKER_LOCK_STALE_MILLISECONDS,
  type BackgroundWorkerLifecycle,
} from '@threadnote/inference/background/worker-control';
import * as SqlClient from 'effect/sql/SqlClient';
import {isFileLockTimeout, withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {SystemInfo} from '@threadnote/platform/system';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {readModelSelection, selectedEmbeddingModelId} from '@threadnote/inference/models/selection';
import {LocalModelRuntime} from '@threadnote/inference/engine/local-model-runtime';
import {CodeGraphStore} from '../store.js';
import {
  codeGraphEmbeddingWorkerLockPath,
  codeGraphEmbeddingWorkerReceiptPath,
  codeGraphLayout,
  type CodeGraphLayout,
} from '../layout.js';
import {withCodeGraphDatabaseWriteLock} from '../maintenance/gate.js';
import {
  executeCodeGraphVectorGeneration,
  graphEmbeddingTemplateVersion,
  releaseCodeGraphVectorOwner,
  type CodeGraphEmbeddingStatus,
} from '../embedding.js';
import {captureCodeGraphVectorPublication} from './publication.js';
import {makeCodeGraphVectorRetirementCapacityProtector} from './retirement.js';
import {inspectVectorPageStorageSql} from './retirement/inspection.js';
import {CODE_GRAPH_EMBEDDING_WORKER_PROTOCOL_VERSION} from '../worker_protocol.js';
import {
  blockUnclaimedCodeGraphEmbeddingDemand,
  CODE_GRAPH_EMBEDDING_DEMAND_WRITE_BOUNDARY,
  claimCodeGraphEmbeddingDemand,
  validateCodeGraphEmbeddingDemandClaim,
  acknowledgeCodeGraphEmbeddingDemand,
  readCodeGraphEmbeddingDemandPage,
  type CodeGraphEmbeddingDemandLane,
  type CodeGraphEmbeddingDemandOwner,
  type CodeGraphEmbeddingDemandAcknowledgement,
} from './demand.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export class CodeGraphEmbeddingWorkerSuperseded extends Schema.TaggedError<
  CodeGraphEmbeddingWorkerSuperseded,
  {readonly brand: unique symbol}
>()('CodeGraphEmbeddingWorkerSuperseded', {message: Schema.String}) {}
class CodeGraphEmbeddingWorkerModelInvalidated extends Schema.TaggedError<
  CodeGraphEmbeddingWorkerModelInvalidated,
  {readonly brand: unique symbol}
>()('CodeGraphEmbeddingWorkerModelInvalidated', {message: Schema.String}) {}
export interface CodeGraphEmbeddingWorkerCatalogPage {
  readonly checkoutIds: readonly string[];
  readonly after?: string;
}
export interface CodeGraphEmbeddingWorkerOutcome {
  readonly state: 'ready' | 'checkpointed' | 'deferred' | 'unavailable' | 'blocked';
  readonly reason?: string;
}
export interface CodeGraphEmbeddingWorkerOptions {
  readonly version: string;
  readonly lifecycle?: BackgroundWorkerLifecycle;
  /** Enumerates existing graph catalogs only. It must never create demand or index. */
  readonly catalogPage: (after?: string) => Effect.Effect<CodeGraphEmbeddingWorkerCatalogPage, unknown>;
  readonly idleGraceMilliseconds?: number;
  readonly pollMilliseconds?: number;
  readonly onReady?: Effect.Effect<void, unknown>;
  readonly afterAttachment?: Effect.Effect<void, unknown>;
  readonly onClaim?: Effect.Effect<void, unknown>;
  readonly afterCheckpoint?: Effect.Effect<void, unknown>;
  readonly onUnitResult?: (result: CodeGraphEmbeddingWorkerOutcome) => Effect.Effect<void, unknown>;
}

/** Generation and demand ownership must agree about retrying the same token. */
export function isCodeGraphEmbeddingWorkerContention(error: unknown): boolean {
  const tag = typeof error === 'object' && error !== null && '_tag' in error ? String(error._tag) : '';
  const recovery = typeof error === 'object' && error !== null && 'recovery' in error ? error.recovery : undefined;
  return (
    recovery === 'defer' ||
    recovery === 'retry' ||
    (recovery === 'retry-read-only' &&
      typeof error === 'object' &&
      error !== null &&
      'retryable' in error &&
      error.retryable === true) ||
    isFileLockTimeout(error) ||
    tag === 'CodeGraphStoreBusyError' ||
    tag === 'CodeGraphMaintenanceActiveError' ||
    Schema.is(BackgroundInferenceDeferred)(error)
  );
}

/**
 * One admission pays for CPU sampling, claim validation and leases, so it embeds several bounded inference batches.
 * Each step commits on its own: a batch deadline loses at most the step in flight.
 */
const WORKER_STEPS_PER_ADMISSION = 4;
const WORKER_RAW_PAGE_SIZE = 400;

interface WorkerMemo {
  count?: number;
}

/**
 * Inputs per inference request, shared by every lane of one worker because request speed belongs to the machine.
 * An overrun halves it; each checkpointed turn restores one input, so a slow machine converges on a size that
 * finishes without a child kill every other turn.
 */
interface CodeGraphEmbeddingPacing {
  batchSize: number;
}
const shrinkPacing = (pacing: CodeGraphEmbeddingPacing) => {
  pacing.batchSize = Math.max(1, Math.floor(pacing.batchSize / 2));
};
const growPacing = (pacing: CodeGraphEmbeddingPacing) => {
  pacing.batchSize = Math.min(BACKGROUND_INFERENCE_INPUT_LIMIT, pacing.batchSize + 1);
};

/** The child watchdog or the request deadline ended a request: the worker transport reports a timeout, exit or crash. */
export function isCodeGraphEmbeddingRequestOverrun(error: unknown): boolean {
  const cause = typeof error === 'object' && error !== null && 'cause' in error ? error.cause : undefined;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    '_tag' in cause &&
    cause._tag === 'LocalModelWorkerTransportError' &&
    'reason' in cause &&
    (cause.reason === 'timeout' || cause.reason === 'exit' || cause.reason === 'crash')
  );
}

/** A single bounded lane turn; inference is outside every structural publication gate. */
const processCodeGraphEmbeddingWorkerUnit = Effect.fn('codeGraph.embeddingWorkerUnit')(function* (input: {
  readonly home: string;
  readonly layout: CodeGraphLayout;
  readonly lane: CodeGraphEmbeddingDemandLane;
  readonly owner: CodeGraphEmbeddingDemandOwner;
  readonly memo?: WorkerMemo;
  readonly pacing?: CodeGraphEmbeddingPacing;
  readonly afterAttachment?: Effect.Effect<void, unknown>;
  readonly onClaim?: Effect.Effect<void, unknown>;
  readonly afterCheckpoint?: Effect.Effect<void, unknown>;
}) {
  const store = yield* CodeGraphStore;
  const catalog = yield* LocalModelCatalog;
  const modelStore = yield* LocalModelStore;
  const runtime = yield* LocalModelRuntime;
  const system = yield* SystemInfo;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const {home, layout, lane, owner} = input;
  const turnStartedAt = yield* Clock.currentTimeMillis;
  const pacing = input.pacing ?? {batchSize: BACKGROUND_INFERENCE_INPUT_LIMIT};
  // Shrinking can still help only while the batch is above one input.
  const retriableOverrun = (error: unknown) => pacing.batchSize > 1 && isCodeGraphEmbeddingRequestOverrun(error);
  const capacity = yield* makeCodeGraphVectorRetirementCapacityProtector({
    databasePath: layout.databasePath,
    threadnoteHome: home,
    claimMode: 'nonblocking-one-attempt',
  });
  const mutate = <A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.gen(function* () {
      const storage = yield* store.withSession(
        layout.databasePath,
        Effect.gen(function* () {
          return yield* inspectVectorPageStorageSql(yield* SqlClient.SqlClient);
        }),
        {readOnly: true},
      );
      return yield* capacity(
        CODE_GRAPH_EMBEDDING_DEMAND_WRITE_BOUNDARY,
        withCodeGraphDatabaseWriteLock(
          home,
          layout.checkoutId,
          store.withSession(
            layout.databasePath,
            Effect.gen(function* () {
              return yield* (yield* SqlClient.SqlClient).withTransaction(program);
            }),
            {existingOnly: true, writerGateHeld: true},
          ),
          0,
        ),
        storage,
      );
    });
  const now = yield* Clock.currentTimeMillis;
  const expiredOwner = lane.active && lane.active.expiresAt <= now ? lane.active : undefined;
  // Demand acknowledgements can fail after a vector checkpoint renewed its independent lease.
  // Prove cleanup before either a new claim or the unavailable-model path forgets that token.
  if (expiredOwner)
    yield* releaseCodeGraphVectorOwner({
      home,
      layout,
      modelId: expiredOwner.model.id,
      ownerToken: expiredOwner.owner.token,
    });
  const manifest = yield* Effect.gen(function* () {
    const selection = yield* readModelSelection(home);
    const modelId = selectedEmbeddingModelId(selection, 'graph');
    return modelId ? yield* catalog.get(modelId) : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (!manifest || manifest.role !== 'embedding' || !manifest.dimensions) {
    yield* mutate(
      Effect.gen(function* () {
        yield* blockUnclaimedCodeGraphEmbeddingDemand(yield* SqlClient.SqlClient, lane, {
          now,
          reason: 'model-unavailable',
        });
      }),
    );
    return {state: 'unavailable' as const};
  }
  const model = {
    id: manifest.id,
    sha256: manifest.sha256,
    dimensions: manifest.dimensions,
    templateVersion: graphEmbeddingTemplateVersion(manifest),
  };
  let abandonedOwnerToken: string | undefined = expiredOwner?.owner.token;
  if (
    lane.active &&
    (lane.active.owner.processId !== owner.processId ||
      lane.active.owner.processStartIdentity !== owner.processStartIdentity)
  ) {
    const previous = lane.active;
    const running = system.isProcessRunning(previous.owner.processId);
    const identity = running ? yield* system.processStartIdentity(previous.owner.processId) : undefined;
    if (!running || (identity !== undefined && identity !== previous.owner.processStartIdentity))
      abandonedOwnerToken = previous.owner.token;
  }
  let claim =
    lane.active?.owner.processId === owner.processId &&
    lane.active.owner.processStartIdentity === owner.processStartIdentity &&
    lane.active.expiresAt > now
      ? lane.active
      : undefined;
  if (
    claim &&
    (claim.model.id !== model.id ||
      claim.model.sha256 !== model.sha256 ||
      claim.model.dimensions !== model.dimensions ||
      claim.model.templateVersion !== model.templateVersion)
  ) {
    abandonedOwnerToken = claim.owner.token;
    claim = undefined;
  }
  if (abandonedOwnerToken && lane.active && abandonedOwnerToken !== expiredOwner?.owner.token)
    yield* releaseCodeGraphVectorOwner({
      home,
      layout,
      modelId: lane.active.model.id,
      ownerToken: abandonedOwnerToken,
    });
  if (!claim)
    claim = yield* mutate(
      Effect.gen(function* () {
        return yield* claimCodeGraphEmbeddingDemand(yield* SqlClient.SqlClient, {
          ...lane,
          abandonedOwnerToken,
          owner: {...owner, token: yield* crypto.uuidV4()},
          model,
          // Use the cleanup cutoff: an owner expiring during this turn must wait for the next turn's proof.
          now,
        });
      }),
    );
  if (!claim)
    return {
      state:
        lane.state === 'blocked' &&
        lane.model?.id === model.id &&
        lane.model.sha256 === model.sha256 &&
        lane.model.dimensions === model.dimensions &&
        lane.model.templateVersion === model.templateVersion
          ? ('blocked' as const)
          : ('deferred' as const),
    };
  const pinned = claim;
  yield* input.onClaim ?? Effect.void;
  const validateClaimInSession = Effect.gen(function* () {
    const valid = yield* validateCodeGraphEmbeddingDemandClaim(
      yield* SqlClient.SqlClient,
      pinned,
      yield* Clock.currentTimeMillis,
    );
    const current = selectedEmbeddingModelId(yield* readModelSelection(home), 'graph');
    const currentManifest = current ? yield* catalog.get(current) : undefined;
    if (
      currentManifest?.id !== pinned.model.id ||
      currentManifest.sha256 !== pinned.model.sha256 ||
      currentManifest.dimensions !== pinned.model.dimensions ||
      graphEmbeddingTemplateVersion(currentManifest) !== pinned.model.templateVersion
    )
      return yield* CodeGraphEmbeddingWorkerModelInvalidated.make({message: 'Embedding model selection changed.'});
    if (!valid)
      return yield* CodeGraphEmbeddingWorkerSuperseded.make({message: 'Code graph embedding demand was superseded.'});
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path));
  const acknowledge = (ack: Omit<CodeGraphEmbeddingDemandAcknowledgement, 'now'>) =>
    Effect.gen(function* () {
      const retaining = ack.kind === 'checkpoint' || (ack.kind === 'defer' && ack.retainClaim && !ack.blocked);
      // Generation cleanup is best effort on exit. Do not forget the durable owner if that cleanup failed.
      if (!retaining)
        yield* releaseCodeGraphVectorOwner({home, layout, modelId: pinned.model.id, ownerToken: pinned.owner.token});
      return yield* mutate(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const now = yield* Clock.currentTimeMillis;
          // A coalesced newer target would make even a retaining acknowledgement discard the old owner.
          // Leave that owner recorded until the next superseded turn can prove vector cleanup instead.
          if (retaining && !(yield* validateCodeGraphEmbeddingDemandClaim(sql, pinned, now))) return undefined;
          return yield* acknowledgeCodeGraphEmbeddingDemand(sql, pinned, {...ack, now});
        }),
      );
    });
  const execute = Effect.gen(function* () {
    const snapshot = yield* store.readySnapshotById(layout.databasePath, pinned.snapshotId);
    if (!snapshot)
      return yield* CodeGraphEmbeddingWorkerSuperseded.make({message: 'Code graph embedding snapshot is unavailable.'});
    const publication = yield* captureCodeGraphVectorPublication({
      store,
      layout,
      threadnoteHome: home,
      snapshot,
      background: true,
      validateClaimInSession,
    });
    const read = <A, E>(program: Effect.Effect<A, E>) =>
      Effect.acquireUseRelease(
        store.acquireSnapshotLease(layout.databasePath, snapshot.id, 120_000, {waitTimeoutMilliseconds: 0}),
        () => publication.validate.pipe(Effect.andThen(program)),
        token =>
          store.releaseSnapshotLease(layout.databasePath, token, {waitTimeoutMilliseconds: 0}).pipe(Effect.ignore),
      );
    const result: CodeGraphEmbeddingStatus = yield* Effect.acquireUseRelease(
      store.acquireSnapshotLease(layout.databasePath, snapshot.id, 180_000, {waitTimeoutMilliseconds: 0}),
      () =>
        executeCodeGraphVectorGeneration({
          catalog,
          modelStore,
          runtime,
          fs,
          path,
          layout,
          snapshot,
          threadnoteHome: home,
          force: false,
          publication,
          abandonedOwnerToken,
          ownerToken: pinned.owner.token,
          retainPublicationClaimOnFailure: error =>
            isCodeGraphEmbeddingWorkerContention(error) || retriableOverrun(error),
          maximumSteps: WORKER_STEPS_PER_ADMISSION,
          maximumInferenceSymbolsPerStep: pacing.batchSize,
          maximumRawSymbolsPerStep: WORKER_RAW_PAGE_SIZE,
          inferenceBatchSize: pacing.batchSize,
          turnDeadlineMilliseconds: turnStartedAt + BACKGROUND_INFERENCE_BATCH_MILLISECONDS,
          embeddingContextPoolSize: 1,
          lockWaitTimeoutMilliseconds: 0,
          symbols: {
            count:
              input.memo?.count === undefined
                ? read(store.countEmbeddingSymbols(layout.databasePath, snapshot.id)).pipe(
                    Effect.tap(count =>
                      Effect.sync(() => {
                        if (input.memo) input.memo.count = count;
                      }),
                    ),
                  )
                : Effect.succeed(input.memo.count),
            loadPage: (cursor, limit) =>
              read(
                store.loadEmbeddingSymbolPage(
                  layout.databasePath,
                  snapshot.id,
                  cursor,
                  Math.min(WORKER_RAW_PAGE_SIZE, limit),
                ),
              ),
          },
        }),
      token => store.releaseSnapshotLease(layout.databasePath, token, {waitTimeoutMilliseconds: 0}).pipe(Effect.ignore),
    );
    if (result.ready) {
      yield* input.afterAttachment ?? Effect.void;
      yield* acknowledge({kind: 'finish'});
      return {state: 'ready' as const};
    }
    if (result.state === 'checkpointed') {
      growPacing(pacing);
      yield* acknowledge({kind: 'checkpoint'});
      yield* input.afterCheckpoint ?? Effect.void;
      return {state: 'checkpointed' as const};
    }
    yield* acknowledge({
      kind: result.state === 'deferred' ? 'defer' : 'failure',
      retainClaim: result.state === 'deferred',
      reason: result.reason,
      blocked: result.state !== 'deferred',
      retryAfterMilliseconds: 1000,
    });
    return {state: result.state === 'deferred' ? ('deferred' as const) : ('blocked' as const)};
  });
  return yield* execute.pipe(
    Effect.catch(error => {
      // Foreground arrived after admission: keep finite passive checkpoints,
      // without renewing a claim or spending the preparation failure budget.
      if (Schema.is(BackgroundInferenceDeferred)(error))
        return Effect.succeed({state: 'deferred' as const, reason: 'native-authority-deferred'});
      const tag = typeof error === 'object' && error !== null && '_tag' in error ? String(error._tag) : '';
      const superseded = tag === 'CodeGraphEmbeddingWorkerSuperseded' || tag === 'CodeGraphVectorPublicationSuperseded';
      const modelInvalidated = tag === 'CodeGraphEmbeddingWorkerModelInvalidated';
      const expired = tag === 'CodeGraphVectorOwnerExpired';
      const overrun = retriableOverrun(error);
      if (overrun) shrinkPacing(pacing);
      const contention = isCodeGraphEmbeddingWorkerContention(error) || overrun;
      return Effect.gen(function* () {
        const publicationModelChanged =
          tag === 'CodeGraphVectorPublicationSuperseded'
            ? yield* Effect.gen(function* () {
                const selectedId = selectedEmbeddingModelId(yield* readModelSelection(home), 'graph');
                if (!selectedId) return true;
                const selected = yield* catalog.get(selectedId);
                return (
                  selected.id !== pinned.model.id ||
                  selected.sha256 !== pinned.model.sha256 ||
                  selected.dimensions !== pinned.model.dimensions ||
                  graphEmbeddingTemplateVersion(selected) !== pinned.model.templateVersion
                );
              }).pipe(Effect.orElseSucceed(() => false))
            : false;
        const rebind = modelInvalidated || publicationModelChanged;
        return yield* acknowledge({
          kind: rebind ? 'rebind' : superseded ? 'superseded' : contention || expired ? 'defer' : 'failure',
          retainClaim: contention,
          reason: rebind
            ? 'model-changed'
            : superseded
              ? 'superseded'
              : expired
                ? 'owner-expired'
                : overrun
                  ? 'embedding-request-overrun'
                  : contention
                    ? 'contention'
                    : 'Embedding failed; inspect model installation and graph capacity, then retry.',
          blocked: !contention && /DiskCapacity|ModelNotInstalled/.test(tag),
          retryAfterMilliseconds: contention || expired ? 1000 : undefined,
        }).pipe(
          Effect.map(lane => ({state: lane?.state === 'blocked' ? ('blocked' as const) : ('deferred' as const)})),
        );
      });
    }),
  );
});

function expectedWorkerFailure(error: unknown) {
  const tag = typeof error === 'object' && error !== null && '_tag' in error ? String(error._tag) : '';
  return (
    isFileLockTimeout(error) ||
    Effect2.pipe(tag, EffectString.startsWith('CodeGraphStore')) ||
    Effect2.pipe(tag, EffectString.startsWith('CodeGraphDiskCapacity')) ||
    tag === 'CodeGraphVectorClaimCleanupPending' ||
    tag === 'CodeGraphMaintenanceActiveError'
  );
}

/** Admission can deny even the status write; preserve recorded demand and report a read-only outcome. */
export const runCodeGraphEmbeddingWorkerUnit = (input: Parameters<typeof processCodeGraphEmbeddingWorkerUnit>[0]) =>
  Effect.gen(function* () {
    const admission = yield* BackgroundInferenceAdmission;
    const outcome = yield* admission.runBatch(input.home, 'graph', processCodeGraphEmbeddingWorkerUnit(input));
    return outcome.state === 'completed' ? outcome.value : {state: 'deferred' as const, reason: outcome.reason};
  }).pipe(
    Effect.catchIf(expectedWorkerFailure, error => {
      const contention = isCodeGraphEmbeddingWorkerContention(error);
      return Effect.succeed({
        state: contention ? ('deferred' as const) : ('blocked' as const),
        reason: contention
          ? 'contention'
          : 'capacity-or-catalog-unavailable; recover storage or schema support, then wake recorded demand',
      });
    }),
  );

/** Home lock also bounds all background inference to one batch. No cold indexing or demand creation. */
export const runCodeGraphEmbeddingWorker = Effect.fn('codeGraph.embeddingWorker')(function* (
  home: string,
  options: CodeGraphEmbeddingWorkerOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const crypto = yield* SecureRandom.SecureRandom;
  const store = yield* CodeGraphStore;
  const canonicalHome = yield* fs.realPath(home);
  const owner = {
    token: yield* crypto.uuidV4(),
    processId: system.processId,
    processStartIdentity: (yield* system.processStartIdentity(system.processId)) ?? '',
  };
  if (!owner.processStartIdentity)
    return yield* CodeGraphEmbeddingWorkerSuperseded.make({message: 'Cannot identify embedding worker process.'});
  if (options.lifecycle && !(yield* options.lifecycle.register(owner))) return;
  const shouldDrain = options.lifecycle?.shouldDrain ?? Effect.succeed(false);
  const receiptPath = codeGraphEmbeddingWorkerReceiptPath(path, canonicalHome);
  // Immutable snapshot counts and page-size hints only; no symbol/vector payloads.
  const memo = new Map<string, WorkerMemo>();
  const pacing = {batchSize: BACKGROUND_INFERENCE_INPUT_LIMIT};
  return yield* withExclusiveFileLock(
    fs,
    codeGraphEmbeddingWorkerLockPath(path, canonicalHome),
    {
      createParentDirectory: options.lifecycle === undefined,
      retryIntervalMilliseconds: 1,
      staleAfterMilliseconds: BACKGROUND_WORKER_LOCK_STALE_MILLISECONDS,
      waitTimeoutMilliseconds: 0,
    },
    Effect.gen(function* () {
      if (options.lifecycle && !(yield* options.lifecycle.activate(owner))) return;
      const receipt = JSON.stringify({
        ...owner,
        protocol: CODE_GRAPH_EMBEDDING_WORKER_PROTOCOL_VERSION,
        version: options.version,
      });
      yield* fs.remove(receiptPath, {force: true});
      yield* fs.writeFileString(receiptPath, receipt, {mode: 0o600, flag: 'wx'});
      yield* options.onReady ?? Effect.void;
      let idleSince = yield* Clock.currentTimeMillis;
      do {
        if (yield* shouldDrain) return;
        yield* options.lifecycle?.beforeScan ?? Effect.void;
        let catalogAfter: string | undefined;
        let runnable = false;
        do {
          if (yield* shouldDrain) return;
          const page = yield* options.catalogPage(catalogAfter);
          if (page.checkoutIds.length > 64)
            return yield* CodeGraphEmbeddingWorkerSuperseded.make({message: 'Embedding catalog page exceeds bound.'});
          for (const checkoutId of page.checkoutIds) {
            let after: {worktreeId: string; scopeId: string} | undefined;
            do {
              if (yield* shouldDrain) return;
              const catalogLayout = codeGraphLayout(
                path,
                canonicalHome,
                checkoutId,
                Effect2.pipe('0', EffectString.repeat(64)),
              );
              if (!(yield* fs.exists(catalogLayout.databasePath))) break;
              const lanes = yield* store
                .withSession(
                  catalogLayout.databasePath,
                  Effect.gen(function* () {
                    return yield* readCodeGraphEmbeddingDemandPage(yield* SqlClient.SqlClient, {after, limit: 64});
                  }),
                  {readOnly: true},
                )
                .pipe(Effect.catchIf(expectedWorkerFailure, () => Effect.succeed([])));
              for (const lane of lanes) {
                if (yield* shouldDrain) return;
                after = lane;
                if (lane.state === 'ready' || lane.state === 'cancelled') continue;
                if (lane.notBefore > (yield* Clock.currentTimeMillis)) {
                  if (lane.state !== 'blocked') runnable = true;
                  continue;
                }
                const key = checkoutId + ':' + lane.snapshotId;
                let state = memo.get(key);
                if (!state) {
                  if (memo.size >= 64) memo.delete(memo.keys().next().value!);
                  state = {};
                  memo.set(key, state);
                }
                const result = yield* runCodeGraphEmbeddingWorkerUnit({
                  home: canonicalHome,
                  layout: codeGraphLayout(path, canonicalHome, checkoutId, lane.worktreeId, lane.scopeId),
                  lane,
                  owner,
                  memo: state,
                  pacing,
                  afterAttachment: options.afterAttachment,
                  onClaim: options.onClaim,
                  afterCheckpoint: options.afterCheckpoint,
                });
                yield* options.onUnitResult?.(result) ?? Effect.void;
                if (result.state === 'checkpointed' || result.state === 'deferred') runnable = true;
              }
              if (lanes.length < 64) break;
            } while (true);
          }
          catalogAfter = page.after;
        } while (catalogAfter !== undefined);
        const now = yield* Clock.currentTimeMillis;
        if (runnable) idleSince = now;
        if (now - idleSince >= (options.idleGraceMilliseconds ?? 2000)) break;
        yield* Effect.sleep(options.pollMilliseconds ?? 1000);
      } while (true);
    }),
  ).pipe(
    Effect.onExit(exit =>
      options.lifecycle
        ? options.lifecycle.afterRelease(Exit.isSuccess(exit))
        : fs.readFileString(receiptPath).pipe(
            Effect.flatMap(content =>
              Effect2.pipe(content, EffectString.includes(owner.token))
                ? fs.remove(receiptPath, {force: true})
                : Effect.void,
            ),
            Effect.ignore,
          ),
    ),
    Effect.catchIf(isFileLockTimeout, () => Effect.void),
  );
});
