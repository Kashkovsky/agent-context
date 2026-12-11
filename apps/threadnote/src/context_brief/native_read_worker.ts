import {Array as EffectArray, Cause, Clock, Effect, Option, Schema, Stdio, Stream} from 'effect';
import * as EffectString from 'effect/String';
import {
  CommandCleanupUnconfirmed,
  CommandExecutor,
  CommandSpawnFailed,
  type CommandOptions,
} from '@threadnote/platform/command';
import {makeReadDeadline, ReadDeadlineExceeded, readDeadlineRemaining} from '@threadnote/platform/read_deadline';
import {CodeGraphScopeRoutingError} from '@threadnote/graph/scope/routing';
import {retrieveContextBriefGraphEvidence, type ContextBriefGraphReadBudget} from '@threadnote/context/graph/evidence';
import {retrieveContextBriefSourceEvidence} from '@threadnote/context/graph/source_evidence';
import {
  retrieveSemanticContextSourceEvidence,
  retrieveSemanticContextSymbol,
  filterSemanticContextMemory,
} from '@threadnote/context/compiler';
import {
  mergeContextBriefMemoryEvidence,
  unavailableContextBriefCodeLinkedMemoryEvidence,
} from '@threadnote/context/memory-evidence';
import {validateContextBriefMemoryCitations} from '@threadnote/context/citation_validation';
import {readNavigationEvidenceWithMemory} from './navigation_memory.js';
import {
  selectVerifiedProcedureEvidence,
  type VerifiedProcedureCoverageGap,
} from '@threadnote/context/procedure/selection';
import {applicationLayerWithCommands} from '../effect/runtime.js';
import {retrieveContextBriefCodeLinkedMemoryEvidence} from './memory_evidence.js';
import {loadPublishedProcedureCandidates} from '../procedure/repository.js';
import {
  CONTEXT_BRIEF_NATIVE_READ_INPUT_BYTES,
  CONTEXT_BRIEF_NATIVE_READ_OUTPUT_BYTES,
  CONTEXT_BRIEF_NATIVE_READ_STATUS_PROGRESS,
  CONTEXT_BRIEF_NATIVE_READ_STATUS_READY_PROGRESS,
  contextBriefNativeReadBinding,
  contextBriefNativeReadRequestSchema,
  contextBriefNativeReadResponseSchema,
  ContextBriefNativeReadFailed,
  encodeContextBriefScopedReadyProgress,
  type ContextBriefNativeReadRequest,
  type ContextBriefNativeReadResponse,
  type ContextBriefNativeSemanticState,
} from './native_read_boundary.js';
import type {ReadDeadline} from '@threadnote/platform/read_deadline';

/** Every nested Git command stays inside the parent's owned process group. */
export function nativeContextReadCommands(
  inner: ReturnType<typeof CommandExecutor.of>,
  deadline: ReadDeadline,
  observeCleanupFailure: () => void = () => {},
) {
  const unavailable = () =>
    CommandSpawnFailed.make({
      args: [],
      executable: '<context-read>',
      message: 'Command unavailable in a bounded context read.',
      cause: undefined,
    });
  const prepare = Effect.fn('contextBrief.prepareOwnedCommand')(function* (
    executable: string,
    args: readonly string[],
    options?: CommandOptions,
  ) {
    const remaining = yield* readDeadlineRemaining(deadline);
    if (remaining <= 0) return yield* unavailable();
    const name = EffectString.toLowerCase(
      EffectString.split('/')(EffectString.replaceAll('\\', '/')(executable)).at(-1) ?? '',
    );
    if (name !== 'git' && name !== 'git.exe') return yield* unavailable();
    // Cached status may try to start a persistent fsmonitor. Read requests cannot own that daemon.
    if (args.includes('fsmonitor--daemon')) return yield* unavailable();
    const safeArgs = EffectArray.map(args, (arg, index) =>
      index > 0 && args[index - 1] === '-c' && EffectString.startsWith('core.fsmonitor=')(arg)
        ? 'core.fsmonitor=false'
        : arg,
    );
    return {
      args: ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...safeArgs],
      options: {
        ...options,
        detached: false,
        forceKillAfterMilliseconds: 0,
        sensitiveOutput: true,
        verifyOwnedProcessExit: 'leader' as const,
        timeoutMs: Math.max(
          1,
          Math.min(options?.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : remaining, remaining),
        ),
      },
    };
  });
  const observe = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.onError(cause => {
        if (Option.isSome(Cause.findErrorOption(cause).pipe(Option.filter(Schema.is(CommandCleanupUnconfirmed)))))
          observeCleanupFailure();
        return Effect.void;
      }),
    );
  return CommandExecutor.of({
    execute: (executable, args, options) =>
      Effect.gen(function* () {
        const owned = yield* prepare(executable, args, options);
        return yield* observe(inner.execute(executable, owned.args, owned.options));
      }),
    ...(inner.executeBytes === undefined
      ? {}
      : {
          executeBytes: (executable: string, args: readonly string[], options?: CommandOptions) =>
            Effect.gen(function* () {
              const owned = yield* prepare(executable, args, options);
              return yield* observe(inner.executeBytes!(executable, owned.args, owned.options));
            }),
        }),
    executeStreaming: () => Effect.die('Streaming commands are unavailable in bounded context reads.'),
    spawnDetached: () => Effect.succeed(false),
  });
}

/**
 * The worker's deadlines start when the parent dispatched the request, not when this worker started: the time spent
 * to start the worker and read stdin is already gone from the parent's deadlines. A clock that reads earlier than the
 * dispatch counts as no elapsed time.
 */
export const nativeReadWorkerDeadlines = Effect.fn('contextBrief.nativeReadWorkerDeadlines')(function* (
  request: ContextBriefNativeReadRequest,
) {
  const elapsed =
    request.dispatchedAt === undefined ? 0 : Math.max(0, (yield* Clock.currentTimeMillis) - request.dispatchedAt);
  const base =
    request.operation === 'navigation' || request.operation === 'graph' ? request.baseRemainingMilliseconds : undefined;
  return {
    deadline: yield* makeReadDeadline(request.remainingMilliseconds - elapsed),
    baseDeadline: base === undefined ? undefined : yield* makeReadDeadline(base - elapsed),
  };
});

export const serveContextBriefNativeRead = Effect.fn('contextBrief.serveNativeRead')(function* (
  request: ContextBriefNativeReadRequest,
  progress?: Pick<ContextBriefGraphReadBudget, 'onStatusObserved' | 'onScopedReadyEvidence'>,
) {
  const {deadline, baseDeadline} = yield* nativeReadWorkerDeadlines(request);
  const budget: ContextBriefGraphReadBudget = {
    remaining: request.operation === 'graph' ? request.counters.remaining : 0,
    primaryRemaining: request.operation === 'graph' ? request.counters.primaryRemaining : 0,
    deadline,
    ...(baseDeadline === undefined ? {} : {baseDeadline}),
    ...progress,
  };
  let cleanupUnconfirmed = false;
  const program = Effect.gen(function* () {
    const fields = {
      protocol: 1 as const,
      binding: contextBriefNativeReadBinding(request),
      commandsJoined: true as const,
    };
    switch (request.operation) {
      case 'graph': {
        const semantic: ContextBriefNativeSemanticState = {
          binding: null,
          repositoryIdentityKind: null,
          selection: {nodeId: null, gap: 'semantic-symbol-target-unavailable'},
        };
        const value = yield* retrieveContextBriefGraphEvidence(
          request.config,
          request.plan,
          sourceRequest => {
            const proof = request.semantic;
            if (!proof) return retrieveContextBriefSourceEvidence(sourceRequest);
            return retrieveSemanticContextSourceEvidence(sourceRequest, proof.evidence).pipe(
              Effect.flatMap(result =>
                Effect.gen(function* () {
                  semantic.binding = result.binding;
                  semantic.repositoryIdentityKind = sourceRequest.identity.remoteIdentity ? 'remote' : 'local';
                  semantic.selection = yield* retrieveSemanticContextSymbol(
                    request.config,
                    sourceRequest,
                    proof.evidence,
                    proof.target,
                    result.binding,
                  ).pipe(Effect.orElseSucceed(() => ({nodeId: null, gap: 'semantic-symbol-lookup-unavailable'})));
                  return result.source;
                }),
              ),
            );
          },
          budget,
        );
        return {
          ...fields,
          ok: true as const,
          operation: request.operation,
          value,
          counters: {remaining: budget.remaining, primaryRemaining: budget.primaryRemaining},
          ...(budget.readySymbolCount === undefined ? {} : {readySymbolCount: budget.readySymbolCount}),
          ...(request.semantic === undefined ? {} : {semantic}),
        };
      }
      case 'linked':
      case 'memory': {
        const semantic = request.semantic;
        const linked =
          semantic && (!semantic.binding || !semantic.repositoryIdentityKind || !semantic.selection.nodeId)
            ? unavailableContextBriefCodeLinkedMemoryEvidence(
                1,
                semantic.selection.gap ?? 'semantic-symbol-target-unavailable',
              )
            : request.plan.codeRefs.length === 0
              ? undefined
              : yield* retrieveContextBriefCodeLinkedMemoryEvidence(
                  request.config,
                  semantic?.selection.nodeId ? {...request.plan, codeRefs: [semantic.selection.nodeId]} : request.plan,
                  {allowedUriScopes: request.allowedUriScopes},
                );
        const filtered =
          linked && semantic?.binding && semantic.repositoryIdentityKind && semantic.selection.nodeId
            ? filterSemanticContextMemory(
                linked,
                semantic.selection.nodeId,
                semantic.binding.graph,
                semantic.repositoryIdentityKind,
              )
            : linked;
        const value =
          request.operation === 'memory'
            ? mergeContextBriefMemoryEvidence(
                request.lexicalMemory,
                filtered,
                request.candidateLimit,
                request.plan.candidateLimit,
              )
            : (filtered ?? unavailableContextBriefCodeLinkedMemoryEvidence(0));
        // Never reuse lexical receipts: only this exact merged set and fence are validated.
        const citationValidations =
          request.operation === 'memory'
            ? EffectArray.every(value.candidates, candidate => candidate.codeCitations.length === 0)
              ? []
              : yield* validateContextBriefMemoryCitations(
                  request.config,
                  request.plan.scope,
                  value.candidates,
                  request.fence,
                )
            : undefined;
        return {
          ...fields,
          ok: true as const,
          operation: request.operation,
          value: request.operation === 'memory' ? {...value, citationValidations} : value,
        };
      }
      case 'citations':
        return {
          ...fields,
          ok: true as const,
          operation: request.operation,
          value: yield* validateContextBriefMemoryCitations(
            request.config,
            request.scope,
            request.candidates,
            request.fence,
          ),
        };
      case 'procedures': {
        const repository = yield* loadPublishedProcedureCandidates(request.config);
        const selected = selectVerifiedProcedureEvidence({
          candidates: repository.candidates,
          cohort: request.config.user,
          surface: request.surface ?? request.config.agentId,
          task: request.task,
        });
        return {
          ...fields,
          ok: true as const,
          operation: request.operation,
          value: {
            gaps: [...new Set<VerifiedProcedureCoverageGap>([...repository.gaps, ...selected.gaps])].sort(),
            procedures: selected.procedures,
          },
        };
      }
      case 'navigation':
        return {
          ...fields,
          ok: true as const,
          operation: request.operation,
          value: yield* readNavigationEvidenceWithMemory(request.config, request.request, deadline, baseDeadline!),
        };
    }
  }).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- One-shot application worker entry point: capture owned commands before graph services are built.
    Effect.provide(
      applicationLayerWithCommands(inner =>
        nativeContextReadCommands(inner, deadline, () => {
          cleanupUnconfirmed = true;
        }),
      ),
    ),
  );
  const result = yield* program.pipe(Effect.result);
  if (cleanupUnconfirmed) return yield* ContextBriefNativeReadFailed.make({reason: 'cleanup-unconfirmed'});
  // A graph read can also end at its base or size-scaled deadline, before the worker deadline.
  const expired =
    (yield* readDeadlineRemaining(deadline)) <= 0 ||
    (result._tag === 'Failure' && Schema.is(ReadDeadlineExceeded)(result.failure));
  if (!expired && result._tag === 'Success') return result.success satisfies ContextBriefNativeReadResponse;
  const routing =
    result._tag === 'Failure' && Schema.is(CodeGraphScopeRoutingError)(result.failure) ? result.failure : undefined;
  return {
    protocol: 1 as const,
    binding: contextBriefNativeReadBinding(request),
    commandsJoined: true as const,
    operation: request.operation,
    ok: false as const,
    failure: expired ? ('budget-exhausted' as const) : ('worker-failed' as const),
    ...(routing === undefined
      ? {}
      : {routing: {message: routing.message, ...(routing.projects === undefined ? {} : {projects: routing.projects})}}),
  } satisfies ContextBriefNativeReadResponse;
});

const readRequest = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const state = yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.runFoldEffect(
      () => ({chunks: [] as string[], bytes: 0}),
      (state, chunk) => {
        const bytes = state.bytes + new TextEncoder().encode(chunk).byteLength;
        if (bytes > CONTEXT_BRIEF_NATIVE_READ_INPUT_BYTES)
          return Effect.fail(ContextBriefNativeReadFailed.make({reason: 'invalid-protocol'}));
        state.chunks.push(chunk);
        return Effect.succeed({chunks: state.chunks, bytes});
      },
    ),
  );
  return yield* Schema.decodeEffect(Schema.fromJsonString(contextBriefNativeReadRequestSchema), {
    onExcessProperty: 'error',
  })(EffectArray.join(state.chunks, ''));
});

export const contextBriefNativeReadWorkerProgram = Effect.gen(function* () {
  const request = yield* readRequest;
  const stdout = (yield* Stdio.Stdio).stdout({endOnDone: false});
  const progress = new TextEncoder().encode(`${CONTEXT_BRIEF_NATIVE_READ_STATUS_PROGRESS}\n`);
  const readyProgress = new TextEncoder().encode(`${CONTEXT_BRIEF_NATIVE_READ_STATUS_READY_PROGRESS}\n`);
  let progressBytes = 0;
  const writeProgress = (bytes: Uint8Array) =>
    Stream.run(Stream.make(bytes), stdout).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          progressBytes += bytes.byteLength;
        }),
      ),
      Effect.ignore,
    );
  // The parent observes completed progress before the worker can stall in synchronous reads.
  const response = yield* serveContextBriefNativeRead(request, {
    onStatusObserved: ready => writeProgress(ready ? readyProgress : progress),
    onScopedReadyEvidence: evidence =>
      Effect.suspend(() => {
        const bytes = encodeContextBriefScopedReadyProgress(request, evidence);
        return bytes === undefined ? Effect.void : writeProgress(bytes);
      }),
  });
  yield* Schema.decodeEffect(contextBriefNativeReadResponseSchema)(response);
  const bytes = new TextEncoder().encode(`${JSON.stringify(response)}\n`);
  if (progressBytes + bytes.byteLength > CONTEXT_BRIEF_NATIVE_READ_OUTPUT_BYTES)
    return yield* ContextBriefNativeReadFailed.make({reason: 'invalid-protocol'});
  yield* Stream.run(Stream.make(bytes), stdout);
}).pipe(Effect.catchCause(() => Effect.fail(ContextBriefNativeReadFailed.make({reason: 'worker-failed'}))));
