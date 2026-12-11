import {DateTime, Effect} from 'effect';
import {errorMessage} from '@threadnote/platform/errors';
import {assertMemoryRecordArchivable, memoryArchiveBody, memoryArchiveMetadata} from '@threadnote/memory/document';
import {type EffectMcpServerAdapter, McpInput} from '../../effect/ai/mcp.js';
import {
  McpServerOperationError,
  type RuntimeConfig,
  argumentError,
  mcpErrorResult,
  normalizeOptionalMetadata,
  requiredResourceUri,
} from './common.js';
import {forgetResourceWithRetry, readMemoryRecordsByUri, writeDurableMemory} from './memory.js';

export function registerArchiveTool(
  server: EffectMcpServerAdapter,
  config: RuntimeConfig,
  name: string,
  description: string,
): void {
  server.registerTool(
    name,
    {
      annotations: {readOnlyHint: false, destructiveHint: true},
      description: `${description} The archive is written before the original URI is removed.`,
      inputSchema: {
        kind: McpInput.literals(['durable', 'handoff', 'incident', 'preference', 'smoke']),
        project: McpInput.string('Project/repo namespace for the archived copy'),
        topic: McpInput.string('Topic for the archived copy'),
        uri: McpInput.string('Required threadnote:// or compact memories/ memory URI to archive'),
      },
    },
    ({kind, project, topic, uri}) => {
      const checkedUri = requiredResourceUri(
        uri,
        name,
        'threadnote://user/example/memories/handoffs/active/repo/topic.md',
        {personalMemoryUser: config.user},
      );
      if (!checkedUri.ok) {
        return checkedUri.error;
      }
      return Effect.gen(function* () {
        const [sourceRecord] = yield* readMemoryRecordsByUri(config, [checkedUri.value]);
        if (!sourceRecord) {
          return argumentError(`Could not resolve local memory content for ${checkedUri.value} before archiving.`);
        }
        const sourceContent = sourceRecord.content;
        yield* Effect.try({
          catch: error => McpServerOperationError.make({message: errorMessage(error)}),
          try: () => assertMemoryRecordArchivable(sourceRecord),
        });
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        const archiveResult = yield* writeDurableMemory(config, {
          bodyText: memoryArchiveBody(sourceRecord.body),
          expectedSourceContent: [{content: sourceContent, uri: checkedUri.value}],
          metadata: memoryArchiveMetadata(sourceRecord.metadata, {
            archivedFrom: checkedUri.value,
            kind: kind ?? 'handoff',
            project: normalizeOptionalMetadata(project),
            sourceAgentClient: 'mcp',
            timestamp,
            topic: normalizeOptionalMetadata(topic),
          }),
        });
        if (archiveResult.isError === true) {
          return archiveResult;
        }
        const removedOriginal = yield* forgetResourceWithRetry(config, checkedUri.value, false, sourceContent);
        const [content] = archiveResult.content;
        const text = content?.type === 'text' ? content.text : 'Archived memory stored.';
        return {
          content: [
            {
              type: 'text',
              text: removedOriginal
                ? `${text}\nArchived original memory: ${checkedUri.value}`
                : `${text}\nArchive stored, but original memory is still processing. Retry later with forget: ${checkedUri.value}`,
            },
          ],
        };
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error))));
    },
  );
}
