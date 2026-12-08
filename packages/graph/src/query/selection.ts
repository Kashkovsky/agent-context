import {Array as EffectArray} from 'effect';
import type {CodeGraphEdge, CodeGraphQueryNode, CodeGraphQueryResult} from '../types.js';
import {sanitizeCodeGraphPresentationText as sanitizeText} from '../presentation_text.js';

const CODE_GRAPH_RESULT_MAX_BYTES = 256 * 1_024;

export function sanitizeSelection(selection: {
  readonly edges: readonly CodeGraphEdge[];
  readonly nodes: readonly CodeGraphQueryNode[];
  readonly scope?: CodeGraphQueryResult['scope'];
  readonly searchCoverage?: CodeGraphQueryResult['searchCoverage'];
  readonly warnings: readonly string[];
}): {
  readonly edges: readonly CodeGraphEdge[];
  readonly nodes: readonly CodeGraphQueryNode[];
  readonly scope?: CodeGraphQueryResult['scope'];
  readonly searchCoverage?: CodeGraphQueryResult['searchCoverage'];
  readonly warnings: readonly string[];
} {
  const nodes = EffectArray.map(selection.nodes, node => ({
    ...node,
    documentation: node.documentation ? sanitizeText(node.documentation, 2_048) : undefined,
    id: sanitizeText(node.id, 256),
    kind: sanitizeText(node.kind, 128),
    language: sanitizeText(node.language, 128),
    name: sanitizeText(node.name, 256),
    packageName: node.packageName ? sanitizeText(node.packageName, 256) : undefined,
    path: sanitizeText(node.path, 1_024),
    qualifiedName: sanitizeText(node.qualifiedName, 512),
    signature: node.signature ? sanitizeText(node.signature, 1_024) : undefined,
  }));
  const edges = EffectArray.map(selection.edges, edge => ({
    ...edge,
    evidencePath: sanitizeText(edge.evidencePath, 1_024),
    id: sanitizeText(edge.id, 256),
    sourceId: edge.sourceId ? sanitizeText(edge.sourceId, 256) : undefined,
    sourceName: sanitizeText(edge.sourceName, 256),
    targetId: edge.targetId ? sanitizeText(edge.targetId, 256) : undefined,
    targetName: sanitizeText(edge.targetName, 256),
  }));
  const warnings = EffectArray.map(selection.warnings, warning => sanitizeText(warning, 1_024));
  // Fit relationships together with their endpoint nodes. Filling nodes first can spend the whole
  // budget on symbols and return almost no relationships, so a larger limit would return less evidence.
  const nodeSizes = new Map(EffectArray.map(nodes, node => [node.id, encodedSize(node)] as const));
  const acceptedNodeIds = new Set<string>();
  const acceptedEdges: CodeGraphEdge[] = [];
  let bytes = 0;
  let truncated = false;
  const acceptNodes = (ids: readonly (string | undefined)[]): boolean => {
    const added = [...new Set(EffectArray.filter(ids, id => id !== undefined && !acceptedNodeIds.has(id)))];
    const size = EffectArray.reduce(added, 0, (total, id) => total + (nodeSizes.get(id!) ?? 0));
    if (bytes + size > CODE_GRAPH_RESULT_MAX_BYTES) return false;
    bytes += size;
    for (const id of added) if (nodeSizes.has(id!)) acceptedNodeIds.add(id!);
    return true;
  };
  if (nodes[0] !== undefined && !acceptNodes([nodes[0].id])) truncated = true;
  for (const edge of truncated ? [] : edges) {
    const endpointSize = EffectArray.reduce(
      [...new Set([edge.sourceId, edge.targetId])],
      0,
      (total, id) => total + (id === undefined || acceptedNodeIds.has(id) ? 0 : (nodeSizes.get(id) ?? 0)),
    );
    const size = encodedSize(edge);
    if (bytes + endpointSize + size > CODE_GRAPH_RESULT_MAX_BYTES) {
      truncated = true;
      break;
    }
    acceptNodes([edge.sourceId, edge.targetId]);
    bytes += size;
    acceptedEdges.push(edge);
  }
  for (const node of truncated ? [] : nodes) {
    if (!acceptNodes([node.id])) {
      truncated = true;
      break;
    }
  }
  const acceptedNodes = EffectArray.filter(nodes, node => acceptedNodeIds.has(node.id));
  return {
    edges: acceptedEdges,
    nodes: acceptedNodes,
    ...(selection.scope
      ? {scope: {...selection.scope, packageName: sanitizeText(selection.scope.packageName, 256)}}
      : {}),
    ...(selection.searchCoverage
      ? {
          searchCoverage: truncated
            ? {
                ...selection.searchCoverage,
                status: selection.searchCoverage.status === 'timed-out' ? ('timed-out' as const) : ('bounded' as const),
                limitsReached: [...new Set([...selection.searchCoverage.limitsReached, 'output-bytes' as const])],
              }
            : selection.searchCoverage,
        }
      : {}),
    warnings: truncated ? [...warnings, 'Graph result reached its output byte budget; results are partial.'] : warnings,
  };
}

function encodedSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}
