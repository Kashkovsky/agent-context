import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {memoryRecordCallerContentHash} from '@threadnote/memory/content-hash';
import {parseMemoryDocument, type MemoryMetadata, type MemoryRecord} from '@threadnote/memory/document';
import {localMemoryPathForUri} from '@threadnote/memory/local-path';
import {argumentError, uriSegment, type RuntimeConfig} from './common.js';

export {memoryRecordCallerContentHash};

export function documentCallerContentHash(uri: string, content: string): string | undefined {
  const record = parseMemoryDocument(uri, content);
  return record === undefined ? undefined : memoryRecordCallerContentHash(record);
}

function memoryConflictResult(memoryUri: string, contentHash: string | undefined): CallToolResult {
  const result = argumentError(
    contentHash === undefined
      ? `memory-conflict: ${memoryUri} does not exist, so expectedContentHash no longer matches. Read it or recall it again.`
      : `memory-conflict: ${memoryUri} changed (current contentHash ${contentHash}). Read it again and retry with that hash.`,
  );
  return {
    ...result,
    structuredContent: {failureCode: 'memory-conflict', memoryUri, ...(contentHash === undefined ? {} : {contentHash})},
  };
}

function unchangedMemoryResult(memoryUri: string, contentHash: string): CallToolResult {
  return {
    content: [{type: 'text', text: `Memory already has this content: ${memoryUri}`}],
    structuredContent: {memoryUri, contentHash, replacementCleanupPending: false, unchanged: true},
  };
}

/** A memory with the same kind and topic that left the active path counts as existing. */
const inactiveMemoryForTopic = Effect.fn('mcpServer.inactiveMemoryForTopic')(function* (
  config: RuntimeConfig,
  metadata: MemoryMetadata,
  directoryUris: readonly string[],
) {
  if (metadata.topic === undefined) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const directoryUri of directoryUris) {
    const directory = yield* localMemoryPathForUri(config, directoryUri);
    if (!directory) continue;
    const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => [] as string[]));
    for (const entry of entries) {
      if (!EffectString.endsWith('.md')(entry)) continue;
      const content = yield* fs.readFileString(path.join(directory, entry)).pipe(Effect.orElseSucceed(() => undefined));
      const record = content === undefined ? undefined : parseMemoryDocument(`${directoryUri}/${entry}`, content);
      if (
        record?.metadata.kind === metadata.kind &&
        record.metadata.topic !== undefined &&
        uriSegment(record.metadata.topic) === uriSegment(metadata.topic)
      )
        return record;
    }
  }
  return undefined;
});

/**
 * Decide an `expectedContentHash` write inside the URI lock. A returned result is final: a memory-conflict
 * failure, or an unchanged-content success when the write would change nothing at all (same URI, same
 * references, and the same keywords when the call passes keyword arguments). `undefined` lets the write go on.
 * `target` is the memory the hash belongs to (the replaceUri target, else the destination).
 */
export const expectedContentHashOutcome = Effect.fn('mcpServer.expectedContentHashOutcome')(function* (
  config: RuntimeConfig,
  expected: string | undefined,
  incoming: {
    readonly memory: string;
    readonly metadata: MemoryMetadata;
    readonly targetUri: string;
    readonly uri: string;
  },
  target: MemoryRecord | undefined,
  options: {
    /** An occupied destination that is not the target; it still counts as existing for `absent`. */
    readonly destination?: MemoryRecord;
    /** Keyword arguments can change the stored file without changing the hash, so the keywords are compared too. */
    readonly keywordArguments: boolean;
    /** Directories for archived, expired or superseded copies; empty where the store has no such state. */
    readonly inactiveDirectoryUris: () => readonly string[];
  },
) {
  if (expected === undefined) return undefined;
  const incomingRecord = parseMemoryDocument(incoming.uri, incoming.memory);
  const incomingHash = incomingRecord === undefined ? undefined : memoryRecordCallerContentHash(incomingRecord);
  const currentHash = target === undefined ? undefined : memoryRecordCallerContentHash(target);
  if (
    target !== undefined &&
    incomingRecord !== undefined &&
    // Keyword arguments can change the stored file without changing the hash; a retry with the same keywords is
    // still unchanged, so it does not turn into a false memory-conflict.
    (!options.keywordArguments ||
      JSON.stringify(target.metadata.keywords ?? []) === JSON.stringify(incomingRecord.metadata.keywords ?? [])) &&
    target.uri === incoming.uri &&
    currentHash === incomingHash &&
    JSON.stringify(target.metadata.references ?? []) === JSON.stringify(incomingRecord.metadata.references ?? [])
  )
    return unchangedMemoryResult(target.uri, currentHash!);
  if (expected === 'absent') {
    const existing = target ?? options.destination;
    if (existing !== undefined) return memoryConflictResult(existing.uri, memoryRecordCallerContentHash(existing));
    const inactive = yield* inactiveMemoryForTopic(config, incoming.metadata, options.inactiveDirectoryUris());
    return inactive === undefined
      ? undefined
      : memoryConflictResult(inactive.uri, memoryRecordCallerContentHash(inactive));
  }
  return currentHash === expected ? undefined : memoryConflictResult(target?.uri ?? incoming.targetUri, currentHash);
});
