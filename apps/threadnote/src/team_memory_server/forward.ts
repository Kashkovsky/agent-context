import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
  Array as EffectArray,
  Duration,
  Effect,
  Option,
  Predicate,
  Record as EffectRecord,
  String as EffectString,
} from 'effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import {TEAM_MEMORY_MCP_PATH} from './http.js';
import type {TeamMemoryReader, TeamMemoryReaderSequences} from './reader.js';

/** A write that reaches a reader while the writer restarts gets this retry hint. */
export const TEAM_MEMORY_WRITER_UNAVAILABLE_RETRY_AFTER_MILLISECONDS = 5000;
/** A forwarded call that the writer does not answer in this time counts as a writer that is down. */
const FORWARD_TIMEOUT_MILLISECONDS = 25_000;
/** A read with `minSequence` waits this long for the overlay of the reader before it goes to the writer. */
export const TEAM_MEMORY_READER_MIN_SEQUENCE_WAIT_MILLISECONDS = 2000;

/** The tools that only the writer serves: a reader forwards them. */
const WRITER_TOOLS: ReadonlySet<string> = new Set(['memory_write_status', 'remember_context']);
/** The tools that a reader serves from its own copy. */
const READ_TOOLS: ReadonlySet<string> = new Set(['list_context', 'read_context', 'recall_context']);

/** Headers that belong to one connection and are never forwarded. */
const HOP_BY_HOP = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** The writer answer of a forwarded call. */
export interface TeamMemoryForwardedResponse {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly body: string;
}

export interface TeamMemoryForwarder {
  /**
   * Sends one stateless MCP request to the writer with the caller headers, the bearer token included. `undefined`
   * when the writer does not answer, or answers that it is not available (`502`, `503`, `504`).
   */
  readonly forward: (request: {
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly body: string;
  }) => Effect.Effect<TeamMemoryForwardedResponse | undefined>;
}

/** The forwarder to the writer service at `writerUrl`, for example `http://threadnote-writer:8080`. */
export const makeTeamMemoryForwarder = (
  writerUrl: string,
  timeoutMilliseconds = FORWARD_TIMEOUT_MILLISECONDS,
): TeamMemoryForwarder => {
  const url = `${EffectString.replace(/\/+$/u, '')(writerUrl)}${TEAM_MEMORY_MCP_PATH}`;
  return {
    forward: request =>
      Effect.gen(function* () {
        const headers = EffectRecord.filter(
          request.headers,
          (value, name): value is string => value !== undefined && !HOP_BY_HOP.has(name),
        );
        const response = yield* HttpClient.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders(headers),
            HttpClientRequest.bodyText(request.body, headers['content-type'] ?? 'application/json'),
          ),
        );
        const body = yield* response.text;
        return {body, contentType: response.headers['content-type'], status: response.status};
      }).pipe(
        Effect.timeout(Duration.millis(timeoutMilliseconds)),
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Each forwarded call is a self-contained request to the writer; the forwarder owns its HTTP client.
        Effect.provide(FetchHttpClient.layer),
        Effect.map((response): TeamMemoryForwardedResponse | undefined =>
          response.status === 502 || response.status === 503 || response.status === 504 ? undefined : response,
        ),
        Effect.catchCause(cause =>
          Effect.as(
            Effect.logWarning('Team memory reader: the writer did not answer a forwarded call.', cause),
            undefined,
          ),
        ),
      ),
  };
};

/** The result of a write while the writer is not available: nothing was written, and the same write is safe later. */
export const teamMemoryWriterUnavailableResult = (): CallToolResult => ({
  content: [
    {
      type: 'text',
      text: `Threadnote team memory is busy: the writer is not available now, for example while it restarts. Nothing was written. It is safe to send the same call again after retryAfterMs.`,
    },
  ],
  isError: true,
  structuredContent: {
    failureCode: 'busy',
    retryAfterMs: TEAM_MEMORY_WRITER_UNAVAILABLE_RETRY_AFTER_MILLISECONDS,
    retryAfterSeconds: TEAM_MEMORY_WRITER_UNAVAILABLE_RETRY_AFTER_MILLISECONDS / 1000,
    retrySafe: true,
    state: 'failed',
  },
});

/** The JSON-RPC payload of a JSON or a single-event SSE body; `undefined` when it does not parse. */
const parseJsonRpc = (body: string): Readonly<Record<string, unknown>> | undefined => {
  const data = EffectArray.filter(EffectString.split('\n')(body), line => EffectString.startsWith('data:')(line));
  const text = data.length === 0 ? body : EffectString.slice('data:'.length)(data.at(-1) ?? '');
  const parsed = Option.getOrUndefined(Option.liftThrowable((): unknown => JSON.parse(text))());
  return Predicate.isObject(parsed) ? parsed : undefined;
};

const jsonRpcResponse = (payload: unknown, status = 200) => HttpServerResponse.jsonUnsafe(payload, {status});

const forwardedResponse = (response: TeamMemoryForwardedResponse) =>
  HttpServerResponse.text(response.body, {
    contentType: response.contentType ?? 'application/json',
    status: response.status,
  });

const READER_META = 'threadnote.io/team-memory-reader';

/** Adds the reader sequences to a tool result: in `_meta` always, and in the structured content when it has one. */
const withSequences = (result: Readonly<Record<string, unknown>>, sequences: TeamMemoryReaderSequences) => ({
  ...result,
  _meta: {...(Predicate.isObject(result._meta) ? result._meta : {}), [READER_META]: sequences},
  ...(Predicate.isObject(result.structuredContent)
    ? {structuredContent: {...result.structuredContent, ...sequences}}
    : {}),
});

/** Adds a staleness notice to a tool result that is not an error. */
const withStaleNotice = (
  result: Readonly<Record<string, unknown>>,
  text: string,
  structured: Readonly<Record<string, unknown>>,
) =>
  result.isError === true || !EffectArray.isArray(result.content)
    ? result
    : {
        ...result,
        content: [...result.content, {type: 'text', text}],
        ...(Predicate.isObject(result.structuredContent)
          ? {structuredContent: {...result.structuredContent, ...structured}}
          : {}),
      };

/** Changes the tool result in a local JSON-RPC response; any other response is returned as it is. */
const annotateLocal = <E, R>(
  local: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  change: (result: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>,
) =>
  Effect.gen(function* () {
    const response = yield* local;
    const web = HttpServerResponse.toWeb(response);
    const body = yield* Effect.promise(() => web.text());
    const payload = parseJsonRpc(body);
    if (payload === undefined || !Predicate.isObject(payload.result))
      return HttpServerResponse.text(body, {
        contentType: web.headers.get('content-type') ?? 'application/json',
        status: web.status,
      });
    return jsonRpcResponse({...payload, result: change(payload.result)}, web.status);
  });

export interface TeamMemoryReaderRouteOptions {
  readonly reader: Pick<TeamMemoryReader, 'isStale' | 'reach' | 'sequences'>;
  readonly forwarder: TeamMemoryForwarder;
  readonly minSequenceWaitMilliseconds?: number;
}

/**
 * The phase 2 routing of one stateless MCP call on a reader:
 *
 * - `remember_context` and `memory_write_status` go to the writer. While the writer is down they get `busy` with a
 *   retry hint, and nothing is written.
 * - A read with `minSequence` waits a short time for the overlay to reach it, then goes to the writer. A read of a URI
 *   whose newest change came without its body goes to the writer too.
 * - Every other read is served from the reader copy, with its snapshot and overlay sequences. A read that should go
 *   to the writer while the writer is down is served from the reader copy with a staleness notice.
 * - Every other call (`tools/list`, `ping`) is served by the reader.
 */
export const makeTeamMemoryReaderRoute = (options: TeamMemoryReaderRouteOptions) => {
  const wait = options.minSequenceWaitMilliseconds ?? TEAM_MEMORY_READER_MIN_SEQUENCE_WAIT_MILLISECONDS;
  return <E, R>(
    request: {readonly headers: Readonly<Record<string, string | undefined>>; readonly body: string},
    local: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ) =>
    Effect.gen(function* () {
      const payload = parseJsonRpc(request.body);
      const params =
        payload?.method === 'tools/call' && Predicate.isObject(payload.params) ? payload.params : undefined;
      const name = typeof params?.name === 'string' ? params.name : undefined;
      if (name === undefined) return yield* local;
      if (WRITER_TOOLS.has(name)) {
        const forwarded = yield* options.forwarder.forward(request);
        if (forwarded !== undefined) return forwardedResponse(forwarded);
        return jsonRpcResponse({id: payload?.id ?? null, jsonrpc: '2.0', result: teamMemoryWriterUnavailableResult()});
      }
      if (!READ_TOOLS.has(name)) return yield* local;
      const input = Predicate.isObject(params?.arguments) ? params.arguments : {};
      const minSequence = typeof input.minSequence === 'number' ? input.minSequence : undefined;
      const uris = [
        ...(typeof input.uri === 'string' ? [input.uri] : []),
        ...(typeof input.uris === 'string' ? [input.uris] : []),
        ...(EffectArray.isArray(input.uris) ? EffectArray.filter(input.uris, Predicate.isString) : []),
      ];
      const behind = minSequence !== undefined && !(yield* options.reader.reach(minSequence, wait));
      const staleUris = EffectArray.filter(uris, uri => options.reader.isStale(uri));
      if (!behind && staleUris.length === 0)
        return yield* annotateLocal(local, result => withSequences(result, options.reader.sequences()));
      const forwarded = yield* options.forwarder.forward(request);
      if (forwarded !== undefined) return forwardedResponse(forwarded);
      return yield* annotateLocal(local, result => {
        const sequences = options.reader.sequences();
        const reason =
          minSequence !== undefined && behind
            ? `this reader has sequence ${sequences.overlaySequence}, older than minSequence ${minSequence}`
            : `this reader does not have the newest version of ${EffectArray.join(staleUris, ', ')}`;
        return withSequences(
          withStaleNotice(
            result,
            `Staleness notice: the team memory writer is not available now, and ${reason}. These results come from the reader copy and can miss the newest memories. Read again after the writer is back.`,
            {readerFreshness: 'stale', ...(minSequence === undefined ? {} : {minSequence})},
          ),
          sequences,
        );
      });
    });
};
