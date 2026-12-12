// The isolated agent environment and one headless Claude Code invocation with the study budgets.
import {spawn} from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {homedir, userInfo} from 'node:os';
import {dirname, join, relative} from 'node:path';
import {cloneTree, fail, fill, run, sha256Hex, type Arm, type RepositoryConfig, type Study} from './common.ts';
import {StreamParser, type StreamSummary} from './stream.ts';

/**
 * A slot is the fixed place where runs happen: `<workspace>/slot/repo` and `<workspace>/slot/home`. Both arms and
 * every run use the same paths, so prompts that contain the working directory are equal, and a Threadnote home
 * prepared at the slot stays valid when it is copied back.
 */
export interface Slot {
  readonly root: string;
  readonly repo: string;
  readonly home: string;
  readonly mcpConfig: string;
}

export function slotPaths(workspace: string, name = 'slot'): Slot {
  const root = join(workspace, name);
  return {root, repo: join(root, 'repo'), home: join(root, 'home'), mcpConfig: join(root, 'mcp.json')};
}

export function clearSlot(slot: Slot): void {
  rmSync(slot.root, {recursive: true, force: true});
  mkdirSync(slot.root, {recursive: true});
}

/** The whole environment of the agent and of the Threadnote commands that prepare its home. */
export function agentEnvironment(
  study: Study,
  repo: RepositoryConfig,
  slot: Slot,
  workspace: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of study.agent.passEnvironment) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, study.agent.environment, study.model.parameters.environment);
  for (const [name, value] of Object.entries(repo.agentEnvironment)) env[name] = fill(value, {workspace});
  env.HOME = slot.home;
  env.THREADNOTE_HOME = join(slot.home, '.threadnote');
  // The home's launcher directory comes first: the pinned launchers in the Threadnote arm, stubs in the bare arm. The
  // host Threadnote launchers further down PATH are never reached.
  env.PATH = [launcherDir(slot.home), env.PATH ?? ''].filter(Boolean).join(':');
  return env;
}

export function launcherDir(home: string): string {
  return join(home, '.local', 'bin');
}

/**
 * Resolves the Threadnote executable to pin: a product launcher script is followed to its versioned entry, so a later
 * global install does not change the build in the middle of a study.
 */
export function resolveThreadnoteEntry(command: string): string {
  const found = command.includes('/') ? command : (Bun.which(command) ?? fail(`${command} is not on PATH`));
  const path = realpathSync(found);
  const head = readFileSync(path).subarray(0, 4096).toString('utf8');
  const entry = head.startsWith('#!') ? head.match(/^THREADNOTE_ENTRY=(.+)$/m)?.[1]?.trim() : path;
  if (entry === undefined || !existsSync(entry)) fail(`cannot resolve the Threadnote executable from ${path}`);
  return realpathSync(entry);
}

/** The bare arm has no Threadnote: stubs hide the host launchers that are later on PATH. */
export function writeBareStubs(home: string): void {
  const dir = launcherDir(home);
  mkdirSync(dir, {recursive: true});
  for (const name of ['threadnote', 'threadnote-mcp-server']) {
    const path = join(dir, name);
    writeFileSync(path, `#!/usr/bin/env sh\necho "${name}: command not found" >&2\nexit 127\n`);
    chmodSync(path, 0o755);
  }
}

const CREDENTIAL_NAMES = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];

/**
 * Reads provider credentials from a `NAME=value` file for the agent environment. Only the names above are read. The
 * values go to the agent process only; no record contains them.
 */
export function readCredentials(path: string | undefined): Record<string, string> {
  if (path === undefined) return {};
  const credentials: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = line.trim().match(/^(?:export\s+)?([A-Z_]+)=(.*)$/);
    if (match && CREDENTIAL_NAMES.includes(match[1])) credentials[match[1]] = match[2].replace(/^["']|["']$/g, '');
  }
  if (Object.keys(credentials).length === 0) fail(`no ${CREDENTIAL_NAMES.join(' or ')} line in the credentials file`);
  return credentials;
}

/** Names the credential kind for records (protocol: the record names the kind, never the file or the value). */
export function credentialKind(credentials: Record<string, string>): string {
  if ('CLAUDE_CODE_OAUTH_TOKEN' in credentials) return 'oauth-token-file';
  if ('ANTHROPIC_API_KEY' in credentials) return 'api-key-file';
  return 'none';
}

/** Writes the per-run MCP configuration: empty for `bare`, the Threadnote entry that mcp-install wrote for `threadnote`. */
export function writeMcpConfig(arm: Arm, slot: Slot): void {
  let servers: Record<string, unknown> = {};
  if (arm === 'threadnote') {
    const userConfig = join(slot.home, '.claude.json');
    if (!existsSync(userConfig)) fail(`no ${userConfig}; the Threadnote home was not prepared with mcp-install`);
    const entry = (JSON.parse(readFileSync(userConfig, 'utf8')) as {mcpServers?: Record<string, unknown>}).mcpServers
      ?.threadnote;
    if (entry === undefined) fail('mcp-install wrote no threadnote MCP server');
    servers = {threadnote: entry};
  }
  writeFileSync(slot.mcpConfig, `${JSON.stringify({mcpServers: servers}, null, 2)}\n`);
}

/** Fills the slot from the prepared templates: a fresh checkout, and a fresh home (empty, or the Threadnote template). */
export async function fillSlot(slot: Slot, arm: Arm, templates: {base: string; threadnoteHome: string}): Promise<void> {
  clearSlot(slot);
  await cloneTree(templates.base, slot.repo);
  if (arm === 'threadnote') {
    if (!existsSync(templates.threadnoteHome)) fail(`no Threadnote home template at ${templates.threadnoteHome}`);
    await cloneTree(templates.threadnoteHome, slot.home);
  } else {
    mkdirSync(slot.home, {recursive: true});
    writeBareStubs(slot.home);
  }
  writeMcpConfig(arm, slot);
}

export function agentArguments(study: Study, slot: Slot, prompt: string, maxTurns: number, model: string): string[] {
  return [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    model,
    '--max-turns',
    String(maxTurns),
    '--dangerously-skip-permissions',
    '--strict-mcp-config',
    '--mcp-config',
    slot.mcpConfig,
    '--disallowedTools',
    ...study.agent.disallowedTools,
    ...study.model.parameters.arguments,
  ];
}

export type Termination =
  'completed' | 'agent-error' | 'step-budget' | 'token-budget' | 'wall-budget' | 'infrastructure';

export interface Invocation {
  readonly startedAt: string;
  readonly endedAt: string;
  readonly wallMs: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly termination: Termination;
  readonly infrastructureFailure: boolean;
  readonly summary: StreamSummary;
}

/**
 * Runs the agent once. Writes the stream to `stream.jsonl` and stderr to `agent-stderr.txt` in `outDir`. The token
 * budget is checked on every stream line; the wall budget by a timer. Both end the whole process group.
 */
export async function invokeAgent(options: {
  readonly claude: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly outDir: string;
  readonly tokenBudget: number;
  readonly wallBudgetMs: number;
}): Promise<Invocation> {
  mkdirSync(options.outDir, {recursive: true});
  const streamFile = createWriteStream(join(options.outDir, 'stream.jsonl'));
  const stderrFile = createWriteStream(join(options.outDir, 'agent-stderr.txt'));
  const parser = new StreamParser();
  const startedAt = new Date();
  const started = performance.now();
  let stopReason: Termination | null = null;
  const lineTimes: number[] = [];

  const child = spawn(options.claude, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stopGroup = (reason: Termination) => {
    if (stopReason !== null) return;
    stopReason = reason;
    try {
      process.kill(-child.pid!, 'SIGTERM');
      setTimeout(() => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          // The group already ended.
        }
      }, 10_000).unref();
    } catch {
      // The group already ended.
    }
  };
  const timer = setTimeout(() => stopGroup('wall-budget'), options.wallBudgetMs);
  let pending = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    streamFile.write(chunk);
    pending += chunk.toString('utf8');
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      lineTimes.push(Math.round(performance.now() - started));
      if (parser.push(line) > options.tokenBudget) stopGroup('token-budget');
    }
  });
  child.stderr!.on('data', (chunk: Buffer) => stderrFile.write(chunk));
  const closed = new Promise<void>(resolve => child.on('close', () => resolve()));
  // A spawn failure (for example, no agent executable) emits 'error' and no 'exit'; it is an infrastructure failure.
  let spawnError: Error | null = null;
  const {code, signal} = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>(resolve => {
    child.on('exit', (exitCode, exitSignal) => resolve({code: exitCode, signal: exitSignal}));
    child.on('error', error => {
      spawnError = error;
      resolve({code: null, signal: null});
    });
  });
  clearTimeout(timer);
  if (spawnError !== null) {
    stderrFile.write(`harness: cannot start the agent: ${String(spawnError)}\n`);
    stopReason = 'infrastructure';
  }
  // Ends helpers left in the group (for example an MCP server or a background shell) that keep the pipes open.
  try {
    process.kill(-child.pid!, 'SIGKILL');
  } catch {
    // The group already ended.
  }
  if (spawnError === null) await Promise.race([closed, Bun.sleep(10_000)]);
  if (pending !== '') {
    lineTimes.push(Math.round(performance.now() - started));
    parser.push(pending);
  }
  await Promise.all([new Promise(resolve => streamFile.end(resolve)), new Promise(resolve => stderrFile.end(resolve))]);
  // Milliseconds from the agent start to the arrival of each stream line, for tool-call latency.
  writeFileSync(join(options.outDir, 'stream-times.json'), `${JSON.stringify(lineTimes)}\n`);
  const wallMs = Math.round(performance.now() - started);
  const summary = parser.summary();
  const infrastructureFailure =
    stopReason === 'infrastructure' ||
    (stopReason === null && summary.assistantMessages === 0 && (code !== 0 || summary.result?.isError === true));
  let termination: Termination;
  if (stopReason !== null) termination = stopReason;
  else if (infrastructureFailure) termination = 'infrastructure';
  else if (summary.result?.subtype === 'error_max_turns') termination = 'step-budget';
  else if (summary.result === null || summary.result.isError || code !== 0) termination = 'agent-error';
  else termination = 'completed';
  return {
    startedAt: startedAt.toISOString(),
    endedAt: new Date().toISOString(),
    wallMs,
    exitCode: code,
    signal,
    termination,
    infrastructureFailure,
    summary,
  };
}

/** Version and SHA-256 of the agent executable (after symbolic links), for the run record. */
export async function agentIdentity(claude: string): Promise<{version: string | null; sha256: string | null}> {
  const version = await run([claude, '--version']);
  const resolved = await run([
    'sh',
    '-c',
    'p="$(command -v "$0")" && (readlink -f "$p" 2>/dev/null || echo "$p")',
    claude,
  ]);
  const path = resolved.stdout.trim();
  const sha256 =
    resolved.exitCode === 0 && path !== '' && existsSync(path)
      ? sha256Hex(new Uint8Array(await Bun.file(path).arrayBuffer()))
      : null;
  return {version: version.exitCode === 0 ? version.stdout.trim() : null, sha256};
}

/**
 * Replaces machine-local values in a run record directory: the slot path, the home directory and the user name.
 * Run records are published, so they must not carry local paths.
 */
export function redactDirectory(dir: string, slot: Slot, credentials: Record<string, string> = {}): void {
  const user = userInfo().username;
  const replacements: [string, string][] = [
    // A credential value must never reach a record; replace it first in case the agent printed its environment.
    ...Object.values(credentials).map((value): [string, string] => [value, '<credential>']),
    [slot.root, '<slot>'],
    [realpathSync(slot.root), '<slot>'],
    [homedir(), '<home>'],
    [user, '<user>'],
  ];
  for (const entry of readdirSync(dir, {recursive: true, withFileTypes: true})) {
    // The final diff is repository content; changing it would break verification.
    if (!entry.isFile() || entry.name === 'final.diff') continue;
    const path = join(entry.parentPath, entry.name);
    let text = readFileSync(path, 'utf8');
    for (const [from, to] of replacements) if (from.length > 2) text = text.split(from).join(to);
    writeFileSync(path, text);
  }
}

/** Copies the Claude Code session transcript (it has timestamps) and the Threadnote logs of the slot home. */
export function captureSlotRecords(slot: Slot, outDir: string): void {
  const projects = join(slot.home, '.claude', 'projects');
  if (existsSync(projects)) {
    for (const entry of readdirSync(projects, {recursive: true, withFileTypes: true})) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        mkdirSync(join(outDir, 'transcript'), {recursive: true});
        copyFileSync(join(entry.parentPath, entry.name), join(outDir, 'transcript', entry.name));
      }
    }
  }
  const logs = join(slot.home, '.threadnote', 'logs');
  if (existsSync(logs)) {
    for (const entry of readdirSync(logs, {recursive: true, withFileTypes: true})) {
      if (entry.isFile()) {
        const target = join(outDir, 'threadnote-logs', relative(logs, join(entry.parentPath, entry.name)));
        mkdirSync(dirname(target), {recursive: true});
        copyFileSync(join(entry.parentPath, entry.name), target);
      }
    }
  }
}

/** The task prompt of protocol section 4.5. */
export function taskPrompt(study: Study, title: string, body: string): string {
  return fill(study.agent.promptTemplate, {title, body});
}

/**
 * Starts the Threadnote MCP server that the home's Claude configuration names, initializes it and lists its tools. A
 * failure here would make the arm run without Threadnote, so the caller fails instead.
 */
export async function probeMcpServer(home: string, env: Record<string, string>): Promise<string[]> {
  const config = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as {
    mcpServers?: {threadnote?: {command: string; args?: string[]; env?: Record<string, string>}};
  };
  const server = config.mcpServers?.threadnote ?? fail('no threadnote MCP server in the home configuration');
  const child = spawn(server.command, server.args ?? [], {
    env: {...env, ...server.env},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const replies: Record<number, {result?: {tools?: {name: string}[]}; error?: {message: string}}> = {};
  let buffer = '';
  const waitFor = (id: number) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no MCP reply ${id} in 60 s; stderr: ${stderr.slice(-500)}`)),
        60_000,
      );
      const check = () => {
        if (replies[id] !== undefined) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout!.on('data', check);
      child.on('exit', () => {
        clearTimeout(timer);
        reject(new Error(`the MCP server ended; stderr: ${stderr.slice(-500)}`));
      });
      check();
    });
  child.stdout!.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      try {
        const message = JSON.parse(line) as {id?: number};
        if (typeof message.id === 'number') replies[message.id] = message as never;
      } catch {
        // Not a JSON-RPC line.
      }
    }
  });
  const send = (message: object) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: {name: 'agent-efficiency-probe', version: '1'},
      },
    });
    await waitFor(1);
    if (replies[1]?.error) fail(`the MCP server refused initialize: ${replies[1].error.message}`);
    send({jsonrpc: '2.0', method: 'notifications/initialized'});
    send({jsonrpc: '2.0', id: 2, method: 'tools/list'});
    await waitFor(2);
    if (replies[2]?.error) fail(`the MCP server refused tools/list: ${replies[2].error.message}`);
    return (replies[2]?.result?.tools ?? []).map(tool => tool.name);
  } catch (error) {
    fail(String(error instanceof Error ? error.message : error));
  } finally {
    child.kill('SIGKILL');
  }
}
