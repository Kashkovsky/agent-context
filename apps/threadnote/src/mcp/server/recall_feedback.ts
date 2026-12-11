import {DateTime, Effect} from 'effect';
import {recordRecallFeedback} from '@threadnote/recall/feedback';
import {type EffectMcpServerAdapter, McpInput} from '../../effect/ai/mcp.js';
import {
  type RuntimeConfig,
  argumentError,
  mcpErrorResult,
  normalizeOptionalMetadata,
  requiredResourceUri,
  requiredText,
} from './common.js';

export function registerRecallFeedbackTool(server: EffectMcpServerAdapter, config: RuntimeConfig): void {
  server.registerTool(
    'recall_feedback',
    {
      annotations: {readOnlyHint: false, destructiveHint: false},
      description:
        'Record bounded local recall feedback. Applied means material use in a plan or change, beyond useful. Stores only a query fingerprint, never the query. Topical relevance and time decay still apply.',
      inputSchema: {
        action: McpInput.requiredLiterals(['dismiss', 'pin', 'useful', 'wrong', 'applied']),
        project: McpInput.string('Optional project scope; pin is never global'),
        query: McpInput.requiredString('The recall query; only its SHA-256 fingerprint is stored'),
        uri: McpInput.requiredString('The threadnote:// or compact memories/ result URI receiving feedback'),
      },
    },
    ({action, project, query, uri}) => {
      const checkedQuery = requiredText(query, 'recall_feedback', 'query', {query: 'threadnote recall quality'});
      if (!checkedQuery.ok) {
        return checkedQuery.error;
      }
      const checkedUri = requiredResourceUri(
        uri,
        'recall_feedback',
        'threadnote://user/example/memories/durable/projects/threadnote/recall.md',
        {personalMemoryUser: config.user},
      );
      if (!checkedUri.ok) {
        return checkedUri.error;
      }
      if (!action) {
        return argumentError('recall_feedback requires action: useful, wrong, pin, dismiss, or applied.');
      }
      const normalizedProject = normalizeOptionalMetadata(project);
      if (action === 'pin' && normalizedProject === undefined) {
        return argumentError('recall_feedback requires project when action is pin; pins are never global.');
      }
      return Effect.gen(function* () {
        const timestamp = DateTime.formatIso(yield* DateTime.now);
        const result = yield* recordRecallFeedback(config.agentContextHome, {
          action,
          project: normalizedProject,
          query: checkedQuery.value,
          timestamp,
          uri: checkedUri.value,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: result.recorded
                ? `Recorded ${action} feedback for ${checkedUri.value}.`
                : `Equivalent recent ${action} feedback already exists for ${checkedUri.value}; no duplicate was added.`,
            },
          ],
        };
      }).pipe(Effect.catch(error => Effect.succeed(mcpErrorResult(error))));
    },
  );
}
