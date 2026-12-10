import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {sha256HexSync} from '@threadnote/platform/sha256';

/** The parts of a memory that a caller can author. Server-set fields are never part of this input. */
export interface CallerContentHashInput {
  readonly body: string;
  /** Code references count by stable identity: repository, path and symbol. Commit and snapshot ids are left out. */
  readonly codeCitations?: readonly {
    readonly path: string;
    readonly repositoryId: string;
    readonly target: {readonly kind: string; readonly qualifiedName?: string};
  }[];
  readonly relations?: readonly {readonly type: string; readonly uri: string}[];
  readonly status: string;
}

/**
 * Hash of what a caller wrote: the scrubbed body, the status, the code references and the relations.
 * Timestamps, client name, memory ID, workspace scope and keywords are left out because the server
 * sets or rewrites them. Code references and relations are ordered before hashing.
 */
export function callerContentHash(input: CallerContentHashInput): string {
  const codeRefs = EffectArray.map(input.codeCitations ?? [], citation =>
    JSON.stringify([citation.repositoryId, citation.path, citation.target.kind, citation.target.qualifiedName ?? null]),
  ).sort();
  const relations = EffectArray.map(input.relations ?? [], relation => [relation.type, relation.uri] as const).sort(
    (left, right) => (left[0] === right[0] ? compare(left[1], right[1]) : compare(left[0], right[0])),
  );
  return sha256HexSync(
    JSON.stringify({version: 2, body: EffectString.trim(input.body), status: input.status, codeRefs, relations}),
  );
}

/** The one mapping from a parsed memory record to its caller content hash. */
export function memoryRecordCallerContentHash(record: {
  readonly body: string;
  readonly metadata: Pick<CallerContentHashInput, 'codeCitations' | 'relations'> & {readonly status: string};
}): string {
  return callerContentHash({
    body: record.body,
    codeCitations: record.metadata.codeCitations,
    relations: record.metadata.relations,
    status: record.metadata.status,
  });
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
