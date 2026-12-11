import {Array as EffectArray, Effect, FileSystem, Option, Path, Schema, String as EffectString} from 'effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpServerRequest from 'effect/http/HttpServerRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import {constantTimeHexEqual} from '@threadnote/platform/hmac';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {randomUuidV4} from '@threadnote/platform/uuid';
import type {TeamMemoryRetryFailureCause, TeamMemoryShareConflict, TeamMemoryShareStatus} from './write_pipeline.js';

/** The admin listener binds only to loopback; it is never on the gateway path. */
export const TEAM_MEMORY_ADMIN_HOST = '127.0.0.1';
/** The admin token lives in the writer data home, readable only by the server user. */
export const TEAM_MEMORY_ADMIN_TOKEN_PATH = ['threadnote', 'team-memory', 'admin.token'] as const;
/** The bound admin port of this server run, next to the token, so the admin commands find a non-default port. */
export const TEAM_MEMORY_ADMIN_PORT_PATH = ['threadnote', 'team-memory', 'admin.port'] as const;

const ADMIN_SHARE_ROUTE = /^\/admin\/shares\/(?<share>[a-z0-9][a-z0-9._-]*)\/(?<action>retry|conflicts)$/u;
const RETRY_FAILURE_CAUSES: readonly TeamMemoryRetryFailureCause[] = ['git-unavailable', 'journal-unavailable'];

export class TeamMemoryAdminError extends Schema.TaggedError<TeamMemoryAdminError, {readonly brand: unique symbol}>()(
  'TeamMemoryAdminError',
  {message: Schema.String},
) {}

export interface TeamMemoryAdminTarget {
  readonly retryShare: (share: string) => Effect.Effect<TeamMemoryShareStatus | undefined, unknown>;
  readonly shareConflicts: (share: string) => Effect.Effect<readonly TeamMemoryShareConflict[] | undefined, unknown>;
}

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

/** Records the bound admin port of this server run (mode 0600), next to the admin token. */
export const recordTeamMemoryAdminPort = Effect.fn('teamMemory.recordAdminPort')(function* (
  agentContextHome: string,
  port: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(agentContextHome, ...TEAM_MEMORY_ADMIN_PORT_PATH);
  yield* fs.writeFileString(file, `${port}\n`, {mode: 0o600});
  yield* fs.chmod(file, 0o600);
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
 * lists the rebase conflicts of a share with both versions, because the writer holds the data-home lock and
 * `threadnote share conflicts` cannot run while it serves. Every request needs the admin token from the data home, so only a
 * process with access to the writer volume, such as `threadnote serve admin` in the pod, can call it.
 */
export function makeTeamMemoryAdminHandler(target: TeamMemoryAdminTarget, tokenDigest: string) {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authorization = request.headers.authorization ?? '';
    const presented = EffectString.startsWith('Bearer ')(authorization)
      ? EffectString.trim(EffectString.slice('Bearer '.length)(authorization))
      : '';
    if (presented.length === 0 || !constantTimeHexEqual(sha256HexSync(presented), tokenDigest))
      return HttpServerResponse.jsonUnsafe({error: 'unauthorized'}, {status: 401});
    const pathname = EffectString.split('?')(request.url)[0];
    const match = ADMIN_SHARE_ROUTE.exec(pathname);
    const share = match?.groups?.share;
    if (share === undefined) return HttpServerResponse.jsonUnsafe({error: 'not-found'}, {status: 404});
    if (match?.groups?.action === 'conflicts') {
      if (request.method !== 'GET') return HttpServerResponse.jsonUnsafe({error: 'method-not-allowed'}, {status: 405});
      const listed = yield* Effect.result(target.shareConflicts(share));
      if (listed._tag === 'Failure') return HttpServerResponse.jsonUnsafe({error: 'conflicts-failed'}, {status: 500});
      return listed.success === undefined
        ? HttpServerResponse.jsonUnsafe({error: 'unknown-share'}, {status: 404})
        : HttpServerResponse.jsonUnsafe({conflicts: listed.success, share}, {status: 200});
    }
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
  const url = `http://${TEAM_MEMORY_ADMIN_HOST}:${target}${route}`;
  const response = yield* HttpClient.execute(
    (method === 'GET' ? HttpClientRequest.get(url) : HttpClientRequest.post(url)).pipe(
      HttpClientRequest.setHeader('authorization', `Bearer ${token}`),
    ),
  ).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- The one-shot operator CLI command is the entry point.
    Effect.provide(FetchHttpClient.layer),
    Effect.mapError(error =>
      TeamMemoryAdminError.make({message: `The writer admin route is unreachable: ${error.message}`}),
    ),
  );
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ''));
  if (response.status !== 200)
    return yield* TeamMemoryAdminError.make({message: `The writer refused the request (${response.status}): ${body}`});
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

/** `threadnote serve admin conflicts <id>`: lists the rebase conflicts of one share with both versions. */
export const requestTeamMemoryShareConflicts = (
  agentContextHome: string,
  share: string,
  port: number | undefined,
  defaultPort: number,
) =>
  requestTeamMemoryAdmin(
    agentContextHome,
    'GET',
    `/admin/shares/${encodeURIComponent(share)}/conflicts`,
    port,
    defaultPort,
  );
