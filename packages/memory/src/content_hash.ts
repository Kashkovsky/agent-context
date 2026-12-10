import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {sha256HexSync} from '@threadnote/platform/sha256';

/** The parts of a memory that a caller can author. Server-set fields are never part of this input. */
export interface CallerContentHashInput {
  readonly body: string;
  readonly codeCitations?: readonly {readonly id: string}[];
  readonly relations?: readonly {readonly type: string; readonly uri: string}[];
  readonly status: string;
}

/**
 * Hash of what a caller wrote: the scrubbed body, the status, the code references and the relations.
 * Timestamps, client name, memory ID, workspace scope and keywords are left out because the server
 * sets or rewrites them. Code references count by their capture identity, and relations are ordered.
 */
export function callerContentHash(input: CallerContentHashInput): string {
  const codeRefs = EffectArray.map(input.codeCitations ?? [], citation => citation.id).sort();
  const relations = EffectArray.map(input.relations ?? [], relation => [relation.type, relation.uri] as const).sort(
    (left, right) => (left[0] === right[0] ? compare(left[1], right[1]) : compare(left[0], right[0])),
  );
  return sha256HexSync(
    JSON.stringify({version: 1, body: EffectString.trim(input.body), status: input.status, codeRefs, relations}),
  );
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
