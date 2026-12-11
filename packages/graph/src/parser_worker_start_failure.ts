import {Predicate, Schema} from 'effect';
import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import type {NativeTypeScriptRefusal} from './typescript_runtime.js';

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
 * The Darwin kernel refused the started native TypeScript compiler image, for example an unsigned compiler on macOS 15.
 * Every later start is refused in the same way, so a refused start keeps its per-file degradation and the build
 * continues; it is not a parser infrastructure fault. Asset faults and runtime faults of a started compiler are left out.
 */
const NATIVE_TYPESCRIPT_ADMISSION_REFUSALS = [
  'image-mismatch',
  'code-signature-unavailable',
] as const satisfies ReadonlyArray<NativeTypeScriptRefusal>;
const nativeAdmissionRefusals: ReadonlySet<string> = new Set(
  EffectArray.map(NATIVE_TYPESCRIPT_ADMISSION_REFUSALS, reason => `native-${reason}`),
);

export function isNativeTypeScriptAdmissionRefusal(startFailure: string | undefined): boolean {
  return startFailure !== undefined && nativeAdmissionRefusals.has(startFailure);
}
