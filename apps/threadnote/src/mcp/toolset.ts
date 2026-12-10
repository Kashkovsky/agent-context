export const DEFAULT_MCP_TOOLSET = 'core';
export const MCP_TOOLSET_ENV = 'THREADNOTE_MCP_TOOLSET';

export type McpToolset =
  'core' | 'cursor-cloud' | 'cursor-cloud-git-beta' | 'cursor-cloud-local' | 'cursor-cloud-personal' | 'full';

export interface McpToolCapabilities {
  readonly contextBrief: boolean;
  readonly graphLocal: boolean;
  readonly graphWorkset: boolean;
  readonly lifecycle: boolean;
  readonly maintenance: boolean;
  readonly memoryPublish: boolean;
  readonly memoryRead: boolean;
  readonly memoryReview: boolean;
  readonly memoryWrite: boolean;
}

const TOOLSET_CAPABILITIES = {
  core: {
    contextBrief: true,
    graphLocal: true,
    graphWorkset: true,
    lifecycle: true,
    maintenance: false,
    memoryPublish: true,
    memoryRead: true,
    memoryReview: true,
    memoryWrite: true,
  },
  'cursor-cloud': {
    contextBrief: false,
    graphLocal: false,
    graphWorkset: false,
    lifecycle: false,
    maintenance: false,
    memoryPublish: false,
    memoryRead: true,
    memoryReview: false,
    memoryWrite: true,
  },
  'cursor-cloud-git-beta': {
    contextBrief: false,
    graphLocal: false,
    graphWorkset: false,
    lifecycle: false,
    maintenance: false,
    memoryPublish: false,
    memoryRead: true,
    memoryReview: false,
    memoryWrite: true,
  },
  'cursor-cloud-local': {
    contextBrief: false,
    graphLocal: true,
    graphWorkset: false,
    lifecycle: false,
    maintenance: false,
    memoryPublish: false,
    memoryRead: false,
    memoryReview: false,
    memoryWrite: false,
  },
  'cursor-cloud-personal': {
    contextBrief: false,
    graphLocal: false,
    graphWorkset: false,
    lifecycle: false,
    maintenance: false,
    memoryPublish: false,
    memoryRead: true,
    memoryReview: false,
    memoryWrite: true,
  },
  full: {
    contextBrief: true,
    graphLocal: true,
    graphWorkset: true,
    lifecycle: true,
    maintenance: true,
    memoryPublish: true,
    memoryRead: true,
    memoryReview: true,
    memoryWrite: true,
  },
} as const satisfies Record<McpToolset, McpToolCapabilities>;

export function parseMcpToolset(value: string): McpToolset {
  if (
    value === 'core' ||
    value === 'cursor-cloud' ||
    value === 'cursor-cloud-git-beta' ||
    value === 'cursor-cloud-local' ||
    value === 'cursor-cloud-personal' ||
    value === 'full'
  ) {
    return value;
  }
  throw new Error(
    `Invalid MCP toolset: ${value}. Expected core, cursor-cloud-personal, cursor-cloud-local, cursor-cloud, cursor-cloud-git-beta, or full.`,
  );
}

export function mcpToolCapabilities(toolset: McpToolset): McpToolCapabilities {
  return TOOLSET_CAPABILITIES[toolset];
}

export function isCursorCloudPersonalToolset(toolset: McpToolset): boolean {
  return toolset === 'cursor-cloud-personal' || toolset === 'cursor-cloud' || toolset === 'cursor-cloud-git-beta';
}

/** The team memory HTTP server exposes these memory tools and no other. */
export const TEAM_MEMORY_TOOL_NAMES = [
  'recall_context',
  'read_context',
  'list_context',
  'remember_context',
  'memory_write_status',
] as const;
