import {Option, Predicate, Schema} from 'effect';
import {
  CodeGraphSourceSequenceOutcomeSchema,
  CodeGraphSourceSequenceRequestSchema,
  projectCodeGraphSourceSequence,
  projectBundledCodeGraphSourceSequence,
  type CodeGraphSourceSequenceOutcome,
  type CodeGraphSourceSequenceRequest,
} from './query/diagram_sequence.js';
import {
  boundedNativeTypeScriptSession,
  type CodeGraphTypeScriptBackend,
  type NativeTypeScriptExtractionSession,
} from './typescript_runtime.js';

/** The parser worker line protocol, shared by file extraction and diagram source order. */
export const PARSER_WORKER_PROTOCOL_VERSION = 1;
type Protocol = typeof PARSER_WORKER_PROTOCOL_VERSION;

/** A diagram's source-order projection, run inside the selected parser worker. */
export interface ParserWorkerSourceSequenceRequest {
  readonly id: string;
  readonly protocol: Protocol;
  /** Wall-clock end of the caller's diagram budget; the worker only shortens it. */
  readonly deadline: number;
  readonly sequence: CodeGraphSourceSequenceRequest;
}

export type ParserWorkerSourceSequenceResponse =
  | {readonly error: {readonly summary: string}; readonly id: string; readonly ok: false; readonly protocol: Protocol}
  | {
      readonly id: string;
      readonly ok: true;
      readonly outcome: CodeGraphSourceSequenceOutcome;
      readonly protocol: Protocol;
      readonly recycle: boolean;
    };

export const sourceSequenceUnavailable: CodeGraphSourceSequenceOutcome = {status: 'unavailable'};

/** The worker leaves interruption and source bounds to the existing request exchange. */
export function projectParserWorkerSourceSequence(
  request: ParserWorkerSourceSequenceRequest,
  session: NativeTypeScriptExtractionSession | undefined,
  deadline: number,
  observe: <A>(operation: Promise<A>) => Promise<A>,
  backend: CodeGraphTypeScriptBackend,
): Promise<CodeGraphSourceSequenceOutcome> {
  const expires = Math.min(request.deadline, deadline);
  if (expires <= Date.now() || (backend === 'native' && session === undefined))
    return Promise.resolve(sourceSequenceUnavailable);
  const projected =
    backend === 'bundled' || session === undefined
      ? Promise.resolve().then(() => projectBundledCodeGraphSourceSequence(request.sequence))
      : projectCodeGraphSourceSequence(request.sequence, boundedNativeTypeScriptSession(session, expires, observe));
  return projected.then(
    (sequence): CodeGraphSourceSequenceOutcome =>
      sequence === undefined ? {status: 'projected'} : {status: 'projected', sequence},
    () => sourceSequenceUnavailable,
  );
}

export function decodeSourceSequenceRequest(value: {
  readonly [key: string]: unknown;
}): ParserWorkerSourceSequenceRequest | undefined {
  if (
    value.protocol !== PARSER_WORKER_PROTOCOL_VERSION ||
    typeof value.id !== 'string' ||
    !/^[a-zA-Z0-9-]{1,100}$/.test(value.id) ||
    typeof value.deadline !== 'number' ||
    !Number.isFinite(value.deadline)
  )
    return undefined;
  const sequence = Schema.decodeUnknownOption(CodeGraphSourceSequenceRequestSchema)(value.sequence);
  return Option.isSome(sequence)
    ? {deadline: value.deadline, id: value.id, protocol: PARSER_WORKER_PROTOCOL_VERSION, sequence: sequence.value}
    : undefined;
}

export function decodeSourceSequenceResponse(
  value: unknown,
  expectedId: string,
): ParserWorkerSourceSequenceResponse | undefined {
  if (
    !Predicate.isObject(value) ||
    value.protocol !== PARSER_WORKER_PROTOCOL_VERSION ||
    value.id !== expectedId ||
    typeof value.ok !== 'boolean'
  )
    return undefined;
  if (!value.ok)
    return Predicate.isObject(value.error) && typeof value.error.summary === 'string'
      ? {error: {summary: value.error.summary}, id: expectedId, ok: false, protocol: PARSER_WORKER_PROTOCOL_VERSION}
      : undefined;
  const outcome = Schema.decodeUnknownOption(CodeGraphSourceSequenceOutcomeSchema)(value.outcome);
  return Option.isSome(outcome) && typeof value.recycle === 'boolean'
    ? {
        id: expectedId,
        ok: true,
        outcome: outcome.value,
        protocol: PARSER_WORKER_PROTOCOL_VERSION,
        recycle: value.recycle,
      }
    : undefined;
}
