import {Array as EffectArray, Effect, pipe, String as EffectString} from 'effect';
import type {MemoryMetadata} from '@threadnote/memory/document';
import {serverHandoffFileName} from '../../team_memory_server/handoffs.js';
import {safeTimestamp, sha256} from '../../utils.js';
import {type RuntimeConfig, uriSegment} from './common.js';

export const memoryUriFor = Effect.fn('mcpServer.memoryUriFor')(function* (
  config: Pick<RuntimeConfig, 'user'>,
  memory: string,
  metadata: MemoryMetadata,
  serverHandoff = false,
) {
  const filename = shouldUseStableMemoryUri(metadata)
    ? serverHandoff && metadata.kind === 'handoff' && metadata.topic !== undefined
      ? serverHandoffFileName(metadata.project, metadata.topic)
      : `${uriSegment(metadata.topic ?? 'current')}.md`
    : `threadnote-${safeTimestamp()}-${pipe(yield* sha256(memory), EffectString.slice(0, 12))}.md`;
  return `${memoryDirectoryUri(config, metadata)}/${filename}`;
});

export function inactiveMemoryDirectoryUris(
  config: Pick<RuntimeConfig, 'user'>,
  metadata: MemoryMetadata,
): readonly string[] {
  return EffectArray.map(['archived', 'expired', 'superseded'] as const, status =>
    memoryDirectoryUri(config, {...metadata, status}),
  );
}

export function memoryDirectoryUri(config: Pick<RuntimeConfig, 'user'>, metadata: MemoryMetadata): string {
  const baseUri = `threadnote://user/${uriSegment(config.user)}/memories`;
  const projectSegment = uriSegment(metadata.project ?? 'general');
  switch (metadata.kind) {
    case 'preference':
      return metadata.status === 'active'
        ? `${baseUri}/preferences`
        : `${baseUri}/preferences/${uriSegment(metadata.status)}`;
    case 'handoff':
      return `${baseUri}/handoffs/${uriSegment(metadata.status)}/${projectSegment}`;
    case 'incident':
      return `${baseUri}/incidents/${uriSegment(metadata.status)}/${projectSegment}`;
    case 'smoke':
      return `${baseUri}/smoke/${uriSegment(metadata.status)}`;
    case 'durable':
      return metadata.status === 'active'
        ? `${baseUri}/durable/projects/${projectSegment}`
        : `${baseUri}/durable/${uriSegment(metadata.status)}/${projectSegment}`;
  }
}

export function shouldUseStableMemoryUri(metadata: MemoryMetadata): boolean {
  return metadata.status === 'active' && metadata.topic !== undefined && metadata.kind !== 'smoke';
}
