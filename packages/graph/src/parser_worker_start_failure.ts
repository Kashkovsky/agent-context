import {Predicate, Schema} from 'effect';
import * as EffectString from 'effect/String';

const ParserWorkerUnprovenOwner = Schema.Literals([
  'close-timeout',
  'state-unknown',
  'drained-unproven',
  'compiler-owner',
  'slot-retired',
]);
export type ParserWorkerUnprovenOwner = typeof ParserWorkerUnprovenOwner.Type;

/** An earlier worker whose exit was never proven blocks every later worker for this process lifetime. */
export class ParserWorkerOwnershipUnknown extends Schema.TaggedError<
  ParserWorkerOwnershipUnknown,
  {readonly brand: unique symbol}
>()('ParserWorkerOwnershipUnknown', {owner: ParserWorkerUnprovenOwner}) {}

const OWNERSHIP_UNKNOWN = 'ownership-unknown';

/** Value-free start-failure cause: a closed code, or the closed fault reason of a refused launch. */
export function parserWorkerStartFailure(cause: unknown): string {
  if (Schema.is(ParserWorkerOwnershipUnknown)(cause)) return `${OWNERSHIP_UNKNOWN}:${cause.owner}`;
  if (!Predicate.hasProperty(cause, 'reason')) return 'launch-error';
  const reason = String(cause.reason);
  if (Predicate.isTagged(cause, 'ParserWorkerError'))
    return reason === 'timeout' ? 'startup-timeout' : reason === 'abort' ? 'aborted' : `worker-${reason}`;
  if (Predicate.isTagged(cause, 'RuntimeWriterFault')) return `launch-${reason}`;
  if (Predicate.isTagged(cause, 'NativeTypeScriptUnavailable')) return `native-${reason}`;
  return 'launch-error';
}

/**
 * A start that a loaded host refused or delayed can succeed later. An unproven earlier worker, an interrupted start,
 * or a refused executable image cannot.
 */
export function isTransientParserWorkerStartFailure(startFailure: string): boolean {
  return !(
    EffectString.startsWith(OWNERSHIP_UNKNOWN)(startFailure) ||
    startFailure === 'aborted' ||
    EffectString.endsWith('image-mismatch')(startFailure) ||
    EffectString.endsWith('code-signature-unavailable')(startFailure)
  );
}

/**
 * The host refused to admit the native TypeScript compiler, for example a macOS kernel that refuses an unsigned
 * compiler image. Every later start refuses it in the same way, so TypeScript files keep their per-file degradation and
 * the other files proceed; it is not a parser infrastructure fault.
 */
const NATIVE_TYPESCRIPT_ADMISSION_REFUSALS: ReadonlySet<string> = new Set([
  'native-image-mismatch',
  'native-code-signature-unavailable',
  'native-missing-asset',
  'native-missing-manifest',
  'native-non-canonical-path',
  'native-no-reviewed-pin',
  'native-pin-mismatch',
  'native-unsafe-asset',
  'native-group-writable-ancestor',
]);

export function isNativeTypeScriptAdmissionRefusal(startFailure: string | undefined): boolean {
  return startFailure !== undefined && NATIVE_TYPESCRIPT_ADMISSION_REFUSALS.has(startFailure);
}
