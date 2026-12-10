import {Console, Effect, FileSystem, Path, Schema} from 'effect';
import {Command, Flag} from 'effect/cli';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import type {CliRuntimeRunner} from '../effect/cli_runtime_contract.js';
import {
  boolean,
  defaultString,
  describeFlag,
  integerFlag,
  requiredChoice,
  requiredString,
} from '../effect/cli/flags.js';

const TEAM_MEMORY_SERVER_ROLES = ['all'] as const;
const DEFAULT_TEAM_MEMORY_PORT = 8080;

export const TEAM_MEMORY_SERVER_INSTRUCTIONS =
  'Threadnote team memory. Call recall_context at the start of a task and pass project. Results are unread threadnote:// pointers that name their share; read useful ones with read_context. At the end of a task, write a handoff with remember_context. Pass project, and pass team for a new durable project. Never store secrets, credentials, customer data, or raw logs.';

export interface TeamMemoryServeOptions {
  readonly config: string;
  readonly host: string;
  readonly http: boolean;
  readonly port: number;
  readonly role: (typeof TEAM_MEMORY_SERVER_ROLES)[number];
}

export class TeamMemoryServeError extends Schema.TaggedError<TeamMemoryServeError, {readonly brand: unique symbol}>()(
  'TeamMemoryServeError',
  {message: Schema.String},
) {}

/** Serves the team memory tools over Streamable HTTP until the process stops. */
export const runTeamMemoryServer = Effect.fn('teamMemoryServer.run')(function* (
  runtime: RuntimeConfig,
  options: TeamMemoryServeOptions,
) {
  if (!options.http)
    return yield* TeamMemoryServeError.make({message: 'threadnote serve supports only --http in this release.'});
  // Load the server stack only for this command, so other CLI commands do not pay for it.
  const [
    {makeTeamMemoryConfigSource, teamMemoryScope, teamMemoryShareReadiness},
    {makeTeamMemoryHttpApp},
    mcpServer,
    {currentPackageVersion},
    BunHttpServer,
  ] = yield* Effect.promise(() =>
    Promise.all([
      import('./config.js'),
      import('./http.js'),
      import('../mcp/server/index.js'),
      import('../utils.js'),
      import('@effect/platform-bun/BunHttpServer'),
    ]),
  );
  const configSource = yield* makeTeamMemoryConfigSource(options.config);
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  // Limits are read once here; a later change logs a warning and applies after a restart.
  const initial = yield* configSource.current;
  if ((yield* configSource.bearerTokenDigest) === undefined)
    yield* Console.error(
      'Team memory bearer token file is missing, empty or unreadable; every MCP and metrics request gets 401 until a valid token appears.',
    );
  const readiness = Effect.flatMap(configSource.current, config => teamMemoryShareReadiness(runtime, config)).pipe(
    Effect.provideContext(platform),
  );
  const startReadiness = yield* Effect.option(readiness);
  if (startReadiness._tag === 'Some' && startReadiness.value !== undefined)
    yield* Console.error(
      `Team memory server is not ready (${startReadiness.value.reason}: ${startReadiness.value.detail}).`,
    );
  const app = yield* makeTeamMemoryHttpApp({
    configSource,
    instructions: TEAM_MEMORY_SERVER_INSTRUCTIONS,
    limits: initial.limits,
    name: 'threadnote',
    productionLogHome: runtime.agentContextHome,
    readiness,
    registerTools: server =>
      mcpServer.registerTeamMemoryTools(server, runtime, {
        label: 'Team memory',
        resolve: () => Effect.map(configSource.current, config => teamMemoryScope(config, runtime.user)),
      }),
    version: yield* currentPackageVersion().pipe(Effect.orElseSucceed(() => '0.0.0')),
  });
  yield* app.sessions.runSweeper;
  const server = yield* BunHttpServer.make({hostname: options.host, port: options.port, idleTimeout: 120});
  yield* server.serve(app.handler);
  const address = server.address;
  const port = 'port' in address && typeof address.port === 'number' ? address.port : options.port;
  yield* Console.error(
    `Threadnote team memory server (role ${options.role}) listening on http://${options.host}:${port}/mcp`,
  );
  return yield* Effect.never;
}, Effect.scoped);

export function makeServeCommand(withRuntime: CliRuntimeRunner) {
  return Command.make(
    'serve',
    {
      config: requiredString('config', 'Team memory server config JSON: shares, bearer token file, and limits'),
      host: defaultString('host', 'Interface to bind', '127.0.0.1'),
      http: boolean('http', 'Serve the team memory tools over Streamable HTTP'),
      port: describeFlag(integerFlag('port'), 'TCP port; 0 picks a free port').pipe(
        Flag.withDefault(DEFAULT_TEAM_MEMORY_PORT),
      ),
      role: requiredChoice('role', TEAM_MEMORY_SERVER_ROLES, 'Server role; phase 1 runs every role in one process'),
    },
    options => withRuntime(config => runTeamMemoryServer(config, options)),
  ).pipe(Command.withDescription('Serve team memory over HTTP behind a bearer token (opt-in)'));
}
