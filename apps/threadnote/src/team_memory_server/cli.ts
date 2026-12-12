import {Array as EffectArray, Console, Effect, FileSystem, Path, Schedule, Schema} from 'effect';
import {Command, Flag} from 'effect/cli';
import {fromPromiseInterruptible} from '@threadnote/platform/errors';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import type {CliRuntimeRunner} from '../effect/cli_runtime_contract.js';
import {
  argument,
  boolean,
  defaultString,
  describeFlag,
  integerFlag,
  optional,
  optionalChoice,
  optionalString,
  requiredString,
} from '../effect/cli/flags.js';
import type {TeamMemoryHttpApp} from './http.js';

/**
 * `all` runs the writer and serves reads in one pod (single server); `reader` is a scaled-deployment stateless reader
 * replica.
 */
const TEAM_MEMORY_SERVER_ROLES = ['all', 'reader'] as const;
/** A reader whose start failed tries again after this wait. */
const READER_START_RETRY_MILLISECONDS = 5000;
const DEFAULT_TEAM_MEMORY_PORT = 8080;
const DEFAULT_TEAM_MEMORY_ADMIN_PORT = 8081;

/** The environment opt-in for a local directory object store, which does not survive the loss of the machine. */
export const TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE_ENV = 'THREADNOTE_TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE';

export const TEAM_MEMORY_SERVER_INSTRUCTIONS =
  'Threadnote team memory. Call recall_context at the start of a task and pass project. Results are unread threadnote:// pointers that name their share; read useful ones with read_context. At the end of a task, write a handoff with remember_context. Pass project, and pass share for a new durable project. Never store secrets, credentials, customer data, or raw logs.';

export interface TeamMemoryServeOptions {
  readonly adminPort: number;
  readonly config: string | undefined;
  readonly host: string;
  readonly http: boolean;
  readonly port: number;
  readonly role: (typeof TEAM_MEMORY_SERVER_ROLES)[number] | undefined;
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
  if (options.config === undefined || options.role === undefined)
    return yield* TeamMemoryServeError.make({message: 'threadnote serve --http needs --config and --role.'});
  // Load the server stack only for this command, so other CLI commands do not pay for it.
  const [
    {
      makeTeamMemoryConfigSource,
      makeTeamMemoryOnboarding,
      TEAM_MEMORY_SHARE_ONBOARDING_INTERVAL_MILLISECONDS,
      teamMemoryEmbeddingReadiness,
      teamMemoryScope,
      teamMemoryShareReadiness,
    },
    {makeTeamMemoryHttpApp},
    mcpServer,
    {currentPackageVersion},
    BunHttpServer,
    {acquireSharedRepositoryHomeLease, readContainerInstanceIdentity},
    {makeTeamMemoryMetrics},
    {startTeamMemoryWriterRole},
    {makeLocalDirectoryObjectStore, makeS3ObjectStore},
    admin,
    {provisionCoreEmbedding},
    {makeTeamMemoryReader},
    {forwardTimeoutMilliseconds, makeTeamMemoryForwarder, makeTeamMemoryReaderRoute},
  ] = yield* fromPromiseInterruptible(
    () =>
      Promise.all([
        import('./config.js'),
        import('./http.js'),
        import('../mcp/server/index.js'),
        import('../utils.js'),
        import('@effect/platform-bun/BunHttpServer'),
        import('../effect/share/lock.js'),
        import('./metrics.js'),
        import('./recovery.js'),
        import('./object_store.js'),
        import('./admin.js'),
        import('../models/core-embedding.js'),
        import('./reader.js'),
        import('./forward.js'),
      ]),
    cause => cause,
  ).pipe(Effect.orDie);
  // The server owns the data home for its lifetime: laptop share commands cannot run against it at the same time. A
  // crash restart in the same container takes over the lease of its crashed instance at once, though both had the
  // same PID; another container waits for the stale age, because its PID checks prove nothing across PID namespaces.
  // When another process takes the lease, the server stops at its next heartbeat (a third of the stale age, plus one
  // retry of a failed refresh), so the orchestrator restarts it; two writers can overlap for up to that time. The
  // writer fails closed on Linux without the identity: its lease would then fall back to PID checks, which another
  // container can pass.
  const container = yield* readContainerInstanceIdentity();
  if (options.role === 'all' && container !== undefined && container.missing.length > 0)
    return yield* TeamMemoryServeError.make({
      message: `The writer lease needs the container identity, but ${EffectArray.join(container.missing, ' and ')} is empty or cannot be read. Without it, another container could take over the lease of a live writer; the writer does not start.`,
    });
  const instanceIdentity = container?.identity;
  const lease = yield* acquireSharedRepositoryHomeLease(
    runtime.agentContextHome,
    instanceIdentity === undefined ? {} : {instanceIdentity},
  );
  const leaseLost = lease.lost.pipe(
    Effect.tapError(() =>
      Console.error('Team memory server lost the data-home lease to another process; it stops so that it restarts.'),
    ),
  );
  const configSource = yield* makeTeamMemoryConfigSource(options.config);
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  // Limits are read once here; a later change logs a warning and applies after a restart.
  const initial = yield* configSource.current;
  // A single server runs the writer in every pod, and the writer never runs without volume recovery. A reader starts
  // from the snapshots and follows the change feed.
  if (initial.objectStore === undefined)
    return yield* TeamMemoryServeError.make({
      message:
        'threadnote serve needs objectStore in the team memory config: the change feed and the snapshots go there.',
    });
  if ((yield* configSource.bearerTokenDigest) === undefined)
    yield* Console.error(
      'Team memory bearer token file is missing, empty or unreadable; every MCP and metrics request gets 401 until a valid token appears.',
    );
  const metrics = makeTeamMemoryMetrics();
  const objectStoreConfig = initial.objectStore;
  if (
    'directory' in objectStoreConfig &&
    (yield* SystemInfo).environment()[TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE_ENV] !== '1'
  )
    return yield* TeamMemoryServeError.make({
      message: `threadnote serve refuses the local directory object store ${objectStoreConfig.directory}: it does not survive the loss of this machine. Configure an S3 bucket, or set ${TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE_ENV}=1 for local runs and tests.`,
    });
  if ('directory' in objectStoreConfig)
    yield* Console.error(
      `Team memory object store is the local directory ${objectStoreConfig.directory}; it is for local runs and tests and does not survive the loss of this machine.`,
    );
  // Recall needs the embedding model in the data home. Provisioning installs the model bundled in the executable and
  // selects it; it is idempotent, so each start verifies it. A failure keeps `/readyz` not ready.
  const embedding = yield* teamMemoryEmbeddingReadiness(provisionCoreEmbedding(runtime));
  if (embedding !== undefined)
    yield* Console.error(`Team memory recall has no embedding model; /readyz reports not ready (${embedding.detail}).`);
  const objectStore =
    'directory' in objectStoreConfig
      ? yield* makeLocalDirectoryObjectStore(objectStoreConfig.directory)
      : makeS3ObjectStore(objectStoreConfig);
  const version = yield* currentPackageVersion().pipe(Effect.orElseSucceed(() => '0.0.0'));
  const listen = Effect.fnUntraced(function* (handler: TeamMemoryHttpApp['handler']) {
    const server = yield* BunHttpServer.make({hostname: options.host, port: options.port, idleTimeout: 120});
    yield* server.serve(handler);
    const address = server.address;
    return 'port' in address && typeof address.port === 'number' ? address.port : options.port;
  });

  if (options.role === 'reader') {
    const writerUrl = initial.writerUrl;
    if (writerUrl === undefined)
      return yield* TeamMemoryServeError.make({
        message: 'The reader role needs writerUrl in the team memory config: writes are forwarded to the writer.',
      });
    // A scaled-deployment reader: it keeps no state that a restart loses, so its data home can be an empty volume.
    const reader = yield* makeTeamMemoryReader({metrics, objectStore, runtime});
    // The follow-failure counter exists at 0 from the start, so an alert on its increase sees the first failure.
    yield* metrics.readerFollowFailuresAtZero;
    yield* Effect.forkScoped(
      Effect.andThen(
        reader.start.pipe(
          Effect.tapCause(cause => Effect.logError('Team memory reader start failed; it tries again.', cause)),
          Effect.retry(Schedule.spaced(READER_START_RETRY_MILLISECONDS)),
        ),
        reader.run,
      ),
    );
    const app = yield* makeTeamMemoryHttpApp({
      configSource,
      instructions: TEAM_MEMORY_SERVER_INSTRUCTIONS,
      limits: initial.limits,
      metrics,
      name: 'threadnote',
      productionLogHome: runtime.agentContextHome,
      readerRoute: makeTeamMemoryReaderRoute({
        forwarder: makeTeamMemoryForwarder(writerUrl, forwardTimeoutMilliseconds(initial.limits.toolDeadlineSeconds)),
        reader,
        user: runtime.user,
      }),
      readiness: Effect.sync(() =>
        reader.ready()
          ? embedding
          : {detail: 'the reader has not loaded the snapshot and the change feed yet', reason: 'reader-starting'},
      ),
      registerTools: server =>
        mcpServer.registerTeamMemoryTools(server, runtime, {
          label: 'Team memory',
          reader,
          resolve: () => Effect.map(configSource.current, config => teamMemoryScope(config, runtime.user)),
        }),
      version,
    });
    const port = yield* listen(app.handler);
    yield* Console.error(`Threadnote team memory server (role reader) listening on http://${options.host}:${port}/mcp`);
    return yield* leaseLost;
  }

  const role = yield* startTeamMemoryWriterRole({metrics, objectStore, runtime});
  const writer = role.writer;
  const readiness =
    embedding === undefined
      ? Effect.flatMap(configSource.current, config => teamMemoryShareReadiness(runtime, config, writer.hasShare)).pipe(
          Effect.provideContext(platform),
        )
      : Effect.succeed(embedding);
  const app = yield* makeTeamMemoryHttpApp({
    configSource,
    instructions: TEAM_MEMORY_SERVER_INSTRUCTIONS,
    limits: initial.limits,
    metrics,
    name: 'threadnote',
    pendingRestores: role.recovery.pendingCount,
    productionLogHome: runtime.agentContextHome,
    readiness,
    requestRefresh: writer.requestRefresh,
    registerTools: server =>
      mcpServer.registerTeamMemoryTools(server, runtime, {
        label: 'Team memory',
        resolve: () => Effect.map(configSource.current, config => teamMemoryScope(config, runtime.user)),
        writer,
      }),
    version,
    writer,
  });
  yield* app.sessions.runSweeper;
  const port = yield* listen(app.handler);
  // The operator retry of a stuck share: loopback only, behind a per-run token in the data home.
  const adminServer = yield* BunHttpServer.make({hostname: admin.TEAM_MEMORY_ADMIN_HOST, port: options.adminPort});
  const adminAddress = adminServer.address;
  const adminPort = 'port' in adminAddress ? adminAddress.port : options.adminPort;
  // Each admin request is signed for this bound port, so a relay on another port cannot use it.
  yield* adminServer.serve(
    admin.makeTeamMemoryAdminHandler(
      writer,
      yield* admin.issueTeamMemoryAdminToken(runtime.agentContextHome),
      adminPort,
    ),
  );
  yield* admin.recordTeamMemoryAdminPort(runtime.agentContextHome, adminPort);
  // Config onboarding runs after the HTTP routes are up, so health checks answer while shares clone. Each
  // configured share is served, cloned from its remote when it is not registered yet, in its own fiber. The pass runs
  // again on a schedule, so a share added to the config file needs no restart; `/readyz` reports a share that is not
  // served yet; a newly cloned share has its memories in the change feed before it is served. After each pass, a
  // bucket whose newest snapshot is behind the feed head or lacks a configured share gets the start snapshot once
  // every configured share is served, so a reader that starts before the first write is ready from a snapshot with all
  // shares.
  const onboard = yield* makeTeamMemoryOnboarding(runtime, role.onboarding);
  const onboardPass = Effect.gen(function* () {
    const config = yield* configSource.current;
    yield* onboard(config);
    const outcome = yield* role.publishStartSnapshot(EffectArray.map(config.shares, share => share.id));
    if (outcome === 'published') yield* Console.error('Team memory published the start snapshot.');
  }).pipe(Effect.catchCause(cause => Effect.logError('Team memory config onboarding pass failed.', cause)));
  yield* Effect.forkScoped(
    Effect.repeat(onboardPass, Schedule.spaced(TEAM_MEMORY_SHARE_ONBOARDING_INTERVAL_MILLISECONDS)),
  );
  yield* Console.error(
    `Threadnote team memory admin routes on http://${admin.TEAM_MEMORY_ADMIN_HOST}:${adminPort} (loopback only)`,
  );
  yield* Console.error(
    `Threadnote team memory server (role ${options.role}) listening on http://${options.host}:${port}/mcp`,
  );
  return yield* leaseLost;
}, Effect.scoped);

const adminPortFlag = () =>
  describeFlag(integerFlag('admin-port'), 'Loopback port of the writer admin routes; 0 picks a free port').pipe(
    Flag.withDefault(DEFAULT_TEAM_MEMORY_ADMIN_PORT),
  );

/** The admin commands find the port that the running writer recorded unless `--admin-port` is given. */
const adminCommandPortFlag = () =>
  optional(
    describeFlag(integerFlag('admin-port'), 'Loopback port of the writer admin routes; default: the running writer'),
  );

export function makeServeCommand(withRuntime: CliRuntimeRunner) {
  const retryShare = Command.make(
    'retry-share',
    {adminPort: adminCommandPortFlag(), share: argument('share', 'Share ID to retry')},
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const {requestTeamMemoryShareRetry} = yield* fromPromiseInterruptible(
            () => import('./admin.js'),
            cause => cause,
          ).pipe(Effect.orDie);
          yield* Console.log(
            yield* requestTeamMemoryShareRetry(
              config.agentContextHome,
              options.share,
              options.adminPort,
              DEFAULT_TEAM_MEMORY_ADMIN_PORT,
            ),
          );
        }),
      ),
  ).pipe(Command.withDescription('Ask the writer in this pod to retry a stuck share after access is restored'));
  const conflicts = Command.make(
    'conflicts',
    {
      adminPort: adminCommandPortFlag(),
      id: optionalString('id', 'Conflict ID to show with both versions; default: list the newest conflicts'),
      share: argument('share', 'Share ID'),
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const {requestTeamMemoryShareConflicts} = yield* fromPromiseInterruptible(
            () => import('./admin.js'),
            cause => cause,
          ).pipe(Effect.orDie);
          yield* Console.log(
            yield* requestTeamMemoryShareConflicts(
              config.agentContextHome,
              options.share,
              options.id,
              options.adminPort,
              DEFAULT_TEAM_MEMORY_ADMIN_PORT,
            ),
          );
        }),
      ),
  ).pipe(
    Command.withDescription('List the rebase conflicts of a share, or show one with the local and the Git version'),
  );
  const resolveConflict = Command.make(
    'resolve-conflict',
    {
      adminPort: adminCommandPortFlag(),
      id: requiredString('id', 'Conflict ID to mark resolved'),
      share: argument('share', 'Share ID'),
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const {requestTeamMemoryConflictResolve} = yield* fromPromiseInterruptible(
            () => import('./admin.js'),
            cause => cause,
          ).pipe(Effect.orDie);
          yield* Console.log(
            yield* requestTeamMemoryConflictResolve(
              config.agentContextHome,
              options.share,
              options.id,
              options.adminPort,
              DEFAULT_TEAM_MEMORY_ADMIN_PORT,
            ),
          );
        }),
      ),
  ).pipe(Command.withDescription('Mark one conflict of a share resolved after the operator recovered or dropped it'));
  const admin = Command.make('admin').pipe(
    Command.withDescription('Operator actions on the running team memory writer (loopback only)'),
    Command.withSubcommands([retryShare, conflicts, resolveConflict]),
  );
  return Command.make(
    'serve',
    {
      adminPort: adminPortFlag(),
      config: optionalString('config', 'Team memory server config JSON: shares, bearer token file, and limits'),
      host: defaultString('host', 'Interface to bind', '127.0.0.1'),
      http: boolean('http', 'Serve the team memory tools over Streamable HTTP'),
      port: describeFlag(integerFlag('port'), 'TCP port; 0 picks a free port').pipe(
        Flag.withDefault(DEFAULT_TEAM_MEMORY_PORT),
      ),
      role: optionalChoice(
        'role',
        TEAM_MEMORY_SERVER_ROLES,
        'Server role: all (writer and reads in one pod) or reader (a scaled-deployment stateless reader)',
      ),
    },
    options => withRuntime(config => runTeamMemoryServer(config, options)),
  ).pipe(
    Command.withDescription('Serve team memory over HTTP behind a bearer token (opt-in)'),
    Command.withSubcommands([admin]),
  );
}
