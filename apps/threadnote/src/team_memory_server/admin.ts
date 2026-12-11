import {Array as EffectArray, Clock, Effect, FileSystem, Option, Path, Schema, String as EffectString} from 'effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import {constantTimeHexEqual, hmacSha256Hex} from '@threadnote/platform/hmac';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {randomUuidV4} from '@threadnote/platform/uuid';
import type {
  TeamMemoryRetryFailureCause,
  TeamMemoryShareConflict,
  TeamMemoryShareConflictList,
  TeamMemoryShareStatus,
} from './write_pipeline.js';

/** The admin listener binds only to loopback; it is never on the gateway path. */
export const TEAM_MEMORY_ADMIN_HOST = '127.0.0.1';
/** The admin token lives in the writer data home, readable only by the server user. */
export const TEAM_MEMORY_ADMIN_TOKEN_PATH = ['threadnote', 'team-memory', 'admin.token'] as const;
/** The bound admin port of this server run, next to the token, so the admin commands find a non-default port. */
export const TEAM_MEMORY_ADMIN_PORT_PATH = ['threadnote', 'team-memory', 'admin.port'] as const;

const ADMIN_SHARE_ROUTE =
  /^\/admin\/shares\/(?<share>[a-z0-9][a-z0-9._-]*)\/(?<action>retry|conflicts)(?:\/(?<conflict>tc-[0-9a-f]{24})(?<resolve>\/resolve)?)?$/u;
const NONCE = /^[0-9a-f]{32}$/u;
const TIMESTAMP = /^\d{1,15}$/u;
/** The signed admin request headers. The token itself never leaves the data home. */
export const TEAM_MEMORY_ADMIN_NONCE_HEADER = 'x-threadnote-admin-nonce';
export const TEAM_MEMORY_ADMIN_TIMESTAMP_HEADER = 'x-threadnote-admin-timestamp';
export const TEAM_MEMORY_ADMIN_SIGNATURE_HEADER = 'x-threadnote-admin-signature';
/** The admin port that the caller signed for; it lets a request that a relay forwarded fail as `wrong-port`. */
export const TEAM_MEMORY_ADMIN_PORT_HEADER = 'x-threadnote-admin-port';
/** A signed request is accepted this long before or after its timestamp. */
const ADMIN_REQUEST_WINDOW_MILLISECONDS = 60_000;
/** The most nonces that the replay set keeps; a full set refuses new requests until old nonces expire. */
const MAX_ADMIN_NONCES = 4096;
const RETRY_FAILURE_CAUSES: readonly TeamMemoryRetryFailureCause[] = ['git-unavailable', 'journal-unavailable'];

const ADMIN_AUTH_FAILURES = [
  'bad-signature',
  'nonce-capacity',
  'replayed-nonce',
  'stale-timestamp',
  'wrong-port',
] as const;
/** Why the writer refused an admin request with 401, as a bounded code. */
export type TeamMemoryAdminAuthFailure = (typeof ADMIN_AUTH_FAILURES)[number];

/** What the operator does next for each admin 401 reason. */
const ADMIN_AUTH_FAILURE_HINTS: Readonly<Record<TeamMemoryAdminAuthFailure, string>> = {
  'bad-signature':
    'The admin token or the port file does not belong to the running writer, for example after a writer restart. Run the command again in the writer pod.',
  'nonce-capacity':
    'The writer saw too many admin requests in the last minute. Wait one minute and run the command again.',
  'replayed-nonce': 'The writer already accepted this request once. Run the command again.',
  'stale-timestamp':
    'The request time differs from the writer clock by more than 60 seconds. Check the clock of the pod and run the command again.',
  'wrong-port':
    'The request reached the writer on another port than it was signed for. Pass the bound admin port with --admin-port, without a relay.',
};

export class TeamMemoryAdminError extends Schema.TaggedError<TeamMemoryAdminError, {readonly brand: unique symbol}>()(
  'TeamMemoryAdminError',
  {message: Schema.String},
) {}

export interface TeamMemoryAdminTarget {
  readonly retryShare: (share: string) => Effect.Effect<TeamMemoryShareStatus | undefined, unknown>;
  readonly shareConflicts: (share: string) => Effect.Effect<TeamMemoryShareConflictList | undefined, unknown>;
  readonly shareConflict: (share: string, id: string) => Effect.Effect<TeamMemoryShareConflict | undefined, unknown>;
  readonly resolveShareConflict: (share: string, id: string) => Effect.Effect<object | undefined, unknown>;
}

/**
 * The signature of one admin request: an HMAC keyed by the SHA-256 digest of this run's token over the method, the
 * path, the bound admin port, the timestamp in epoch milliseconds, and a random nonce. A relay on another port, a
 * changed request, an old request or a replayed request does not verify.
 */
export const teamMemoryAdminSignature = (
  tokenDigest: string,
  request: {
    readonly method: string;
    readonly path: string;
    readonly port: number;
    readonly timestamp: number;
    readonly nonce: string;
  },
) =>
  hmacSha256Hex(tokenDigest, `${request.method}|${request.path}|${request.port}|${request.timestamp}|${request.nonce}`);

const adminTokenPath = (path: Path.Path, agentContextHome: string) =>
  path.join(agentContextHome, ...TEAM_MEMORY_ADMIN_TOKEN_PATH);

/** Writes a new random admin token for this server run (mode 0600) and returns its digest. */
export const issueTeamMemoryAdminToken = Effect.fn('teamMemory.issueAdminToken')(function* (agentContextHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = adminTokenPath(path, agentContextHome);
  const token = randomUuidV4();
  yield* fs.makeDirectory(path.dirname(file), {recursive: true, mode: 0o700});
  yield* fs.writeFileString(file, `${token}\n`, {mode: 0o600});
  yield* fs.chmod(file, 0o600);
  return sha256HexSync(token);
});

/**
 * Records the bound admin port of this server run (mode 0600), next to the admin token, and removes it when the
 * scope closes, so a clean exit leaves no stale port for the admin commands.
 */
export const recordTeamMemoryAdminPort = Effect.fn('teamMemory.recordAdminPort')(function* (
  agentContextHome: string,
  port: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(agentContextHome, ...TEAM_MEMORY_ADMIN_PORT_PATH);
  yield* Effect.acquireRelease(
    Effect.andThen(fs.writeFileString(file, `${port}\n`, {mode: 0o600}), fs.chmod(file, 0o600)),
    () => fs.remove(file, {force: true}).pipe(Effect.ignore),
  );
});

/** The admin port that the running writer recorded, or `undefined` when no valid port file exists. */
export const readTeamMemoryAdminPort = Effect.fn('teamMemory.readAdminPort')(function* (agentContextHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs
    .readFileString(path.join(agentContextHome, ...TEAM_MEMORY_ADMIN_PORT_PATH))
    .pipe(Effect.option);
  const port = Option.isSome(text) ? Number(EffectString.trim(text.value)) : Number.NaN;
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : undefined;
});

/**
 * The loopback admin routes of the writer. `POST /admin/shares/{id}/retry` is the operator retry of a share that is
 * `stuck` by a permanent error (D-STUCK-EXIT); a failure names a bounded `cause`. `GET /admin/shares/{id}/conflicts`
 * lists the newest open rebase conflicts of a share without content, `GET /admin/shares/{id}/conflicts/{conflict}`
 * shows one with both versions, and `POST .../{conflict}/resolve` marks it resolved. Every request is signed with
 * the admin token from the data home and bound to the admin port (see `teamMemoryAdminSignature`), so only a
 * process with access to the writer volume, such as `threadnote serve admin` in the pod, can call it, and the token
 * is never sent.
 */
export function makeTeamMemoryAdminHandler(target: TeamMemoryAdminTarget, tokenDigest: string, boundPort: number) {
  /** Recent nonces and when they expire; a nonce is accepted once. */
  const seen = new Map<string, number>();
  /** Verifies a signed request; returns why it fails, or `undefined` when it is accepted. */
  const verify = (
    request: HttpServerRequest.HttpServerRequest,
    pathname: string,
    now: number,
  ): TeamMemoryAdminAuthFailure | undefined => {
    for (const [nonce, expiresAt] of seen) if (expiresAt < now) seen.delete(nonce);
    const nonce = request.headers[TEAM_MEMORY_ADMIN_NONCE_HEADER] ?? '';
    const timestampText = request.headers[TEAM_MEMORY_ADMIN_TIMESTAMP_HEADER] ?? '';
    const signature = request.headers[TEAM_MEMORY_ADMIN_SIGNATURE_HEADER] ?? '';
    const signedPort = request.headers[TEAM_MEMORY_ADMIN_PORT_HEADER];
    if (!NONCE.test(nonce) || !TIMESTAMP.test(timestampText)) return 'bad-signature';
    const timestamp = Number(timestampText);
    const signedFor = (port: number) =>
      constantTimeHexEqual(
        signature,
        teamMemoryAdminSignature(tokenDigest, {method: request.method, nonce, path: pathname, port, timestamp}),
      );
    if (!signedFor(boundPort)) {
      // Only a request that the token signed for another port is `wrong-port`; anything else is `bad-signature`.
      const otherPort = signedPort !== undefined && /^\d{1,5}$/u.test(signedPort) ? Number(signedPort) : boundPort;
      return otherPort !== boundPort && signedFor(otherPort) ? 'wrong-port' : 'bad-signature';
    }
    if (Math.abs(now - timestamp) > ADMIN_REQUEST_WINDOW_MILLISECONDS) return 'stale-timestamp';
    if (seen.has(nonce)) return 'replayed-nonce';
    if (seen.size >= MAX_ADMIN_NONCES) return 'nonce-capacity';
    seen.set(nonce, timestamp + ADMIN_REQUEST_WINDOW_MILLISECONDS);
    return undefined;
  };
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const [pathname = ''] = EffectString.split('?')(request.url);
    const refused = verify(request, pathname, yield* Clock.currentTimeMillis);
    if (refused !== undefined)
      return HttpServerResponse.jsonUnsafe({error: 'unauthorized', reason: refused}, {status: 401});
    const match = ADMIN_SHARE_ROUTE.exec(pathname);
    const share = match?.groups?.share;
    if (share === undefined) return HttpServerResponse.jsonUnsafe({error: 'not-found'}, {status: 404});
    if (match?.groups?.action === 'conflicts') {
      const id = match?.groups?.conflict;
      if (match?.groups?.resolve !== undefined && id !== undefined) {
        if (request.method !== 'POST')
          return HttpServerResponse.jsonUnsafe({error: 'method-not-allowed'}, {status: 405});
        const resolved = yield* Effect.result(target.resolveShareConflict(share, id));
        if (resolved._tag === 'Failure') return HttpServerResponse.jsonUnsafe({error: 'resolve-failed'}, {status: 500});
        return resolved.success === undefined
          ? HttpServerResponse.jsonUnsafe({error: 'unknown-conflict'}, {status: 404})
          : HttpServerResponse.jsonUnsafe(resolved.success, {status: 200});
      }
      if (request.method !== 'GET') return HttpServerResponse.jsonUnsafe({error: 'method-not-allowed'}, {status: 405});
      if (id !== undefined) {
        const shown = yield* Effect.result(target.shareConflict(share, id));
        if (shown._tag === 'Failure') return HttpServerResponse.jsonUnsafe({error: 'conflicts-failed'}, {status: 500});
        return shown.success === undefined
          ? HttpServerResponse.jsonUnsafe({error: 'unknown-conflict'}, {status: 404})
          : HttpServerResponse.jsonUnsafe(shown.success, {status: 200});
      }
      const listed = yield* Effect.result(target.shareConflicts(share));
      if (listed._tag === 'Failure') return HttpServerResponse.jsonUnsafe({error: 'conflicts-failed'}, {status: 500});
      return listed.success === undefined
        ? HttpServerResponse.jsonUnsafe({error: 'unknown-share'}, {status: 404})
        : HttpServerResponse.jsonUnsafe(
            {
              ...listed.success,
              share,
              hint: `Show one conflict: threadnote serve admin conflicts ${share} --id <conflictId>. Mark it resolved: threadnote serve admin resolve-conflict ${share} --id <conflictId>.`,
            },
            {status: 200},
          );
    }
    if (match?.groups?.conflict !== undefined)
      return HttpServerResponse.jsonUnsafe({error: 'not-found'}, {status: 404});
    if (request.method !== 'POST') return HttpServerResponse.jsonUnsafe({error: 'method-not-allowed'}, {status: 405});
    const retried = yield* Effect.result(target.retryShare(share));
    if (retried._tag === 'Failure') {
      const failure: unknown = retried.failure;
      const cause = Option.getOrElse(
        EffectArray.findFirst(RETRY_FAILURE_CAUSES, code => code === failure),
        () => 'internal' as const,
      );
      return HttpServerResponse.jsonUnsafe({cause, error: 'retry-failed'}, {status: 500});
    }
    const status = retried.success;
    return status === undefined
      ? HttpServerResponse.jsonUnsafe({error: 'unknown-share'}, {status: 404})
      : HttpServerResponse.jsonUnsafe(status, {status: 200});
  });
}

const AdminRefusal = Schema.Struct({reason: Schema.Literals(ADMIN_AUTH_FAILURES)});
const decodeAdminRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(AdminRefusal));

/** The 401 reason code in an admin response body, or `undefined`. */
const adminAuthFailureOf = (body: string) =>
  Option.getOrUndefined(Option.map(decodeAdminRefusal(body), refusal => refusal.reason));

/** Calls one admin route of the writer in this pod, signed with the admin token from the data home. */
const requestTeamMemoryAdmin = Effect.fn('teamMemory.requestAdmin')(function* (
  agentContextHome: string,
  method: 'GET' | 'POST',
  route: string,
  port: number | undefined,
  defaultPort: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const token = EffectString.trim(
    yield* fs
      .readFileString(adminTokenPath(path, agentContextHome))
      .pipe(
        Effect.mapError(() =>
          TeamMemoryAdminError.make({message: 'The admin token is missing. Run this command in the writer pod.'}),
        ),
      ),
  );
  // An explicit port wins; otherwise the port that the running writer recorded, then the default.
  const target = port ?? (yield* readTeamMemoryAdminPort(agentContextHome)) ?? defaultPort;
  const origin = `${TEAM_MEMORY_ADMIN_HOST}:${target}`;
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    HttpClient.execute(request).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- The one-shot operator CLI command is the entry point.
      Effect.provide(FetchHttpClient.layer),
      Effect.mapError(error =>
        TeamMemoryAdminError.make({
          message: `The writer admin route on ${origin} is unreachable: ${error.message}. Check that the writer runs in this pod, or pass --admin-port.`,
        }),
      ),
    );
  const nonce = EffectString.replaceAll('-', '')(randomUuidV4());
  const timestamp = yield* Clock.currentTimeMillis;
  const signature = teamMemoryAdminSignature(sha256HexSync(token), {
    method,
    nonce,
    path: route,
    port: target,
    timestamp,
  });
  const url = `http://${origin}${route}`;
  const response = yield* send(
    (method === 'GET' ? HttpClientRequest.get(url) : HttpClientRequest.post(url)).pipe(
      HttpClientRequest.setHeader(TEAM_MEMORY_ADMIN_NONCE_HEADER, nonce),
      HttpClientRequest.setHeader(TEAM_MEMORY_ADMIN_TIMESTAMP_HEADER, String(timestamp)),
      HttpClientRequest.setHeader(TEAM_MEMORY_ADMIN_SIGNATURE_HEADER, signature),
      HttpClientRequest.setHeader(TEAM_MEMORY_ADMIN_PORT_HEADER, String(target)),
    ),
  );
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ''));
  if (response.status !== 200) {
    const reason = response.status === 401 ? adminAuthFailureOf(body) : undefined;
    return yield* TeamMemoryAdminError.make({
      message: `The writer on ${origin} refused the request (${response.status}): ${body}${reason === undefined ? '' : `\n${ADMIN_AUTH_FAILURE_HINTS[reason]}`}`,
    });
  }
  return body;
});

/** `threadnote serve admin retry-share <share>`: asks the writer in this pod to retry one share. */
export const requestTeamMemoryShareRetry = (
  agentContextHome: string,
  share: string,
  port: number | undefined,
  defaultPort: number,
) =>
  requestTeamMemoryAdmin(
    agentContextHome,
    'POST',
    `/admin/shares/${encodeURIComponent(share)}/retry`,
    port,
    defaultPort,
  );

/**
 * `threadnote serve admin conflicts <share> [--id <conflictId>]`: lists the newest rebase conflicts of one share without
 * content, or shows one conflict with both versions.
 */
export const requestTeamMemoryShareConflicts = (
  agentContextHome: string,
  share: string,
  conflict: string | undefined,
  port: number | undefined,
  defaultPort: number,
) =>
  requestTeamMemoryAdmin(
    agentContextHome,
    'GET',
    `/admin/shares/${encodeURIComponent(share)}/conflicts${conflict === undefined ? '' : `/${encodeURIComponent(conflict)}`}`,
    port,
    defaultPort,
  );

/** `threadnote serve admin resolve-conflict <share> --id <conflictId>`: marks one conflict of a share resolved. */
export const requestTeamMemoryConflictResolve = (
  agentContextHome: string,
  share: string,
  conflict: string,
  port: number | undefined,
  defaultPort: number,
) =>
  requestTeamMemoryAdmin(
    agentContextHome,
    'POST',
    `/admin/shares/${encodeURIComponent(share)}/conflicts/${encodeURIComponent(conflict)}/resolve`,
    port,
    defaultPort,
  );
