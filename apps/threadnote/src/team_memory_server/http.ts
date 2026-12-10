import {Clock, Effect, Option, type Scope, String as EffectString} from 'effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import {constantTimeHexEqual} from '@threadnote/platform/hmac';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import {EffectMcpServerAdapter} from '../effect/ai/mcp.js';
import {teamMemoryRequestIdentity, type TeamMemoryConfigSource, type TeamMemoryLimits} from './config.js';
import {makeTeamMemoryMetrics, type TeamMemoryMetrics, type TeamMemoryRoute} from './metrics.js';
import {makeTeamMemoryRecallGate, teamMemoryToolHandlerWrapper, type TeamMemoryRecallGate} from './recall_gate.js';
import {makeTeamMemorySessions, type TeamMemorySessions} from './sessions.js';

export const TEAM_MEMORY_MCP_PATH = '/mcp';
const INTERNAL_ORIGIN = 'http://team-memory.internal';
const BEARER_PREFIX = 'bearer ';

export interface TeamMemoryHttpAppOptions {
  readonly configSource: TeamMemoryConfigSource;
  readonly instructions: string;
  readonly limits: TeamMemoryLimits;
  readonly name: string;
  readonly productionLogHome?: string;
  /** Extra readiness checks for `/readyz`, for example that every configured share is registered. */
  readonly readiness?: Effect.Effect<void, unknown>;
  readonly registerTools: (server: EffectMcpServerAdapter) => void;
  readonly version: string;
}

export interface TeamMemoryHttpApp {
  readonly handler: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >;
  readonly metrics: TeamMemoryMetrics;
  readonly recallGate: TeamMemoryRecallGate;
  readonly sessions: TeamMemorySessions;
}

const json = (body: unknown, status: number, headers?: Readonly<Record<string, string>>) =>
  HttpServerResponse.jsonUnsafe(body, {headers, status});

/** Compares digests of equal length, so the time does not depend on where the tokens differ. */
export function bearerTokenMatches(authorization: string | undefined, expected: string | undefined): boolean {
  if (expected === undefined || authorization === undefined) return false;
  if (EffectString.toLowerCase(EffectString.slice(0, BEARER_PREFIX.length)(authorization)) !== BEARER_PREFIX)
    return false;
  const presented = EffectString.trim(EffectString.slice(BEARER_PREFIX.length)(authorization));
  return constantTimeHexEqual(sha256HexSync(presented), sha256HexSync(expected));
}

/**
 * The team memory HTTP surface: health routes without a token; `/metrics` and the MCP endpoint behind the bearer
 * token. A request without the token gets `401` before session admission and MCP dispatch.
 */
export const makeTeamMemoryHttpApp = Effect.fnUntraced(function* (options: TeamMemoryHttpAppOptions) {
  const metrics = makeTeamMemoryMetrics();
  const recallGate = yield* makeTeamMemoryRecallGate(
    {concurrency: options.limits.recallConcurrency, queue: options.limits.recallQueue},
    metrics.recallRejected,
  );
  const adapter = new EffectMcpServerAdapter(
    options.name,
    options.version,
    options.instructions,
    options.productionLogHome,
    teamMemoryToolHandlerWrapper({deadlineSeconds: options.limits.toolDeadlineSeconds, metrics, recallGate}),
  );
  options.registerTools(adapter);
  let correlation = 0;
  const mcpHttp = yield* HttpRouter.toHttpEffect(
    adapter.httpLayer({
      allowSessionTermination: true,
      path: TEAM_MEMORY_MCP_PATH,
      resolveRequestContext: request =>
        Effect.gen(function* () {
          const config = yield* options.configSource.current;
          const now = yield* Clock.currentTimeMillis;
          const identity = teamMemoryRequestIdentity(config, request.headers);
          correlation += 1;
          return {
            correlationId: request.headers['x-request-id'] ?? `team-memory-${now}-${correlation}`,
            deadlineEpochMilliseconds: now + options.limits.toolDeadlineSeconds * 1000,
            identity,
            policy: {allowedShares: identity.allowedShares},
          };
        }),
    }),
  );
  const services = yield* Effect.context<SystemInfo>();
  const dispatch = (request: HttpServerRequest.HttpServerRequest) =>
    mcpHttp.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, request),
      Effect.scoped,
      Effect.catchCause(cause =>
        Effect.as(Effect.logError('Team memory MCP dispatch failed.', cause), json({error: 'internal-error'}, 500)),
      ),
    );
  const terminate = (sessionId: string, protocolVersion: string | undefined) =>
    Effect.asVoid(
      dispatch(
        HttpServerRequest.fromWeb(
          new Request(`${INTERNAL_ORIGIN}${TEAM_MEMORY_MCP_PATH}`, {
            headers: {
              'mcp-session-id': sessionId,
              ...(protocolVersion === undefined ? {} : {'mcp-protocol-version': protocolVersion}),
            },
            method: 'DELETE',
          }),
        ),
      ),
    );
  const sessions = makeTeamMemorySessions(
    {cap: options.limits.sessionCap, idleSeconds: options.limits.sessionIdleSeconds},
    terminate,
    metrics,
  );

  const authorized = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.map(options.configSource.bearerToken, expected =>
      bearerTokenMatches(request.headers.authorization, expected),
    );
  const unauthorized = json({error: 'unauthorized'}, 401, {'www-authenticate': 'Bearer realm="threadnote"'});

  const ready = Effect.gen(function* () {
    const config = yield* options.configSource.current;
    if (options.readiness) yield* options.readiness;
    return json({shares: config.shares.length, status: 'ready'}, 200);
  }).pipe(Effect.catchCause(() => Effect.succeed(json({status: 'not-ready'}, 503))));

  const routeOf = (pathname: string): TeamMemoryRoute =>
    pathname === '/healthz' || pathname === '/readyz'
      ? 'health'
      : pathname === '/metrics'
        ? 'metrics'
        : pathname === TEAM_MEMORY_MCP_PATH
          ? 'mcp'
          : 'other';

  const respond = (request: HttpServerRequest.HttpServerRequest, pathname: string) =>
    Effect.gen(function* () {
      if (pathname === '/healthz') return json({status: 'ok'}, 200);
      if (pathname === '/readyz') return yield* ready;
      if (pathname !== '/metrics' && pathname !== TEAM_MEMORY_MCP_PATH) return json({error: 'not-found'}, 404);
      if (!(yield* authorized(request))) return unauthorized;
      if (pathname === '/metrics') {
        const gate = yield* recallGate.snapshot;
        const text = yield* metrics
          .scrape({recallQueued: gate.queued, recallRunning: gate.running, sessions: yield* sessions.count})
          .pipe(Effect.provideContext(services));
        return HttpServerResponse.text(text, {contentType: 'text/plain; version=0.0.4; charset=utf-8'});
      }
      const body = request.method === 'POST' ? Option.getOrUndefined(yield* Effect.option(request.json)) : undefined;
      return yield* sessions.handle({body, headers: request.headers, method: request.method}, dispatch(request));
    });

  const handler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const pathname = EffectString.split('?')(request.url)[0];
    const response = yield* respond(request, pathname);
    yield* metrics.httpRequest(routeOf(pathname), response.status);
    return response;
  });

  return {handler, metrics, recallGate, sessions} satisfies TeamMemoryHttpApp;
});
