import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
  Array as EffectArray,
  Cause,
  Duration,
  Effect,
  Option,
  Predicate,
  Record as EffectRecord,
  Stream,
  String as EffectString,
} from 'effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import {fromPromiseInterruptible} from '@threadnote/platform/errors';
import {memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {parseResourceId, resourceIdIsWithin, resourceIdWithoutAnchor} from '@threadnote/store/resource-id';
import {optionalResourceUri, requiredResourceUriList} from '../mcp/server/common.js';
import {TEAM_MEMORY_MCP_PATH} from './http.js';
import {withNotice} from './read_consistency.js';
import type {TeamMemoryReader, TeamMemoryReaderSequences} from './reader.js';
import {
  CurrentTeamMemoryRequestLogEntry,
  recordTeamMemoryForwarded,
  recordTeamMemoryRequestMethod,
  recordTeamMemoryToolOutcome,
} from './request_log.js';

/** A write that reaches a reader while the writer restarts gets this retry hint. */
export const TEAM_MEMORY_WRITER_UNAVAILABLE_RETRY_AFTER_MILLISECONDS = 5000;
/** The gateway stops a call after this time; the answer of a reader must reach it before then. */
const GATEWAY_CALL_LIMIT_SECONDS = 60;
/**
 * A forwarded call that the writer does not answer in this time ends with `writer-answer-lost`, never `busy`: the writer
 * can have run it. It is 5 seconds longer than the tool deadline of the writer (50 seconds by default), so a slow write
 * usually gets the writer answer. It ends 2 seconds before the gateway limit at the latest, so the agent gets
 * `writer-answer-lost` and not a gateway timeout; with a deadline of 54 seconds or more the margin over the deadline is
 * less than 5 seconds, and from 58 seconds the call can end before the writer answers.
 */
export const forwardTimeoutMilliseconds = (writerDeadlineSeconds: number) =>
  Math.min(writerDeadlineSeconds + 5, GATEWAY_CALL_LIMIT_SECONDS - 2) * 1000;
/** A read with `minSequence` waits this long for the overlay of the reader before it goes to the writer. */
const TEAM_MEMORY_READER_MIN_SEQUENCE_WAIT_MILLISECONDS = 2000;
/** A writer answer larger than this is not passed on; the caller gets an error. */
const MAX_FORWARDED_RESPONSE_BYTES = 32 * 1024 * 1024;
/** A staleness notice of recall or list names at most this many URIs. */
const MAX_NOTICE_URIS = 20;

/** The tools that only the writer serves: a reader forwards them. */
const WRITER_TOOLS: ReadonlySet<string> = new Set(['memory_write_status', 'remember_context']);
/** The tools that a reader serves from its own copy. */
const READ_TOOLS: ReadonlySet<string> = new Set(['list_context', 'read_context', 'recall_context']);

/**
 * The only caller headers that go to the writer: the bearer token, the MCP content negotiation and protocol, and the
 * client name that the MCP gateway adds (`source_agent_client`). The forwarder adds the request ID of the reader
 * request log line as `x-request-id`, so the reader and the writer lines of one call have the same request ID.
 */
const FORWARDED_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'authorization',
  'content-type',
  'mcp-method',
  'mcp-name',
  'mcp-protocol-version',
  'x-forwarded-user-agent',
]);

/** The writer answer of a forwarded call. */
export interface TeamMemoryForwardedResponse {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly body: string;
}

/**
 * The writer can have received a forwarded call that it did not answer: a timeout, a connection that failed after the
 * reader sent the request, a failure of the answer stream, or a gateway answer (`502`, `503`, `504`) that does not
 * tell whether the writer ran the call.
 */
export const TEAM_MEMORY_WRITER_ANSWER_LOST = 'answer-lost' as const;

/**
 * The outcome of a forwarded call: the writer answer, `TEAM_MEMORY_WRITER_ANSWER_LOST` when the writer can have run the
 * call, or `undefined` when the request clearly did not reach the writer.
 */
export type TeamMemoryForwardOutcome = TeamMemoryForwardedResponse | typeof TEAM_MEMORY_WRITER_ANSWER_LOST | undefined;

export interface TeamMemoryForwarder {
  /** Sends one stateless MCP request to the writer with the allowed caller headers, the bearer token included. */
  readonly forward: (request: {
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly body: string;
  }) => Effect.Effect<TeamMemoryForwardOutcome>;
}

class ForwardedResponseTooLarge {
  readonly _tag = 'ForwardedResponseTooLarge';
}

class WriterNotReached {
  readonly _tag = 'WriterNotReached';
}

/** The connection failures that occur before the request is sent: a refused connection, or a host that DNS or the network does not find. */
const NOT_SENT_CODES: ReadonlySet<string> = new Set([
  'ConnectionRefused',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'FailedToOpenSocket',
]);

/**
 * True when an HTTP client error shows that the request was not sent: a request that does not encode or has an
 * invalid URL, or a connection failure in `NOT_SENT_CODES` in its cause chain. Any other failure, a connection reset
 * included, can come after the writer received the request.
 */
const notSent = (error: unknown) => {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && Predicate.isObject(current); depth += 1) {
    if (current._tag === 'InvalidUrlError' || current._tag === 'EncodeError') return true;
    if (typeof current.code === 'string' && NOT_SENT_CODES.has(current.code)) return true;
    current = 'reason' in current && Predicate.isObject(current.reason) ? current.reason : current.cause;
  }
  return false;
};

const tooLargeResponse: TeamMemoryForwardedResponse = {
  body: JSON.stringify({
    error: {
      code: -32603,
      data: {failureCode: 'writer-response-too-large'},
      message: `The writer answer is larger than ${MAX_FORWARDED_RESPONSE_BYTES} bytes, so the reader does not pass it on. The call ran on the writer; for a write, check memory_write_status before you send it again.`,
    },
    id: null,
    jsonrpc: '2.0',
  }),
  contentType: 'application/json',
  status: 502,
};

/** The forwarder to the writer service at `writerUrl` (see the config `writerUrl`), for example `http://threadnote-writer:8080`. */
export const makeTeamMemoryForwarder = (writerUrl: string, timeoutMilliseconds: number): TeamMemoryForwarder => {
  const url = `${EffectString.replace(/\/+$/u, '')(writerUrl)}${TEAM_MEMORY_MCP_PATH}`;
  return {
    forward: request =>
      Effect.gen(function* () {
        const headers = EffectRecord.filter(
          request.headers,
          (value, name): value is string =>
            value !== undefined && FORWARDED_HEADERS.has(EffectString.toLowerCase(name)),
        );
        const entry = yield* CurrentTeamMemoryRequestLogEntry;
        if (entry !== undefined) headers['x-request-id'] = entry.requestId;
        const response = yield* HttpClient.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders(headers),
            HttpClientRequest.bodyText(request.body, headers['content-type'] ?? 'application/json'),
          ),
        ).pipe(Effect.mapError(error => (notSent(error) ? new WriterNotReached() : error)));
        if (Number(response.headers['content-length'] ?? 0) > MAX_FORWARDED_RESPONSE_BYTES)
          return yield* Effect.fail(new ForwardedResponseTooLarge());
        const chunks: Uint8Array[] = [];
        let size = 0;
        yield* Stream.runForEach(response.stream, chunk => {
          size += chunk.length;
          if (size > MAX_FORWARDED_RESPONSE_BYTES) return Effect.fail(new ForwardedResponseTooLarge());
          chunks.push(chunk);
          return Effect.void;
        });
        const body = new TextDecoder().decode(Buffer.concat(chunks));
        return {body, contentType: response.headers['content-type'], status: response.status};
      }).pipe(
        Effect.timeout(Duration.millis(timeoutMilliseconds)),
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Each forwarded call is a self-contained request to the writer; the forwarder owns its HTTP client.
        Effect.provide(FetchHttpClient.layer),
        // A gateway answer does not tell whether the writer ran the call.
        Effect.map((response): TeamMemoryForwardOutcome =>
          response.status === 502 || response.status === 503 || response.status === 504
            ? TEAM_MEMORY_WRITER_ANSWER_LOST
            : response,
        ),
        Effect.catchIf(
          (error): error is ForwardedResponseTooLarge => error instanceof ForwardedResponseTooLarge,
          () => Effect.succeed(tooLargeResponse),
        ),
        Effect.catchCause(cause =>
          Effect.as(
            Effect.logWarning('Team memory reader: the writer did not answer a forwarded call.', cause),
            Option.exists(Cause.findErrorOption(cause), error => error instanceof WriterNotReached)
              ? undefined
              : TEAM_MEMORY_WRITER_ANSWER_LOST,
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

/**
 * The result of a call that the writer can have received but did not answer. A write may have been written; same-content
 * writes are idempotent, so the same call is safe again. `memory_write_status` only reads, so nothing changed.
 */
const teamMemoryWriterAnswerLostResult = (name: string): CallToolResult => ({
  content: [
    {
      type: 'text',
      text:
        name === 'remember_context'
          ? 'The team memory writer did not answer, but it can have received the call. The write may have been written; check memory_write_status before you send it again. The same call is safe to send again.'
          : 'The team memory writer did not answer the call. This call only reads, so nothing changed. It is safe to send the same call again.',
    },
  ],
  isError: true,
  structuredContent: {
    failureCode: 'writer-answer-lost',
    retryAfterMs: TEAM_MEMORY_WRITER_UNAVAILABLE_RETRY_AFTER_MILLISECONDS,
    retryAfterSeconds: TEAM_MEMORY_WRITER_UNAVAILABLE_RETRY_AFTER_MILLISECONDS / 1000,
    retrySafe: true,
    state: 'unknown',
  },
});

/** The tool result of a writer call that got no writer answer. */
const writerFailureResult = (name: string, outcome: typeof TEAM_MEMORY_WRITER_ANSWER_LOST | undefined) =>
  outcome === TEAM_MEMORY_WRITER_ANSWER_LOST
    ? teamMemoryWriterAnswerLostResult(name)
    : teamMemoryWriterUnavailableResult();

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

/** Adds a staleness notice to a tool result that is not an error (see `withNotice`). */
const withStaleNotice = (
  result: Readonly<Record<string, unknown>>,
  text: string,
  structured: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> =>
  EffectArray.isArray(result.content) ? withNotice({...result, content: result.content}, text, structured) : result;

/** The URIs of a notice, at most `MAX_NOTICE_URIS`. */
const noticeUris = (uris: readonly string[]) =>
  uris.length <= MAX_NOTICE_URIS
    ? EffectArray.join(uris, ', ')
    : `${EffectArray.join(uris.slice(0, MAX_NOTICE_URIS), ', ')} and ${uris.length - MAX_NOTICE_URIS} more`;

/** Changes the tool result in a local JSON-RPC response; any other response is returned as it is. */
const annotateLocal = <E, R>(
  local: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  change: (result: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>,
) =>
  Effect.gen(function* () {
    const response = yield* local;
    const web = HttpServerResponse.toWeb(response);
    const body = yield* fromPromiseInterruptible(
      () => web.text(),
      cause => cause,
    ).pipe(Effect.orDie);
    const payload = parseJsonRpc(body);
    if (payload === undefined || !Predicate.isObject(payload.result))
      return HttpServerResponse.text(body, {
        contentType: web.headers.get('content-type') ?? 'application/json',
        status: web.status,
      });
    return jsonRpcResponse({...payload, result: change(payload.result)}, web.status);
  });

export interface TeamMemoryReaderRouteOptions {
  readonly reader: Pick<TeamMemoryReader, 'reach' | 'sequences' | 'staleUris'>;
  readonly forwarder: TeamMemoryForwarder;
  /** The user of the reader data home, for compact `memories/` paths. */
  readonly user: string;
  readonly minSequenceWaitMilliseconds?: number;
}

/**
 * The stale URIs among the URIs of a read, in the forms that `read_context` accepts: a URI, a compact `memories/`
 * path, or a `threadnote://memory/<id>` alias, each with or without an anchor. The reader cannot tell which memory an
 * alias names, so an alias counts as stale while any URI is stale. Arguments that do not parse are left to the read
 * handler.
 */
const staleReadUris = (input: Readonly<Record<string, unknown>>, stale: readonly string[], user: string) => {
  if (stale.length === 0) return [];
  const raw = input.uris ?? input.uri;
  const requested = requiredResourceUriList(
    typeof raw === 'string' || (EffectArray.isArray(raw) && EffectArray.every(raw, Predicate.isString))
      ? raw
      : undefined,
    'read_context',
    '',
    {personalMemoryUser: user},
  );
  if (!requested.ok) return [];
  const staleSet = new Set(stale);
  return EffectArray.filter(requested.value, uri => {
    const whole = resourceIdWithoutAnchor(parseResourceId(uri)).canonicalUri;
    return staleSet.has(whole) || memoryIdFromIdentityAlias(whole) !== undefined;
  });
};

/** The stale URIs that a list or a recall can show: under the listed URI, or all for a recall. */
const staleListedUris = (
  name: string,
  input: Readonly<Record<string, unknown>>,
  stale: readonly string[],
  user: string,
) => {
  if (stale.length === 0 || name === 'recall_context') return stale;
  const listed = optionalResourceUri(typeof input.uri === 'string' ? input.uri : undefined, name, 'uri', {
    personalMemoryUser: user,
  });
  if (!listed.ok) return [];
  const root = listed.value;
  return root === undefined ? stale : EffectArray.filter(stale, uri => resourceIdIsWithin(uri, root));
};

/**
 * The scaled-deployment routing of one stateless MCP call on a reader:
 *
 * - `remember_context` and `memory_write_status` go to the writer. When the request clearly did not reach the writer
 *   they get `busy` with a retry hint, and nothing is written. When the writer can have received it, they get
 *   `writer-answer-lost`: a write may have been written.
 * - A read with `minSequence` waits a short time for the overlay to reach it, then goes to the writer. A read of a URI
 *   whose newest change came without its body goes to the writer too.
 * - Every other read is served from the reader copy, with its snapshot and overlay sequences. A recall or a list
 *   over memories whose newest change came without its body gets a staleness notice that names them. A read that
 *   should go to the writer while the writer is down is served from the reader copy with a staleness notice.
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
      yield* recordTeamMemoryRequestMethod(payload);
      const params =
        payload?.method === 'tools/call' && Predicate.isObject(payload.params) ? payload.params : undefined;
      const name = typeof params?.name === 'string' ? params.name : undefined;
      if (name === undefined) return yield* local;
      if (WRITER_TOOLS.has(name)) {
        const forwarded = yield* options.forwarder.forward(request);
        if (forwarded !== undefined && forwarded !== TEAM_MEMORY_WRITER_ANSWER_LOST) {
          yield* recordTeamMemoryForwarded(name);
          return forwardedResponse(forwarded);
        }
        const failure = writerFailureResult(name, forwarded);
        yield* recordTeamMemoryToolOutcome(name, failure);
        return jsonRpcResponse({id: payload?.id ?? null, jsonrpc: '2.0', result: failure});
      }
      if (!READ_TOOLS.has(name)) return yield* local;
      const input = Predicate.isObject(params?.arguments) ? params.arguments : {};
      const minSequence = typeof input.minSequence === 'number' ? input.minSequence : undefined;
      const behind = minSequence !== undefined && !(yield* options.reader.reach(minSequence, wait));
      const stale = options.reader.staleUris();
      if (name !== 'read_context' && !behind) {
        const listed = staleListedUris(name, input, stale, options.user);
        return yield* annotateLocal(local, result => {
          const served = withSequences(result, options.reader.sequences());
          return listed.length === 0
            ? served
            : withStaleNotice(
                served,
                `Staleness notice: this reader does not have the newest version of ${noticeUris(listed)}. read_context of these URIs returns the newest version.`,
                {readerFreshness: 'stale', staleUris: listed.slice(0, MAX_NOTICE_URIS)},
              );
        });
      }
      const staleUris = name === 'read_context' ? staleReadUris(input, stale, options.user) : [];
      if (!behind && staleUris.length === 0)
        return yield* annotateLocal(local, result => withSequences(result, options.reader.sequences()));
      const forwarded = yield* options.forwarder.forward(request);
      // A read changes nothing on the writer, so a lost answer is served like a writer that is down, from the reader copy.
      if (forwarded !== undefined && forwarded !== TEAM_MEMORY_WRITER_ANSWER_LOST) {
        yield* recordTeamMemoryForwarded(name);
        return forwardedResponse(forwarded);
      }
      return yield* annotateLocal(local, result => {
        const sequences = options.reader.sequences();
        const reason =
          minSequence !== undefined && behind
            ? `this reader has sequence ${sequences.overlaySequence}, older than minSequence ${minSequence}`
            : `this reader does not have the newest version of ${noticeUris(staleUris)}`;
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
