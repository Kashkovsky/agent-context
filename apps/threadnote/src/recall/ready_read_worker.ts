import {readLocalMemoryRecordsByUri} from '@threadnote/memory/local-path';
import {serveRecallSections} from '@threadnote/recall/sections_read';
import {activateRecallLexicalTermCache} from '@threadnote/recall/tokenize';
import {retrieveRecallMemoryConnections} from '@threadnote/recall/memory/connections';
import {ResourceStore} from '@threadnote/store/resource-store';
import {recallResourceInvalidationLayer} from '@threadnote/recall/resource-invalidation';
import {
  Array as EffectArray,
  Cause,
  DateTime,
  Effect,
  Layer,
  Option,
  Record as EffectRecord,
  Result,
  Schema,
  Stdio,
  Stream,
} from 'effect';
import * as EffectString from 'effect/String';
import {isJsonObject} from '@threadnote/platform/json';
import * as BunServices from '@effect/platform-bun/BunServices';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {SystemInfo} from '@threadnote/platform/system';
import {RecallEmbeddingWakePort} from '@threadnote/recall/background/demand';
import {integrationExternalSourcePolicyLayer} from '../integrations/access-policy.js';
import {sourceConfigurationLayer} from '../integrations/config.js';
import {
  readRecallCodeLinks,
  readRecallExactMatches,
  readRecallIndexData,
  readRecallIndexDataBatch,
  readRecallMemoryIdentities,
  readRecallMemoryLinks,
  recallIndexStatus,
  currentRecallCorpusGeneration,
  makeRecallReadyWorkerScope,
  RecallReadyReadUnavailable,
  RecallReadyWorkerScope,
} from '@threadnote/recall/index';
import {
  recallReadyReadRequestSchema,
  recallReadyReadResponseSchema,
  recallReadyReadSessionRequestSchema,
  RecallReadyReadBoundaryError,
  type RecallReadyReadObservation,
  type RecallReadyReadRequest,
  type RecallReadyReadResponse,
} from '@threadnote/recall/read_boundary';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  recallVectorStorage,
  loadRecallVectorAuthorizationKey,
  VectorCorpusGenerationChanged,
} from '@threadnote/recall/vector-index';
import {
  openSelectedSemanticVectorRead,
  readSelectedSemanticVectorScores,
  vectorIndexGenerationReadiness,
} from '@threadnote/recall/vector/semantic-read';
import {negativeSemanticReadinessHint} from '@threadnote/recall/vector/negative-readiness';
import type {MemoryRecord} from '@threadnote/memory/document';
import type {RecallIndexQueryDiagnostics, RecallReadyReadState} from '@threadnote/recall/index';
import {CallerReadCancellation, hasReadCleanupUnconfirmed} from '@threadnote/platform/read_deadline';
import {RECALL_PREFLIGHT_METADATA_MILLISECONDS} from '@threadnote/recall/runtime';
import type {RecallSemanticPreflight} from '@threadnote/recall/read_boundary';

export const RECALL_READY_READ_INPUT_BYTES = 256 * 1024;
export const RECALL_READY_READ_OUTPUT_BYTES = 16 * 1024 * 1024;

// Reuse production authorization/configuration without constructing graph or model services.
const workerPlatform = Layer.mergeAll(BunServices.layer, cryptoLayer, SystemInfo.layer);
const readWorkerDependencies = integrationExternalSourcePolicyLayer.pipe(
  Layer.provideMerge(sourceConfigurationLayer.pipe(Layer.provideMerge(workerPlatform))),
);

export const readyRecallReadWorkerLayer = ResourceStore.layer.pipe(
  Layer.provideMerge(Layer.merge(readWorkerDependencies, recallResourceInvalidationLayer)),
);

export function recallReadyReadBinding(request: RecallReadyReadRequest): string {
  return sha256HexSync(
    JSON.stringify(Schema.encodeSync(recallReadyReadRequestSchema)(request), (_key, value: unknown) =>
      isJsonObject(value)
        ? EffectRecord.fromEntries(
            EffectRecord.toEntries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
          )
        : value,
    ),
  );
}

/** Complete direct ready reads, including their live canonical and external authorization fences. */
export const serveRecallReadyRead = Effect.fn('recall.serveReadyRead')(function* (request: RecallReadyReadRequest) {
  const observations: RecallReadyReadObservation[] = [];
  let maintenanceRequested = false;
  const observe = (value: RecallReadyReadObservation) => {
    if (observations.length >= 1024) throw RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'});
    observations.push(value);
  };
  const onReadState = (value: RecallReadyReadState) => observe({kind: 'state', value});
  const onQueryDiagnostics = (selectionOrdinal?: number) => (value: RecallIndexQueryDiagnostics) =>
    Effect.sync(() => observe({kind: 'query', ...(selectionOrdinal === undefined ? {} : {selectionOrdinal}), value}));
  const onCanonicalMismatch = (value: number) => observe({kind: 'mismatch', value});
  const program = Effect.gen(function* () {
    switch (request.operation) {
      case 'sections': {
        const model = request.options.mode === 'baseline' ? request.options.semanticPreflightModel : undefined;
        const callerCancelled = yield* CallerReadCancellation;
        const semanticPreflight =
          model === undefined
            ? undefined
            : yield* Effect.gen(function* () {
                const readiness = yield* negativeSemanticReadinessHint(request.config, model, recallVectorStorage);
                return {model, readiness} satisfies RecallSemanticPreflight;
              }).pipe(
                Effect.catchCauseIf(
                  cause => !Cause.hasInterrupts(cause) && !hasReadCleanupUnconfirmed(cause),
                  () => Effect.succeed({model, readiness: 'unknown' as const}),
                ),
                work =>
                  callerCancelled
                    ? work
                    : work.pipe(
                        Effect.timeoutOrElse({
                          duration: RECALL_PREFLIGHT_METADATA_MILLISECONDS,
                          orElse: () => Effect.succeed({model, readiness: 'unknown' as const}),
                        }),
                      ),
              );
        // Read-only preflight precedes the baseline's final canonical and permission proof.
        const sections = yield* serveRecallSections(request.config, request.options);
        return semanticPreflight === undefined ? sections : {...sections, semanticPreflight};
      }
      case 'memory-connections': {
        const instant = DateTime.make(request.options.now);
        if (Option.isNone(instant)) return yield* RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'});
        return yield* retrieveRecallMemoryConnections(request.config, {
          ...request.options,
          now: DateTime.toDateUtc(instant.value),
          readRecords: uris => readLocalMemoryRecordsByUri(request.config, uris),
        });
      }
      case 'vector-readiness': {
        const corpus = yield* currentRecallCorpusGeneration(request.config);
        if (Option.isNone(corpus) || corpus.value !== request.options.corpusGeneration) return 'stale';
        const authorizationKey = yield* loadRecallVectorAuthorizationKey(request.config);
        if (request.options.authorizationKey !== undefined && request.options.authorizationKey !== authorizationKey)
          return 'stale';
        return yield* vectorIndexGenerationReadiness(
          request.config.agentContextHome,
          request.options.model,
          request.options.corpusGeneration,
          authorizationKey,
          request.config,
        );
      }
      case 'vector-state': {
        const current = yield* currentRecallCorpusGeneration(request.config);
        if (Option.isNone(current)) return {readiness: 'lexical-unavailable' as const};
        const corpusGeneration = current.value;
        if (request.options.corpusGeneration !== undefined && request.options.corpusGeneration !== corpusGeneration)
          return {readiness: 'stale' as const, corpusGeneration};
        // The same opening as the in-process read: one masked decision, and its mask decides the readiness.
        // A write that raced this request is stale here: the parent has no retry loop for a failed worker.
        return yield* openSelectedSemanticVectorRead(request.config, request.options.model, {
          corpusGeneration,
          currentCorpusGeneration: () => currentRecallCorpusGeneration(request.config),
        }).pipe(
          Effect.catchIf(Schema.is(VectorCorpusGenerationChanged), () =>
            Effect.succeed({readiness: 'stale' as const, corpusGeneration}),
          ),
        );
      }
      case 'vector-scores': {
        // Trust model: the mask comes from the same-user parent that ran the decision. Scoring rechecks the
        // generation's compatibility with the current authorization key, and the current-document validation,
        // the external-access check and the lexical fence apply to every scored URI.
        // A masked state is bound to its mask's lexical generation; a current one to its own corpus.
        const generation =
          request.options.corpusGeneration ??
          request.options.state.mask?.contentGeneration ??
          request.options.state.corpusGeneration;
        if (generation === undefined) return undefined;
        const value = yield* readSelectedSemanticVectorScores(
          request.config,
          request.options.model,
          request.options.state,
          Option.fromUndefinedOr(request.options.queryVector),
          {
            corpusGeneration: generation,
            allowedUriScopes: request.options.allowedUriScopes,
            eligibility: request.options.eligibility,
            limit: request.options.limit,
            currentCorpusGeneration: () => currentRecallCorpusGeneration(request.config),
          },
          true,
        );
        return value === undefined ? undefined : EffectArray.fromIterable(value);
      }
      case 'status':
        return yield* recallIndexStatus(request.config, request.options.includeInactive);
      case 'generation':
        return Option.getOrNull(yield* currentRecallCorpusGeneration(request.config));
      case 'data':
        return yield* readRecallIndexData(request.config, {
          ...request.options,
          onReadState,
          onQueryDiagnostics: onQueryDiagnostics(),
        });
      case 'batch':
        return yield* readRecallIndexDataBatch(request.config, {
          ...request.options,
          onReadState,
          selections: EffectArray.map(request.options.selections, (selection, selectionOrdinal) => ({
            ...selection,
            onQueryDiagnostics: onQueryDiagnostics(selectionOrdinal),
          })),
        });
      case 'exact':
        return yield* readRecallExactMatches(request.config, {...request.options, onReadState});
      case 'code-links':
        return yield* readRecallCodeLinks(request.config, {
          ...request.options,
          onReadState,
          onCanonicalMismatch,
          onSearchTruncated: value => observe({kind: 'code-truncated', value}),
        });
      case 'memory-links': {
        const parsedInstant =
          request.options.sourceCurrentAt === undefined ? undefined : DateTime.make(request.options.sourceCurrentAt);
        if (parsedInstant !== undefined && Option.isNone(parsedInstant))
          return yield* RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'});
        const sourceCurrentAt =
          parsedInstant !== undefined && Option.isSome(parsedInstant)
            ? DateTime.toDateUtc(parsedInstant.value)
            : undefined;
        return yield* readRecallMemoryLinks(request.config, {
          ...request.options,
          sourceCurrentAt,
          onReadState,
          onCanonicalMismatch,
          onSearchTruncated: value => observe({kind: 'memory-truncated', value}),
          onRawRows: value => observe({kind: 'rows', value}),
          onCanonicalReread: value => observe({kind: 'reread', value}),
          onCanonicalRecords: (records: readonly MemoryRecord[]) =>
            observe({
              kind: 'records',
              value: EffectArray.map(records, record => ({uri: record.uri, content: record.content})),
            }),
        });
      }
      case 'identities':
        return yield* readRecallMemoryIdentities(request.config, request.options);
    }
  });
  const result = yield* program.pipe(
    Effect.provideService(RecallEmbeddingWakePort, () =>
      Effect.sync(() => {
        maintenanceRequested = true;
      }),
    ),
    Effect.result,
  );
  return {
    protocol: 1,
    binding: recallReadyReadBinding(request),
    operation: request.operation,
    observations,
    maintenanceRequested,
    ...(Result.isSuccess(result)
      ? {outcome: 'success' as const, value: result.success}
      : {
          outcome: Schema.is(RecallReadyReadUnavailable)(result.failure)
            ? ('unavailable' as const)
            : ('failed' as const),
        }),
  } satisfies RecallReadyReadResponse;
});

const decodeRequestLine = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Union([recallReadyReadSessionRequestSchema, recallReadyReadRequestSchema])),
  {onExcessProperty: 'error'},
);

/** Bounded newline framing; a final unterminated line is the request of a one-shot parent. */
const requestLines = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const encoder = new TextEncoder();
  let pending = '';
  let pendingBytes = 0;
  const line = (text: string) => {
    pendingBytes += encoder.encode(text).byteLength;
    if (pendingBytes > RECALL_READY_READ_INPUT_BYTES)
      return Effect.fail(RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'}));
    pending += text;
    return Effect.void;
  };
  return stdio.stdin.pipe(
    Stream.decodeText,
    Stream.mapEffect(chunk =>
      Effect.gen(function* () {
        const parts = EffectString.split('\n')(chunk);
        const last = parts.pop() ?? '';
        const complete: string[] = [];
        for (const part of parts) {
          yield* line(part);
          complete.push(pending);
          pending = '';
          pendingBytes = 0;
        }
        yield* line(last);
        return complete;
      }),
    ),
    Stream.flatMap(lines => Stream.fromIterable(lines)),
    Stream.concat(Stream.suspend(() => (pending.length === 0 ? Stream.empty : Stream.make(pending)))),
  );
});

const writeResponse = (response: RecallReadyReadResponse) =>
  Effect.gen(function* () {
    const encode = (value: RecallReadyReadResponse) => new TextEncoder().encode(`${JSON.stringify(value)}\n`);
    const complete = encode(response);
    // An oversize result stays bound to its request and names its reason instead of failing opaquely.
    const bounded: RecallReadyReadResponse =
      complete.byteLength <= RECALL_READY_READ_OUTPUT_BYTES
        ? response
        : {
            protocol: response.protocol,
            binding: response.binding,
            operation: response.operation,
            observations: [],
            maintenanceRequested: response.maintenanceRequested,
            ...(response.workerMilliseconds === undefined ? {} : {workerMilliseconds: response.workerMilliseconds}),
            ...(response.workerBootMilliseconds === undefined
              ? {}
              : {workerBootMilliseconds: response.workerBootMilliseconds}),
            ...(response.sequence === undefined ? {} : {sequence: response.sequence}),
            outcome: 'failed',
            failure: 'output-limit',
          };
    const bytes = bounded === response ? complete : encode(bounded);
    yield* Schema.decodeEffect(recallReadyReadResponseSchema)(bounded);
    const stdio = yield* Stdio.Stdio;
    yield* Stream.run(Stream.make(bytes), stdio.stdout({endOnDone: false}));
  });

/**
 * Signal-transparent worker; the parent owns its process and every pipe. A one-shot parent writes one request and
 * closes stdin. A session parent writes one sequenced request line at a time and closes stdin when its call ends;
 * the worker then exits. Session requests share mapped pages, validated sources and ranking terms, keyed by the
 * content generation each read resolves, never a read result.
 */
export const recallReadyReadWorkerProgram = Effect.gen(function* () {
  const scope = makeRecallReadyWorkerScope();
  let served = 0;
  let oneShot = false;
  const lines = yield* requestLines;
  yield* Effect.acquireUseRelease(
    Effect.sync(() => activateRecallLexicalTermCache(scope.lexicalTerms)),
    () =>
      Stream.runForEach(lines, line =>
        Effect.gen(function* () {
          // A one-shot request is the only request of its process.
          if (oneShot) return yield* RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'});
          const decoded = yield* decodeRequestLine(line);
          const sequence = 'sequence' in decoded ? decoded.sequence : undefined;
          const request = 'sequence' in decoded ? decoded.request : decoded;
          oneShot = sequence === undefined;
          const workStartedAt = performance.now();
          const completed = yield* serveRecallReadyRead(request).pipe(
            Effect.provideService(RecallReadyWorkerScope, scope),
          );
          // Numbers only. performance.now() counts from process start, so at the first work start it is the boot
          // time up to and including reading the request. A reused session worker boots nothing.
          yield* writeResponse({
            ...completed,
            workerBootMilliseconds: served === 0 ? Math.round(workStartedAt * 1000) / 1000 : 0,
            workerMilliseconds: Math.round((performance.now() - workStartedAt) * 1000) / 1000,
            ...(sequence === undefined ? {} : {sequence}),
          });
          served += 1;
        }),
      ),
    deactivate => Effect.sync(deactivate),
  );
  if (served === 0) return yield* RecallReadyReadBoundaryError.make({reason: 'invalid-protocol'});
}).pipe(Effect.catchCause(() => Effect.fail(RecallReadyReadBoundaryError.make({reason: 'worker-failed'}))));
