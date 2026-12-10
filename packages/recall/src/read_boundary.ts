import {Array as EffectArray, Context, Schema} from 'effect';
import type {Effect} from 'effect';
import {assertMemoryCodeCitation, type MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import {MEMORY_RELATION_TYPES} from '@threadnote/memory/document';

const text = Schema.String.check(Schema.isMaxLength(64 * 1024));
const pathText = Schema.String.check(Schema.isMaxLength(4096));
const count = Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 4096}));
const strings = Schema.Array(text).check(Schema.isMaxLength(4096));
const optional = Schema.optionalKey;
const projects = Schema.Union([
  Schema.Struct({mode: Schema.Literal('unrestricted')}),
  Schema.Struct({mode: Schema.Literal('projectless-only')}),
  Schema.Struct({mode: Schema.Literal('deny-all')}),
  Schema.Struct({mode: Schema.Literal('allow-projects-and-projectless'), projects: strings}),
]);
const eligibility = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('pinned-hard-uri-bypass'),
    externalResources: optional(Schema.Record(Schema.String, Schema.String)),
  }),
  Schema.Struct({
    kind: Schema.Literal('candidate-policy'),
    authority: Schema.Literals(['any', 'approved-authoritative']),
    projects,
    externalResources: optional(Schema.Record(Schema.String, Schema.String)),
  }),
]);
const selectionFields = {
  allowedUriScopes: optional(strings),
  eligibility: optional(eligibility),
  limit: optional(count),
  memoryIds: optional(strings),
  project: optional(text),
  query: optional(text),
  recencyIntent: optional(Schema.Boolean),
  requiredUris: optional(strings),
  validateNow: optional(Schema.Boolean),
  workspaceScope: optional(text),
  workspaceScopeMode: optional(Schema.Literals(['hierarchy', 'sibling'])),
};
const selection = Schema.Struct(selectionFields);
const shared = {includeInactive: Schema.Boolean};
const citation = Schema.declare<MemoryCodeCitationV1>((value): value is MemoryCodeCitationV1 => {
  try {
    assertMemoryCodeCitation(value);
    return true;
  } catch {
    return false;
  }
});
const config = Schema.Struct({
  account: pathText,
  agentContextHome: pathText,
  manifestPath: optional(pathText),
  user: pathText,
});
const requestFields = {config};
/** Only embedding-space identity crosses the read boundary, never a model path or runtime. */
const vectorModel = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,127}$/)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  dimensions: Schema.Int.check(Schema.isBetween({minimum: 1, maximum: 32768})),
  promptPrefixes: optional(Schema.Struct({document: optional(text), query: optional(text)})),
});
export type RecallVectorReadModel = typeof vectorModel.Type;
export const recallSemanticPreflightSchema = Schema.Struct({
  model: vectorModel,
  readiness: Schema.Literals(['missing', 'stale', 'current', 'unknown']),
});
export type RecallSemanticPreflight = typeof recallSemanticPreflightSchema.Type;
/** Readiness of the active vector generation for one lexical generation. Only these two serve scores. */
export const RECALL_SERVABLE_VECTOR_READINESS = ['current', 'serving-older'] as const;
const RECALL_UNSERVABLE_VECTOR_READINESS = ['missing', 'stale', 'corrupt'] as const;
export const RECALL_VECTOR_READINESS = [
  ...RECALL_SERVABLE_VECTOR_READINESS,
  ...RECALL_UNSERVABLE_VECTOR_READINESS,
] as const;
export type RecallVectorReadiness = (typeof RECALL_VECTOR_READINESS)[number];
export const recallVectorReadinessSchema = Schema.Literals(RECALL_VECTOR_READINESS);
export function isServableVectorReadiness(
  readiness: string,
): readiness is (typeof RECALL_SERVABLE_VECTOR_READINESS)[number] {
  return EffectArray.some(RECALL_SERVABLE_VECTOR_READINESS, servable => servable === readiness);
}
/** Maximum masked URIs of a `serving-older` read after group extension; a larger mask is `stale`. */
export const RECALL_MASKED_READ_MAX_URIS = 256;
export const recallVectorReadStateSchema = Schema.Struct({
  chunkCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  generation: text,
  authorizationKey: text,
  corpusGeneration: optional(text),
  /** Present only when an older generation serves: URIs it must not score, bound to a lexical generation. */
  mask: optional(
    Schema.Struct({
      contentGeneration: text,
      uris: Schema.Array(text).check(Schema.isMaxLength(RECALL_MASKED_READ_MAX_URIS)),
    }),
  ),
});
export type RecallVectorReadState = typeof recallVectorReadStateSchema.Type;
export const recallVectorQueryStateSchema = Schema.Union([
  Schema.Struct({
    readiness: Schema.Literals(RECALL_SERVABLE_VECTOR_READINESS),
    corpusGeneration: text,
    state: recallVectorReadStateSchema,
  }),
  Schema.Struct({
    readiness: Schema.Literals([...RECALL_UNSERVABLE_VECTOR_READINESS, 'lexical-unavailable']),
    corpusGeneration: optional(text),
  }),
]);
const statusFields = {
  databasePath: pathText,
  documentCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  skippedOversizedDocumentCount: optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
};
export const recallIndexStatusReadSchema = Schema.Union([
  Schema.Struct({...statusFields, ready: Schema.Literal(true), generation: text, reason: optional(text)}),
  Schema.Struct({...statusFields, ready: Schema.Literal(false), generation: optional(text), reason: text}),
]);
const vectorOptions = {model: vectorModel, corpusGeneration: optional(text)};

const sectionsFields = {
  allowExactRescue: Schema.Boolean,
  allowSemanticRescue: optional(Schema.Boolean),
  allowedUriScopes: optional(strings),
  eligibility: optional(eligibility),
  feedbackQuery: text,
  includeInactive: Schema.Boolean,
  limit: count,
  minimumScore: optional(Schema.Finite),
  memoryRefs: optional(Schema.Array(text).check(Schema.isMaxLength(8))),
  preferredUriScopes: optional(strings),
  project: optional(text),
  query: text,
  queryVariants: optional(strings),
  relationTypes: optional(Schema.Array(Schema.Literals(MEMORY_RELATION_TYPES))),
  seedUris: optional(strings),
  workspaceBranch: optional(text),
  workspaceScope: optional(text),
};
export const recallReadySectionsSemanticSchema = Schema.Struct({
  corpusGeneration: optional(text),
  scores: optional(Schema.Array(Schema.Tuple([text, Schema.Finite])).check(Schema.isMaxLength(4096))),
  warning: optional(text),
});
const rerankerScores = Schema.Array(
  Schema.Tuple([Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)), Schema.Finite]),
).check(Schema.isMaxLength(4096));
/** Baseline also carries completed parent model evidence, so refinement stays one compact worker read. */
export const recallReadySectionsOptionsSchema = Schema.Union([
  Schema.Struct({
    ...sectionsFields,
    mode: Schema.Literal('baseline'),
    candidateUris: optional(strings),
    semanticPreflightModel: optional(vectorModel),
    exact: optional(Schema.Struct({terms: strings, uriScopes: strings, limitPerTerm: count})),
    semantic: optional(recallReadySectionsSemanticSchema),
    rerankerScores: optional(rerankerScores),
  }),
  Schema.Struct({
    ...sectionsFields,
    mode: Schema.Literal('closing'),
    candidateUris: strings,
    semantic: recallReadySectionsSemanticSchema,
    rerankerScores,
  }),
]);
export type RecallReadySectionsOptions = typeof recallReadySectionsOptionsSchema.Type;

/** Closed private transport. No refresh, authorization-defer marker or executable callback is representable. */
export const recallReadyReadRequestSchema = Schema.Union([
  Schema.Struct({...requestFields, operation: Schema.Literal('sections'), options: recallReadySectionsOptionsSchema}),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('memory-connections'),
    options: Schema.Struct({
      allowedUriScopes: strings,
      eligibility: optional(eligibility),
      includeHistorical: optional(Schema.Boolean),
      limit: optional(count),
      memoryRefs: Schema.Array(text).check(Schema.isMaxLength(8), Schema.isMinLength(1)),
      relationTypes: optional(Schema.Array(Schema.Literals(MEMORY_RELATION_TYPES))),
      now: text,
    }),
  }),
  Schema.Struct({...requestFields, operation: Schema.Literal('status'), options: Schema.Struct(shared)}),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('generation'),
    options: Schema.Struct({includeInactive: Schema.Literal(false)}),
  }),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('vector-readiness'),
    options: Schema.Struct({
      model: vectorModel,
      corpusGeneration: text,
      authorizationKey: optional(text),
    }),
  }),
  Schema.Struct({...requestFields, operation: Schema.Literal('vector-state'), options: Schema.Struct(vectorOptions)}),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('vector-scores'),
    options: Schema.Struct({
      ...vectorOptions,
      state: recallVectorReadStateSchema,
      queryVector: optional(Schema.Array(Schema.Finite).check(Schema.isMaxLength(32768))),
      allowedUriScopes: optional(strings),
      eligibility: optional(eligibility),
      limit: optional(count),
    }),
  }),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('data'),
    options: Schema.Struct({...shared, ...selectionFields}),
  }),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('batch'),
    options: Schema.Struct({...shared, selections: Schema.Array(selection).check(Schema.isMaxLength(128))}),
  }),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('exact'),
    options: Schema.Struct({
      ...shared,
      eligibility: optional(eligibility),
      limitPerTerm: optional(count),
      terms: strings,
      uriScopes: strings,
    }),
  }),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('code-links'),
    options: Schema.Struct({
      ...shared,
      allowedUriScopes: optional(strings),
      anchors: Schema.Array(citation).check(Schema.isMaxLength(8)),
      eligibility: optional(eligibility),
      limit: optional(count),
      project: optional(text),
      workspaceScope: optional(text),
      workspaceScopeMode: optional(Schema.Literals(['hierarchy', 'sibling'])),
    }),
  }),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('memory-links'),
    options: Schema.Struct({
      ...shared,
      allowedUriScopes: optional(strings),
      directions: optional(Schema.Array(Schema.Literals(['incoming', 'outgoing']))),
      eligibility: optional(eligibility),
      limit: optional(count),
      limitPerSeed: optional(count),
      memorySeeds: Schema.Array(Schema.Struct({memoryId: text, requestedOrdinal: count})),
      relationTypes: optional(Schema.Array(Schema.Literals(MEMORY_RELATION_TYPES))),
      sourceCurrentAt: optional(text),
      witnessedSources: optional(Schema.Array(Schema.Struct({memoryId: text, requestedOrdinal: count, uri: text}))),
    }),
  }),
  Schema.Struct({
    ...requestFields,
    operation: Schema.Literal('identities'),
    options: Schema.Struct({allowedUriScopes: strings, memoryIds: strings, validateNow: optional(Schema.Boolean)}),
  }),
]);
export type RecallReadyReadRequest = typeof recallReadyReadRequestSchema.Type;

const observation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('state'),
    value: Schema.Struct({
      freshness: Schema.Literals(['current', 'stale']),
      maintenance: Schema.Literals(['unneeded', 'queued', 'unavailable']),
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal('query'),
    selectionOrdinal: optional(count),
    value: Schema.Struct({postingRows: Schema.Int, postingStatements: Schema.Int, queryTerms: Schema.Int}),
  }),
  Schema.Struct({kind: Schema.Literals(['mismatch', 'code-truncated', 'reread', 'rows']), value: Schema.Int}),
  Schema.Struct({kind: Schema.Literal('memory-truncated'), value: Schema.Array(count)}),
  Schema.Struct({
    kind: Schema.Literal('records'),
    value: Schema.Array(Schema.Struct({uri: text, content: Schema.String})).check(Schema.isMaxLength(4096)),
  }),
]);
export type RecallReadyReadObservation = typeof observation.Type;
export const recallReadyReadResponseSchema = Schema.Struct({
  protocol: Schema.Literal(1),
  binding: Schema.String,
  operation: Schema.Literals([
    'sections',
    'data',
    'batch',
    'exact',
    'code-links',
    'memory-links',
    'memory-connections',
    'identities',
    'status',
    'generation',
    'vector-readiness',
    'vector-state',
    'vector-scores',
  ]),
  outcome: Schema.Literals(['success', 'unavailable', 'failed']),
  /** A failed worker names a closed transport reason only when it can bind one to the request. */
  failure: optional(Schema.Literal('output-limit')),
  maintenanceRequested: Schema.Boolean,
  observations: Schema.Array(observation).check(Schema.isMaxLength(1024)),
  value: optional(Schema.Unknown),
  /** Worker-measured work time in milliseconds. A number only; an older worker omits it. */
  workerMilliseconds: optional(Schema.Finite),
  /** Worker-measured time from process start to the start of its work. A number only. */
  workerBootMilliseconds: optional(Schema.Finite),
  /** A session response repeats its request's sequence; a one-shot response omits it. */
  sequence: optional(Schema.Int),
});
export type RecallReadyReadResponse = typeof recallReadyReadResponseSchema.Type;

/** One request line of a worker session. Lines without a sequence are one-shot requests. */
export const recallReadyReadSessionRequestSchema = Schema.Struct({
  sequence: Schema.Int,
  request: recallReadyReadRequestSchema,
});

/** Parent-side durations of one owned worker read. Numbers only; never part of the wire protocol. */
export interface RecallReadyReadTiming {
  readonly commandMilliseconds: number;
  readonly decodeMilliseconds: number;
  readonly workerBootMilliseconds?: number;
  readonly workerMilliseconds?: number;
}
/** A boundary may attach its measured timing to the response it returns. */
export type RecallReadyReadResult = RecallReadyReadResponse & {readonly timing?: RecallReadyReadTiming};

/** Transport failures contain enums only; private request/stdout/stderr never become errors or diagnostics. */
export class RecallReadyReadBoundaryError extends Schema.TaggedError<
  RecallReadyReadBoundaryError,
  {readonly brand: unique symbol}
>()('RecallReadyReadBoundaryError', {
  reason: Schema.Literals([
    'budget-exhausted',
    'input-limit',
    'output-limit',
    'invalid-protocol',
    'worker-failed',
    'cleanup-unconfirmed',
  ]),
}) {}

/** Optional application port: maintenance and the worker itself keep the direct implementation. */
export class RecallReadyReadBoundary extends Context.Service<
  RecallReadyReadBoundary,
  {
    readonly read: (
      request: RecallReadyReadRequest,
    ) => Effect.Effect<RecallReadyReadResult, RecallReadyReadBoundaryError>;
  }
>()('@threadnote/recall/read_boundary/RecallReadyReadBoundary') {}
