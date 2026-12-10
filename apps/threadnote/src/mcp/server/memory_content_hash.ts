import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {callerContentHash} from '@threadnote/memory/content-hash';
import {parseMemoryDocument, type MemoryMetadata, type MemoryRecord} from '@threadnote/memory/document';
import {localMemoryPathForUri} from '@threadnote/memory/local-path';
import {argumentError, type RuntimeConfig} from './common.js';

/** Caller content hash of a stored memory record. */
export function memoryRecordCallerContentHash(record: Pick<MemoryRecord, 'body' | 'metadata'>): string {
  return callerContentHash({
    body: record.body,
    codeCitations: record.metadata.codeCitations,
    relations: record.metadata.relations,
    status: record.metadata.status,
  });
}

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
      if (record?.metadata.kind === metadata.kind && record.metadata.topic === metadata.topic) return record;
    }
  }
  return undefined;
});

/**
 * Decide an `expectedContentHash` write inside the URI lock: an unchanged-content success or a memory-conflict failure
 * is returned as the final result, and `undefined` lets the write go on.
 */
export const expectedContentHashOutcome = Effect.fn('mcpServer.expectedContentHashOutcome')(function* (
  config: RuntimeConfig,
  expected: string | undefined,
  incoming: {readonly metadata: MemoryMetadata; readonly memory: string; readonly uri: string},
  existing: MemoryRecord | undefined,
  inactiveDirectoryUris: () => readonly string[],
) {
  if (expected === undefined) return undefined;
  const incomingHash = documentCallerContentHash(incoming.uri, incoming.memory);
  const currentHash = existing === undefined ? undefined : memoryRecordCallerContentHash(existing);
  if (existing !== undefined && incomingHash !== undefined && currentHash === incomingHash)
    return unchangedMemoryResult(existing.uri, incomingHash);
  if (expected === 'absent') {
    if (existing !== undefined) return memoryConflictResult(existing.uri, currentHash);
    const inactive = yield* inactiveMemoryForTopic(config, incoming.metadata, inactiveDirectoryUris());
    return inactive === undefined
      ? undefined
      : memoryConflictResult(inactive.uri, memoryRecordCallerContentHash(inactive));
  }
  return currentHash === expected ? undefined : memoryConflictResult(incoming.uri, currentHash);
});
