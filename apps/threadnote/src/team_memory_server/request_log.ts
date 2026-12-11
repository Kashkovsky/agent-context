import {Array as EffectArray, Console, Context, DateTime, Effect, Predicate} from 'effect';
import type {McpToolResult} from '../effect/ai/mcp.js';
import {teamMemorySourceAgentClient} from './config.js';
import {teamMemoryToolLabel} from './metrics.js';

/**
 * The facts of one MCP request that the tool wrapper adds while the request runs. The HTTP handler makes it, gives it
 * to the request, and writes one request log line from it when the response is ready.
 */
export interface TeamMemoryRequestLogEntry {
  readonly requestId: string;
  /** The JSON-RPC method, set where the request body is already parsed. */
  method?: string;
  /** The gateway identity of an authorized request, as the server uses it for the author attribution. */
  identity?: unknown;
  tool?: string;
  outcome?: string;
  sequence?: number;
}

export const CurrentTeamMemoryRequestLogEntry = Context.Reference<TeamMemoryRequestLogEntry | undefined>(
  'threadnote/team-memory/CurrentRequestLogEntry',
  {defaultValue: () => undefined},
);

const REQUEST_ID = /^[\w.:-]{1,128}$/u;
const TOKEN = /^[\w./-]{1,64}$/u;
const FAILURE_CODE = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** The gateway request ID when it is a short plain token; a request without one gets a server ID. */
export const teamMemoryRequestId = (header: string | undefined, generated: () => string) =>
  header !== undefined && REQUEST_ID.test(header) ? header : generated();

/** A client-supplied name, such as the MCP method, only when it is a short plain token. */
const plainToken = (value: unknown) => (typeof value === 'string' && TOKEN.test(value) ? value : undefined);

/**
 * Records the tool name, the outcome and the change-feed sequence of a tool result on the current request. The
 * outcome is `ok` or the failure code of the result; the sequence is set only for a write that succeeded.
 */
export const recordTeamMemoryToolOutcome = (tool: string, result: McpToolResult) =>
  Effect.map(CurrentTeamMemoryRequestLogEntry, entry => {
    if (entry === undefined) return;
    entry.tool = teamMemoryToolLabel(tool);
    const structured = Predicate.isObject(result.structuredContent) ? result.structuredContent : {};
    if (result.isError === true) {
      const code = 'failureCode' in structured ? structured.failureCode : undefined;
      entry.outcome = typeof code === 'string' && FAILURE_CODE.test(code) ? code : 'error';
      return;
    }
    entry.outcome = 'ok';
    const sequence = 'sequence' in structured ? structured.sequence : undefined;
    if (tool === 'remember_context' && typeof sequence === 'number' && Number.isSafeInteger(sequence))
      entry.sequence = sequence;
  });

/** Records on the current request a tool call that failed or was interrupted before it returned a result. */
export const recordTeamMemoryToolFailure = (tool: string, outcome: 'interrupted' | 'internal-error') =>
  Effect.map(CurrentTeamMemoryRequestLogEntry, entry => {
    if (entry === undefined) return;
    entry.tool = teamMemoryToolLabel(tool);
    entry.outcome = outcome;
  });

/** Records on the current request that a reader forwarded the tool call to the writer, which logs its outcome. */
export const recordTeamMemoryForwarded = (tool: string) =>
  Effect.map(CurrentTeamMemoryRequestLogEntry, entry => {
    if (entry === undefined) return;
    entry.tool = teamMemoryToolLabel(tool);
    entry.outcome = 'forwarded';
  });

/** Records the JSON-RPC method of a parsed request body on the current request: its method, or `batch`. */
export const recordTeamMemoryRequestMethod = (body: unknown) =>
  Effect.map(CurrentTeamMemoryRequestLogEntry, entry => {
    if (entry === undefined) return;
    const method = EffectArray.isArray(body)
      ? 'batch'
      : Predicate.isObject(body) && 'method' in body
        ? plainToken(body.method)
        : undefined;
    if (method !== undefined) entry.method = method;
  });

export interface TeamMemoryRequestLogInput {
  readonly entry: TeamMemoryRequestLogEntry;
  readonly role: 'all' | 'reader';
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly status: number;
  readonly startedAt: number;
  readonly endedAt: number;
}

/**
 * One structured JSON line for one MCP request. It holds only the timestamp, the request ID, the role, the MCP method
 * and tool, the outcome, the HTTP status, the duration, the change-feed sequence of a write, and the caller as the
 * author attribution names it. It never holds arguments, memory content, tokens or other headers.
 */
export function teamMemoryRequestLogLine(input: TeamMemoryRequestLogInput): string {
  const method =
    plainToken(input.headers['mcp-method']) ?? input.entry.method ?? (input.entry.tool ? 'tools/call' : undefined);
  const headerTool = input.headers['mcp-name'];
  const tool =
    input.entry.tool ??
    (method === 'tools/call' && headerTool !== undefined ? teamMemoryToolLabel(headerTool) : undefined);
  // A tool call without a recorded outcome was refused before its tool ran, for example for invalid arguments.
  const outcome =
    input.entry.outcome ?? (input.status >= 400 ? `http-${input.status}` : method === 'tools/call' ? 'rejected' : 'ok');
  return JSON.stringify({
    caller:
      input.entry.identity === undefined
        ? {client: 'unknown', principal: 'unknown'}
        : {
            client: teamMemorySourceAgentClient(input.entry.identity, undefined),
            principal: principalOf(input.entry.identity),
          },
    durationMs: Math.max(0, input.endedAt - input.startedAt),
    event: 'mcp-request',
    method: method ?? 'unknown',
    outcome,
    requestId: input.entry.requestId,
    role: input.role,
    status: input.status,
    timestamp: DateTime.formatIso(DateTime.makeUnsafe(input.endedAt)),
    ...(tool === undefined ? {} : {tool}),
    ...(input.entry.sequence === undefined ? {} : {sequence: input.entry.sequence}),
  });
}

const principalOf = (identity: unknown) =>
  Predicate.isObject(identity) && typeof identity.principal === 'string' && TOKEN.test(identity.principal)
    ? identity.principal
    : 'unknown';

/** Writes one request log line to stdout. */
export const writeTeamMemoryRequestLog = (input: TeamMemoryRequestLogInput) =>
  Console.log(teamMemoryRequestLogLine(input));
