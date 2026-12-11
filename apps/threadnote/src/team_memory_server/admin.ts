import {Array as EffectArray, Effect, FileSystem, Option, Path, Schema, String as EffectString} from 'effect';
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
  /^\/admin\/shares\/(?<share>[a-z0-9][a-z0-9._-]*)\/(?<action>retry|conflicts)(?:\/(?<conflict>tc-[0-9a-f]{24}))?$/u;
/** The unauthenticated identity route: it proves that the listener holds this run's token before the CLI sends it. */
const ADMIN_IDENTITY_ROUTE = '/admin/identity';
const NONCE = /^[0-9a-f]{32}$/u;
const RETRY_FAILURE_CAUSES: readonly TeamMemoryRetryFailureCause[] = ['git-unavailable', 'journal-unavailable'];

export class TeamMemoryAdminError extends Schema.TaggedError<TeamMemoryAdminError, {readonly brand: unique symbol}>()(
  'TeamMemoryAdminError',
  {message: Schema.String},
) {}

export interface TeamMemoryAdminTarget {
  readonly retryShare: (share: string) => Effect.Effect<TeamMemoryShareStatus | undefined, unknown>;
  readonly shareConflicts: (share: string) => Effect.Effect<TeamMemoryShareConflictList | undefined, unknown>;
  readonly shareConflict: (share: string, id: string) => Effect.Effect<TeamMemoryShareConflict | undefined, unknown>;
}

/** The identity proof of the admin listener for a nonce: an HMAC keyed by the digest of this run's token. */
const identityProof = (tokenDigest: string, nonce: string) => hmacSha256Hex(tokenDigest, `threadnote-admin:${nonce}`);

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
 * lists the newest rebase conflicts of a share without content, and `GET /admin/shares/{id}/conflicts/{conflict}`
 * shows one with both versions. Every share request needs the admin token from the data home, so only a process
 * with access to the writer volume, such as `threadnote serve admin` in the pod, can call it.
 * `GET /admin/identity?nonce=` needs no token: it proves that the listener holds this run's token, so the CLI never
 * sends the token to another process that took the port.
 */
export function makeTeamMemoryAdminHandler(target: TeamMemoryAdminTarget, tokenDigest: string) {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const [pathname = '', query = ''] = EffectString.split('?')(request.url);
    if (pathname === ADMIN_IDENTITY_ROUTE) {
      const nonce = new URLSearchParams(query).get('nonce') ?? '';
      return NONCE.test(nonce)
        ? HttpServerResponse.jsonUnsafe({proof: identityProof(tokenDigest, nonce)}, {status: 200})
        : HttpServerResponse.jsonUnsafe({error: 'bad-nonce'}, {status: 400});
    }
    const authorization = request.headers.authorization ?? '';
    const presented = EffectString.startsWith('Bearer ')(authorization)
      ? EffectString.trim(EffectString.slice('Bearer '.length)(authorization))
      : '';
    if (presented.length === 0 || !constantTimeHexEqual(sha256HexSync(presented), tokenDigest))
      return HttpServerResponse.jsonUnsafe({error: 'unauthorized'}, {status: 401});
    const match = ADMIN_SHARE_ROUTE.exec(pathname);
    const share = match?.groups?.share;
    if (share === undefined) return HttpServerResponse.jsonUnsafe({error: 'not-found'}, {status: 404});
    if (match?.groups?.action === 'conflicts') {
      if (request.method !== 'GET') return HttpServerResponse.jsonUnsafe({error: 'method-not-allowed'}, {status: 405});
      const id = match?.groups?.conflict;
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
        : HttpServerResponse.jsonUnsafe({...listed.success, share}, {status: 200});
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

/** Calls one admin route of the writer in this pod with the admin token from the data home. */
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
  // The listener must prove that it holds this run's token before the token is sent.
  const nonce = EffectString.replaceAll('-', '')(randomUuidV4());
  const identity = yield* send(HttpClientRequest.get(`http://${origin}${ADMIN_IDENTITY_ROUTE}?nonce=${nonce}`));
  const proof = yield* identity.json.pipe(Effect.orElseSucceed(() => undefined));
  if (
    identity.status !== 200 ||
    typeof proof !== 'object' ||
    proof === null ||
    !('proof' in proof) ||
    typeof proof.proof !== 'string' ||
    !constantTimeHexEqual(proof.proof, identityProof(sha256HexSync(token), nonce))
  )
    return yield* TeamMemoryAdminError.make({
      message: `The listener on ${origin} is not this writer run: it could not prove the admin token. The token was not sent. Check the writer, or pass --admin-port.`,
    });
  const url = `http://${origin}${route}`;
  const response = yield* send(
    (method === 'GET' ? HttpClientRequest.get(url) : HttpClientRequest.post(url)).pipe(
      HttpClientRequest.setHeader('authorization', `Bearer ${token}`),
    ),
  );
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ''));
  if (response.status !== 200)
    return yield* TeamMemoryAdminError.make({
      message: `The writer on ${origin} refused the request (${response.status}): ${body}`,
    });
  return body;
});

/** `threadnote serve admin retry-share <id>`: asks the writer in this pod to retry one share. */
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
 * `threadnote serve admin conflicts <id> [--id <conflict>]`: lists the newest rebase conflicts of one share without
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
