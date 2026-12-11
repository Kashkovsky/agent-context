import {Array as EffectArray, Clock, Effect, FileSystem, Option, Path, Schema} from 'effect';
import {readCodeGraphBuildStatuses, type ObservedCodeGraphBuildStatus} from '@threadnote/graph/build_status';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {CommandExecutor, runDetachedCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import {CodeGraphQueryService, observationFromCodeGraphStatus} from '@threadnote/graph/query';
import {CodeGraphStoreBusyError, CodeGraphStoreTransientIoError, type CodeGraphStatus} from '@threadnote/graph/types';
import {WorkflowAutomationError, WorkflowGraph} from '@threadnote/workflow-automations/contracts';
import type {NativeWorkflowPolicy} from '@threadnote/workflow-automations/gates';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {isStandaloneThreadnoteBuild} from '@threadnote/workspace/runtime-version';
import type {WorkflowBinding} from '../workflow_memory/protocol.js';
import {requireWorkflowGraphProjectHint, resolveWorkflowGraphScope} from '../workflow_memory/graph_scope.js';
import {resolveWorkflowBinding} from '../workflow_memory/profile.js';
import {nativeWorkflowError} from './memory.js';
import {shellQuote} from '../utils.js';

/** The first readiness condition this status fails, in plain words; undefined means exact current ready evidence. */
const notReadyReason = (
  status: CodeGraphStatus,
  roots: readonly string[],
  selectedProject?: string,
): string | undefined => {
  const snapshot = status.readySnapshot;
  if (snapshot === undefined || snapshot.state !== 'ready') return 'no ready snapshot exists (no-ready-snapshot)';
  if (status.stale) return `the ready snapshot is stale (${status.staleReason ?? 'reason not reported'})`;
  if (snapshot.commit !== status.identity.headCommit)
    return `the ready snapshot is at commit ${snapshot.commit}, not HEAD ${status.identity.headCommit}`;
  if (!roots.includes(status.identity.repoRoot))
    return `the graph identifies repository root ${status.identity.repoRoot}, not this checkout`;
  if (
    selectedProject !== undefined &&
    observationFromCodeGraphStatus(status)?.projectScope?.project.name !== selectedProject
  )
    return `the graph does not select project ${selectedProject}`;
  if (status.freshness !== 'current') return `graph freshness is ${status.freshness}, not current`;
  if (!snapshot.graphContentId) return 'the ready snapshot has no graph content identity';
  return undefined;
};

const isReady = (status: CodeGraphStatus, roots: readonly string[], selectedProject?: string) =>
  notReadyReason(status, roots, selectedProject) === undefined;

const graphIndexArgs = (project: string | undefined) => [
  'graph',
  'index',
  '--no-vectors',
  ...(project ? ['--project', project] : []),
];
const graphIndexCommand = (project: string | undefined) =>
  `threadnote ${EffectArray.join(EffectArray.map(graphIndexArgs(project), shellQuote), ' ')}`;

/** A graph refusal asks for a retry no later than this; the caller polls again while a build runs. */
const workflowGraphRetryCapMilliseconds = 60_000;
const workflowGraphRetryMilliseconds = 15_000;

/** The wait one live build reports: its phase ETA, or one poll interval for each place ahead of it in the queue. */
const buildWaitMilliseconds = (build: ObservedCodeGraphBuildStatus) =>
  Math.min(
    workflowGraphRetryCapMilliseconds,
    Math.max(
      1_000,
      Math.ceil(
        build.eta?.remainingMilliseconds ?? (build.scheduling?.queue?.position ?? 1) * workflowGraphRetryMilliseconds,
      ),
    ),
  );

/**
 * Live builds that decide when this checkout's graph can be ready: any builder or waiter of this worktree, and any
 * whole-repository build, because the graph writer lock is shared by the repository. Unreadable status reads as none.
 */
const liveWorkflowGraphBuilds = Effect.fn('workflowAutomation.liveGraphBuilds')(
  function* (config: RuntimeConfig, status: CodeGraphStatus) {
    const path = yield* Path.Path;
    const {checkoutId, worktreeId} = status.identity;
    const scopeId = observationFromCodeGraphStatus(status)?.projectScope?.scope?.scopeKey;
    const layouts = [
      codeGraphLayout(path, config.agentContextHome, checkoutId, worktreeId),
      ...(scopeId === undefined
        ? []
        : [codeGraphLayout(path, config.agentContextHome, checkoutId, worktreeId, scopeId)]),
    ];
    const statuses = EffectArray.flatten(yield* Effect.forEach(layouts, readCodeGraphBuildStatuses));
    const live = EffectArray.dedupeWith(
      EffectArray.filter(statuses, build => build.observation.liveness === 'active'),
      (left: ObservedCodeGraphBuildStatus, right: ObservedCodeGraphBuildStatus) => left.buildId === right.buildId,
    );
    return {
      own: EffectArray.some(live, build => build.identity.worktreeId === worktreeId),
      retryAfterMilliseconds: live.length
        ? Math.max(...EffectArray.map(live, buildWaitMilliseconds))
        : workflowGraphRetryMilliseconds,
    };
  },
  // An invalid layout identity is a defect there; it still only means no build is known.
  Effect.catchCause(() => Effect.succeed({own: false, retryAfterMilliseconds: workflowGraphRetryMilliseconds})),
);

const graphWarmIntervalMillis = 30_000;

/**
 * Start a background graph index for a released build, at most once for each checkout every 30 seconds. A recent
 * start counts as warming. A spawn failure never fails the caller.
 */
const warmWorkflowGraph = Effect.fn('workflowAutomation.warmGraph')(
  function* (config: RuntimeConfig, checkout: string, args: readonly string[]) {
    if (!isStandaloneThreadnoteBuild()) return false;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const system = yield* SystemInfo;
    const marker = path.join(config.agentContextHome, 'runtime', 'graph-warm', `${sha256HexSync(checkout)}.txt`);
    const now = yield* Clock.currentTimeMillis;
    const last = yield* fs.readFileString(marker).pipe(Effect.map(Number), Effect.option);
    if (Option.isSome(last) && now - last.value < graphWarmIntervalMillis) return true;
    const started = yield* runDetachedCommandEffect(system.executablePath, args, {
      cwd: checkout,
      env: {...system.environment(), THREADNOTE_HOME: config.agentContextHome},
    });
    // The marker only spaces out warm-ups; a failed write must not report a started index as not started.
    if (started)
      yield* fs
        .makeDirectory(path.dirname(marker), {recursive: true})
        .pipe(Effect.andThen(fs.writeFileString(marker, String(now))), Effect.ignoreCause);
    return started;
  },
  Effect.catchCause(() => Effect.succeed(false)),
);

/**
 * Make sure one background build will make this checkout's graph ready, and say how long to wait. A live builder or
 * waiter of this worktree is reused; otherwise a released build starts one. A source build cannot start one.
 */
const startWorkflowGraphBuild = Effect.fn('workflowAutomation.startGraphBuild')(function* (
  config: RuntimeConfig,
  checkout: string,
  args: readonly string[],
  status: CodeGraphStatus | undefined,
) {
  const live = status === undefined ? undefined : yield* liveWorkflowGraphBuilds(config, status);
  const building = live?.own === true || (yield* warmWorkflowGraph(config, checkout, args));
  return {building, retryAfterMilliseconds: live?.retryAfterMilliseconds ?? workflowGraphRetryMilliseconds};
});

/**
 * A source-bound readiness check. It never indexes in the call: when the graph is not ready it makes sure one
 * background build runs and refuses at once with the wait that build reports.
 */
export const makeWorkflowGraphAdapter = Effect.fn('workflowAutomation.graphAdapter')(function* (
  config: RuntimeConfig,
  binding: WorkflowBinding,
) {
  const query = yield* CodeGraphQueryService;
  const fs = yield* FileSystem.FileSystem;
  // The background build start reads build status and may spawn the indexer.
  const services = yield* Effect.context<CommandExecutor | FileSystem.FileSystem | Path.Path | SystemInfo>();
  // A memory project tag is not a graph scope selector.
  const route = yield* resolveWorkflowGraphScope(config, binding);
  const project = route.state === 'selected' ? route.project : undefined;
  const statusOptions = {
    manifestPath: config.manifestPath,
    ...(project ? {project: project.name} : {}),
  };
  return WorkflowGraph.of({
    ready: repo =>
      Effect.gen(function* () {
        if (repo !== binding.repo)
          return yield* WorkflowAutomationError.make({
            code: 'binding-drift',
            message: 'Graph preparation must use the native run checkout.',
          });
        // Either the bound path or the checkout storage it now names identifies this checkout.
        const roots = [repo, yield* fs.realPath(repo)];
        const status = yield* query.status(config.agentContextHome, repo, statusOptions);
        const notReady = notReadyReason(status, roots, binding.graphProject);
        if (notReady !== undefined) {
          const build = yield* startWorkflowGraphBuild(config, repo, graphIndexArgs(project?.name), status);
          return yield* WorkflowAutomationError.make({
            code: 'evidence-not-ready',
            message:
              `Graph evidence is not exact current: ${notReady}. ` +
              (build.building
                ? 'A background graph build runs for this checkout. '
                : `Run \`${graphIndexCommand(project?.name)}\` from callerCwd. `) +
              'Retry after retryAfterMilliseconds. Discovery must remain blocked.',
            retryable: true,
            retryAfterMilliseconds: build.retryAfterMilliseconds,
          });
        }
        return {
          state: 'ready' as const,
          snapshotId: status.readySnapshot!.id,
          head: status.identity.headCommit,
          graphContentId: status.readySnapshot!.graphContentId!,
          repositoryRoot: status.identity.repoRoot,
          dirty: status.readySnapshot!.dirty,
        };
      }).pipe(
        Effect.provideContext(services),
        Effect.mapError(error =>
          Schema.is(CodeGraphStoreBusyError)(error) || Schema.is(CodeGraphStoreTransientIoError)(error)
            ? WorkflowAutomationError.make({
                code: 'evidence-busy',
                message: 'The graph evidence store is busy. Preserve this run and retry after retryAfterMilliseconds.',
                retryable: true,
                retryAfterMilliseconds: workflowGraphRetryMilliseconds,
              })
            : nativeWorkflowError(error),
        ),
      ),
  });
});

/**
 * Check a proposed native run's graph scope before init creates its binding or reserves its name. A missing or stale
 * graph is warmed in the background by a released build; a standard run starts without it and stores artifacts
 * written before the graph is ready without code citations, while a strict run still requires exact current evidence.
 */
export const requireWorkflowGraphScope = Effect.fn('workflowAutomation.requireGraphScope')(function* (
  config: RuntimeConfig,
  input: {
    readonly checkout: string;
    readonly runId: string;
    readonly project: string;
    readonly featureId: string;
    readonly generation: string;
    readonly profile: WorkflowBinding['profile'];
    readonly policy: NativeWorkflowPolicy;
    readonly team?: string;
    readonly graphProject?: string;
    readonly recovery?: 'same-task' | 'new-task';
  },
) {
  const binding = yield* resolveWorkflowBinding(
    config,
    {
      protocolVersion: 1,
      action: 'bind',
      workflowRunId: 'native-v1-' + input.runId,
      project: input.project,
      featureId: input.featureId,
      generation: input.generation,
      profile: input.profile,
      ...(input.team === undefined ? {} : {team: input.team}),
    },
    input.graphProject,
  );
  const route = yield* resolveWorkflowGraphScope(config, binding, input.recovery);
  yield* requireWorkflowGraphProjectHint(config, binding, input.recovery);
  const project = route.state === 'selected' ? route.project.name : undefined;
  const indexArgs = graphIndexArgs(project);
  const observed = yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const status = yield* (yield* CodeGraphQueryService).status(config.agentContextHome, input.checkout, {
      manifestPath: config.manifestPath,
      ...(project ? {project} : {}),
    });
    return {status, ready: isReady(status, [input.checkout, yield* fs.realPath(input.checkout)], binding.graphProject)};
  }).pipe(Effect.orElseSucceed(() => ({status: undefined, ready: false})));
  if (observed.ready) return;
  const warming = (yield* startWorkflowGraphBuild(config, input.checkout, indexArgs, observed.status)).building;
  if (input.policy === 'strict')
    return yield* WorkflowAutomationError.make({
      code: 'evidence-unavailable',
      message: `A strict run requires an already-published ready graph; ${warming ? 'a background index started; run `threadnote graph status` from callerCwd to see when it is done, then retry' : `run \`${graphIndexCommand(project)}\` from callerCwd, then retry`}. No run was created.`,
      retryable: warming,
    });
});
