import {Effect, FileSystem, Option, Path, Schema, String as EffectString} from 'effect';
import {canonicalFileUri} from '@threadnote/semantic/contracts';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {semanticAgentQueryHost, type SemanticAgentQueryHost} from './agent_queries.js';
import {
  SemanticReadinessRequest,
  semanticAgentBufferLimits,
  SemanticReadinessResult,
  type SemanticEndpointReadiness,
} from './agent_query_protocol.js';
import {readOptionalSemanticHostProfile, readSemanticHostProfile} from './host_profile.js';
import {SemanticLanguage} from './provider.js';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {LspFault} from './lsp_transport.js';
import {semanticHostSelection, semanticSetupGap} from './host_catalog.js';
import {relativeFileBase, resolveProjectPath, resolveWorktreeRoot} from './worktree_root.js';

const unavailable = (): SemanticReadinessResult => ({
  version: 1,
  status: 'unavailable',
  reason: 'Readiness requires the current protected profile and standalone coordinator; inspect semantic setup',
});
/** CLI and MCP share host-derived identity; no public request can supply a provider command, witness or job budget. */
export const runSemanticReadinessWith = Effect.fn('semantic.readinessWith')(function* (
  host: Pick<SemanticAgentQueryHost, 'runtimeIdentity' | 'connect'>,
  config: RuntimeConfig,
  input: unknown,
) {
  const parsed = yield* Schema.decodeUnknownEffect(SemanticReadinessRequest, {onExcessProperty: 'error'})(input).pipe(
    Effect.result,
  );
  if (parsed._tag === 'Failure')
    return {
      version: 1,
      status: 'invalid-request',
      reason: 'Provide explicit readiness start, status or cancel JSON',
    } satisfies SemanticReadinessResult;
  const request = parsed.success;
  if (new TextEncoder().encode(JSON.stringify(input)).length > semanticAgentBufferLimits.maxRequestBytes)
    return {
      version: 1,
      status: 'invalid-request',
      reason: 'Readiness request exceeds its byte limit',
    } satisfies SemanticReadinessResult;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(request.callerCwd))
    return {
      version: 1,
      status: 'invalid-request',
      reason: 'callerCwd must be absolute',
    } satisfies SemanticReadinessResult;
  // A missing path is a request error, not a setup fault: report it before the profile or coordinator is read.
  const existing = (target: string) => fs.realPath(target).pipe(Effect.option, Effect.map(Option.getOrUndefined));
  const cwd = yield* existing(request.callerCwd);
  if (cwd === undefined || (yield* fs.stat(cwd).pipe(Effect.orElseSucceed(() => undefined)))?.type !== 'Directory')
    return {
      version: 1,
      status: 'invalid-request',
      reason: 'callerCwd must be an existing directory',
    } satisfies SemanticReadinessResult;
  const root = yield* resolveWorktreeRoot(cwd);
  const worktree = canonicalFileUri((yield* path.toFileUrl(root)).href);
  // Java and Kotlin have no shipped setup path: say so instead of pointing back to setup.
  const setupGap = request.action === 'start' ? semanticSetupGap(request.language) : undefined;
  if (
    request.action === 'start' &&
    setupGap !== undefined &&
    (request.language !== 'java' || !(yield* readOptionalSemanticHostProfile(config, worktree))?.profile.catalog.java)
  )
    return {version: 1, status: 'unavailable', reason: setupGap} satisfies SemanticReadinessResult;
  const selected = yield* readSemanticHostProfile(config, worktree);
  const runtimeIdentity = yield* host.runtimeIdentity;
  // The principal names the profile that applies: this worktree's own, or the repository profile it inherits.
  const scope = {worktree, profile: selected.digest, principal: selected.principal};
  let body: SemanticEndpointReadiness;
  if (request.action === 'start') {
    if (
      !Schema.is(SemanticLanguage)(request.language) ||
      !selected.profile.catalog[semanticHostSelection[request.language].slot]
    )
      return unavailable();
    const projectPath = yield* resolveProjectPath(root, cwd, request.project);
    const file = EffectString.startsWith('file:')(request.file)
      ? yield* Effect.try({try: () => new URL(request.file), catch: () => LspFault.make({code: 'protocol'})}).pipe(
          Effect.flatMap(url => path.fromFileUrl(url)),
        )
      : path.resolve(relativeFileBase(cwd, projectPath, request.project), request.file);
    if ((yield* existing(projectPath)) === undefined || (yield* existing(file)) === undefined)
      return {
        version: 1,
        status: 'invalid-request',
        reason: 'Source file or project does not exist in the selected worktree',
      } satisfies SemanticReadinessResult;
    if (
      !(projectPath === root || EffectString.startsWith(root + path.sep)(projectPath)) ||
      !EffectString.startsWith(projectPath + path.sep)(file) ||
      EffectString.split(path.sep)(file).includes('.git') ||
      (yield* fs.realPath(projectPath)) !== projectPath ||
      (yield* fs.realPath(file)) !== file ||
      (yield* fs.stat(file)).type !== 'File'
    )
      return {
        version: 1,
        status: 'invalid-request',
        reason: 'Source must remain in the selected canonical worktree',
      } satisfies SemanticReadinessResult;
    body = {
      ...scope,
      action: 'start',
      project: canonicalFileUri((yield* path.toFileUrl(projectPath)).href),
      uri: canonicalFileUri((yield* path.toFileUrl(file)).href),
      language: request.language,
      ...(request.view === undefined
        ? {}
        : {buffer: {kind: 'buffer' as const, content: sha256HexSync(request.view.text)}, text: request.view.text}),
      ...(request.environment === undefined ? {} : {environment: request.environment}),
    };
  } else body = {...scope, action: request.action, job: request.job};
  const endpoint = yield* host.connect({
    enabled: true,
    dataHome: selected.home,
    worktree,
    runtimeIdentity,
    ...selected.profile.catalog,
  });
  const result = yield* Schema.decodeUnknownEffect(SemanticReadinessResult)(
    yield* endpoint.request({operation: 'agent-readiness', request: body}),
  );
  const closing = yield* readSemanticHostProfile(config, worktree).pipe(Effect.result);
  if (closing._tag === 'Failure' || closing.success.digest !== selected.digest) {
    if (request.action === 'start' && result.status === 'ok' && result.job)
      yield* endpoint
        .request({operation: 'agent-readiness', request: {...scope, action: 'cancel', job: result.job}})
        .pipe(Effect.ignore);
    return {
      version: 1,
      status: 'stale',
      reason: 'Host profile changed during readiness dispatch',
    } satisfies SemanticReadinessResult;
  }
  return result;
});
export const runSemanticReadiness = (config: RuntimeConfig, input: unknown) =>
  runSemanticReadinessWith(semanticAgentQueryHost, config, input).pipe(Effect.orElseSucceed(unavailable));
