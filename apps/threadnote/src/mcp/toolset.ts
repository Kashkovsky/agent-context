import {Array as EffectArray} from 'effect';

/** The default agent install exposes only the coding toolset; `core` and `full` are explicit opt-ins. */
export const DEFAULT_MCP_TOOLSET = 'coding';
export const MCP_TOOLSET_ENV = 'THREADNOTE_MCP_TOOLSET';

export type McpToolset =
  | 'coding'
  | 'core'
  | 'cursor-cloud'
  | 'cursor-cloud-git-beta'
  | 'cursor-cloud-local'
  | 'cursor-cloud-personal'
  | 'full';

export interface McpToolCapabilities {
  /** list_context, finalize_code_refs, activation proof, threadnote_guide, and semantic view/change tools. */
  readonly extendedTools: boolean;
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
  coding: {
    extendedTools: false,
    contextBrief: true,
    graphLocal: true,
    graphWorkset: true,
    lifecycle: false,
    maintenance: false,
    memoryPublish: false,
    memoryRead: true,
    memoryReview: false,
    memoryWrite: true,
  },
  core: {
    extendedTools: true,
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
    extendedTools: true,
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
    extendedTools: true,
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
    extendedTools: true,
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
    extendedTools: true,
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
    extendedTools: true,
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
    value === 'coding' ||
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
    `Invalid MCP toolset: ${value}. Expected coding, core, cursor-cloud-personal, cursor-cloud-local, cursor-cloud, cursor-cloud-git-beta, or full.`,
  );
}

export function mcpToolCapabilities(toolset: McpToolset): McpToolCapabilities {
  return TOOLSET_CAPABILITIES[toolset];
}

/** The toolsets an agent installer accepts; the cursor-cloud toolsets belong to their own bootstrap commands. */
export const AGENT_INSTALL_MCP_TOOLSETS = ['coding', 'core', 'full'] as const satisfies readonly McpToolset[];

export function isAgentInstallMcpToolset(toolset: McpToolset): boolean {
  return EffectArray.some(AGENT_INSTALL_MCP_TOOLSETS, candidate => candidate === toolset);
}

/**
 * The toolset an agent install writes: the explicit choice, else the receipt's recorded install toolset, else the
 * default. A workflow-skill request lifts coding to core, because the workflow skills call `workflow_task_*` tools.
 */
export function resolveAgentInstallToolset(
  explicit: McpToolset | undefined,
  recorded: McpToolset | undefined,
  devSkills: boolean | undefined,
): McpToolset {
  if (explicit !== undefined) return explicit;
  const kept = recorded !== undefined && isAgentInstallMcpToolset(recorded) ? recorded : DEFAULT_MCP_TOOLSET;
  return devSkills === true && kept === 'coding' ? 'core' : kept;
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

/**
 * The minimum agent contract line of the team memory tool descriptions (R-AGENT-GUIDANCE). Each rule has a stable
 * marker in brackets, so a client or a test can find it. `shareInput` names the share input.
 */
export const teamMemoryContractText = (shareInput: string) =>
  `Contract: [recall-at-start] call recall_context at the start of a task; [handoff-at-end] write a handoff with remember_context at the end; [pass-project] pass project on each call; [share-for-new-project] pass ${shareInput} for a new project.`;
