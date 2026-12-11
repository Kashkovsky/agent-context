import {
  Array as EffectArray,
  Cause,
  Clock,
  Effect,
  FileSystem,
  Path,
  Schema,
  Scope,
  String as EffectString,
} from 'effect';
import {canonicalFileUri, Observation, observationKey, type Evidence} from '@threadnote/semantic/contracts';
import {AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN} from '@threadnote/protocol/agent-response';
import type {
  SemanticContextKnowledgeV1,
  SemanticContextSymbolTarget,
  SemanticContextDefinitionGap,
  ContextBriefRequestV1,
} from '@threadnote/context/types';
import {compactSemanticContextKnowledge} from '@threadnote/context/compiler';
import {compileSemanticContextKnowledge} from '../context_brief/index.js';
import {
  ContextBriefNativeReadWorkers,
  prestartContextBriefNativeReadWorkers,
} from '../context_brief/native_read_boundary.js';
import {hasReadCleanupUnconfirmed} from '@threadnote/platform/read_deadline';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {ensureSemanticEndpoint} from './coordinator.js';
import {isLspRetirementCode, LspFault} from './lsp_transport.js';
import {semanticCompiledRuntimeIdentity} from './readiness_jobs.js';
import {SemanticLanguage, SemanticSessionFault} from './provider.js';
import {
  readOptionalSemanticHostProfile,
  readSemanticHostProfile,
  SemanticHostProfileFault,
  semanticProfileGuidance,
} from './host_profile.js';
import {
  SemanticAgentQuery,
  SemanticAgentViewRequest,
  SemanticAgentViewSuccess,
  semanticAgentBufferLimits,
  SemanticAgentQueryResult,
  SemanticAgentReadOperation,
  semanticAgentQueryKey,
  semanticReadinessLimits,
} from './agent_query_protocol.js';
import {semanticHostSelection, semanticSetupGap} from './host_catalog.js';
import {relativeFileBase, resolveProjectPath, resolveWorktreeRoot} from './worktree_root.js';

const semanticAgentOperationNames = [...SemanticAgentReadOperation.literals, 'context'];

const fail = (status: Exclude<SemanticAgentQueryResult['status'], 'ok'>, reason: string): SemanticAgentQueryResult => ({
  version: 1,
  status,
  reason,
  evidence: null,
});
const EndpointRefusal = Schema.Struct({
  status: Schema.Literal('unavailable'),
  reason: Schema.String,
  nextAction: Schema.optionalKey(Schema.String),
});
/** The coordinator refuses with a value-free code; name that check and the next step an agent can take. */
const UNAVAILABLE_CAUSES: Readonly<Record<string, string>> = {
  prerequisite:
    'A semantic prerequisite check failed (for example a tracked symlink, an unsupported project layout, or host access to the provider); run semantic_readiness start for this file and follow its Failure and Next lines; if readiness names no failure code, run `threadnote semantic doctor` in the worktree root',
  capacity:
    'Semantic analysis is over capacity for this worktree (tracked file count, bytes to hash, request size or open sessions); if Git index stat data is stale after a mass touch or copy, run git status in the worktree; otherwise narrow the project with request.project or close unused buffers',
  setup:
    'The semantic provider setup is missing or out of date for this worktree; run `threadnote semantic setup --yes` in the worktree root',
  exit: 'The semantic provider process exited; run semantic_readiness start for this file to restart it',
  write: 'The semantic provider stopped accepting requests; run semantic_readiness start for this file to restart it',
  protocol: 'The semantic provider returned an invalid reply; run semantic_readiness start for this file to restart it',
  closing: 'The semantic provider session is closing; retry after semantic_readiness reports ready',
  provider: 'The semantic provider did not confirm the source view; retry the query',
};
const unavailableReason = (cause: string, nextAction?: string) =>
  (cause === 'setup' && nextAction !== undefined
    ? `The semantic provider setup is incomplete for this worktree; ${nextAction}`
    : UNAVAILABLE_CAUSES[cause]) ??
  `Semantic provider is unavailable (${cause})${nextAction === undefined ? '; inspect semantic_readiness for this file' : `; ${nextAction}`}`;
const endpointFailure = (cause: string, nextAction?: string) =>
  fail(
    cause === 'invalid'
      ? 'invalid-request'
      : cause === 'timeout'
        ? 'timeout'
        : cause === 'stale' || cause === 'rejected'
          ? 'stale'
          : cause === 'conflict'
            ? 'conflict'
            : 'unavailable',
    cause === 'invalid'
      ? 'Position or target is invalid for the selected source view; a given position is zero-based {line,character}'
      : cause === 'timeout'
        ? CLIENT_DEADLINE_EXPIRED
        : cause === 'rejected' || cause === 'stale'
          ? 'Source view or analysis prerequisites changed; start a new query'
          : cause === 'conflict'
            ? 'Source view ownership conflicts with this query'
            : unavailableReason(cause, nextAction),
  );

const compiledRuntimeIdentity = semanticCompiledRuntimeIdentity;
const CLIENT_DEADLINE_EXPIRED = `Semantic query deadline expired before a reply; if semantic_readiness for this file is not ready, start it and wait for ready, otherwise retry with a larger request.milliseconds (at most ${semanticReadinessLimits.maxQueryMilliseconds})`;
/** The coordinator deadline ends this much before the client deadline, so its reply that names the slow stage arrives. */
const coordinatorReplyMargin = (milliseconds: number) => Math.min(500, Math.floor(milliseconds / 10));
const OUTSIDE_PROJECT = 'Source must remain inside the canonical project';
const MISSING_FILE =
  'The file does not exist on disk; semantic reads and views need a saved file inside the project. Save the new file first';

/** Host-only injectable ports. Public JSON cannot supply these dependencies or their authority. */
export interface SemanticAgentQueryHost<ContextR = never> {
  readonly runtimeIdentity: typeof compiledRuntimeIdentity;
  readonly knowledgeAuthorized?: boolean;
  /** Use only a running provider session: the coordinator answers not-running and starts nothing. */
  readonly attachOnly?: boolean;
  readonly connect: typeof ensureSemanticEndpoint;
  readonly context?: (
    config: RuntimeConfig,
    input: ContextBriefRequestV1,
    evidence: Evidence,
    target: SemanticContextSymbolTarget | null,
  ) => Effect.Effect<SemanticContextKnowledgeV1, unknown, ContextR>;
  /**
   * Start the context brief's native read worker in the query's scope before the provider request, so that the
   * brief's first read does not spend its budget on worker start-up. The executor is provided to `context`.
   */
  readonly prestartContext?: (
    config: RuntimeConfig,
  ) => Effect.Effect<ContextBriefNativeReadWorkers['Service'] | undefined, unknown, ContextR | Scope.Scope>;
}
export const semanticAgentQueryHost = {
  runtimeIdentity: compiledRuntimeIdentity,
  connect: (...args: Parameters<typeof ensureSemanticEndpoint>) => ensureSemanticEndpoint(...args),
  // Read at call time: the navigate lane's adapter imports this module from the context brief, an import cycle.
  context: (...args: Parameters<typeof compileSemanticContextKnowledge>) => compileSemanticContextKnowledge(...args),
  prestartContext: (config: RuntimeConfig) => prestartContextBriefNativeReadWorkers(config.agentContextHome),
};

const executeSemanticAgentQueryWith = Effect.fn('semantic.agentQueryWith')(function* <ContextR>(
  services: SemanticAgentQueryHost<ContextR>,
  config: RuntimeConfig,
  input: unknown,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const invalid = () =>
    fail(
      'invalid-request',
      'Provide a bounded semantic read request with an explicit worktree, file, language and operation',
    );
  const parsed = yield* Effect.try({
    try: () => new TextEncoder().encode(JSON.stringify(input)).length,
    catch: invalid,
  }).pipe(
    Effect.flatMap(bytes =>
      bytes > 65536
        ? Effect.fail(invalid())
        : Schema.decodeUnknownEffect(SemanticAgentQuery, {onExcessProperty: 'error'})(input).pipe(
            Effect.mapError(invalid),
          ),
    ),
    Effect.result,
  );
  if (parsed._tag === 'Failure') return parsed.failure;
  const request = parsed.success;
  const contextQuery = request.operation === 'context';
  if (contextQuery && (!request.task || !request.position || request.cursor))
    return fail('invalid-request', 'Context requires task and position; start a new request without a cursor');
  if (!contextQuery && (request.task !== undefined || request.budgetTokens !== undefined))
    return fail('invalid-request', 'Task and context budget apply only to the context operation');
  if (!Schema.is(SemanticLanguage)(request.language))
    return fail(
      'unsupported',
      semanticSetupGap(request.language) ?? 'No semantic provider is selected for this language',
    );
  if (!contextQuery && !Schema.is(SemanticAgentReadOperation)(request.operation))
    return request.operation === 'rename' || request.operation === 'code-action'
      ? fail('unsupported', `Use semantic_change_prepare for ${request.operation}; semantic_query only reads`)
      : fail(
          'invalid-request',
          // The echo is bounded so the reason stays inside its own schema limit.
          `Unknown operation ${JSON.stringify(EffectString.slice(0, 64)(request.operation))}; use one of ${EffectArray.join(semanticAgentOperationNames, ', ')}`,
        );
  const language = request.language;
  const operation = contextQuery ? 'hover' : request.operation;
  if (!Schema.is(SemanticAgentReadOperation)(operation)) return invalid();
  const limit = contextQuery
    ? Math.min(request.maxBytes ?? 8192, (request.budgetTokens ?? 1500) * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN)
    : (request.maxBytes ?? 3200);
  const remaining = Effect.gen(function* () {
    const milliseconds = request.milliseconds ?? 10000;
    return Math.max(
      1,
      milliseconds - coordinatorReplyMargin(milliseconds) - ((yield* Clock.currentTimeMillis) - startedAt),
    );
  });
  if (operation === 'diagnostics' && request.position !== undefined)
    return fail('invalid-request', 'Diagnostics reports the attached document; omit position');
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  if (!path.isAbsolute(request.callerCwd))
    return fail('invalid-request', 'callerCwd must identify an absolute worktree root');
  const cwd = yield* fs.realPath(request.callerCwd);
  const worktreePath = yield* resolveWorktreeRoot(cwd);
  const contained = (root: string, target: string) =>
    target === root || EffectString.startsWith(root + path.sep)(target);
  const requestedProject = yield* resolveProjectPath(worktreePath, cwd, request.project);
  if (!contained(worktreePath, requestedProject))
    return fail('invalid-request', 'Project must remain inside the selected worktree');
  const projectPath = yield* fs.realPath(requestedProject);
  const resolvedFile = yield* (
    EffectString.startsWith('file:')(request.file)
      ? Effect.try({try: () => new URL(request.file), catch: () => LspFault.make({code: 'protocol'})}).pipe(
          Effect.flatMap(url => path.fromFileUrl(url)),
        )
      : Effect.succeed(path.resolve(relativeFileBase(cwd, projectPath, request.project), request.file))
  ).pipe(Effect.result);
  if (resolvedFile._tag === 'Failure')
    return fail('invalid-request', 'File must identify a valid local file URI or project path');
  const filePath = resolvedFile.success;
  if (!contained(worktreePath, projectPath) || !contained(projectPath, filePath))
    return fail('invalid-request', 'The file and project must remain inside the selected canonical worktree');
  if (!(yield* fs.exists(filePath))) return fail('invalid-request', MISSING_FILE);
  if (
    filePath === projectPath ||
    (yield* fs.realPath(filePath)) !== filePath ||
    (yield* fs.stat(filePath)).type !== 'File'
  )
    return fail('invalid-request', 'The file and project must remain inside the selected canonical worktree');
  const worktree = canonicalFileUri((yield* path.toFileUrl(worktreePath)).href);
  const project = canonicalFileUri((yield* path.toFileUrl(projectPath)).href);
  const uri = canonicalFileUri((yield* path.toFileUrl(filePath)).href);
  // Java has no shipped setup path, so a missing profile gets the same honest reason as a missing provider.
  const setupGap = semanticSetupGap(language);
  const selected = yield* setupGap === undefined
    ? readSemanticHostProfile(config, worktree)
    : readOptionalSemanticHostProfile(config, worktree);
  if (!selected?.profile.catalog[semanticHostSelection[language].slot])
    return fail('unavailable', setupGap ?? 'The selected provider is not configured in this worktree host profile');
  const runtimeIdentity = yield* services.runtimeIdentity;
  const query = semanticAgentQueryKey(runtimeIdentity, selected.digest, {
    worktree,
    project,
    uri,
    language,
    operation,
    ...(request.position ? {position: request.position} : {}),
    ...(request.environment ? {environment: request.environment} : {}),
    ...(typeof request.view === 'object' ? {view: request.view} : {}),
  });
  if (request.cursor && request.cursor.query !== query)
    return fail('stale', 'Continuation belongs to a different query, configuration or runtime');
  // Only a knowledge request reads the context brief; its worker loads while the provider answers.
  const contextWorkers =
    contextQuery && typeof request.view !== 'object' && services.context && services.prestartContext
      ? yield* services.prestartContext(config).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const endpoint = yield* services.connect({
    enabled: true,
    dataHome: selected.home,
    worktree,
    runtimeIdentity,
    ...selected.profile.catalog,
  });
  const raw = yield* endpoint.request({
    operation: 'agent-query',
    request: {
      worktree,
      project,
      uri,
      language,
      operation,
      query,
      profile: selected.digest,
      ...(request.position ? {position: request.position} : {}),
      ...(request.environment ? {environment: request.environment} : {}),
      ...(typeof request.view === 'object' ? {view: request.view} : {}),
      maxItems: request.maxItems ?? 20,
      maxBytes: limit,
      milliseconds: yield* remaining,
      ...(request.cursor ? {cursor: request.cursor} : {}),
      ...(services.attachOnly ? {attachOnly: true as const} : {}),
    },
  });
  let result = yield* Schema.decodeUnknownEffect(SemanticAgentQueryResult)(raw).pipe(
    Effect.catch(() => {
      if (!Schema.is(EndpointRefusal)(raw)) return Effect.fail(LspFault.make({code: 'protocol'}));
      return Effect.succeed(endpointFailure(raw.reason, raw.nextAction));
    }),
  );
  if (result.evidence) {
    const observed = result.evidence.observation;
    if (
      observed.worktree !== worktree ||
      observed.project !== project ||
      observed.uri !== uri ||
      (typeof request.view === 'object'
        ? observed.view.kind !== 'overlay' ||
          observed.view.id !== request.view.handle.id ||
          observed.documentVersion !== request.view.documentVersion
        : observed.view.kind !== 'disk') ||
      observed.provider.id !== semanticHostSelection[language].provider
    )
      return fail('conflict', 'Coordinator returned evidence for a different source scope');
  }
  if (result.status === 'ok') {
    const next = result.next;
    const observed = observationKey(result.evidence.observation);
    if (
      result.offset !== (request.cursor?.offset ?? 0) ||
      (request.cursor && request.cursor.observation !== observed) ||
      result.remaining > 0 !== (next !== null) ||
      (next &&
        (result.items.length === 0 ||
          next.offset !== result.offset + result.items.length ||
          next.query !== query ||
          next.observation !== observed ||
          (request.cursor && next.snapshot !== request.cursor.snapshot)))
    )
      return fail('stale', 'Coordinator returned an incompatible retained page');
    if (
      result.items.length > (request.maxItems ?? 20) ||
      new TextEncoder().encode(JSON.stringify(result)).length > limit
    )
      return fail('budget-exceeded', 'Coordinator response exceeds the requested page limits');
  } else if (new TextEncoder().encode(JSON.stringify(result)).length > limit) {
    return fail(
      result.status,
      'Operation returned ' + result.status + '; source metadata omitted because it exceeds the requested budget',
    );
  }
  if (contextQuery && result.status === 'ok') {
    if (result.next !== null || (!services.context && typeof request.view !== 'object'))
      return fail('unavailable', 'Complete document evidence and context composition are required');
    // A second, bounded compiler query identifies the actual reference target. Never use
    // the hover payload or lexical caret container as symbol identity.
    const definitionRequest = {
      worktree,
      project,
      uri,
      language,
      operation: 'definition' as const,
      ...(request.position ? {position: request.position} : {}),
      ...(request.environment ? {environment: request.environment} : {}),
      ...(typeof request.view === 'object' ? {view: request.view} : {}),
    };
    const reuseObservation =
      semanticHostSelection[language].provider === 'typescript-native' ? result.evidence.observation : undefined;
    const definition =
      typeof request.view === 'object'
        ? {_tag: 'Failure' as const, failure: null}
        : yield* endpoint
            .request({
              operation: 'agent-query',
              ...(reuseObservation ? {reuseObservation} : {}),
              request: {
                ...definitionRequest,
                profile: selected.digest,
                query: semanticAgentQueryKey(runtimeIdentity, selected.digest, definitionRequest),
                maxItems: 2,
                maxBytes: limit,
                milliseconds: yield* remaining,
                ...(services.attachOnly ? {attachOnly: true as const} : {}),
              },
            })
            .pipe(
              Effect.flatMap(
                (raw): Effect.Effect<SemanticAgentQueryResult, Schema.SchemaError | typeof EndpointRefusal.Type> =>
                  reuseObservation &&
                  Schema.is(EndpointRefusal)(raw) &&
                  (raw.reason === 'stale' ||
                    raw.reason === 'rejected' ||
                    raw.reason === 'conflict' ||
                    isLspRetirementCode(raw.reason))
                    ? Effect.fail(raw)
                    : Schema.decodeUnknownEffect(SemanticAgentQueryResult)(raw),
              ),
              Effect.result,
            );
    let target: SemanticContextSymbolTarget | null = null;
    let definitionGap: SemanticContextDefinitionGap | undefined;
    if (definition._tag === 'Failure') {
      if (reuseObservation && Schema.is(EndpointRefusal)(definition.failure))
        return endpointFailure(definition.failure.reason);
      definitionGap =
        Schema.is(LspFault)(definition.failure) && definition.failure.code === 'timeout'
          ? 'semantic-symbol-definition-timeout'
          : 'semantic-symbol-definition-failed';
    } else {
      const value = definition.success;
      if (reuseObservation && (value.status === 'stale' || value.status === 'conflict'))
        return endpointFailure(value.status);
      if (value.status !== 'ok') {
        definitionGap =
          value.status === 'unsupported'
            ? 'semantic-symbol-definition-unsupported'
            : value.status === 'timeout'
              ? 'semantic-symbol-definition-timeout'
              : value.status === 'stale'
                ? 'semantic-symbol-definition-stale'
                : 'semantic-symbol-definition-failed';
      } else if (
        value.offset !== 0 ||
        value.next !== null ||
        value.remaining !== 0 ||
        value.items.length > 2 ||
        new TextEncoder().encode(JSON.stringify(value)).length > limit
      ) {
        definitionGap = 'semantic-symbol-definition-incomplete';
      } else if (
        value.evidence.basis !== 'semantic' ||
        observationKey(value.evidence.observation) !== observationKey(result.evidence.observation)
      ) {
        if (reuseObservation) return endpointFailure('stale');
        definitionGap = 'semantic-symbol-definition-observation-mismatch';
      } else if (value.items.length === 0) {
        definitionGap = 'semantic-symbol-definition-unresolved';
      } else if (value.items.length > 1) {
        definitionGap = 'semantic-symbol-definition-ambiguous';
      } else {
        const item = value.items[0];
        // Navigation ranges are checked against independently re-read observed bytes in
        // the graph/source boundary, including providers that only schema-decode them.
        const range = Schema.Struct({
          start: Schema.Struct({line: Schema.Int, character: Schema.Int}),
          end: Schema.Struct({line: Schema.Int, character: Schema.Int}),
        });
        const link = Schema.Struct({targetUri: Schema.String, targetRange: range, targetSelectionRange: range});
        const location = Schema.Struct({uri: Schema.String, range});
        if (Schema.is(link)(item)) {
          if (item.targetUri === uri)
            target = {
              evidence: value.evidence,
              uri,
              range: item.targetRange,
              selectionRange: item.targetSelectionRange,
            };
          else definitionGap = 'semantic-symbol-definition-external-target';
        } else if (Schema.is(location)(item)) {
          if (item.uri === uri) target = {evidence: value.evidence, uri, range: item.range};
          else definitionGap = 'semantic-symbol-definition-external-target';
        } else definitionGap = 'semantic-symbol-definition-target-unsupported';
      }
    }
    const budgetTokens = Math.max(
      800,
      Math.min(
        1500,
        Math.floor(
          (limit - new TextEncoder().encode(JSON.stringify(result)).length - 768) /
            AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN,
        ),
      ),
    );
    let knowledge: SemanticContextKnowledgeV1 =
      typeof request.view === 'object'
        ? {
            scope: 'document',
            binding: null,
            brief: null,
            memorySelection: null,
            gaps: [
              'semantic-graph-source-unbound',
              ...(services.knowledgeAuthorized === false ? ['knowledge-not-authorized'] : []),
            ],
          }
        : yield* services.context!(
            config,
            {
              task: request.task!,
              scope: {kind: 'repository', callerCwd: worktreePath},
              codeRefs: [EffectArray.join(EffectString.split(path.sep)(path.relative(worktreePath, filePath)), '/')],
              mode: 'explain',
              budgetTokens,
            },
            result.evidence,
            target,
          ).pipe(
            contextWorkers === undefined
              ? effect => effect
              : Effect.provideService(ContextBriefNativeReadWorkers, contextWorkers),
            Effect.orElseSucceed((): SemanticContextKnowledgeV1 => ({
              scope: 'document',
              binding: null,
              brief: null,
              gaps: ['knowledge-unavailable'],
            })),
          );
    if (typeof request.view !== 'object' && definitionGap && !knowledge.gaps.includes('knowledge-not-authorized')) {
      knowledge = {...knowledge, memorySelection: null, gaps: [...new Set([...knowledge.gaps, definitionGap])]};
    }
    const closing = yield* endpoint
      .request({
        operation: 'agent-observe',
        ...(typeof request.view === 'object' ? {handle: request.view.handle} : {}),
        observation: result.evidence.observation,
        milliseconds: yield* remaining,
      })
      .pipe(Effect.result);
    if (closing._tag === 'Failure')
      return Schema.is(LspFault)(closing.failure) && closing.failure.code === 'timeout'
        ? endpointFailure('timeout')
        : endpointFailure('provider');
    if (Schema.is(EndpointRefusal)(closing.success)) return endpointFailure(closing.success.reason);
    const verified = yield* Schema.decodeUnknownEffect(Observation)(closing.success).pipe(Effect.result);
    if (verified._tag === 'Failure') return endpointFailure('provider');
    if (observationKey(verified.success) !== observationKey(result.evidence.observation))
      return fail('stale', 'Semantic source or configuration changed during context composition');
    const facts = result.items;
    const page = () => ({
      ...result,
      items: [{kind: 'context', semantic: facts, knowledge}],
      offset: 0,
      remaining: 0,
      next: null,
    });
    if (new TextEncoder().encode(JSON.stringify(page())).length > limit)
      knowledge = compactSemanticContextKnowledge(knowledge);
    if (new TextEncoder().encode(JSON.stringify(page())).length > limit)
      knowledge = compactSemanticContextKnowledge(knowledge, {omitFollowUps: true});
    if (new TextEncoder().encode(JSON.stringify(page())).length > limit)
      knowledge = compactSemanticContextKnowledge(knowledge, {omitFollowUps: true, omitCitationDetails: true});
    if (new TextEncoder().encode(JSON.stringify(page())).length > limit) {
      knowledge = {
        ...knowledge,
        brief: null,
        gaps: [...new Set([...knowledge.gaps, 'knowledge-output-budget-exhausted'])],
      };
    }
    result = yield* Schema.decodeUnknownEffect(SemanticAgentQueryResult)(page());
    if (new TextEncoder().encode(JSON.stringify(result)).length > limit)
      return fail('budget-exceeded', 'Mandatory context evidence exceeds the requested output budget');
  }
  const current = yield* readSemanticHostProfile(config, worktree);
  return current.digest === selected.digest
    ? result
    : fail('stale', 'Host configuration changed before query publication');
});

/** One normalized application flow, with narrow host ports for focused boundary tests. */
export const runSemanticAgentQueryWith = <ContextR = never>(
  services: SemanticAgentQueryHost<ContextR>,
  config: RuntimeConfig,
  input: unknown,
) =>
  executeSemanticAgentQueryWith(services, config, input).pipe(
    // The scope owns a prestarted context worker; a worker whose exit cannot be confirmed makes the query unavailable.
    Effect.scoped,
    Effect.catchCauseIf(
      cause => hasReadCleanupUnconfirmed(cause) && !Cause.hasInterrupts(cause),
      () => Effect.fail(LspFault.make({code: 'prerequisite'})),
    ),
    Effect.timeoutOption(Schema.is(SemanticAgentQuery)(input) ? (input.milliseconds ?? 10000) : 45000),
    Effect.map(result => (result._tag === 'None' ? fail('timeout', CLIENT_DEADLINE_EXPIRED) : result.value)),
    Effect.catch(error =>
      Effect.succeed(
        fail(
          Schema.is(LspFault)(error) && error.code === 'timeout'
            ? 'timeout'
            : Schema.is(SemanticSessionFault)(error) && error.reason === 'conflict'
              ? 'conflict'
              : 'unavailable',
          Schema.is(SemanticHostProfileFault)(error)
            ? semanticProfileGuidance(error)
            : Schema.is(LspFault)(error)
              ? error.code === 'timeout'
                ? CLIENT_DEADLINE_EXPIRED
                : unavailableReason(error.code)
              : 'Semantic read prerequisites are unavailable; inspect the selected host profile and source view',
        ),
      ),
    ),
  );

/** Production CLI and MCP use exactly the same host binding and outcome semantics. */
export const runSemanticAgentQuery = (config: RuntimeConfig, input: unknown, knowledgeAuthorized = true) =>
  runSemanticAgentQueryWith(
    knowledgeAuthorized
      ? semanticAgentQueryHost
      : {
          ...semanticAgentQueryHost,
          knowledgeAuthorized: false,
          context: () =>
            Effect.succeed<SemanticContextKnowledgeV1>({
              scope: 'document',
              binding: null,
              brief: null,
              gaps: ['knowledge-not-authorized'],
            }),
        },
    config,
    input,
  );

/** Volatile owned-view lifecycle shared by CLI and MCP. Source and capabilities stay in the authorized request channel. */
export const runSemanticAgentViewWith = <ContextR = never>(
  services: SemanticAgentQueryHost<ContextR>,
  config: RuntimeConfig,
  input: unknown,
) =>
  Effect.gen(function* () {
    const parsed = yield* Effect.try({
      try: () => new TextEncoder().encode(JSON.stringify(input)).length,
      catch: () => LspFault.make({code: 'protocol'}),
    }).pipe(
      Effect.flatMap(bytes =>
        bytes <= semanticAgentBufferLimits.maxRequestBytes
          ? Schema.decodeUnknownEffect(SemanticAgentViewRequest, {onExcessProperty: 'error'})(input).pipe(
              Effect.mapError(() => LspFault.make({code: 'protocol'})),
            )
          : Effect.fail(LspFault.make({code: 'capacity'})),
      ),
    );
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (!path.isAbsolute(parsed.callerCwd))
      return fail('invalid-request', 'callerCwd must identify an absolute worktree root');
    const cwd = yield* fs.realPath(parsed.callerCwd);
    const root = yield* resolveWorktreeRoot(cwd);
    const worktree = canonicalFileUri((yield* path.toFileUrl(root)).href);
    const selected = yield* readSemanticHostProfile(config, worktree);
    const runtimeIdentity = yield* services.runtimeIdentity;
    let scope: {project?: string; uri?: string; language?: SemanticLanguage; environment?: string} = {};
    if (parsed.action === 'open') {
      if (!Schema.is(SemanticLanguage)(parsed.language))
        return fail(
          'unsupported',
          semanticSetupGap(parsed.language) ?? 'No semantic provider is selected for this language',
        );
      if (!selected.profile.catalog[semanticHostSelection[parsed.language].slot])
        return fail('unavailable', semanticSetupGap(parsed.language) ?? 'The selected provider is not configured');
      const project = yield* resolveProjectPath(root, cwd, parsed.project);
      const file = EffectString.startsWith('file:')(parsed.file)
        ? yield* Effect.try({try: () => new URL(parsed.file), catch: () => LspFault.make({code: 'protocol'})}).pipe(
            Effect.flatMap(url => path.fromFileUrl(url)),
          )
        : path.resolve(relativeFileBase(cwd, project, parsed.project), parsed.file);
      const inside =
        (project === root || EffectString.startsWith(root + path.sep)(project)) &&
        EffectString.startsWith(project + path.sep)(file);
      if (!inside) return fail('invalid-request', OUTSIDE_PROJECT);
      if (!(yield* fs.exists(file))) return fail('invalid-request', MISSING_FILE);
      if (
        EffectString.split(path.sep)(file).includes('.git') ||
        (yield* fs.realPath(project)) !== project ||
        (yield* fs.realPath(file)) !== file ||
        (yield* fs.stat(file)).type !== 'File'
      )
        return fail('invalid-request', OUTSIDE_PROJECT);
      scope = {
        project: canonicalFileUri((yield* path.toFileUrl(project)).href),
        uri: canonicalFileUri((yield* path.toFileUrl(file)).href),
        language: parsed.language,
        ...(parsed.environment ? {environment: parsed.environment} : {}),
      };
    }
    const endpoint = yield* services.connect({
      enabled: true,
      dataHome: selected.home,
      worktree,
      runtimeIdentity,
      ...selected.profile.catalog,
    });
    const result = yield* endpoint.request({
      operation: 'agent-view',
      request: {
        worktree,
        profile: selected.digest,
        action: parsed.action,
        ...scope,
        ...('text' in parsed ? {text: parsed.text} : {}),
        ...('handle' in parsed ? {handle: parsed.handle} : {}),
        ...('expectedVersion' in parsed ? {expectedVersion: parsed.expectedVersion} : {}),
        ...(parsed.action === 'open' && parsed.startup ? {startup: parsed.startup, principal: selected.principal} : {}),
        milliseconds: parsed.milliseconds ?? 10000,
      },
    });
    if (Schema.is(EndpointRefusal)(result)) return endpointFailure(result.reason);
    const current = yield* readSemanticHostProfile(config, worktree);
    if (current.digest !== selected.digest) return fail('stale', 'Host configuration changed before view publication');
    const success = yield* Schema.decodeUnknownEffect(SemanticAgentViewSuccess)(result);
    if (success.action !== parsed.action)
      return fail('conflict', 'Coordinator returned a different view lifecycle result');
    if (
      'observation' in success &&
      (success.observation.worktree !== worktree ||
        success.observation.view.kind !== 'overlay' ||
        (parsed.action === 'open'
          ? success.observation.project !== scope.project ||
            success.observation.uri !== scope.uri ||
            success.observation.documentVersion !== 1
          : parsed.action === 'update' &&
            (success.observation.view.id !== parsed.handle.id ||
              success.observation.documentVersion !== parsed.expectedVersion + 1)))
    )
      return fail('conflict', 'Coordinator returned a different owned source view');
    if (success.action === 'open' && success.handle.id !== success.observation.view.id)
      return fail('conflict', 'Coordinator returned an incompatible view handle');
    return success;
  }).pipe(
    Effect.timeoutOption(Schema.is(SemanticAgentViewRequest)(input) ? (input.milliseconds ?? 10000) : 45000),
    Effect.map(result => (result._tag === 'Some' ? result.value : fail('timeout', 'Semantic view deadline expired'))),
    Effect.catch(error =>
      Effect.succeed(
        Schema.is(SemanticSessionFault)(error)
          ? endpointFailure(error.reason)
          : Schema.is(SemanticHostProfileFault)(error)
            ? endpointFailure('prerequisite')
            : Schema.is(LspFault)(error)
              ? error.code === 'protocol'
                ? fail('invalid-request', 'Provide a bounded owned-view lifecycle request')
                : endpointFailure(error.code)
              : fail('invalid-request', 'Provide a bounded owned-view lifecycle request'),
      ),
    ),
  );
export const runSemanticAgentView = (config: RuntimeConfig, input: unknown) =>
  runSemanticAgentViewWith(semanticAgentQueryHost, config, input);
