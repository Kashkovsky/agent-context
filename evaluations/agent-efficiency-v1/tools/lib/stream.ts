// Parser for the Claude Code `--output-format stream-json` record of one run.

export interface Usage {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

export interface ToolUse {
  readonly turn: number;
  readonly name: string;
  readonly input: unknown;
  readonly subagent: boolean;
}

export interface StreamSummary {
  readonly sessionId: string | null;
  readonly model: string | null;
  readonly cliVersion: string | null;
  readonly mcpServers: {name: string; status: string}[];
  /** Agent turns: distinct main-thread assistant messages. */
  readonly turns: number;
  readonly assistantMessages: number;
  readonly toolCalls: number;
  readonly toolCallsByName: Record<string, number>;
  readonly toolUses: ToolUse[];
  /** Usage summed over distinct assistant messages (main thread and subagents). */
  readonly assistantUsage: Usage;
  readonly result: {
    readonly subtype: string;
    readonly isError: boolean;
    readonly numTurns: number | null;
    readonly durationMs: number | null;
    readonly durationApiMs: number | null;
    readonly totalCostUsd: number | null;
    readonly modelUsage: Record<string, Usage>;
  } | null;
  /** The usage the study counts: the result's per-model usage when present, else the assistant-message sum. */
  readonly usage: Usage;
  readonly usageByModel: Record<string, Usage>;
  readonly usageSource: 'result' | 'assistant-messages';
  readonly invalidLines: number;
}

export function totalTokens(usage: Usage): number {
  return usage.input + usage.cacheWrite + usage.cacheRead + usage.output;
}

export function emptyUsage(): Usage {
  return {input: 0, cacheWrite: 0, cacheRead: 0, output: 0};
}

function add(target: Usage, value: Usage): void {
  target.input += value.input;
  target.cacheWrite += value.cacheWrite;
  target.cacheRead += value.cacheRead;
  target.output += value.output;
}

function n(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function messageUsage(raw: Record<string, unknown> | undefined): Usage {
  return {
    input: n(raw?.input_tokens),
    cacheWrite: n(raw?.cache_creation_input_tokens),
    cacheRead: n(raw?.cache_read_input_tokens),
    output: n(raw?.output_tokens),
  };
}

type Json = Record<string, unknown>;

/**
 * Incremental parser. Claude Code writes one line per content block, so one API message can appear on several
 * lines with the same message ID; usage is counted once per message ID (the largest value of each field).
 */
export class StreamParser {
  private sessionId: string | null = null;
  private model: string | null = null;
  private cliVersion: string | null = null;
  private mcpServers: {name: string; status: string}[] = [];
  private readonly messages = new Map<string, {usage: Usage; model: string; mainThread: boolean}>();
  private readonly toolUses: ToolUse[] = [];
  private result: StreamSummary['result'] = null;
  private invalidLines = 0;
  private mainTurns = 0;

  /** Adds one line; returns the counted tokens so far (for the token budget). */
  push(line: string): number {
    if (line.trim() === '') return this.tokensSoFar();
    let event: Json;
    try {
      event = JSON.parse(line) as Json;
    } catch {
      this.invalidLines += 1;
      return this.tokensSoFar();
    }
    if (event.type === 'system' && event.subtype === 'init') {
      this.sessionId = typeof event.session_id === 'string' ? event.session_id : null;
      this.model = typeof event.model === 'string' ? event.model : null;
      this.cliVersion = typeof event.claude_code_version === 'string' ? event.claude_code_version : null;
      this.mcpServers = Array.isArray(event.mcp_servers) ? (event.mcp_servers as {name: string; status: string}[]) : [];
    } else if (event.type === 'assistant') {
      this.pushAssistant(event);
    } else if (event.type === 'result') {
      const modelUsage: Record<string, Usage> = {};
      for (const [model, raw] of Object.entries((event.modelUsage as Record<string, Json> | undefined) ?? {})) {
        modelUsage[model] = {
          input: n(raw.inputTokens),
          cacheWrite: n(raw.cacheCreationInputTokens),
          cacheRead: n(raw.cacheReadInputTokens),
          output: n(raw.outputTokens),
        };
      }
      this.result = {
        subtype: String(event.subtype ?? 'unknown'),
        isError: event.is_error === true,
        numTurns: typeof event.num_turns === 'number' ? event.num_turns : null,
        durationMs: typeof event.duration_ms === 'number' ? event.duration_ms : null,
        durationApiMs: typeof event.duration_api_ms === 'number' ? event.duration_api_ms : null,
        totalCostUsd: typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null,
        modelUsage,
      };
    }
    return this.tokensSoFar();
  }

  private pushAssistant(event: Json): void {
    const message = (event.message ?? {}) as Json;
    const id = typeof message.id === 'string' ? message.id : `line-${this.messages.size}`;
    const mainThread = event.parent_tool_use_id === null || event.parent_tool_use_id === undefined;
    const usage = messageUsage(message.usage as Json | undefined);
    const known = this.messages.get(id);
    if (known === undefined) {
      this.messages.set(id, {usage, model: String(message.model ?? 'unknown'), mainThread});
      if (mainThread) this.mainTurns += 1;
    } else {
      known.usage = {
        input: Math.max(known.usage.input, usage.input),
        cacheWrite: Math.max(known.usage.cacheWrite, usage.cacheWrite),
        cacheRead: Math.max(known.usage.cacheRead, usage.cacheRead),
        output: Math.max(known.usage.output, usage.output),
      };
    }
    for (const block of Array.isArray(message.content) ? (message.content as Json[]) : []) {
      if (block.type === 'tool_use') {
        this.toolUses.push({turn: this.mainTurns, name: String(block.name), input: block.input, subagent: !mainThread});
      }
    }
  }

  private assistantUsage(): {total: Usage; byModel: Record<string, Usage>} {
    const total = emptyUsage();
    const byModel: Record<string, Usage> = {};
    for (const message of this.messages.values()) {
      add(total, message.usage);
      byModel[message.model] ??= emptyUsage();
      add(byModel[message.model], message.usage);
    }
    return {total, byModel};
  }

  tokensSoFar(): number {
    return totalTokens(this.assistantUsage().total);
  }

  summary(): StreamSummary {
    const assistant = this.assistantUsage();
    const fromResult = this.result !== null && Object.keys(this.result.modelUsage).length > 0;
    const usageByModel = fromResult ? this.result!.modelUsage : assistant.byModel;
    const usage = emptyUsage();
    for (const value of Object.values(usageByModel)) add(usage, value);
    const toolCallsByName: Record<string, number> = {};
    for (const use of this.toolUses) toolCallsByName[use.name] = (toolCallsByName[use.name] ?? 0) + 1;
    return {
      sessionId: this.sessionId,
      model: this.model,
      cliVersion: this.cliVersion,
      mcpServers: this.mcpServers,
      turns: this.mainTurns,
      assistantMessages: this.messages.size,
      toolCalls: this.toolUses.length,
      toolCallsByName,
      toolUses: this.toolUses,
      assistantUsage: assistant.total,
      result: this.result,
      usage,
      usageByModel,
      usageSource: fromResult ? 'result' : 'assistant-messages',
      invalidLines: this.invalidLines,
    };
  }
}

export function parseStream(text: string): StreamSummary {
  const parser = new StreamParser();
  for (const line of text.split('\n')) parser.push(line);
  return parser.summary();
}

/** The main-thread turn of the first tool call whose input names one of the files (protocol section 6.2). */
export function firstReferenceTurn(toolUses: readonly ToolUse[], files: readonly string[]): number | null {
  for (const use of toolUses) {
    const input = JSON.stringify(use.input ?? '');
    if (files.some(file => input.includes(file))) return use.turn;
  }
  return null;
}
