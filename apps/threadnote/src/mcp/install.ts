import {Array as EffectArray} from 'effect';
import {composeWorkflowSetup, setupWorkflowSelector} from '../setup/workflows.js';
import {Console, Effect, FileSystem, Path, Schema} from 'effect';
import {
  installAgentIntegration,
  installAgentIntegrationInTransaction,
  preflightAgentIntegrationArtifacts,
  migrateLegacyAgentIntegrationsInTransaction,
  readAgentIntegrationRegistry,
  registeredAgentClients,
} from '../agent_integration/index.js';
import {resolveAgentHostPaths} from '../agent_integration/host_paths.js';
import {
  emptyAgentIntegrationRegistry,
  setupCompletionForSuccessfulInstall,
  type AgentIntegrationMcpReceipt,
  withAgentIntegrationLock,
} from '../agent_integration/registry.js';
import {mcpAdapterCommand} from './adapter-command.js';
export {mcpAdapterCommand} from './adapter-command.js';
import {THREADNOTE_MCP_CLIENT_ENV, THREADNOTE_MCP_NAME, THREADNOTE_MCP_SURFACE_ENV} from '../constants.js';
import {runCommandEffect} from '@threadnote/platform/command';
import {maybeRunEffect} from '../effect/command-presentation.js';
import {SystemInfo} from '@threadnote/platform/system';
import {relocateManagedOmpHook} from '../omp_hooks.js';
import {DEFAULT_MCP_TOOLSET, MCP_TOOLSET_ENV, isAgentInstallMcpToolset, type McpToolset} from './toolset.js';
import {runCodexOrgMcpInstall} from './codex_org_attach.js';
import {
  codexApplyArguments,
  codexMcpCommands,
  inspectRegisteredCodexMcp,
  reconcileCodexMcpConfiguration,
  reconcileRegisteredCodexMcpInTransaction,
  resolveCodexSetupHome,
} from './codex_broker_rotation.js';
import {activeInstalledVersion} from '../installations.js';
import {
  ComposerAttachError,
  THREADNOTE_ORG_MCP_NAME,
  buildComposerHttpMcpEntry,
  buildCopilotComposerHttpMcpEntry,
  isComposerHttpEntry,
  composerHttpEntryMatches,
  resolveComposerAttach,
  withComposerHttpMcpEntry,
  isManagedComposerHttpEntry,
  type ComposerHttpMcpEntry,
  type ComposerClientHttpMcpEntry,
  type CopilotComposerHttpMcpEntry,
  type ComposerShareBinding,
} from './composer_attach.js';
import type {AgentClient, ClaudeMcpScope, DoctorCheck, McpInstallOptions} from '../types.js';
import type {JsonObject} from '@threadnote/platform/json';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  ensureDirectory,
  exists,
  findExecutable,
  findWorkingExecutable,
  formatShellCommand,
  isJsonObject,
  parseJsonConfigObject,
  readFileIfExists,
  removePathIfExists,
  shellQuote,
} from '../utils.js';
import {expandPath, getInvocationCwd} from '@threadnote/platform/paths';
import {withSetupMutationLock} from '../setup/lock.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {Option as EffectOption} from 'effect';

export function isPersonalThreadnoteHome(
  agentContextHome: string,
  userHome: string,
  resolvePath: (...parts: string[]) => string,
): boolean {
  return resolvePath(agentContextHome) === resolvePath(userHome, '.threadnote');
}

const isPersonalThreadnoteHomeEffect = Effect.fn('mcp.isPersonalHome')(function* (config: RuntimeConfig) {
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  return isPersonalThreadnoteHome(config.agentContextHome, system.homeDirectory, (...parts) => path.resolve(...parts));
});

export function runMcpInstall(
  config: RuntimeConfig,
  agent: AgentClient,
  options: McpInstallOptions,
  mode: 'setup' | 'repair' = 'setup',
) {
  const operation = Effect.gen(function* () {
    const attach = yield* Effect.try({
      try: () => resolveComposerAttach(options),
      catch: cause =>
        Schema.is(ComposerAttachError)(cause)
          ? cause
          : McpOperationError.make({message: 'Invalid organization attach options.'}),
    });
    if (attach && options.name === THREADNOTE_ORG_MCP_NAME) {
      return yield* McpOperationError.make({
        message:
          'Organization composer attach cannot use --name threadnote-org; that name is reserved for the HTTP composer entry.',
      });
    }
    if (attach?.callback && agent !== 'codex') {
      return yield* McpOperationError.make({message: 'Organization callback options are supported only for Codex.'});
    }
    if (options.composerOAuthScopes?.length && agent !== 'cursor' && agent !== 'codex') {
      return yield* McpOperationError.make({
        message: 'Additional organization OAuth scopes are supported only for Cursor and Codex.',
      });
    }
    if (attach && agent === 'codex') return yield* runCodexOrgMcpInstall(attach, options.apply === true);
    const install = Effect.gen(function* () {
      const registry = (yield* readAgentIntegrationRegistry(config)) ?? emptyAgentIntegrationRegistry(false);
      const setupCompletion = options.apply ? setupCompletionForSuccessfulInstall(registry, {host: agent}) : undefined;
      yield* runMcpInstallInTransaction(config, agent, options, mode);
      return setupCompletion;
    });
    return yield* options.apply === true ? withAgentIntegrationLock(config, install) : install;
  });
  // Nested setup and core repair already own their home lock; only public installs compose enrollment.
  if (options.setupLockHeld === true) return operation;
  return Effect.gen(function* () {
    const attach = yield* Effect.try({
      try: () => resolveComposerAttach(options),
      catch: cause =>
        Schema.is(ComposerAttachError)(cause)
          ? cause
          : McpOperationError.make({message: 'Invalid organization attach options.'}),
    });
    if (attach)
      return yield* options.apply === true ? withSetupMutationLock(config.agentContextHome, operation) : operation;
    const requestedScope = options.project ? 'project' : options.scope;
    const selector = setupWorkflowSelector(agent, requestedScope, options.project ?? options.cwd);
    // A project MCP request must never enroll a personal workflow target merely
    // because that host has no native project-scope workflow discovery.
    const workflowSelector = requestedScope
      ? {
          ...selector,
          scope: requestedScope,
          ...(requestedScope === 'user' ? {} : {cwd: options.project ?? options.cwd}),
        }
      : selector;
    return yield* composeWorkflowSetup(
      config,
      workflowSelector,
      {
        apply: options.apply === true,
        devSkills: options.devSkills,
        noDevSkills: options.noDevSkills,
        key: `mcp:${agent}`,
      },
      () => operation,
    );
  });
}

/**
 * Refuses an applied stdio MCP install whose managed launcher cannot start, for example under a fresh HOME.
 * The launcher must run its help and exit 0; organization attach and dry runs write no stdio launcher command.
 */
export const verifyMcpLauncherForInstall = Effect.fn('mcp.verifyLauncherForInstall')(function* (
  agent: AgentClient,
  options: McpInstallOptions,
) {
  if (options.apply !== true) return;
  // Invalid attach options also skip the check: runMcpInstall reports the specific attach error.
  const attach = yield* Effect.try(() => resolveComposerAttach(options)).pipe(Effect.orElseSucceed(() => true));
  if (attach) return;
  const command = yield* mcpAdapterCommand();
  const launcher = command.at(-1)!;
  const outcome = yield* runCommandEffect(command[0], [...command.slice(1), '--help'], {
    allowFailure: true,
    maxOutputBytes: 64 * 1024,
    timeoutMs: 60_000,
  }).pipe(
    Effect.map(result =>
      result.exitCode === 0 && Effect2.pipe(result.stdout, EffectString.includes('Threadnote MCP stdio server'))
        ? undefined
        : `exit ${result.exitCode}${Effect2.pipe(result.stderr, EffectString.trim) ? `: ${Effect2.pipe(result.stderr, EffectString.trim, EffectString.split('\n'))[0]}` : ''}`,
    ),
    Effect.catch(error =>
      Effect.succeed(error._tag === 'CommandTimedOut' ? 'timed out after 60 s' : 'could not start'),
    ),
    // The spawn can also die (for example ENOEXEC for a file that is not a valid executable).
    Effect.catchDefect(() => Effect.succeed('could not start')),
  );
  if (outcome === undefined) return;
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(launcher).pipe(Effect.orElseSucceed(() => false));
  return yield* McpOperationError.make({
    message:
      `The MCP launcher ${launcher} ${exists ? `did not run (${outcome})` : 'does not exist'}, so the ${agent} MCP server could not start. ` +
      'No agent config was changed. Set THREADNOTE_BIN_DIR to the directory that holds the installed threadnote-mcp-server launcher, ' +
      'or run `threadnote repair` to create the launchers for the active release. Then retry the install.',
  });
});

/** The public `mcp-install` command: verify the launcher, then install. */
export const runVerifiedMcpInstall = (config: RuntimeConfig, agent: AgentClient, options: McpInstallOptions) =>
  Effect.andThen(verifyMcpLauncherForInstall(agent, options), runMcpInstall(config, agent, options));

const runMcpInstallInTransaction = Effect.fn('mcp.runInstallInTransaction')(function* (
  config: RuntimeConfig,
  agent: AgentClient,
  options: McpInstallOptions,
  mode: 'setup' | 'repair',
) {
  const name = options.name ?? THREADNOTE_MCP_NAME;
  const apply = options.apply === true;
  // A reinstall keeps the toolset its receipt records; only a new install takes the slim default.
  const recordedToolset = (yield* readAgentIntegrationRegistry(config))?.hosts[agent]?.mcp.toolset;
  const toolset =
    options.toolset ??
    (recordedToolset !== undefined && isAgentInstallMcpToolset(recordedToolset) ? recordedToolset : undefined) ??
    DEFAULT_MCP_TOOLSET;
  const attach = yield* Effect.try({
    try: () => resolveComposerAttach(options),
    catch: cause =>
      Schema.is(ComposerAttachError)(cause)
        ? cause
        : McpOperationError.make({
            cause,
            message: cause instanceof Error ? cause.message : String(cause),
          }),
  });
  const personalHome = yield* isPersonalThreadnoteHomeEffect(config);
  const project =
    Effect2.pipe(options.project, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    ) || (agent === 'claude' ? undefined : options.cwd);
  if (attach && (agent === 'cursor' || agent === 'copilot') && !project) {
    return yield* McpOperationError.make({
      message:
        agent === 'copilot'
          ? 'Organization composer attach must write a project .vscode/mcp.json; pass --project so the user Copilot mcp.json is not rewritten.'
          : 'Organization composer attach must write a project .cursor/mcp.json; pass --project so personal ~/.cursor/mcp.json is not rewritten.',
    });
  }
  if (!personalHome && (agent === 'cursor' || agent === 'copilot' || agent === 'omp') && !project) {
    return yield* McpOperationError.make({
      message:
        agent === 'omp'
          ? 'This THREADNOTE_HOME is not the personal ~/.threadnote home; pass --project to write project .omp/mcp.json instead of rewriting the user omp mcp.json.'
          : agent === 'copilot'
            ? 'This THREADNOTE_HOME is not the personal ~/.threadnote home; pass --project to write project .vscode/mcp.json instead of rewriting the user Copilot mcp.json.'
            : 'This THREADNOTE_HOME is not the personal ~/.threadnote home; pass --project to write project MCP config instead of rewriting ~/.cursor/mcp.json.',
    });
  }
  const scope = agent === 'claude' ? (options.scope ?? 'user') : undefined;
  const cwd = options.cwd ?? (agent === 'claude' && scope !== 'user' ? yield* getInvocationCwd() : undefined);
  const legacyInferredClients =
    apply &&
    personalHome &&
    project === undefined &&
    (scope === undefined || scope === 'user') &&
    (yield* readAgentIntegrationRegistry(config)) === undefined
      ? yield* inferConfiguredMcpClients(config)
      : undefined;

  if (attach && name === THREADNOTE_ORG_MCP_NAME) {
    return yield* McpOperationError.make({
      message:
        'Organization composer attach cannot use --name threadnote-org; that name is reserved for the HTTP composer entry.',
    });
  }

  if (attach && agent !== 'cursor' && agent !== 'copilot') {
    return yield* McpOperationError.make({
      message: 'Organization composer attach writes a second HTTP MCP entry for cursor and copilot.',
    });
  }

  if (agent === 'cursor') {
    yield* runCursorMcpInstall(config, name, {
      apply,
      attach,
      dryRunApplyCommand: options.dryRunApplyCommand,
      project,
      toolset,
    });
    yield* finishAgentIntegrationInstall(config, agent, {
      apply,
      cwd: project,
      legacyInferredClients,
      name,
      toolset,
    });
    return;
  }
  if (agent === 'copilot') {
    yield* runCopilotMcpInstall(config, name, {
      apply,
      attach,
      dryRunApplyCommand: options.dryRunApplyCommand,
      project,
      toolset,
    });
    yield* finishAgentIntegrationInstall(config, agent, {
      apply,
      cwd: project,
      legacyInferredClients,
      name,
      toolset,
    });
    return;
  }
  if (agent === 'omp') {
    const path = yield* Path.Path;
    const projectDirectory = project === undefined ? undefined : yield* expandPath(project);
    const hostRoot =
      projectDirectory === undefined
        ? (yield* resolveAgentHostPaths('omp', options.hostRoot))!.agentRoot
        : path.join(projectDirectory, '.omp');
    yield* preflightAgentIntegrationArtifacts(agent, {
      ...(projectDirectory === undefined ? {} : {cwd: projectDirectory}),
      hostRoot,
      name,
      repair: true,
      toolset,
    });
    yield* runOmpMcpInstall(config, name, {
      apply,
      dryRunApplyCommand: options.dryRunApplyCommand,
      hostRoot,
      project: projectDirectory,
      toolset,
    });
    yield* finishAgentIntegrationInstall(config, agent, {
      apply,
      cwd: projectDirectory,
      hostRoot,
      legacyInferredClients,
      name,
      toolset,
    });
    return;
  }

  if (agent === 'codex') {
    if (mode === 'repair') {
      const result = yield* reconcileRegisteredCodexMcpInTransaction(config, undefined, {
        dryRun: !apply,
        requireActiveMcpLauncher: true,
      });
      if (result.state === 'deferred') {
        yield* Console.warn(`Codex MCP repair deferred: ${result.reason}.`);
        const receipt = (yield* readAgentIntegrationRegistry(config))?.hosts.codex?.mcp;
        const status = yield* codexConfigurationCheck(config, receipt?.name ?? name, receipt);
        if (status.status === 'warn') yield* Console.warn(status.detail);
      }
      if (!apply && result.state === 'skipped') yield* Console.log(`Codex MCP repair: ${result.reason}.`);
      return;
    }
    const receipt = (yield* readAgentIntegrationRegistry(config))?.hosts.codex?.mcp;
    if (
      receipt?.external ||
      receipt?.transport === 'cli' ||
      (receipt?.artifactProfile !== undefined && receipt.artifactProfile !== 'default')
    ) {
      return yield* McpOperationError.make({
        message:
          'This Threadnote home is registered to a non-local Codex integration. Use a separate THREADNOTE_HOME for local Codex setup.',
      });
    }
    const hostRoot = yield* resolveCodexSetupHome();
    const commands = yield* codexMcpCommands();
    const setupToolset = options.toolset ?? receipt?.toolset ?? toolset;
    if (!apply) {
      const release = yield* activeInstalledVersion();
      const fs = yield* FileSystem.FileSystem;
      const destination = yield* fs.realPath(hostRoot).pipe(Effect.orElseSucceed(() => hostRoot));
      const instruction = options.dryRunApplyCommand
        ? `Run \`${options.dryRunApplyCommand}\` without \`--dry-run\``
        : codexSetupInstruction(name, {path: destination, kind: 'intended'}, options);
      yield* Console.log(`Dry run. ${instruction}.`);
      yield* Console.log(
        `Codex MCP ${name} in ${destination} for release ${release ?? '(no validated active release)'}.`,
      );
      const [launcher, ...args] = commands.command;
      if (launcher)
        yield* Console.log(`Launcher ${formatShellCommand(launcher, args)} with ${MCP_TOOLSET_ENV}=${setupToolset}.`);
      yield* finishAgentIntegrationInstall(config, agent, {apply, hostRoot: destination, name, toolset: setupToolset});
      return;
    }
    yield* requiredMcpAgentExecutable(agent);
    const result = yield* reconcileCodexMcpConfiguration(hostRoot, {
      ...commands,
      name,
      environment: mcpEnvironmentObject(config, setupToolset, agent),
      mode,
      updateToolset: options.toolset !== undefined,
    });
    if (result.state === 'deferred') {
      return yield* McpOperationError.make({message: `Codex MCP setup deferred: ${result.reason}.`});
    }
    yield* Console.log(
      `${result.state === 'saved' ? 'Configured' : 'Already configured'}: Codex MCP ${name} in ${result.hostRoot}`,
    );
    yield* finishAgentIntegrationInstall(config, agent, {
      apply,
      hostRoot: result.hostRoot,
      legacyInferredClients,
      name,
      toolset: setupToolset,
    });
    return;
  }

  const agentExecutable = apply ? yield* requiredMcpAgentExecutable(agent) : agent;
  const command = yield* buildClaudeMcpInstallCommand(config, agentExecutable, name, {cwd, scope, toolset});
  const removeCommand = yield* buildMcpRemoveCommand(agent, agentExecutable, name, {cwd, scope});

  if (!apply) {
    yield* Console.log(
      options.dryRunApplyCommand
        ? `Dry run. Run \`${options.dryRunApplyCommand}\` without \`--dry-run\` to modify the selected agent config.`
        : 'Dry run. Re-run with --apply to modify the selected agent config.',
    );
    if (removeCommand.cwd || command.cwd) {
      yield* Console.log(`Command working directory: ${removeCommand.cwd ?? command.cwd}`);
    }
    yield* Console.log(formatShellCommand(removeCommand.executable, removeCommand.args));
    yield* Console.log(formatShellCommand(command.executable, command.args));
    yield* printClaudeMcpSnippet(config, name, {scope, toolset});
    yield* installAgentIntegration(config, agent, {
      cwd,
      dryRun: true,
      name,
      scope,
      toolset,
    });
    return;
  }

  if (
    yield* claudeCliMcpConfigurationMatches(config, agentExecutable, name, {
      cwd,
      scope,
      toolset,
    })
  ) {
    yield* Console.log(`Already configured: ${agent} MCP ${name}`);
  } else {
    yield* maybeRunEffect(false, removeCommand.executable, removeCommand.args, {
      allowFailure: true,
      cwd: removeCommand.cwd,
    });
    yield* maybeRunEffect(false, command.executable, command.args, {cwd: command.cwd});
  }
  yield* finishAgentIntegrationInstall(config, agent, {
    apply,
    cwd,
    legacyInferredClients,
    name,
    scope,
    toolset,
  });
});

const finishAgentIntegrationInstall = Effect.fn('mcp.finishAgentIntegrationInstall')(function* (
  config: RuntimeConfig,
  agent: AgentClient,
  options: {
    readonly apply: boolean;
    readonly cwd?: string;
    readonly hostRoot?: string;
    readonly legacyInferredClients?: readonly AgentClient[];
    readonly name: string;
    readonly scope?: ClaudeMcpScope;
    readonly toolset: McpToolset;
  },
) {
  const receipt: AgentIntegrationMcpReceipt = {
    ...(options.cwd === undefined ? {} : {cwd: options.cwd}),
    ...(options.hostRoot === undefined ? {} : {hostRoot: options.hostRoot}),
    name: options.name,
    repair: true,
    ...(options.scope === undefined ? {} : {scope: options.scope}),
    toolset: options.toolset,
  };
  if (!options.apply) {
    yield* installAgentIntegrationInTransaction(config, agent, receipt, true);
    return;
  }
  if (options.legacyInferredClients !== undefined) {
    yield* migrateLegacyAgentIntegrationsInTransaction(config, options.legacyInferredClients, false);
  }
  yield* installAgentIntegrationInTransaction(config, agent, receipt, false);
});

class McpOperationError extends Schema.TaggedError<McpOperationError, {readonly brand: unique symbol}>()(
  'McpOperationError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    message: Schema.String,
  },
) {}

function codexSetupInstruction(
  name: string,
  destination?: {readonly path: string; readonly kind: 'intended' | 'recorded'},
  options?: {readonly toolset?: string; readonly noDevSkills?: boolean},
) {
  const command = formatShellCommand('threadnote', codexApplyArguments(name, options));
  let home = 'the intended Codex home';
  if (destination?.path) {
    const formatted = formatShellCommand(destination.path, []);
    home = formatted === shellQuote(destination.path) ? formatted : `the ${destination.kind} Codex home`;
  }
  return `Set CODEX_HOME to ${home}, then run \`${command}\``;
}

const codexConfigurationCheck = Effect.fn('mcp.codexConfigurationCheck')(function* (
  config: RuntimeConfig,
  name: string,
  receipt: AgentIntegrationMcpReceipt | undefined,
) {
  return describeCodexMcpConfiguration(name, yield* inspectRegisteredCodexMcp(config, receipt));
});

export function describeCodexMcpConfiguration(
  name: string,
  inspection: Effect.Success<ReturnType<typeof inspectRegisteredCodexMcp>>,
): DoctorCheck {
  let detail: string;
  switch (inspection.state) {
    case 'current':
      detail = `${name} broker configuration is current for release ${inspection.release} in ${inspection.hostRoot}. Live refresh is unverified.`;
      break;
    case 'stale':
      detail = `${name} has a stale release marker in ${inspection.hostRoot}. Run threadnote repair --mcp codex.`;
      break;
    case 'legacy':
      detail = `${name} uses the owned legacy direct server command in ${inspection.hostRoot}. Run threadnote repair --mcp codex.`;
      break;
    case 'no-release':
      detail = `${name} is in ${inspection.hostRoot} and no validated active Threadnote release is available.`;
      break;
    case 'disabled':
      detail = `${name} is disabled in ${inspection.hostRoot}. Enable it in Codex before running repair.`;
      break;
    default: {
      const description = {
        unpinned: 'has no receipt for a physical Codex home',
        redirected: 'has a receipt for a Codex home that was redirected',
        missing: 'is missing from the recorded Codex home',
        ambiguous: 'could not be attributed to Threadnote or edited safely. Review the existing entry first',
        unreadable: 'could not be inspected',
      }[inspection.state];
      const destination =
        inspection.state === 'missing' || inspection.state === 'ambiguous'
          ? {path: inspection.hostRoot, kind: 'recorded' as const}
          : undefined;
      detail = `${name} ${description}. ${codexSetupInstruction(name, destination)}.`;
    }
  }
  return {detail, name: 'codex MCP', status: inspection.state === 'current' ? 'ok' : 'warn'} satisfies DoctorCheck;
}

export const mcpConfigurationChecks = Effect.fn('mcp.configurationChecks')(function* (
  config: RuntimeConfig,
  inferredClients?: readonly AgentClient[],
) {
  const checks: DoctorCheck[] = [];
  const registry = yield* readAgentIntegrationRegistry(config);
  const inferred = registry === undefined ? (inferredClients ?? (yield* inferConfiguredMcpClients(config))) : [];
  const clients = registry === undefined ? inferred : registeredAgentClients(registry);
  const personalHome = yield* isPersonalThreadnoteHomeEffect(config);
  for (const agent of clients) {
    const receipt = registry?.hosts[agent];
    const name = receipt?.mcp.name ?? THREADNOTE_MCP_NAME;
    const repair = receipt?.mcp.repair ?? true;
    if (receipt?.mcp.transport === 'cli') {
      checks.push({
        detail: 'Codex Cloud uses scoped CLI commands and managed skills',
        name: `${agent} CLI integration`,
        status: 'ok',
      });
      continue;
    }
    if (receipt?.mcp.external === true) {
      checks.push({
        detail: `${name} is registered in the Cursor Cloud Dashboard; verify its status from an active Cloud Agent`,
        name: `${agent} MCP`,
        status: 'warn',
      });
      continue;
    }
    if (agent === 'codex') {
      checks.push(yield* codexConfigurationCheck(config, name, receipt?.mcp));
      continue;
    }
    if (!personalHome && (agent === 'cursor' || agent === 'copilot' || agent === 'omp')) {
      const project = Effect2.pipe(receipt?.mcp.cwd, effectOptionalString =>
        effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
      );
      if (!project) continue;
      if (agent === 'omp') {
        checks.push(
          yield* jsonMcpConfigurationCheck(
            'omp MCP',
            yield* ompMcpConfigPath(project, receipt?.mcp.hostRoot),
            'mcpServers',
            name,
            repair,
            true,
          ),
        );
        continue;
      }
      const containerKey = agent === 'cursor' ? 'mcpServers' : 'servers';
      const configPath =
        agent === 'cursor' ? yield* cursorMcpConfigPath(project) : yield* copilotMcpConfigPath(project);
      checks.push(yield* orgComposerConfigurationCheck(`${agent} org composer`, configPath, containerKey));
      continue;
    }
    if (agent === 'cursor') {
      checks.push(
        yield* jsonMcpConfigurationCheck(
          'cursor MCP',
          yield* cursorMcpConfigPath(receipt?.mcp.cwd),
          'mcpServers',
          name,
          repair,
        ),
      );
      continue;
    }
    if (agent === 'copilot') {
      checks.push(
        yield* jsonMcpConfigurationCheck(
          'copilot MCP',
          yield* copilotMcpConfigPath(receipt?.mcp.cwd),
          'servers',
          name,
          repair,
        ),
      );
      continue;
    }
    if (agent === 'omp') {
      checks.push(
        yield* jsonMcpConfigurationCheck(
          'omp MCP',
          yield* ompMcpConfigPath(receipt?.mcp.cwd, receipt?.mcp.hostRoot),
          'mcpServers',
          name,
          repair,
          true,
        ),
      );
      continue;
    }
    const executable = yield* findMcpAgentExecutable(agent);
    if (!executable) {
      checks.push({
        detail: `${agent} command unavailable; cannot inspect registered MCP ${name}`,
        name: `${agent} MCP`,
        status: 'warn',
      });
      continue;
    }
    const result = yield* runCommandEffect(executable, ['mcp', 'get', name], {
      allowFailure: true,
      maxOutputBytes: 64 * 1024,
      timeoutMs: 5_000,
    }).pipe(Effect.option);
    const configured = result._tag === 'Some' && result.value.exitCode === 0;
    const current = configured && isBrokerMcpCommandOutput(result.value.stdout);
    checks.push({
      detail: current
        ? `${name} broker configured`
        : configured
          ? repair
            ? `${name} uses the legacy direct server command; repair will migrate it to the session broker`
            : `${name} configuration predates receipts; run threadnote mcp-install ${agent} --apply to manage it`
          : repair
            ? `missing or unreadable; repair will configure ${name}`
            : `missing or unreadable; run threadnote mcp-install ${agent} --apply to manage it`,
      name: `${agent} MCP`,
      status: current ? 'ok' : 'warn',
    });
  }
  return checks;
});

function orgComposerConfigurationCheck(checkName: string, configPath: string, containerKey: 'mcpServers' | 'servers') {
  return Effect.gen(function* () {
    const raw = yield* readFileIfExists(configPath);
    const parsed = raw ? parseJsonConfigObject(raw) : undefined;
    const container = parsed?.[containerKey];
    const entry = isJsonObject(container) ? container[THREADNOTE_ORG_MCP_NAME] : undefined;
    const configured = isComposerHttpEntry(entry);
    return {
      detail: configured
        ? `${THREADNOTE_ORG_MCP_NAME} attached in ${configPath}`
        : `${configPath} missing ${THREADNOTE_ORG_MCP_NAME} composer entry`,
      name: checkName,
      status: configured ? ('ok' as const) : ('warn' as const),
    };
  });
}

function jsonMcpConfigurationCheck(
  checkName: string,
  configPath: string,
  containerKey: 'mcpServers' | 'servers',
  serverName: string,
  repair: boolean,
  checkDisabled = false,
) {
  return Effect.gen(function* () {
    const raw = yield* readFileIfExists(configPath);
    const parsed = raw ? parseJsonConfigObject(raw) : undefined;
    const container = parsed?.[containerKey];
    const server = isJsonObject(container) && isJsonObject(container[serverName]) ? container[serverName] : undefined;
    const configured = server !== undefined;
    const disabled = checkDisabled && server !== undefined && ompMcpServerIsDisabled(parsed, serverName, server);
    const current = configured && !disabled && isBrokerMcpServerConfig(server);
    return {
      detail: current
        ? `${serverName} broker configured in ${configPath}`
        : disabled
          ? repair
            ? `${configPath} has ${serverName} disabled; repair will re-enable it`
            : `${configPath} has ${serverName} disabled; run threadnote mcp-install ${Effect2.pipe(checkName, EffectString.split(' '))[0]} --apply to manage it`
          : configured
            ? repair
              ? `${configPath} uses the legacy direct server command; repair will migrate it to the session broker`
              : `${configPath} predates receipts; run threadnote mcp-install ${Effect2.pipe(checkName, EffectString.split(' '))[0]} --apply to manage it`
            : repair
              ? `${configPath} missing entry`
              : `${configPath} missing entry; run threadnote mcp-install ${Effect2.pipe(checkName, EffectString.split(' '))[0]} --apply to manage it`,
      name: checkName,
      status: current ? ('ok' as const) : ('warn' as const),
    };
  });
}

export const inferConfiguredMcpClients = Effect.fn('mcp.inferConfiguredClients')(function* (config: RuntimeConfig) {
  const clients: AgentClient[] = [];
  for (const agent of ['codex', 'claude'] as const) {
    const executable = yield* findMcpAgentExecutable(agent);
    if (!executable) continue;
    const result = yield* runCommandEffect(executable, ['mcp', 'get', THREADNOTE_MCP_NAME], {
      allowFailure: true,
      maxOutputBytes: 64 * 1024,
      timeoutMs: 5_000,
    }).pipe(Effect.option);
    if (result._tag === 'Some' && result.value.exitCode === 0) clients.push(agent);
  }
  if (yield* isPersonalThreadnoteHomeEffect(config)) {
    const cursor = yield* readJsonMcpServer(yield* cursorMcpConfigPath(), 'mcpServers', THREADNOTE_MCP_NAME);
    if (cursor !== undefined) clients.push('cursor');
    const copilot = yield* readJsonMcpServer(yield* copilotMcpConfigPath(), 'servers', THREADNOTE_MCP_NAME);
    if (copilot !== undefined) clients.push('copilot');
    const omp = yield* readJsonMcpServer(yield* ompMcpConfigPath(), 'mcpServers', THREADNOTE_MCP_NAME);
    if (omp !== undefined) clients.push('omp');
  }
  return clients;
});

function readJsonMcpServer(configPath: string, containerKey: 'mcpServers' | 'servers', serverName: string) {
  return Effect.gen(function* () {
    const raw = yield* readFileIfExists(configPath);
    const parsed = raw ? parseJsonConfigObject(raw) : undefined;
    const container = parsed?.[containerKey];
    return isJsonObject(container) && isJsonObject(container[serverName]) ? container[serverName] : undefined;
  });
}

function isBrokerMcpCommandOutput(output: string): boolean {
  return /(?:^|[\\/])threadnote-mcp-server(?:\.cmd)?(?:\s|$)/im.test(output);
}

function isBrokerMcpServerConfig(server: JsonObject): boolean {
  const command = server.command;
  const arguments_ = server.args;
  const values = [command, ...(EffectArray.isArray(arguments_) ? arguments_ : [])];
  return EffectArray.some(
    values,
    value =>
      typeof value === 'string' &&
      /(?:^|[\\/])threadnote-mcp-server(?:\.cmd)?$/i.test(Effect2.pipe(value, EffectString.trim)),
  );
}

const claudeCliMcpConfigurationMatches = Effect.fn('mcp.claudeCliConfigurationMatches')(function* (
  config: RuntimeConfig,
  agentExecutable: string,
  name: string,
  options: {
    readonly cwd?: string;
    readonly scope?: ClaudeMcpScope;
    readonly toolset: McpToolset;
  },
) {
  const result = yield* runCommandEffect(agentExecutable, ['mcp', 'get', name], {
    allowFailure: true,
    maxOutputBytes: 64 * 1024,
    timeoutMs: 5_000,
    cwd: options.cwd,
  }).pipe(Effect.option);
  if (result._tag === 'None' || result.value.exitCode !== 0) return false;

  const command = yield* mcpAdapterCommand();
  const environment = mcpEnvironmentObject(config, options.toolset, 'claude');
  return claudeMcpConfigurationMatches(result.value.stdout, command, environment, options.scope ?? 'user');
});

function claudeMcpConfigurationMatches(
  output: string,
  command: readonly string[],
  environment: JsonObject,
  scope: ClaudeMcpScope,
): boolean {
  const lines = Effect2.pipe(output, EffectString.split(/\r?\n/));
  const field = (name: string) =>
    Effect2.pipe(
      EffectOption.getOrUndefined(
        EffectArray.findFirst(
          lines,
          __effectArrayValue =>
            !!(line => Effect2.pipe(line, EffectString.startsWith(`  ${name}:`)))(__effectArrayValue),
        ),
      ),
      effectOptionalString =>
        effectOptionalString == null
          ? undefined
          : Effect2.pipe(effectOptionalString, EffectString.slice(name.length + 3)),
      effectOptionalString =>
        effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    );
  const environmentStart = EffectOption.getOrElse(
    EffectArray.findFirstIndex(lines, line => Effect2.pipe(line, EffectString.trim) === 'Environment:'),
    () => -1,
  );
  if (environmentStart < 0) return false;
  const actualEnvironment: Record<string, string> = {};
  for (const line of lines.slice(environmentStart + 1)) {
    if (!Effect2.pipe(line, EffectString.startsWith('    '))) break;
    const entry = Effect2.pipe(line, EffectString.trim);
    const equalsAt = Effect2.pipe(
      entry,
      EffectString.indexOf('='),
      Effect2.Option.getOrElse(() => -1),
    );
    if (equalsAt <= 0) return false;
    actualEnvironment[Effect2.pipe(entry, EffectString.slice(0, equalsAt))] = Effect2.pipe(
      entry,
      EffectString.slice(equalsAt + 1),
    );
  }
  const expectedScope = scope === 'user' ? 'User config' : scope === 'local' ? 'Local config' : 'Project config';
  return (
    field('Type') === 'stdio' &&
    field('Command') === command[0] &&
    field('Args') === EffectArray.join(command.slice(1), ' ') &&
    Effect2.pipe(field('Scope'), effectOptionalString =>
      effectOptionalString == null
        ? undefined
        : Effect2.pipe(effectOptionalString, EffectString.startsWith(expectedScope)),
    ) === true &&
    managedMcpEnvironmentMatches(actualEnvironment, environment)
  );
}

function stringArrayEquals(value: unknown, expected: readonly string[]): boolean {
  return (
    EffectArray.isArray(value) &&
    value.length === expected.length &&
    EffectArray.every(value, (entry, index) => entry === expected[index])
  );
}

function managedMcpEnvironmentMatches(value: unknown, expected: JsonObject): boolean {
  return (
    isJsonObject(value) &&
    EffectArray.every(EffectRecord.toEntries(expected), ([key, expectedValue]) => value[key] === expectedValue)
  );
}

function jsonMcpConfigurationMatches(
  currentContent: string | undefined,
  containerKey: 'mcpServers' | 'servers',
  name: string,
  expected: JsonObject,
  checkDisabled = false,
): boolean {
  if (currentContent === undefined) return false;
  const parsed = parseJsonConfigObject(currentContent);
  const container = parsed?.[containerKey];
  const actual = isJsonObject(container) && isJsonObject(container[name]) ? container[name] : undefined;
  const expectedArgs = expected.args;
  if (
    actual === undefined ||
    (checkDisabled && ompMcpServerIsDisabled(parsed, name, actual)) ||
    typeof expected.command !== 'string' ||
    !EffectArray.isArray(expectedArgs) ||
    !EffectArray.every(expectedArgs, argument => typeof argument === 'string') ||
    !isJsonObject(expected.env)
  ) {
    return false;
  }
  return (
    actual.command === expected.command &&
    stringArrayEquals(actual.args, expectedArgs) &&
    (expected.type === undefined || actual.type === expected.type) &&
    managedMcpEnvironmentMatches(actual.env, expected.env)
  );
}

function ompMcpServerIsDisabled(config: JsonObject | undefined, name: string, server: JsonObject): boolean {
  if (EffectArray.isArray(config?.disabledServers) && config.disabledServers.includes(name)) return true;
  if (EffectArray.isArray(config?.enabledServers) && config.enabledServers.includes(name)) return false;
  return server.enabled === false;
}

function jsonComposerConfigurationMatches(
  currentContent: string | undefined,
  containerKey: 'mcpServers' | 'servers',
  expected: ComposerClientHttpMcpEntry,
): boolean {
  if (currentContent === undefined) return false;
  const parsed = parseJsonConfigObject(currentContent);
  const container = parsed?.[containerKey];
  const actual = isJsonObject(container) ? container[THREADNOTE_ORG_MCP_NAME] : undefined;
  return composerHttpEntryMatches(actual, expected);
}

const runCursorMcpInstall = Effect.fn('mcp.runCursorInstall')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly apply: boolean;
    readonly attach?: ComposerShareBinding;
    readonly dryRunApplyCommand?: string;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const path = yield* cursorMcpConfigPath(options.project);
  const serverConfig = yield* buildCursorMcpServerConfig(config, {
    toolset: options.toolset,
  });
  const composerEntry = options.attach
    ? buildComposerHttpMcpEntry(
        options.attach.url,
        options.attach.shareId,
        options.attach.clientId,
        options.attach.additionalScopes,
      )
    : undefined;
  const currentContent = yield* readFileIfExists(path);
  const current =
    jsonMcpConfigurationMatches(currentContent, 'mcpServers', name, serverConfig) &&
    (composerEntry === undefined || jsonComposerConfigurationMatches(currentContent, 'mcpServers', composerEntry));
  const nextContent = renderCursorMcpConfig(path, currentContent, name, serverConfig, composerEntry);

  if (!options.apply) {
    yield* Console.log(
      options.dryRunApplyCommand
        ? `Dry run. Run \`${options.dryRunApplyCommand}\` without \`--dry-run\` to modify Cursor MCP config.`
        : 'Dry run. Re-run with --apply to modify Cursor MCP config.',
    );
    yield* printCursorMcpSnippet(config, name, {
      attach: options.attach,
      project: options.project,
      toolset: options.toolset,
    });
    return;
  }

  if (current || currentContent === nextContent) {
    yield* Console.log(`Already configured: ${path}`);
    return;
  }
  yield* ensureDirectory(pathService.dirname(path), false);
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(
    currentContent === undefined ? `Wrote Cursor MCP config: ${path}` : `Updated Cursor MCP config: ${path}`,
  );
});

const runCopilotMcpInstall = Effect.fn('mcp.runCopilotInstall')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly apply: boolean;
    readonly attach?: ComposerShareBinding;
    readonly dryRunApplyCommand?: string;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  if (options.attach && !options.project) {
    return yield* McpOperationError.make({
      message:
        'Organization composer attach must write a project MCP config; pass --project so the user Copilot mcp.json is not rewritten.',
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const path = options.project
    ? pathService.join(pathService.resolve(options.project), '.vscode', 'mcp.json')
    : yield* copilotMcpConfigPath();
  const serverConfig = yield* buildCopilotMcpServerConfig(config, {
    toolset: options.toolset,
  });
  const composerEntry = options.attach
    ? buildCopilotComposerHttpMcpEntry(options.attach.url, options.attach.shareId, options.attach.clientId)
    : undefined;
  const currentContent = yield* readFileIfExists(path);
  const current =
    jsonMcpConfigurationMatches(currentContent, 'servers', name, serverConfig) &&
    (composerEntry === undefined || jsonComposerConfigurationMatches(currentContent, 'servers', composerEntry));
  const nextContent = renderCopilotMcpConfig(path, currentContent, name, serverConfig, composerEntry);

  if (!options.apply) {
    yield* Console.log(
      options.dryRunApplyCommand
        ? `Dry run. Run \`${options.dryRunApplyCommand}\` without \`--dry-run\` to modify GitHub Copilot MCP config.`
        : 'Dry run. Re-run with --apply to modify GitHub Copilot MCP config.',
    );
    yield* printCopilotMcpSnippet(config, name, {
      attach: options.attach,
      project: options.project,
      toolset: options.toolset,
    });
    return;
  }

  if (current || currentContent === nextContent) {
    yield* Console.log(`Already configured: ${path}`);
    return;
  }
  yield* ensureDirectory(pathService.dirname(path), false);
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(
    currentContent === undefined
      ? `Wrote GitHub Copilot MCP config: ${path}`
      : `Updated GitHub Copilot MCP config: ${path}`,
  );
});

const runOmpMcpInstall = Effect.fn('mcp.runOmpInstall')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly apply: boolean;
    readonly dryRunApplyCommand?: string;
    readonly hostRoot: string;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const path = yield* ompMcpConfigPath(options.project, options.hostRoot);
  const previous = (yield* readAgentIntegrationRegistry(config))?.hosts.omp?.mcp;
  const previousHostRoot = previous?.hostRoot;
  const sameScope = (options.project === undefined) === (previous?.cwd === undefined);
  if (sameScope && previous?.cwd !== undefined && !pathService.isAbsolute(previous.cwd)) {
    return yield* McpOperationError.make({
      message: 'The previous OMP project receipt has no absolute target; cannot safely relocate it.',
    });
  }
  const relocatingPersonalHost =
    sameScope &&
    options.project === undefined &&
    previousHostRoot !== undefined &&
    previousHostRoot !== options.hostRoot;
  const relocatingMcp =
    sameScope && previous !== undefined && (yield* ompMcpConfigPath(previous.cwd, previousHostRoot)) !== path;
  const serverConfig = yield* buildOmpMcpServerConfig(config, {
    toolset: options.toolset,
  });
  const currentContent = yield* readFileIfExists(path);
  const current = jsonMcpConfigurationMatches(currentContent, 'mcpServers', name, serverConfig, true);
  const nextContent = renderOmpMcpConfig(path, currentContent, name, serverConfig);

  if (relocatingMcp && previous !== undefined) {
    const removed = yield* removeOmpMcpConfig(previous.name, !options.apply, previous.cwd, previousHostRoot);
    if (!removed) {
      return yield* McpOperationError.make({
        message: 'Cannot safely remove the previous OMP MCP configuration; its receipt and artifacts were retained.',
      });
    }
  }

  if (!options.apply) {
    yield* Console.log(
      options.dryRunApplyCommand
        ? `Dry run. Run \`${options.dryRunApplyCommand}\` without \`--dry-run\` to modify the omp MCP config.`
        : 'Dry run. Re-run with --apply to modify the omp MCP config.',
    );
    yield* printOmpMcpSnippet(config, name, {
      hostRoot: options.hostRoot,
      project: options.project,
      toolset: options.toolset,
    });
    if (relocatingPersonalHost) {
      yield* relocateManagedOmpHook(previousHostRoot, options.hostRoot, true);
    }
    return;
  }

  if (current || currentContent === nextContent) {
    yield* Console.log(`Already configured: ${path}`);
  } else {
    yield* ensureDirectory(pathService.dirname(path), false);
    yield* fs.writeFileString(path, nextContent, {mode: 0o644});
    yield* Console.log(
      currentContent === undefined ? `Wrote omp MCP config: ${path}` : `Updated omp MCP config: ${path}`,
    );
  }
  if (relocatingPersonalHost) {
    yield* relocateManagedOmpHook(previousHostRoot, options.hostRoot, false);
  }
});

export const removeMcpConfigs = Effect.fn('mcp.removeConfigs')(function* (
  value: string,
  dryRun: boolean,
  receipts: Readonly<Partial<Record<AgentClient, AgentIntegrationMcpReceipt>>> = {},
) {
  const clients = yield* resolveMcpClients(value, 'remove', receipts);
  if (clients.length === 0) {
    yield* Console.log('Skipping MCP config removal.');
    return [];
  }
  const removed: AgentClient[] = [];
  for (const client of clients) {
    const receipt = receipts[client];
    if (receipt?.transport === 'cli') {
      yield* Console.log(`Released ${client} CLI integration.`);
      removed.push(client);
      continue;
    }
    if (receipt?.external === true) {
      yield* Console.log(`Released external ${client} MCP registration without modifying local host configuration.`);
      removed.push(client);
      continue;
    }
    const name = receipt?.name ?? THREADNOTE_MCP_NAME;
    if (client === 'cursor') {
      if (yield* removeCursorMcpConfig(name, dryRun)) removed.push(client);
      continue;
    }
    if (client === 'copilot') {
      if (yield* removeCopilotMcpConfig(name, dryRun)) removed.push(client);
      continue;
    }
    if (client === 'omp') {
      if (yield* removeOmpMcpConfig(name, dryRun, receipt?.cwd, receipt?.hostRoot)) removed.push(client);
      continue;
    }
    const executable = yield* requiredMcpAgentExecutable(client);
    const command = yield* buildMcpRemoveCommand(client, executable, name, {
      cwd: receipt?.cwd,
      scope: receipt?.scope,
    });
    const codexHome = client === 'codex' ? receipt?.hostRoot : undefined;
    if (codexHome) {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const observedHome = yield* fs.realPath(codexHome).pipe(Effect.orElseSucceed(() => undefined));
      if (!path.isAbsolute(codexHome) || observedHome !== codexHome) {
        yield* Console.warn(
          'Codex MCP removal deferred because the registered Codex home is unavailable or was redirected.',
        );
        continue;
      }
    }
    const result = yield* maybeRunEffect(dryRun, command.executable, command.args, {
      allowFailure: true,
      cwd: command.cwd,
      env: codexHome ? {...(yield* SystemInfo).environment(), CODEX_HOME: codexHome} : undefined,
    });
    if (dryRun || result?.exitCode === 0) removed.push(client);
  }
  return removed;
});

export const removeMcpSnippets = Effect.fn('mcp.removeSnippets')(function* (config: RuntimeConfig, dryRun: boolean) {
  const path = yield* Path.Path;
  yield* removePathIfExists(
    path.join(config.agentContextHome, 'mcp', `${THREADNOTE_MCP_NAME}.codex.toml`),
    'MCP snippet',
    dryRun,
  );
  yield* removePathIfExists(
    path.join(config.agentContextHome, 'mcp', `${THREADNOTE_MCP_NAME}.claude.txt`),
    'MCP snippet',
    dryRun,
  );
  yield* removePathIfExists(
    path.join(config.agentContextHome, 'mcp', `${THREADNOTE_MCP_NAME}.cursor.json`),
    'MCP snippet',
    dryRun,
  );
  yield* removePathIfExists(
    path.join(config.agentContextHome, 'mcp', `${THREADNOTE_MCP_NAME}.copilot.json`),
    'MCP snippet',
    dryRun,
  );
});

const buildClaudeMcpInstallCommand = Effect.fn('mcp.buildClaudeInstallCommand')(function* (
  config: RuntimeConfig,
  agentExecutable: string,
  name: string,
  options: {
    readonly cwd?: string;
    readonly scope?: ClaudeMcpScope;
    readonly toolset: McpToolset;
  },
) {
  const claudeCwd = options.cwd ?? (yield* getInvocationCwd());
  const claudeScope = options.scope ?? 'user';
  const command = yield* mcpAdapterCommand();
  const env = mcpEnvironment(config, options.toolset, 'claude');
  return {
    executable: agentExecutable,
    args: [
      'mcp',
      'add',
      '--scope',
      claudeScope,
      name,
      ...EffectArray.flatMap(env, value => ['--env', value]),
      '--',
      ...command,
    ],
    cwd: claudeCwd,
  };
});

const buildMcpRemoveCommand = Effect.fn('mcp.buildRemoveCommand')(function* (
  agent: AgentClient,
  agentExecutable: string,
  name: string,
  options: {readonly cwd?: string; readonly scope?: ClaudeMcpScope} = {},
) {
  if (agent === 'cursor') {
    return yield* McpOperationError.make({message: 'Cursor MCP config is removed directly from ~/.cursor/mcp.json.'});
  }
  if (agent === 'copilot') {
    return yield* McpOperationError.make({
      message: 'GitHub Copilot MCP config is removed directly from the VS Code user mcp.json file.',
    });
  }
  if (agent === 'omp') {
    return yield* McpOperationError.make({
      message: 'omp MCP config is removed directly from ~/.omp/agent/mcp.json.',
    });
  }
  return agent === 'codex'
    ? {executable: agentExecutable, args: ['mcp', 'remove', name]}
    : {
        executable: agentExecutable,
        args: ['mcp', 'remove', '--scope', options.scope ?? 'user', name],
        cwd: options.cwd ?? (yield* getInvocationCwd()),
      };
});

const findMcpAgentExecutable = Effect.fn('mcp.findAgentExecutable')((agent: 'claude' | 'codex') =>
  findWorkingExecutable([agent]),
);

const requiredMcpAgentExecutable = Effect.fn('mcp.requiredAgentExecutable')(function* (agent: 'claude' | 'codex') {
  const executable = yield* findMcpAgentExecutable(agent);
  if (executable) {
    return executable;
  }
  const discovered = yield* findExecutable([agent]);
  if (discovered) {
    return yield* McpOperationError.make({
      message:
        `${agent} command was found at ${discovered} but is not working. ` +
        `Repair or reinstall ${agent}, then run threadnote mcp-install ${agent} --apply.`,
    });
  }
  return yield* McpOperationError.make({
    message: `${agent} command was not found in PATH. Install ${agent}, then run threadnote mcp-install ${agent} --apply.`,
  });
});

function mcpEnvironment(config: RuntimeConfig, toolset: McpToolset, client: AgentClient): readonly string[] {
  return [
    `THREADNOTE_HOME=${config.agentContextHome}`,
    `THREADNOTE_ACCOUNT=${config.account}`,
    `THREADNOTE_USER=${config.user}`,
    `THREADNOTE_AGENT_ID=${config.agentId}`,
    `${MCP_TOOLSET_ENV}=${toolset}`,
    `${THREADNOTE_MCP_CLIENT_ENV}=${client}`,
    `${THREADNOTE_MCP_SURFACE_ENV}=${legacyMcpSurfaceId(client)}`,
  ];
}

function mcpEnvironmentObject(config: RuntimeConfig, toolset: McpToolset, client: AgentClient): JsonObject {
  return {
    THREADNOTE_ACCOUNT: config.account,
    THREADNOTE_AGENT_ID: config.agentId,
    THREADNOTE_HOME: config.agentContextHome,
    [THREADNOTE_MCP_CLIENT_ENV]: client,
    [THREADNOTE_MCP_SURFACE_ENV]: legacyMcpSurfaceId(client),
    [MCP_TOOLSET_ENV]: toolset,
    THREADNOTE_USER: config.user,
  };
}

function legacyMcpSurfaceId(client: AgentClient): string {
  return {
    claude: 'claude-code',
    codex: 'codex-cli',
    copilot: 'copilot-vscode',
    cursor: 'cursor-desktop',
    omp: 'omp-agent',
  }[client];
}

const buildCursorMcpServerConfig = Effect.fn('mcp.buildCursorServerConfig')(function* (
  config: RuntimeConfig,
  options: {
    readonly toolset: McpToolset;
  },
) {
  const command = yield* mcpAdapterCommand();
  return {
    args: command.slice(1),
    command: command[0],
    env: mcpEnvironmentObject(config, options.toolset, 'cursor'),
  };
});

const buildCopilotMcpServerConfig = Effect.fn('mcp.buildCopilotServerConfig')(function* (
  config: RuntimeConfig,
  options: {
    readonly toolset: McpToolset;
  },
) {
  const command = yield* mcpAdapterCommand();
  return {
    args: command.slice(1),
    command: command[0],
    env: mcpEnvironmentObject(config, options.toolset, 'copilot'),
    type: 'stdio',
  };
});

const buildOmpMcpServerConfig = Effect.fn('mcp.buildOmpServerConfig')(function* (
  config: RuntimeConfig,
  options: {
    readonly toolset: McpToolset;
  },
) {
  const command = yield* mcpAdapterCommand();
  return {
    args: command.slice(1),
    command: command[0],
    env: mcpEnvironmentObject(config, options.toolset, 'omp'),
    instructions: false,
    type: 'stdio',
  };
});

function isEmptyConfigContent(content: string | undefined): boolean {
  return content === undefined || Effect2.pipe(content, EffectString.trim).length === 0;
}

function withoutManagedComposerEntry(servers: Record<string, unknown>, name: string): Record<string, unknown> {
  const next = {...servers};
  delete next[name];
  if (isManagedComposerHttpEntry(next[THREADNOTE_ORG_MCP_NAME])) {
    delete next[THREADNOTE_ORG_MCP_NAME];
  }
  return next;
}

function renderCursorMcpConfig(
  configPath: string,
  currentContent: string | undefined,
  name: string,
  serverConfig: JsonObject,
  composerEntry?: ComposerHttpMcpEntry,
): string {
  const parsed = isEmptyConfigContent(currentContent) ? {} : parseJsonConfigObject(currentContent ?? '');
  if (parsed === undefined) {
    throw McpOperationError.make({message: `${configPath} exists but is not a JSON object; not modifying it.`});
  }
  if (parsed.mcpServers !== undefined && !isJsonObject(parsed.mcpServers)) {
    throw McpOperationError.make({message: `${configPath} has a non-object mcpServers field; not modifying it.`});
  }
  const nextConfig: Record<string, unknown> = {...parsed};
  const mcpServers = isJsonObject(parsed.mcpServers) ? {...parsed.mcpServers} : {};
  mcpServers[name] = serverConfig;
  if (composerEntry) mcpServers[THREADNOTE_ORG_MCP_NAME] = composerEntry;
  nextConfig.mcpServers = mcpServers;
  return `${JSON.stringify(nextConfig, null, 2)}\n`;
}

function renderCopilotMcpConfig(
  configPath: string,
  currentContent: string | undefined,
  name: string,
  serverConfig: JsonObject,
  composerEntry?: CopilotComposerHttpMcpEntry,
): string {
  const parsed = isEmptyConfigContent(currentContent) ? {} : parseJsonConfigObject(currentContent ?? '');
  if (parsed === undefined) {
    throw McpOperationError.make({message: `${configPath} exists but is not a JSON object; not modifying it.`});
  }
  if (parsed.servers !== undefined && !isJsonObject(parsed.servers)) {
    throw McpOperationError.make({message: `${configPath} has a non-object servers field; not modifying it.`});
  }
  const nextConfig: Record<string, unknown> = {...parsed};
  const servers = isJsonObject(parsed.servers) ? {...parsed.servers} : {};
  servers[name] = serverConfig;
  if (composerEntry) servers[THREADNOTE_ORG_MCP_NAME] = composerEntry;
  nextConfig.servers = servers;
  return `${JSON.stringify(nextConfig, null, 2)}\n`;
}

function renderOmpMcpConfig(
  configPath: string,
  currentContent: string | undefined,
  name: string,
  serverConfig: JsonObject,
): string {
  const parsed = isEmptyConfigContent(currentContent) ? {} : parseJsonConfigObject(currentContent ?? '');
  if (parsed === undefined) {
    throw McpOperationError.make({message: `${configPath} exists but is not a JSON object; not modifying it.`});
  }
  if (parsed.mcpServers !== undefined && !isJsonObject(parsed.mcpServers)) {
    throw McpOperationError.make({message: `${configPath} has a non-object mcpServers field; not modifying it.`});
  }
  const nextConfig: Record<string, unknown> = {...parsed};
  const mcpServers = isJsonObject(parsed.mcpServers) ? {...parsed.mcpServers} : {};
  mcpServers[name] = serverConfig;
  nextConfig.mcpServers = mcpServers;
  if (EffectArray.isArray(parsed.disabledServers)) {
    nextConfig.disabledServers = EffectArray.filter(parsed.disabledServers, server => server !== name);
  }
  return `${JSON.stringify(nextConfig, null, 2)}\n`;
}

const removeCursorMcpConfig = Effect.fn('mcp.removeCursorConfig')(function* (name: string, dryRun: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* cursorMcpConfigPath();
  const currentContent = yield* readFileIfExists(path);
  if (isEmptyConfigContent(currentContent)) {
    yield* Console.log(`Already absent: ${path}`);
    return true;
  }
  const parsed = parseJsonConfigObject(currentContent ?? '');
  if (parsed === undefined) {
    yield* Console.log(`WARN ${path} exists but is not a JSON object; not modifying it.`);
    return false;
  }
  if (!isJsonObject(parsed.mcpServers) || parsed.mcpServers[name] === undefined) {
    yield* Console.log(`No Cursor MCP config found: ${path}`);
    return true;
  }
  const nextConfig: Record<string, unknown> = {...parsed};
  nextConfig.mcpServers = withoutManagedComposerEntry({...parsed.mcpServers}, name);
  const nextContent = `${JSON.stringify(nextConfig, null, 2)}\n`;
  if (dryRun) {
    yield* Console.log(`Would update Cursor MCP config: ${path}`);
    return true;
  }
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(`Updated Cursor MCP config: ${path}`);
  return true;
});

const removeCopilotMcpConfig = Effect.fn('mcp.removeCopilotConfig')(function* (name: string, dryRun: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* copilotMcpConfigPath();
  const currentContent = yield* readFileIfExists(path);
  if (isEmptyConfigContent(currentContent)) {
    yield* Console.log(`Already absent: ${path}`);
    return true;
  }
  const parsed = parseJsonConfigObject(currentContent ?? '');
  if (parsed === undefined) {
    yield* Console.log(`WARN ${path} exists but is not a JSON object; not modifying it.`);
    return false;
  }
  if (!isJsonObject(parsed.servers) || parsed.servers[name] === undefined) {
    yield* Console.log(`No GitHub Copilot MCP config found: ${path}`);
    return true;
  }
  const nextConfig: Record<string, unknown> = {...parsed};
  nextConfig.servers = withoutManagedComposerEntry({...parsed.servers}, name);
  const nextContent = `${JSON.stringify(nextConfig, null, 2)}\n`;
  if (dryRun) {
    yield* Console.log(`Would update GitHub Copilot MCP config: ${path}`);
    return true;
  }
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(`Updated GitHub Copilot MCP config: ${path}`);
  return true;
});

const removeOmpMcpConfig = Effect.fn('mcp.removeOmpConfig')(function* (
  name: string,
  dryRun: boolean,
  project?: string,
  hostRoot?: string,
) {
  return yield* removeOmpMcpConfigAtPath(name, dryRun, yield* ompMcpConfigPath(project, hostRoot));
});

const removeOmpMcpConfigAtPath = Effect.fn('mcp.removeOmpConfigAtPath')(function* (
  name: string,
  dryRun: boolean,
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const currentContent = yield* readFileIfExists(path);
  if (isEmptyConfigContent(currentContent)) {
    yield* Console.log(`Already absent: ${path}`);
    return true;
  }
  const parsed = parseJsonConfigObject(currentContent ?? '');
  if (parsed === undefined) {
    yield* Console.log(`WARN ${path} exists but is not a JSON object; not modifying it.`);
    return false;
  }
  if (!isJsonObject(parsed.mcpServers) || parsed.mcpServers[name] === undefined) {
    yield* Console.log(`No omp MCP config found: ${path}`);
    return true;
  }
  const nextConfig: Record<string, unknown> = {...parsed};
  const mcpServers = {...parsed.mcpServers};
  delete mcpServers[name];
  nextConfig.mcpServers = mcpServers;
  const nextContent = `${JSON.stringify(nextConfig, null, 2)}\n`;
  if (dryRun) {
    yield* Console.log(`Would update omp MCP config: ${path}`);
    return true;
  }
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(`Updated omp MCP config: ${path}`);
  return true;
});

const printClaudeMcpSnippet = Effect.fn('mcp.printClaudeSnippet')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly scope?: ClaudeMcpScope;
    readonly toolset: McpToolset;
  },
) {
  const path = yield* Path.Path;
  const snippetPath = path.join(config.agentContextHome, 'mcp', `${name}.claude.txt`);
  const command = yield* buildClaudeMcpInstallCommand(config, 'claude', name, options);
  const snippet = `${formatShellCommand(command.executable, command.args)}\n`;
  yield* Console.log(`\nSnippet (${snippetPath}):\n${snippet}`);
});

const printCursorMcpSnippet = Effect.fn('mcp.printCursorSnippet')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly attach?: ComposerShareBinding;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const path = yield* Path.Path;
  const snippetPath = path.join(config.agentContextHome, 'mcp', `${name}.cursor.json`);
  const stdio = yield* buildCursorMcpServerConfig(config, options);
  const mcpServers = withComposerHttpMcpEntry({}, name, stdio, options.attach);
  const snippet = JSON.stringify({mcpServers}, null, 2);
  const target = yield* cursorMcpConfigPath(options.project);
  yield* Console.log(`\nSnippet (${snippetPath}; merge into ${target}):\n${snippet}`);
});

const printCopilotMcpSnippet = Effect.fn('mcp.printCopilotSnippet')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly attach?: ComposerShareBinding;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const path = yield* Path.Path;
  const snippetPath = path.join(config.agentContextHome, 'mcp', `${name}.copilot.json`);
  const stdio = yield* buildCopilotMcpServerConfig(config, options);
  const servers = withComposerHttpMcpEntry({}, name, stdio, options.attach, 'copilot');
  const snippet = JSON.stringify({servers}, null, 2);
  yield* Console.log(
    `\nSnippet (${snippetPath}; merge into ${yield* copilotMcpConfigPath(options.project)}):\n${snippet}`,
  );
});

const printOmpMcpSnippet = Effect.fn('mcp.printOmpSnippet')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly hostRoot?: string;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const path = yield* Path.Path;
  const snippetPath = path.join(config.agentContextHome, 'mcp', `${name}.omp.json`);
  const stdio = yield* buildOmpMcpServerConfig(config, options);
  const snippet = JSON.stringify({mcpServers: {[name]: stdio}}, null, 2);
  yield* Console.log(
    `\nSnippet (${snippetPath}; merge into ${yield* ompMcpConfigPath(options.project, options.hostRoot)}):\n${snippet}`,
  );
});

const cursorMcpConfigPath = Effect.fn('mcp.cursorConfigPath')(function* (project?: string) {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Keep native optional chaining so TypeScript narrows the original project value in this branch.
  if (project?.trim()) {
    const path = yield* Path.Path;
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This read relies on the optional-chain guard above.
    return path.join(path.resolve(project.trim()), '.cursor', 'mcp.json');
  }
  return yield* expandPath('~/.cursor/mcp.json');
});

const copilotMcpConfigPath = Effect.fn('mcp.copilotConfigPath')(function* (project?: string) {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Keep native optional chaining so TypeScript narrows the original project value in this branch.
  if (project?.trim()) {
    const path = yield* Path.Path;
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This read relies on the optional-chain guard above.
    return path.join(path.resolve(project.trim()), '.vscode', 'mcp.json');
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const environment = system.environment();
  if (environment.THREADNOTE_COPILOT_MCP_CONFIG) {
    return yield* expandPath(environment.THREADNOTE_COPILOT_MCP_CONFIG);
  }
  if (system.platform === 'darwin') {
    const stablePath = yield* expandPath('~/Library/Application Support/Code/User/mcp.json');
    const insidersPath = yield* expandPath('~/Library/Application Support/Code - Insiders/User/mcp.json');
    return (yield* fs.exists(path.dirname(stablePath))) || !(yield* fs.exists(path.dirname(insidersPath)))
      ? stablePath
      : insidersPath;
  }
  if (system.platform === 'win32') {
    const appData = environment.APPDATA;
    return appData
      ? path.join(appData, 'Code', 'User', 'mcp.json')
      : yield* expandPath('~/AppData/Roaming/Code/User/mcp.json');
  }
  const configHome = environment.XDG_CONFIG_HOME
    ? yield* expandPath(environment.XDG_CONFIG_HOME)
    : yield* expandPath('~/.config');
  return path.join(configHome, 'Code', 'User', 'mcp.json');
});

const ompMcpConfigPath = Effect.fn('mcp.ompConfigPath')(function* (project?: string, hostRoot?: string) {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Keep native optional chaining so TypeScript narrows the original project value in this branch.
  if (project?.trim()) {
    const path = yield* Path.Path;
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This read relies on the optional-chain guard above.
    return path.join(path.resolve(project.trim()), '.omp', 'mcp.json');
  }
  return (yield* resolveAgentHostPaths('omp', hostRoot))!.mcpConfigPath;
});

export function parseAgentClient(value: string): AgentClient {
  if (value === 'codex' || value === 'claude' || value === 'copilot' || value === 'cursor' || value === 'omp') {
    return value;
  }
  throw McpOperationError.make({
    message: `Unsupported agent: ${value}. Expected codex, claude, copilot, cursor, or omp.`,
  });
}

export function parseClaudeMcpScope(value: string): ClaudeMcpScope {
  if (value === 'local' || value === 'project' || value === 'user') {
    return value;
  }
  throw McpOperationError.make({message: `Invalid Claude MCP scope: ${value}. Expected local, project, or user.`});
}

export const resolveMcpClients = Effect.fn('mcp.resolveClients')(function* (
  value: string,
  action: 'remove' | 'repair',
  receipts: Readonly<Partial<Record<AgentClient, AgentIntegrationMcpReceipt>>> = {},
) {
  const normalized = Effect2.pipe(value, EffectString.trim, EffectString.toLowerCase);
  if (normalized === 'none' || normalized === 'false' || normalized === 'off') {
    return [];
  }

  let requested: readonly AgentClient[];
  if (normalized === 'available' || normalized === 'all') {
    requested = ['codex', 'claude', 'cursor', 'copilot', 'omp'];
  } else {
    requested = EffectArray.map(
      EffectArray.filter(
        EffectArray.map(Effect2.pipe(normalized, EffectString.split(',')), part =>
          Effect2.pipe(part, EffectString.trim),
        ),
        Boolean,
      ),
      parseAgentClient,
    );
  }

  const clients: AgentClient[] = [];
  for (const client of requested) {
    // Receipt-owned Codex repair works on the physical configuration directly.
    if (client === 'codex' && action === 'repair' && receipts.codex) {
      if (!clients.includes(client)) clients.push(client);
      continue;
    }
    if (action === 'remove' && receipts[client]?.transport === 'cli') {
      if (!clients.includes(client)) clients.push(client);
      continue;
    }
    if (client === 'cursor') {
      if (!(yield* isCursorAvailable())) {
        yield* Console.log(`WARN Cursor config not found; cannot ${action} cursor MCP config.`);
        continue;
      }
      if (!clients.includes(client)) {
        clients.push(client);
      }
      continue;
    }
    if (client === 'copilot') {
      if (!(yield* isCopilotAvailable())) {
        yield* Console.log(`WARN VS Code/Copilot config not found; cannot ${action} copilot MCP config.`);
        continue;
      }
      if (!clients.includes(client)) {
        clients.push(client);
      }
      continue;
    }
    if (client === 'omp') {
      if (!(yield* isOmpAvailable(receipts.omp?.hostRoot))) {
        yield* Console.log(`WARN omp config not found; cannot ${action} omp MCP config.`);
        continue;
      }
      if (!clients.includes(client)) {
        clients.push(client);
      }
      continue;
    }
    if (!(yield* findMcpAgentExecutable(client))) {
      const discovered = yield* findExecutable([client]);
      yield* Console.log(
        discovered
          ? `WARN ${client} command at ${discovered} is not working; cannot ${action} ${client} MCP config. ` +
              `Repair or reinstall ${client}, then run threadnote mcp-install ${client} --apply.`
          : `WARN ${client} command not found; cannot ${action} ${client} MCP config.`,
      );
      continue;
    }
    if (!clients.includes(client)) {
      clients.push(client);
    }
  }
  return clients;
});

const isCursorAvailable = Effect.fn('mcp.isCursorAvailable')(function* () {
  const system = yield* SystemInfo;
  if (yield* exists(yield* expandPath('~/.cursor'))) {
    return true;
  }
  if (yield* findExecutable(['cursor', 'cursor-agent'])) {
    return true;
  }
  return system.platform === 'darwin' && (yield* exists('/Applications/Cursor.app'));
});

const isCopilotAvailable = Effect.fn('mcp.isCopilotAvailable')(function* () {
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  if (system.environment().THREADNOTE_COPILOT_MCP_CONFIG) {
    return true;
  }
  if (yield* exists(path.dirname(yield* copilotMcpConfigPath()))) {
    return true;
  }
  if (yield* findExecutable(['code', 'code-insiders'])) {
    return true;
  }
  return system.platform === 'darwin' && (yield* exists('/Applications/Visual Studio Code.app'));
});

const isOmpAvailable = Effect.fn('mcp.isOmpAvailable')(function* (hostRoot?: string) {
  const host = (yield* resolveAgentHostPaths('omp', hostRoot))!;
  return (
    (yield* exists(host.agentRoot)) ||
    (yield* exists(yield* expandPath('~/.omp'))) ||
    (yield* findExecutable(['omp'])) !== undefined
  );
});
