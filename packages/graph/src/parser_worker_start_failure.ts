import {Predicate, Schema} from 'effect';

/** An earlier worker whose exit was never proven blocks every later worker for this process lifetime. */
export class ParserWorkerOwnershipUnknown extends Schema.TaggedError<
  ParserWorkerOwnershipUnknown,
  {readonly brand: unique symbol}
>()('ParserWorkerOwnershipUnknown', {owner: Schema.String}) {}

/** Value-free start-failure cause: a closed code, or the platform fault reason of a refused launch. */
export function parserWorkerStartFailure(cause: unknown): string {
  if (Schema.is(ParserWorkerOwnershipUnknown)(cause)) return `ownership-unknown:${cause.owner}`;
  if (Predicate.isTagged(cause, 'ParserWorkerError') && Predicate.hasProperty(cause, 'reason')) {
    if (cause.reason === 'timeout') return 'startup-timeout';
    if (cause.reason === 'abort') return 'aborted';
    return `worker-${String(cause.reason)}`;
  }
  if (Predicate.isTagged(cause, 'RuntimeWriterFault') && Predicate.hasProperty(cause, 'reason'))
    return `launch-${String(cause.reason)}`;
  return 'launch-error';
}
