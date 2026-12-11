import {Array as EffectArray, Clock, Effect, Schedule, type Scope} from 'effect';
import * as HttpEffect from 'effect/http/HttpEffect';
import type * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import type {TeamMemoryMetrics} from './metrics.js';
import {TEAM_MEMORY_BUSY_RETRY_AFTER_SECONDS} from './recall_gate.js';

const MCP_SESSION_ID_HEADER = 'mcp-session-id';
const MCP_PROTOCOL_VERSION_HEADER = 'mcp-protocol-version';
const SESSION_SWEEP_INTERVAL = '1 minute';

export interface TeamMemorySessionOptions {
  /** The most open 2025 sessions. Stateless `v2026_07_28` calls never count. */
  readonly cap: number;
  readonly idleSeconds: number;
  readonly retryAfterSeconds?: number;
}

/** The parts of an MCP HTTP request that session admission reads. */
export interface TeamMemoryMcpRequest {
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly method: string;
}

interface TrackedSession {
  lastSeenMillis: number;
  readonly protocolVersion: string | undefined;
}

export interface TeamMemorySessions {
  /** Admits the request, forwards it, and records the session that the response opens, uses or ends. */
  readonly handle: <E, R>(
    request: TeamMemoryMcpRequest,
    forward: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | Scope.Scope | HttpServerRequest.HttpServerRequest>;
  /** Ends every session idle for the configured time and returns how many ended. */
  readonly expireIdle: Effect.Effect<number>;
  readonly count: Effect.Effect<number>;
  /** Runs `expireIdle` on a fixed interval in the current scope. */
  readonly runSweeper: Effect.Effect<void, never, Scope.Scope>;
}

const isInitialize = (body: unknown): boolean =>
  typeof body === 'object' && body !== null && 'method' in body && body.method === 'initialize';

const initializeProtocolVersion = (body: unknown): string | undefined => {
  if (typeof body !== 'object' || body === null || !('params' in body)) return undefined;
  const params = body.params;
  return typeof params === 'object' &&
    params !== null &&
    'protocolVersion' in params &&
    typeof params.protocolVersion === 'string'
    ? params.protocolVersion
    : undefined;
};

const requestId = (body: unknown): string | number | null =>
  typeof body === 'object' &&
  body !== null &&
  'id' in body &&
  (typeof body.id === 'string' || typeof body.id === 'number')
    ? body.id
    : null;

/**
 * Single-server admission of 2025 MCP sessions. The Effect MCP layer can end a session only through DELETE, so an idle
 * session expires through `terminate`, an internal DELETE. Over the cap, idle sessions expire first; if the count is
 * still at the cap, a new initialize gets a busy result with a retry hint.
 */
export function makeTeamMemorySessions(
  options: TeamMemorySessionOptions,
  terminate: (sessionId: string, protocolVersion: string | undefined) => Effect.Effect<void>,
  metrics?: Pick<TeamMemoryMetrics, 'sessionExpired' | 'sessionRejected'>,
): TeamMemorySessions {
  const sessions = new Map<string, TrackedSession>();
  let pendingInitializations = 0;
  const idleMillis = options.idleSeconds * 1000;
  const retryAfterSeconds = options.retryAfterSeconds ?? TEAM_MEMORY_BUSY_RETRY_AFTER_SECONDS;

  const expireIdle = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const expired = EffectArray.filter([...sessions], ([, session]) => now - session.lastSeenMillis >= idleMillis);
    for (const [sessionId, session] of expired) {
      sessions.delete(sessionId);
      yield* terminate(sessionId, session.protocolVersion);
      if (metrics) yield* metrics.sessionExpired;
    }
    return expired.length;
  });

  const busy = (body: unknown) =>
    HttpServerResponse.jsonUnsafe(
      {
        error: {
          code: -32_000,
          data: {failureCode: 'busy', retryAfterSeconds},
          message: `Threadnote team memory is busy: the session cap of ${options.cap} is reached. Retry after ${retryAfterSeconds} seconds, or use the stateless protocol 2026-07-28.`,
        },
        id: requestId(body),
        jsonrpc: '2.0',
      },
      {headers: {'retry-after': String(retryAfterSeconds)}, status: 503},
    );

  const touch = (sessionId: string | undefined) =>
    Effect.gen(function* () {
      const session = sessionId === undefined ? undefined : sessions.get(sessionId);
      if (session) session.lastSeenMillis = yield* Clock.currentTimeMillis;
    });

  const handle = <E, R>(
    request: TeamMemoryMcpRequest,
    forward: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | Scope.Scope | HttpServerRequest.HttpServerRequest> =>
    Effect.gen(function* () {
      const sessionId = request.headers[MCP_SESSION_ID_HEADER];
      if (request.method === 'POST' && sessionId === undefined && isInitialize(request.body)) {
        if (sessions.size + pendingInitializations >= options.cap) yield* expireIdle;
        if (sessions.size + pendingInitializations >= options.cap) {
          if (metrics) yield* metrics.sessionRejected('cap');
          return busy(request.body);
        }
        // The slot stays reserved until the final response names the session, so concurrent starts cannot pass
        // the cap. The request scope releases a slot that no response claimed.
        pendingInitializations += 1;
        let reserved = true;
        const release = Effect.sync(() => {
          if (reserved) pendingInitializations -= 1;
          reserved = false;
        });
        yield* Effect.addFinalizer(() => release);
        const response = yield* forward.pipe(Effect.onError(() => release));
        // The MCP layer adds the session header in a pre-response handler; this one runs after it.
        yield* HttpEffect.appendPreResponseHandler((_request, final) =>
          Effect.gen(function* () {
            const opened = final.headers[MCP_SESSION_ID_HEADER];
            if (final.status === 200 && opened !== undefined && reserved)
              sessions.set(opened, {
                lastSeenMillis: yield* Clock.currentTimeMillis,
                protocolVersion: final.headers[MCP_PROTOCOL_VERSION_HEADER] ?? initializeProtocolVersion(request.body),
              });
            yield* release;
            return final;
          }),
        );
        return response;
      }
      if (sessionId === undefined) return yield* forward;
      yield* touch(sessionId);
      const response = yield* forward;
      if (response.status === 404 || (request.method === 'DELETE' && response.status === 204))
        sessions.delete(sessionId);
      else yield* touch(sessionId);
      return response;
    });

  return {
    count: Effect.sync(() => sessions.size),
    expireIdle,
    handle,
    runSweeper: Effect.asVoid(Effect.forkScoped(Effect.repeat(expireIdle, Schedule.spaced(SESSION_SWEEP_INTERVAL)))),
  };
}
