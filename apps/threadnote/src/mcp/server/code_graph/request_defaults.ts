import type {CodeGraphAnalysisBudget} from '@threadnote/graph/analysis';
import {CODE_GRAPH_BOUNDED_TOPOLOGY_BUDGET} from '@threadnote/graph/analysis/configuration';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

type CodeGraphMcpOperation = 'explain' | 'impact' | 'neighbors' | 'node' | 'path' | 'query' | 'topology';

const MCP_CODE_GRAPH_DEFAULT_NODE_LIMIT = 20;
const MCP_CODE_GRAPH_DEFAULT_EDGE_LIMIT = 40;
const MCP_CODE_GRAPH_LOCAL_QUERY_DEFAULT_BUDGET_TOKENS = 800;
const MCP_CODE_GRAPH_LOCAL_QUERY_DEFAULT_NODE_LIMIT = 8;
const MCP_CODE_GRAPH_LOCAL_QUERY_DEFAULT_EDGE_LIMIT = 12;

/** Applies compact defaults only to a local discovery query; callers retain every explicit value. */
export function codeGraphMcpRequestDefaults(
  operation: CodeGraphMcpOperation,
  input: {
    readonly budgetTokens?: number;
    readonly edgeLimit?: number;
    readonly nodeLimit?: number;
    readonly workset?: string;
  },
) {
  const localQuery =
    !Effect.pipe(input.workset, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect.pipe(effectOptionalString, EffectString.trim),
    ) && operation === 'query';
  return {
    budgetTokens: localQuery
      ? (input.budgetTokens ?? MCP_CODE_GRAPH_LOCAL_QUERY_DEFAULT_BUDGET_TOKENS)
      : input.budgetTokens,
    edgeLimit: localQuery
      ? (input.edgeLimit ?? MCP_CODE_GRAPH_LOCAL_QUERY_DEFAULT_EDGE_LIMIT)
      : (input.edgeLimit ?? MCP_CODE_GRAPH_DEFAULT_EDGE_LIMIT),
    nodeLimit: localQuery
      ? (input.nodeLimit ?? MCP_CODE_GRAPH_LOCAL_QUERY_DEFAULT_NODE_LIMIT)
      : (input.nodeLimit ?? MCP_CODE_GRAPH_DEFAULT_NODE_LIMIT),
  };
}

export const MCP_CODE_GRAPH_TOOL_TIMEOUT_MILLISECONDS = 55_000;
export const MCP_CODE_GRAPH_QUERY_TIMEOUT_MILLISECONDS = 55_000;
export const MCP_CODE_GRAPH_RESPONSE_RESERVE_MILLISECONDS = 1_000;

/**
 * MCP analysis is admitted for every repository. It shares the CLI's count-bounded
 * topology, with the MCP tool deadline as its elapsed-time stop.
 */
export function codeGraphMcpAnalysisBudget(): CodeGraphAnalysisBudget {
  return {
    maxDurationMilliseconds: MCP_CODE_GRAPH_TOOL_TIMEOUT_MILLISECONDS - MCP_CODE_GRAPH_RESPONSE_RESERVE_MILLISECONDS,
    ...CODE_GRAPH_BOUNDED_TOPOLOGY_BUDGET,
  };
}
