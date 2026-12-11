import {Array as EffectArray, Clock, Effect, FileSystem, Option, Path, Schema} from 'effect';
import {readAllCodeGraphBuildStatuses, type ObservedCodeGraphBuildStatus} from '@threadnote/graph/build_status';
import {CODE_GRAPH_BUILDER_ADMISSION_CLASS_ENV} from '@threadnote/graph/builder/admission';
import {
  CommandExecutor,
  runCommandEffect,
  runDetachedCommandEffect,
  withoutGitEnvironment,
} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {pipe as Effect2Pipe} from 'effect';
import * as EffectString from 'effect/String';
import {runtimeAssertProcessExistsSync, SystemInfo} from '@threadnote/platform/system';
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
import {busyRetryCapMilliseconds} from './busy_refusal.js';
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

const workflowGraphRetryMilliseconds = 15_000;

/** The wait one live build reports: its phase ETA, or one poll interval for each place ahead of it in the queue. */
const buildWaitMilliseconds = (build: ObservedCodeGraphBuildStatus) =>
  Math.min(
    busyRetryCapMilliseconds,
    Math.max(
      1_000,
      Math.ceil(
        build.eta?.remainingMilliseconds ?? (build.scheduling?.queue?.position ?? 1) * workflowGraphRetryMilliseconds,
      ),
    ),
  );

const startedAtMilliseconds = (build: ObservedCodeGraphBuildStatus) => Date.parse(build.timestamps.startedAt) || 0;

/**
 * The summary a background builder records when builder admission refuses it because another background builder of
 * the same repository is queued or running (`CodeGraphRefreshDemandSuperseded` in the graph builder admission). That
 * builder did not fail: the other builder does the work. A background builder that exceeded its time bound is a real
 * failure and stays one, so a build that cannot finish is not started again in a loop.
 */
const supersededBuildSummary = 'A background code graph builder for this repository is already queued or running.';

const sameView = (build: ObservedCodeGraphBuildStatus, worktreeId: string, scopeId: string | undefined) =>
  build.identity.worktreeId === worktreeId &&
  (build.identity.scopeId === undefined || build.identity.scopeId === scopeId);

/**
 * Builds that decide when this checkout's graph can be ready. A live builder or waiter of this worktree view is reused.
 * A live build of any other worktree or scope of the repository holds the shared graph writer lock, and builder
 * admission refuses a second background builder of the repository, so a new build waits for it. It also names the
 * newest build of this worktree view when that build failed or its owner exited. Unreadable status reads as no build.
 */
const observeWorkflowGraphBuilds = Effect.fn('workflowAutomation.observeGraphBuilds')(
  function* (config: RuntimeConfig, status: CodeGraphStatus) {
    const {checkoutId, worktreeId} = status.identity;
    const scopeId = observationFromCodeGraphStatus(status)?.projectScope?.scope?.scopeKey;
    // The checkout read only sees this worktree's scoped builds, so read every view and keep this repository.
    const statuses = EffectArray.filter(
      yield* readAllCodeGraphBuildStatuses(config.agentContextHome),
      build => build.identity.checkoutId === checkoutId,
    );
    const live = EffectArray.filter(statuses, build => build.observation.liveness === 'active');
    const own = EffectArray.filter(live, build => sameView(build, worktreeId, scopeId));
    const newest = EffectArray.reduce(
      EffectArray.filter(
        statuses,
        build => sameView(build, worktreeId, scopeId) && build.error?.summary !== supersededBuildSummary,
      ),
      undefined as ObservedCodeGraphBuildStatus | undefined,
      (latest, build) => (latest && startedAtMilliseconds(latest) >= startedAtMilliseconds(build) ? latest : build),
    );
    const liveness = newest?.observation.liveness;
    return {
      live: own.length ? ('own' as const) : live.length ? ('repository' as const) : undefined,
      retryAfterMilliseconds: live.length
        ? Math.max(...EffectArray.map(own.length ? own : live, buildWaitMilliseconds))
        : workflowGraphRetryMilliseconds,
      ...(newest && (liveness === 'failed' || liveness === 'abandoned')
        ? {
            failed: {
              startedAt: startedAtMilliseconds(newest),
              reason:
                liveness === 'failed'
                  ? `it failed: ${newest.error?.summary ?? 'reason not reported'}`
                  : `its process exited before it finished (${newest.observation.reason ?? 'owner-exited'})`,
            },
          }
        : {}),
    };
  },
  // An invalid layout identity is a defect there; it still only means no build is known.
  Effect.catchCause(() =>
    Effect.succeed({
      live: undefined as 'own' | 'repository' | undefined,
      retryAfterMilliseconds: workflowGraphRetryMilliseconds,
      failed: undefined as {readonly startedAt: number; readonly reason: string} | undefined,
    }),
  ),
);

const graphWarmIntervalMillis = 30_000;
const graphWarmMarker = (config: RuntimeConfig, path: Path.Path, checkout: string) =>
  path.join(config.agentContextHome, 'runtime', 'graph-warm', `${sha256HexSync(checkout)}.txt`);

/** When this runtime last started a background graph index for the checkout, if ever. */
const lastWorkflowGraphWarm = Effect.fn('workflowAutomation.lastGraphWarm')(
  function* (config: RuntimeConfig, checkout: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const last = Number(yield* fs.readFileString(graphWarmMarker(config, path, checkout)));
    return Number.isFinite(last) ? Option.some(last) : Option.none<number>();
  },
  Effect.catchCause(() => Effect.succeed(Option.none<number>())),
);

/** Start a detached background graph index for a released build and record when. A spawn failure never fails. */
const warmWorkflowGraph = Effect.fn('workflowAutomation.warmGraph')(
  function* (config: RuntimeConfig, checkout: string, args: readonly string[]) {
    if (!isStandaloneThreadnoteBuild()) return false;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const system = yield* SystemInfo;
    const marker = graphWarmMarker(config, path, checkout);
    const now = yield* Clock.currentTimeMillis;
    const started = yield* runDetachedCommandEffect(system.executablePath, args, {
      cwd: checkout,
      // Background admission keeps one background builder per repository and bounds its wait and build.
      env: {
        ...system.environment(),
        THREADNOTE_HOME: config.agentContextHome,
        [CODE_GRAPH_BUILDER_ADMISSION_CLASS_ENV]: 'background',
      },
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
 * What makes this checkout's graph ready: a live build of this worktree (reused), a live build of another worktree or
 * scope of the repository (waited for, nothing starts), a background build started now, a build requested in the last
 * 30 seconds that is not live yet, a failed newest build, or nothing. A failed or exited build newer than this
 * runtime's last start is reported, never started again in a loop. A source build cannot start one.
 */
type WorkflowGraphBuild =
  | {
      readonly state: 'live' | 'repository' | 'started' | 'requested' | 'none';
      readonly retryAfterMilliseconds: number;
    }
  | {readonly state: 'failed'; readonly reason: string; readonly retryAfterMilliseconds: number};

const startWorkflowGraphBuild = Effect.fn('workflowAutomation.startGraphBuild')(function* (
  config: RuntimeConfig,
  checkout: string,
  args: readonly string[],
  status: CodeGraphStatus | undefined,
): Effect.fn.Return<WorkflowGraphBuild, never, CommandExecutor | FileSystem.FileSystem | Path.Path | SystemInfo> {
  const builds = status === undefined ? undefined : yield* observeWorkflowGraphBuilds(config, status);
  const wait = builds?.retryAfterMilliseconds ?? workflowGraphRetryMilliseconds;
  if (builds?.live === 'own') return {state: 'live', retryAfterMilliseconds: wait};
  if (builds?.live === 'repository') return {state: 'repository', retryAfterMilliseconds: wait};
  const last = Option.getOrUndefined(yield* lastWorkflowGraphWarm(config, checkout));
  if (builds?.failed && builds.failed.startedAt >= (last ?? 0))
    return {state: 'failed', reason: builds.failed.reason, retryAfterMilliseconds: workflowGraphRetryMilliseconds};
  const now = yield* Clock.currentTimeMillis;
  if (last !== undefined && now - last < graphWarmIntervalMillis)
    return {state: 'requested', retryAfterMilliseconds: wait};
  return (yield* warmWorkflowGraph(config, checkout, args))
    ? {state: 'started', retryAfterMilliseconds: wait}
    : {state: 'none', retryAfterMilliseconds: workflowGraphRetryMilliseconds};
});

/**
 * Make sure one bounded background `graph index --no-vectors` runs for a checkout at `head`; the checkout is never
 * moved. Undefined when a ready clean snapshot at `head` already exists, because another index would add nothing.
 * Otherwise returns the build state, that state in plain words, and the wait that build reports.
 */
export const warmWorkflowCheckoutGraph = Effect.fn('workflowAutomation.warmCheckoutGraph')(function* (
  config: RuntimeConfig,
  checkout: string,
  project: string | undefined,
  head: string,
) {
  const status = yield* (yield* CodeGraphQueryService)
    .status(config.agentContextHome, checkout, {manifestPath: config.manifestPath, ...(project ? {project} : {})})
    .pipe(Effect.orElseSucceed(() => undefined));
  const snapshot = status?.readySnapshot;
  if (snapshot?.state === 'ready' && !snapshot.dirty && snapshot.commit === head) return undefined;
  const build = yield* startWorkflowGraphBuild(config, checkout, graphIndexArgs(project), status);
  return {
    state: build.state,
    sentence: graphBuildSentence(build, graphIndexCommand(project), checkout),
    retryAfterMilliseconds: build.retryAfterMilliseconds,
  };
});

/**
 * The detached job that indexes a delivered commit: it adds a detached worktree of the commit, runs the graph index
 * there, and removes the worktree when it ends, fails or is interrupted. Its state directory keeps its process id, its
 * log and, when the index ended, its exit status. Arguments: repository, commit, worktree, state directory, executable,
 * then the executable's arguments.
 */
const deliveredCommitIndexScript = `repo=$1; commit=$2; worktree=$3; state=$4; exe=$5; shift 5
echo $$ > "$state/pid"
cleanup() { git -C "$repo" worktree remove --force "$worktree" >/dev/null 2>&1; rm -rf "$worktree"; git -C "$repo" worktree prune >/dev/null 2>&1; }
trap cleanup EXIT
code=1
if git -C "$repo" worktree add --detach "$worktree" "$commit" > "$state/index.log" 2>&1; then
  (cd "$worktree" && exec "$exe" "$@") >> "$state/index.log" 2>&1 &
  child=$!
  trap 'kill "$child" 2>/dev/null; wait "$child"; exit 130' HUP INT TERM
  wait "$child"
  code=$?
fi
echo "$code" > "$state/exit.tmp" && mv "$state/exit.tmp" "$state/exit"
`;

/** The time a requested job may take to record its process id before a retry treats it as gone. */
const deliveredCommitJobStartMilliseconds = 30_000;

/** The number of times a job refused by builder admission (exit status 75) is started again. */
const deliveredCommitAdmissionRetries = 3;

export type DeliveredCommitGraphJob =
  | {readonly state: 'started' | 'live'; readonly statusPath: string; readonly retryAfterMilliseconds: number}
  | {readonly state: 'done'; readonly statusPath: string}
  | {readonly state: 'failed'; readonly reason: string; readonly statusPath: string}
  | {readonly state: 'unavailable'};

const deliveredJob = (job: DeliveredCommitGraphJob): DeliveredCommitGraphJob => job;

/**
 * Make sure one detached job indexes `commit` of `repo` in a temporary worktree, so a delivered closeout does not wait
 * for a manual index. One job exists per repository, commit and project: a retry reuses a running job and reports a
 * finished or failed one, and it never starts a second job for the same commit. A job whose process is gone before it
 * recorded an exit status was interrupted; its worktree is removed here and it is reported as failed. A source build or
 * a platform without `sh` starts no job. A process id is checked for presence only, so a reused id reads as live.
 */
export const warmWorkflowDeliveredCommitGraph = Effect.fn('workflowAutomation.warmDeliveredCommitGraph')(
  function* (config: RuntimeConfig, repo: string, project: string | undefined, commit: string) {
    const system = yield* SystemInfo;
    if (!isStandaloneThreadnoteBuild() || system.platform === 'win32') return deliveredJob({state: 'unavailable'});
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(
      config.agentContextHome,
      'runtime',
      'graph-delivered',
      Effect2Pipe(sha256HexSync(`${repo}\0${commit}\0${project ?? ''}`), EffectString.slice(0, 32)),
    );
    const statusPath = path.join(directory, 'index.log');
    const worktree = path.join(directory, 'worktree');
    const read = (name: string) =>
      fs.readFileString(path.join(directory, name)).pipe(
        Effect.map(EffectString.trim),
        Effect.orElseSucceed(() => undefined),
      );
    const live = deliveredJob({state: 'live', statusPath, retryAfterMilliseconds: workflowGraphRetryMilliseconds});
    // Exit status 75 means builder admission gave the work to another builder of this repository. The job's own trap
    // removed its worktree; clear its claim so a later retry starts a new job, at most `deliveredCommitAdmissionRetries`
    // times, because 75 also reports a demand lock that will not become available.
    const ended = Effect.fn('workflowAutomation.deliveredCommitJobEnded')(function* (exit: string) {
      if (exit === '0') return deliveredJob({state: 'done', statusPath});
      const retries = Number((yield* read('admission-retries')) ?? '0');
      if (exit === '75' && retries < deliveredCommitAdmissionRetries) {
        // Only the caller whose rename succeeds clears the claim; a concurrent caller reuses the outcome.
        const consumed = yield* fs.rename(path.join(directory, 'exit'), path.join(directory, 'exit.consumed')).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (!consumed) return live;
        yield* fs.writeFileString(path.join(directory, 'admission-retries'), String(retries + 1));
        for (const name of ['pid', 'requested']) yield* fs.remove(path.join(directory, name), {force: true});
        return live;
      }
      return deliveredJob({
        state: 'failed',
        reason:
          exit === '130'
            ? 'the background index stopped before it finished'
            : exit === '75'
              ? 'another index of this repository held builder admission on each attempt'
              : `the background index exited with status ${exit}`,
        statusPath,
      });
    });
    const exit = yield* read('exit');
    if (exit !== undefined) return yield* ended(exit);
    const pid = Number(yield* read('pid'));
    const now = yield* Clock.currentTimeMillis;
    if (Number.isInteger(pid) && pid > 0) {
      const alive = yield* Effect.try(() => runtimeAssertProcessExistsSync(pid)).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (alive) return live;
    } else {
      const requested = Number(yield* read('requested'));
      if (!Number.isFinite(requested))
        return yield* startDeliveredCommitJob(config, repo, project, commit, directory, worktree, statusPath, now);
      if (now - requested < deliveredCommitJobStartMilliseconds) return live;
    }
    // The process is gone. It may have written its status just before it exited; otherwise it was interrupted.
    const late = yield* read('exit');
    if (late !== undefined) return yield* ended(late);
    yield* removeDeliveredCommitWorktree(repo, worktree);
    yield* fs.writeFileString(path.join(directory, 'exit'), '130', {flag: 'wx'}).pipe(Effect.ignoreCause);
    return yield* ended((yield* read('exit')) ?? '130');
  },
  // Any failure to read or start the job leaves the manual command as the way forward.
  Effect.catchCause(() => Effect.succeed(deliveredJob({state: 'unavailable'}))),
);

const removeDeliveredCommitWorktree = Effect.fn('workflowAutomation.removeDeliveredCommitWorktree')(function* (
  repo: string,
  worktree: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* runCommandEffect('git', ['-C', repo, 'worktree', 'remove', '--force', worktree], {
    allowFailure: true,
    timeoutMs: 30_000,
  }).pipe(Effect.ignoreCause);
  yield* fs.remove(worktree, {recursive: true, force: true}).pipe(Effect.ignoreCause);
  yield* runCommandEffect('git', ['-C', repo, 'worktree', 'prune'], {allowFailure: true, timeoutMs: 30_000}).pipe(
    Effect.ignoreCause,
  );
});

const startDeliveredCommitJob = Effect.fn('workflowAutomation.startDeliveredCommitJob')(function* (
  config: RuntimeConfig,
  repo: string,
  project: string | undefined,
  commit: string,
  directory: string,
  worktree: string,
  statusPath: string,
  now: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  yield* fs.makeDirectory(directory, {recursive: true});
  // The exclusive write claims the job: a concurrent caller that loses the claim reuses the winner's job.
  const claimed = yield* fs.writeFileString(path.join(directory, 'requested'), String(now), {flag: 'wx'}).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!claimed)
    return deliveredJob({state: 'live', statusPath, retryAfterMilliseconds: workflowGraphRetryMilliseconds});
  const started = yield* runDetachedCommandEffect(
    '/bin/sh',
    [
      '-c',
      deliveredCommitIndexScript,
      'threadnote-delivered-index',
      repo,
      commit,
      worktree,
      directory,
      system.executablePath,
      ...graphIndexArgs(project),
    ],
    {
      env: {
        ...withoutGitEnvironment(system.environment()),
        THREADNOTE_HOME: config.agentContextHome,
        [CODE_GRAPH_BUILDER_ADMISSION_CLASS_ENV]: 'background',
      },
    },
  );
  if (!started) {
    yield* fs.remove(directory, {recursive: true, force: true}).pipe(Effect.ignoreCause);
    return deliveredJob({state: 'unavailable'});
  }
  return deliveredJob({
    state: 'started',
    statusPath,
    retryAfterMilliseconds: workflowGraphRetryMilliseconds,
  });
});

/** The plain-words state of the build, and the command to run first when no build will make the graph ready. */
const graphBuildSentence = (build: WorkflowGraphBuild, command: string, checkout: string) => {
  const run = `Run \`${command}\` in ${checkout} first.`;
  switch (build.state) {
    case 'live':
      return 'A background graph build runs for this checkout.';
    case 'repository':
      return `A graph build of this repository runs in another worktree or project scope. This checkout's build waits for it: retry in about ${Math.ceil(build.retryAfterMilliseconds / 1_000)} seconds.`;
    case 'started':
      return 'A background graph build started for this checkout.';
    case 'requested':
      return `A background graph build was requested less than 30 seconds ago, but it does not run now. If this repeats, run \`${command}\` in ${checkout} first.`;
    case 'failed':
      return `The last graph build for this checkout did not finish: ${build.reason}. ${run}`;
    case 'none':
      return `No graph build runs for this checkout. ${run}`;
  }
};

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
            message: `Graph evidence is not exact current: ${notReady}. ${graphBuildSentence(build, graphIndexCommand(project?.name), repo)}`,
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
                message: 'The graph evidence store is busy.',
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
  const build = yield* startWorkflowGraphBuild(config, input.checkout, indexArgs, observed.status);
  const warming =
    build.state === 'live' || build.state === 'repository' || build.state === 'started' || build.state === 'requested';
  if (input.policy === 'strict')
    return yield* WorkflowAutomationError.make({
      code: 'evidence-unavailable',
      message: `A strict run requires an already-published ready graph. ${graphBuildSentence(build, graphIndexCommand(project), input.checkout)} ${warming ? `Run \`threadnote graph status\` in ${input.checkout} to see when it is done, then retry.` : 'Then retry.'} No run was created.`,
      retryable: warming,
    });
});
