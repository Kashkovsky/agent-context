import {SecureRandom} from 'effect/crypto';
import {semanticHostSelection} from './host_catalog.js';
import {Array as EffectArray, Clock, Effect, FileSystem, Path, Schema, String as EffectString} from 'effect';
import {Evidence, Observation, observationKey, type QueryOutcome} from '@threadnote/semantic/contracts';
import {createQuerySnapshot, queryPage, type Continuation, type QuerySnapshot} from '@threadnote/semantic/views';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {runtimePlatform} from '@threadnote/platform/system';
import {
  makeReadDeadline,
  ReadDeadlineExceeded,
  readDeadlineRemaining,
  withinReadDeadline,
} from '@threadnote/platform/read_deadline';
import {
  semanticAgentQueryKey,
  semanticProviderNotRunning,
  semanticReadinessLimits,
  type SemanticAgentEndpointQuery,
  type SemanticAgentQueryResult,
  type SemanticReadinessSource,
} from './agent_query_protocol.js';
import type {SemanticStartupControl} from './readiness_jobs.js';
import type {makeSemanticCoordinator} from './coordinator.js';
import {readBounded} from './fingerprint.js';
import {isLspRetirementCode, LspFault} from './lsp_transport.js';
import {SemanticSessionFault, type SemanticLanguage} from './provider.js';
import {SemanticProviderNotRunning} from './source_evidence.js';

interface RetainedQuery {
  readonly binding: string;
  readonly snapshot: QuerySnapshot;
  readonly bytes: number;
  readonly createdAt: number;
  lastUsed: number;
}
interface AgentQueryAttachment {
  readonly kind: 'buffer' | 'reuse-disk';
  readonly observation: Observation;
}

/** Name the slow stage and the next step: a provider that was still loading needs readiness, not a retry. */
const semanticQueryTimeout = (loading: boolean) => ({
  version: 1 as const,
  status: 'timeout' as const,
  reason: loading
    ? 'The semantic provider did not finish loading the project for this file within the query deadline; run semantic_readiness start for this file, wait until it reports ready, then retry the query'
    : `The semantic provider did not answer within the query deadline; retry with a larger request.milliseconds (at most ${semanticReadinessLimits.maxQueryMilliseconds})`,
  evidence: null,
});

/** Saved-disk sessions are host-owned and remain in the existing coordinator between CLI invocations. */
export const makeSemanticAgentDiskQueries = Effect.fn('semantic.agentDiskQueries')(function* (
  coordinator: Pick<Effect.Success<ReturnType<typeof makeSemanticCoordinator>>, 'observe' | 'attach' | 'use'>,
  worktree: string,
  runtimeIdentity: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const clock = yield* Clock.Clock;
  const namespace = sha256HexSync(yield* crypto.randomBytes(32));
  const store = makeSemanticAgentQueryStore(namespace, (observation, milliseconds) =>
    coordinator.observe(observation, milliseconds),
  );
  const root = yield* path.fromFileUrl(new URL(worktree));
  const repository = sha256HexSync(worktree);
  const owner = 'agent-disk:' + sha256HexSync(namespace);
  const diskViewId = (request: Pick<SemanticAgentEndpointQuery, 'project' | 'language' | 'environment'>) =>
    sha256HexSync(JSON.stringify([request.project, request.language, request.environment ?? null]));
  const attachDisk = Effect.fn('semantic.attachAgentDisk')(function* (
    request: Pick<SemanticAgentEndpointQuery, 'project' | 'uri' | 'language' | 'environment'>,
    file: string,
    control?: SemanticStartupControl,
    expectedContent?: string,
    existingOnly = false,
    queryRemaining?: Effect.Effect<number, LspFault>,
    reuseReadyDiskQuery = false,
  ) {
    const project = yield* path.fromFileUrl(new URL(request.project));
    if (
      !(project === root || EffectString.startsWith(root + path.sep)(project)) ||
      !EffectString.startsWith(project + path.sep)(file) ||
      EffectString.split(path.sep)(file).includes('.git') ||
      (yield* fs.realPath(project)) !== project ||
      (yield* fs.realPath(file)) !== file
    )
      return yield* SemanticSessionFault.make({reason: 'stale'});
    const bytes = yield* readBounded(file, 4 * 1024 * 1024);
    const text = yield* Effect.try({
      try: () => new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes),
      catch: () => LspFault.make({code: 'protocol'}),
    });
    const provider = semanticHostSelection[request.language].provider;
    if (expectedContent !== undefined && sha256HexSync(bytes) !== expectedContent)
      return yield* SemanticSessionFault.make({reason: 'stale'});
    const seed: Observation = {
      version: 1,
      repository,
      worktree,
      project: request.project,
      configuration: EffectString.repeat(64)('0'),
      toolchain: EffectString.repeat(64)('0'),
      provider: {id: provider, version: 'host-unbound', generation: 0},
      view: {
        kind: 'disk',
        id: diskViewId(request),
        owner,
        epoch: 0,
      },
      uri: request.uri,
      content: sha256HexSync(bytes),
      documentVersion: null,
      projectEpoch: 0,
    };
    return yield* coordinator.attach(
      seed,
      text,
      request.language,
      request.environment,
      control,
      existingOnly,
      queryRemaining,
      reuseReadyDiskQuery,
    );
  });
  const query = Effect.fn('semantic.agentDiskQuery')(function* (
    request: SemanticAgentEndpointQuery,
    existing?: AgentQueryAttachment,
    queryRemaining?: Effect.Effect<number, LspFault>,
    stage?: {loading: boolean},
  ) {
    if (
      request.worktree !== worktree ||
      request.query !== semanticAgentQueryKey(runtimeIdentity, request.profile, request)
    )
      return {
        version: 1 as const,
        status: 'invalid-request' as const,
        reason: 'Query does not match this authenticated coordinator scope',
        evidence: null,
      };
    const reuse = existing?.kind === 'reuse-disk' ? existing.observation : undefined;
    if (
      reuse &&
      (request.operation !== 'definition' ||
        request.position === undefined ||
        request.cursor !== undefined ||
        request.view !== undefined ||
        request.environment !== undefined ||
        semanticHostSelection[request.language].provider !== 'typescript-native' ||
        reuse.provider.id !== 'typescript-native' ||
        reuse.repository !== repository ||
        reuse.worktree !== worktree ||
        reuse.project !== request.project ||
        reuse.uri !== request.uri ||
        reuse.view.kind !== 'disk' ||
        reuse.view.owner !== owner ||
        reuse.view.id !== diskViewId(request) ||
        reuse.view.epoch !== 0 ||
        reuse.documentVersion !== null)
    )
      return yield* SemanticSessionFault.make({reason: 'conflict'});
    const budget = {maxItems: request.maxItems, maxBytes: request.maxBytes};
    if (request.cursor)
      return yield* store.page(request.query, request.cursor.snapshot, budget, request.milliseconds, request.cursor);
    const project = yield* path.fromFileUrl(new URL(request.project));
    const file = yield* path.fromFileUrl(new URL(request.uri));
    const canonicalSource = Effect.gen(function* () {
      return (
        (project === root || EffectString.startsWith(root + path.sep)(project)) &&
        EffectString.startsWith(project + path.sep)(file) &&
        !EffectString.split(path.sep)(file).includes('.git') &&
        (yield* fs.realPath(project)) === project &&
        (yield* fs.realPath(file)) === file
      );
    });
    if (!reuse && !(yield* canonicalSource))
      return {
        version: 1 as const,
        status: 'invalid-request' as const,
        reason: 'Source is outside this canonical project or uses an unsupported link',
        evidence: null,
      };
    if (stage && !existing) stage.loading = true;
    const attached =
      existing ??
      (yield* attachDisk(
        request,
        file,
        undefined,
        undefined,
        request.attachOnly === true,
        queryRemaining,
        !request.attachOnly &&
          ((request.language === 'java' &&
            (request.operation === 'definition' || request.operation === 'references')) ||
            (request.language === 'rust' && request.operation === 'definition')),
      ).pipe(Effect.catchIf(Schema.is(SemanticProviderNotRunning), () => Effect.succeed(null))));
    if (attached === null) return structuredClone(semanticProviderNotRunning);
    if (stage) stage.loading = false;
    const operationBudget = queryRemaining ?? Effect.succeed(request.milliseconds);
    const outcome = yield* coordinator.use(
      attached.observation,
      yield* operationBudget,
      api => {
        if (reuse)
          return Effect.gen(function* () {
            const staleSource = () => SemanticSessionFault.make({reason: 'stale'});
            const verifySource = Effect.gen(function* () {
              if (
                !(yield* canonicalSource) ||
                sha256HexSync(yield* readBounded(file, 4 * 1024 * 1024)) !== reuse.content
              )
                return yield* staleSource();
            }).pipe(Effect.mapError(staleSource));
            yield* verifySource;
            const current = yield* api.observation(reuse.uri);
            const key = observationKey(reuse);
            if (!current || observationKey(current) !== key) return yield* staleSource();
            const queried = yield* api
              .query('definition', reuse, request.position, request.milliseconds)
              .pipe(Effect.result);
            if (
              queried._tag === 'Failure' &&
              Schema.is(LspFault)(queried.failure) &&
              isLspRetirementCode(queried.failure.code)
            )
              return yield* queried.failure;
            yield* verifySource;
            if (queried._tag === 'Failure') return yield* Effect.fail(queried.failure);
            const result = queried.success;
            if (
              result.status === 'ok' &&
              (result.evidence.basis !== 'semantic' || observationKey(result.evidence.observation) !== key)
            )
              return yield* staleSource();
            return result;
          });
        return request.operation === 'diagnostics'
          ? Effect.gen(function* () {
              const snapshot = yield* api.diagnostics(attached.observation, yield* operationBudget);
              if (snapshot.evidence === undefined)
                return {
                  version: 1 as const,
                  status: 'unsupported' as const,
                  reason: 'Provider does not publish observation-bound diagnostic coverage',
                  evidence: null,
                };
              const observed = yield* Schema.decodeEffect(Observation)(snapshot.observation).pipe(
                Effect.mapError(() => SemanticSessionFault.make({reason: 'provider'})),
              );
              const evidence = yield* Schema.decodeEffect(Evidence)(snapshot.evidence).pipe(
                Effect.mapError(() => SemanticSessionFault.make({reason: 'provider'})),
              );
              if (evidence.basis !== 'semantic') return yield* SemanticSessionFault.make({reason: 'provider'});
              if (
                observationKey(observed) !== observationKey(attached.observation) ||
                observationKey(evidence.observation) !== observationKey(observed)
              )
                return yield* SemanticSessionFault.make({reason: 'stale'});
              return {
                version: 1 as const,
                status: 'ok' as const,
                evidence: {...evidence, scope: 'document:' + sha256HexSync(observed.uri)},
                // Public reads retain the full current set, independently of delivery deltas.
                items: EffectArray.map(snapshot.items, item => ({
                  id: item.id,
                  range: {
                    start: {line: item.range.start.line, character: item.range.start.character},
                    end: {line: item.range.end.line, character: item.range.end.character},
                  },
                  code: item.code,
                  category: item.category,
                  message: item.message,
                })),
              };
            })
          : api.query(request.operation, attached.observation, request.position, request.milliseconds);
      },
      request.attachOnly === true ? 'attach-read' : undefined,
    );
    if (outcome.status !== 'ok') return outcome;
    const javaBufferSymbols =
      runtimePlatform === 'win32' &&
      request.language === 'java' &&
      request.operation === 'symbols' &&
      existing?.kind === 'buffer' &&
      request.view !== undefined &&
      existing.observation.provider.id === 'jdtls' &&
      existing.observation.view.kind === 'overlay';
    if (
      javaBufferSymbols &&
      (outcome.evidence.basis !== 'semantic' ||
        observationKey(outcome.evidence.observation) !== observationKey(existing.observation))
    )
      return stale();
    if (!javaBufferSymbols && (existing?.kind === 'buffer' || request.view !== undefined)) {
      // Owned buffers also require a fresh coordinator observation; their bound view can outlive configuration drift.
      const now = yield* Clock.currentTimeMillis;
      const snapshot = yield* Effect.try({
        try: () => store.retain(request.query, outcome, now),
        catch: () => LspFault.make({code: 'capacity'}),
      });
      if (!snapshot)
        return {
          version: 1 as const,
          status: 'budget-exceeded' as const,
          reason:
            'Complete provider result exceeds the bounded retained-query capacity; no partial set was substituted',
          evidence: null,
        };
      return yield* store.page(request.query, snapshot.id, budget, request.milliseconds);
    }
    // Java closes the runtime and source checks before packing. The endpoint still checks the buffer grant.
    return yield* store.retainAndFirstPage(request.query, outcome, budget, clock.currentTimeMillisUnsafe());
  });
  return {
    attachDisk: (seed: Observation, text: string, language: SemanticLanguage, environment?: string) =>
      Effect.gen(function* () {
        const fixed = yield* Schema.decodeEffect(Observation)(seed);
        if (
          fixed.worktree !== worktree ||
          fixed.view.kind !== 'disk' ||
          fixed.provider.id !== semanticHostSelection[language].provider ||
          sha256HexSync(text) !== fixed.content
        )
          return yield* SemanticSessionFault.make({reason: 'conflict'});
        const file = yield* path.fromFileUrl(new URL(fixed.uri));
        return yield* attachDisk(
          {project: fixed.project, uri: fixed.uri, language, environment},
          file,
          undefined,
          fixed.content,
        );
      }),
    capture: (request: SemanticReadinessSource) =>
      Effect.gen(function* () {
        const project = yield* path.fromFileUrl(new URL(request.project));
        const file = yield* path.fromFileUrl(new URL(request.uri));
        if (
          request.worktree !== worktree ||
          !(project === root || EffectString.startsWith(root + path.sep)(project)) ||
          !EffectString.startsWith(project + path.sep)(file) ||
          EffectString.split(path.sep)(file).includes('.git') ||
          (yield* fs.realPath(project)) !== project ||
          (yield* fs.realPath(file)) !== file
        )
          return yield* SemanticSessionFault.make({reason: 'stale'});
        return sha256HexSync(yield* readBounded(file, 4 * 1024 * 1024));
      }),
    prepare: (request: SemanticReadinessSource, content: string, control: SemanticStartupControl) =>
      Effect.gen(function* () {
        const file = yield* path.fromFileUrl(new URL(request.uri));
        return (yield* attachDisk(request, file, control, content)).observation;
      }),
    query: (request: SemanticAgentEndpointQuery, existing?: AgentQueryAttachment) =>
      Effect.suspend(() => {
        // A deadline that expires during the attach means the provider was still loading the project.
        const stage = {loading: false};
        return Effect.gen(function* () {
          if (
            request.language !== 'java' ||
            request.operation !== 'diagnostics' ||
            request.attachOnly ||
            existing ||
            request.view ||
            request.cursor
          )
            return yield* query(request, existing, undefined, stage).pipe(Effect.timeoutOption(request.milliseconds));
          const deadline = yield* makeReadDeadline(request.milliseconds);
          const remaining = readDeadlineRemaining(deadline).pipe(
            Effect.filterOrElse(
              milliseconds => milliseconds > 0,
              () => LspFault.make({code: 'timeout'}),
            ),
          );
          return yield* withinReadDeadline(deadline, query(request, existing, remaining, stage)).pipe(
            Effect.asSome,
            Effect.catchIf(Schema.is(ReadDeadlineExceeded), () => Effect.succeedNone),
          );
        }).pipe(
          // A reused-observation definition keeps its timeout fault: the context query fails as a whole.
          Effect.catchIf(
            error => existing?.kind !== 'reuse-disk' && Schema.is(LspFault)(error) && error.code === 'timeout',
            () => Effect.succeedNone,
          ),
          Effect.map(result => (result._tag === 'Some' ? result.value : semanticQueryTimeout(stage.loading))),
        );
      }),
    prune: store.prune,
    observe: (observation: Observation, milliseconds: number, purpose?: 'context-close') =>
      observation.worktree === worktree && observation.view.kind === 'disk' && observation.view.owner === owner
        ? coordinator.observe(observation, milliseconds, purpose)
        : Effect.fail(SemanticSessionFault.make({reason: 'conflict'})),
    status: store.status,
  };
});
export const semanticAgentQueryLimits = {
  maxSnapshots: 32,
  maxSnapshotBytes: 8 * 1024 * 1024,
  maxRetainedBytes: 16 * 1024 * 1024,
  ttlMilliseconds: 600000,
} as const;
const stale = (): SemanticAgentQueryResult => ({
  version: 1,
  status: 'stale',
  reason: 'Query snapshot expired, changed or is unavailable in this scope',
  evidence: null,
});

/** One coordinator owns this bounded, volatile cache. Cursors never contain or supply result items. */
export function makeSemanticAgentQueryStore<R>(
  namespace: string,
  observe: (observation: Observation, milliseconds: number) => Effect.Effect<Observation | undefined, unknown, R>,
) {
  const entries = new Map<string, RetainedQuery>();
  let sequence = 0;
  let retainedBytes = 0;
  const drop = (id: string) => {
    const entry = entries.get(id);
    if (entry) {
      entries.delete(id);
      retainedBytes -= entry.bytes;
    }
  };
  const prune = (now: number) => {
    for (const [id, entry] of entries) {
      if (now - entry.createdAt >= semanticAgentQueryLimits.ttlMilliseconds || now < entry.createdAt) drop(id);
    }
  };
  const retain = (binding: string, outcome: Extract<QueryOutcome, {status: 'ok'}>, now: number) => {
    prune(now);
    if (sequence >= Number.MAX_SAFE_INTEGER) return undefined;
    const snapshot = createQuerySnapshot({
      id: sha256HexSync(JSON.stringify([namespace, sequence + 1])),
      query: binding,
      evidence: outcome.evidence,
      items: outcome.items,
    });
    // Bounds describe serialized retained data; the finite entry count also bounds per-object bookkeeping.
    const entry = {binding, snapshot, createdAt: now, lastUsed: now};
    const bytes =
      new TextEncoder().encode(
        JSON.stringify({
          ...entry,
          createdAt: Number.MAX_SAFE_INTEGER,
          lastUsed: Number.MAX_SAFE_INTEGER,
          bytes: Number.MAX_SAFE_INTEGER,
        }),
      ).length + snapshot.id.length;
    if (bytes > semanticAgentQueryLimits.maxSnapshotBytes) return undefined;
    while (
      entries.size >= semanticAgentQueryLimits.maxSnapshots ||
      retainedBytes + bytes > semanticAgentQueryLimits.maxRetainedBytes
    ) {
      let oldest: readonly [string, RetainedQuery] | undefined;
      for (const entry of entries) if (!oldest || entry[1].lastUsed < oldest[1].lastUsed) oldest = entry;
      if (!oldest) return undefined;
      drop(oldest[0]);
    }
    sequence++;
    entries.set(snapshot.id, {...entry, bytes});
    retainedBytes += bytes;
    return snapshot;
  };
  const projectPage = (
    entry: RetainedQuery,
    current: Observation,
    binding: string,
    budget: {readonly maxItems: number; readonly maxBytes: number},
    now: number,
    cursor?: Continuation,
  ): SemanticAgentQueryResult => {
    const result = queryPage(entry.snapshot, current, binding, budget, cursor);
    if (result.status === 'page') {
      entry.lastUsed = now;
      return result.page;
    }
    if (result.status === 'stale') {
      drop(entry.snapshot.id);
      return stale();
    }
    return {
      version: 1 as const,
      status: result.status === 'invalid-cursor' ? ('invalid-cursor' as const) : ('budget-exceeded' as const),
      reason:
        result.status === 'invalid-cursor'
          ? 'Continuation does not identify this immutable query'
          : 'Requested page cannot fit its mandatory metadata and items',
      evidence: null,
    };
  };
  // Only the actual completed query path uses this route; continuations always re-observe below.
  const retainAndFirstPage = (
    binding: string,
    outcome: Extract<QueryOutcome, {status: 'ok'}>,
    budget: {readonly maxItems: number; readonly maxBytes: number},
    now: number,
  ) =>
    Effect.suspend(() => {
      let snapshot: ReturnType<typeof retain>;
      try {
        snapshot = retain(binding, outcome, now);
      } catch {
        return Effect.fail(LspFault.make({code: 'capacity'}));
      }
      // Retain and pure page projection share this synchronous continuation, with no intervening work.
      return Effect.succeed(
        snapshot
          ? projectPage(entries.get(snapshot.id)!, snapshot.evidence.observation, binding, budget, now)
          : {
              version: 1 as const,
              status: 'budget-exceeded' as const,
              reason:
                'Complete provider result exceeds the bounded retained-query capacity; no partial set was substituted',
              evidence: null,
            },
      );
    });
  const page = Effect.fn('semantic.agentQueryPage')(function* (
    binding: string,
    snapshotId: string,
    budget: {readonly maxItems: number; readonly maxBytes: number},
    milliseconds: number,
    cursor?: Continuation,
  ) {
    let now = yield* Clock.currentTimeMillis;
    prune(now);
    const entry = entries.get(snapshotId);
    if (!entry || entry.binding !== binding) return stale();
    const current = yield* observe(entry.snapshot.evidence.observation, milliseconds);
    now = yield* Clock.currentTimeMillis;
    prune(now);
    if (!current || entries.get(snapshotId) !== entry) {
      drop(snapshotId);
      return stale();
    }
    return projectPage(entry, current, binding, budget, now, cursor);
  });
  return {
    retain,
    retainAndFirstPage,
    page,
    prune,
    clear: () => {
      entries.clear();
      retainedBytes = 0;
    },
    status: () => ({snapshots: entries.size, retainedBytes}),
  };
}
