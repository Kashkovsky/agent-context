import {Array as EffectArray, Clock, Effect, FileSystem, Metric, Option} from 'effect';
import {PrometheusMetrics} from 'effect/observability';
import {SystemInfo} from '@threadnote/platform/system';
import {TEAM_MEMORY_TOOL_NAMES} from '../mcp/toolset.js';

/**
 * Every label that a team memory metric may carry. Values are fixed enumerations: no label holds a URI, a query, a
 * project, a share-local path or memory text. `le` is the Prometheus histogram bucket label.
 */
export const TEAM_MEMORY_METRIC_LABELS = [
  'le',
  'push_result',
  'reason',
  'result',
  'route',
  'share',
  'status_class',
  'tool',
] as const;

export type TeamMemoryRoute = 'health' | 'mcp' | 'metrics' | 'notify' | 'other' | 'webhook';
export type TeamMemoryToolResultClass = 'busy' | 'deadline' | 'error' | 'ok';
export type TeamMemorySessionRejection = 'cap';
export type TeamMemoryPushResult = 'auth' | 'ok' | 'permanent' | 'rejected' | 'transient';

type TeamMemoryToolName = (typeof TEAM_MEMORY_TOOL_NAMES)[number] | 'other';

const isTeamMemoryToolName = (name: string): name is (typeof TEAM_MEMORY_TOOL_NAMES)[number] =>
  EffectArray.some(TEAM_MEMORY_TOOL_NAMES, tool => tool === name);

/** A tool name as a bounded label: a team memory tool, else `other`. */
export const teamMemoryToolLabel = (name: string): TeamMemoryToolName => (isTeamMemoryToolName(name) ? name : 'other');

const statusClass = (status: number) => `${Math.floor(status / 100)}xx`;

const httpRequests = Metric.counter('threadnote_http_requests_total', {
  description: 'HTTP requests by route and status class.',
  incremental: true,
});
const toolCalls = Metric.counter('threadnote_tool_calls_total', {
  description: 'MCP tool calls by tool and result class.',
  incremental: true,
});
const toolDuration = Metric.histogram('threadnote_tool_call_duration_seconds', {
  boundaries: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25, 50],
  description: 'MCP tool call duration by tool.',
});
const recallRunning = Metric.gauge('threadnote_recall_running', {description: 'Recalls that hold a permit.'});
const recallQueued = Metric.gauge('threadnote_recall_queued', {description: 'Recalls that wait for a permit.'});
const recallRejected = Metric.counter('threadnote_recall_rejected_total', {
  description: 'Recalls refused because the queue was full.',
  incremental: true,
});
const recallFallbacks = Metric.counter('threadnote_recall_semantic_fallback_total', {
  description: 'Recalls that returned lexical results after a semantic timeout.',
  incremental: true,
});
const sessionsActive = Metric.gauge('threadnote_mcp_sessions', {description: 'Open 2025 MCP sessions.'});
const sessionsExpired = Metric.counter('threadnote_mcp_sessions_expired_total', {
  description: 'Idle 2025 MCP sessions that expired.',
  incremental: true,
});
const sessionsRejected = Metric.counter('threadnote_mcp_sessions_rejected_total', {
  description: '2025 MCP session starts refused at the session cap.',
  incremental: true,
});
const residentMemory = Metric.gauge('threadnote_process_resident_memory_bytes', {
  description: 'Resident memory of the server process.',
});
const heapUsed = Metric.gauge('threadnote_process_heap_used_bytes', {description: 'JavaScript heap in use.'});
const updatesWithoutHash = Metric.counter('threadnote_memory_update_without_hash_total', {
  description: 'Durable updates of an existing memory that sent no expectedContentHash.',
  incremental: true,
});
const memoryConflicts = Metric.counter('threadnote_memory_conflict_total', {
  description: 'Durable writes rejected with memory-conflict.',
  incremental: true,
});
const sharePushes = Metric.counter('threadnote_share_push_total', {
  description: 'Share push attempts by share and result class.',
  incremental: true,
});
const shareTokenFailures = Metric.counter('threadnote_share_push_token_failures_total', {
  description: 'Share pushes that failed with 401 again after the immediate retry.',
  incremental: true,
});
const shareRebaseConflicts = Metric.counter('threadnote_share_rebase_conflicts_total', {
  description: 'Rebases that kept the remote version of a memory file and recorded a share conflict.',
  incremental: true,
});
const changeFeedUploads = Metric.counter('threadnote_change_feed_uploads_total', {
  description: 'Change feed upload passes by result.',
  incremental: true,
});
const snapshotPublishes = Metric.counter('threadnote_snapshots_total', {
  description: 'Snapshot publishes by result.',
  incremental: true,
});
const readerFollowFailures = Metric.counter('threadnote_reader_follow_failures_total', {
  description: 'Reader follows of the change feed that failed, for example a gap or a record of an unknown format.',
  incremental: true,
});
const shareStuck = Metric.gauge('threadnote_share_stuck', {description: '1 when the share is stuck, else 0.'});
const shareDegraded = Metric.gauge('threadnote_share_degraded', {description: '1 when the share is degraded, else 0.'});
const shareUnpushed = Metric.gauge('threadnote_share_unpushed_commits', {
  description: 'Local share commits that the remote does not have yet.',
});

const gitTokenFileAge = Metric.gauge('threadnote_git_token_file_age_seconds', {
  description: 'Seconds since the mounted Git token file changed; -1 when the file is missing or unreadable.',
});

export interface TeamMemoryShareGauge {
  readonly share: string;
  readonly state: 'degraded' | 'healthy' | 'stuck';
  readonly unpushedCommits: number;
}

export interface TeamMemoryGaugeSnapshot {
  readonly recallQueued: number;
  readonly recallRunning: number;
  readonly sessions: number;
  readonly shares?: readonly TeamMemoryShareGauge[];
  /** The writer only: the age of the configured Git token file, or -1 when it cannot be read. */
  readonly gitTokenFileAgeSeconds?: number;
}

export interface TeamMemoryMetrics {
  readonly httpRequest: (route: TeamMemoryRoute, status: number) => Effect.Effect<void>;
  readonly toolCall: (tool: string, result: TeamMemoryToolResultClass, seconds: number) => Effect.Effect<void>;
  readonly recallRejected: Effect.Effect<void>;
  readonly recallFallback: Effect.Effect<void>;
  readonly sessionExpired: Effect.Effect<void>;
  readonly sessionRejected: (reason: TeamMemorySessionRejection) => Effect.Effect<void>;
  readonly updateWithoutHash: Effect.Effect<void>;
  readonly memoryConflict: Effect.Effect<void>;
  readonly sharePush: (share: string, result: TeamMemoryPushResult) => Effect.Effect<void>;
  readonly shareTokenFailure: (share: string) => Effect.Effect<void>;
  readonly shareRebaseConflict: (share: string) => Effect.Effect<void>;
  readonly changeFeedUpload: (result: 'error' | 'ok') => Effect.Effect<void>;
  readonly snapshotPublish: (result: 'error' | 'ok') => Effect.Effect<void>;
  /** A scaled-deployment reader could not follow the change feed to its head. */
  readonly readerFollowFailure: Effect.Effect<void>;
  /** Creates the reader follow-failure counter at 0; a reader calls it at start, before any failure. */
  readonly readerFollowFailuresAtZero: Effect.Effect<void>;
  /** Updates the gauges from live state and returns the Prometheus exposition text. */
  readonly scrape: (gauges: TeamMemoryGaugeSnapshot) => Effect.Effect<string, never, SystemInfo>;
}

/** Keeps the server metrics in their own registry, so a scrape exposes only these allowlisted series. */
export function makeTeamMemoryMetrics(): TeamMemoryMetrics {
  const registry: Metric.MetricRegistry = new Map();
  const inRegistry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, Metric.MetricRegistry, registry);
  return {
    httpRequest: (route, status) =>
      inRegistry(Metric.update(Metric.withAttributes(httpRequests, {route, status_class: statusClass(status)}), 1)),
    toolCall: (tool, result, seconds) =>
      inRegistry(
        Effect.andThen(
          Metric.update(Metric.withAttributes(toolCalls, {result, tool: teamMemoryToolLabel(tool)}), 1),
          Metric.update(Metric.withAttributes(toolDuration, {tool: teamMemoryToolLabel(tool)}), seconds),
        ),
      ),
    recallRejected: inRegistry(Metric.update(Metric.withAttributes(recallRejected, {reason: 'queue-full'}), 1)),
    recallFallback: inRegistry(Metric.update(recallFallbacks, 1)),
    sessionExpired: inRegistry(Metric.update(sessionsExpired, 1)),
    sessionRejected: reason => inRegistry(Metric.update(Metric.withAttributes(sessionsRejected, {reason}), 1)),
    updateWithoutHash: inRegistry(Metric.update(updatesWithoutHash, 1)),
    memoryConflict: inRegistry(Metric.update(memoryConflicts, 1)),
    sharePush: (share, result) =>
      inRegistry(Metric.update(Metric.withAttributes(sharePushes, {push_result: result, share}), 1)),
    shareTokenFailure: share => inRegistry(Metric.update(Metric.withAttributes(shareTokenFailures, {share}), 1)),
    shareRebaseConflict: share => inRegistry(Metric.update(Metric.withAttributes(shareRebaseConflicts, {share}), 1)),
    changeFeedUpload: result => inRegistry(Metric.update(Metric.withAttributes(changeFeedUploads, {result}), 1)),
    snapshotPublish: result => inRegistry(Metric.update(Metric.withAttributes(snapshotPublishes, {result}), 1)),
    readerFollowFailure: inRegistry(Metric.update(readerFollowFailures, 1)),
    readerFollowFailuresAtZero: inRegistry(Metric.update(readerFollowFailures, 0)),
    scrape: gauges =>
      Effect.gen(function* () {
        const usage = (yield* SystemInfo).memoryUsage();
        yield* Metric.update(recallRunning, gauges.recallRunning);
        yield* Metric.update(recallQueued, gauges.recallQueued);
        yield* Metric.update(sessionsActive, gauges.sessions);
        yield* Metric.update(residentMemory, usage.rss);
        yield* Metric.update(heapUsed, usage.heapUsed);
        if (gauges.gitTokenFileAgeSeconds !== undefined)
          yield* Metric.update(gitTokenFileAge, gauges.gitTokenFileAgeSeconds);
        for (const share of gauges.shares ?? []) {
          const attributes = {share: share.share};
          yield* Metric.update(Metric.withAttributes(shareStuck, attributes), share.state === 'stuck' ? 1 : 0);
          yield* Metric.update(Metric.withAttributes(shareDegraded, attributes), share.state === 'degraded' ? 1 : 0);
          yield* Metric.update(Metric.withAttributes(shareUnpushed, attributes), share.unpushedCommits);
          // Adding 0 creates the counter series of a share at 0, so `increase()` sees its first event.
          yield* Metric.update(Metric.withAttributes(shareTokenFailures, attributes), 0);
          yield* Metric.update(Metric.withAttributes(shareRebaseConflicts, attributes), 0);
        }
        return yield* PrometheusMetrics.format();
      }).pipe(inRegistry),
  };
}

/** The environment variable that names the Git token file, for the credential helper and the age gauge. */
export const TEAM_MEMORY_GIT_TOKEN_FILE_ENV = 'THREADNOTE_GIT_TOKEN_FILE';
/** The token file path that the image and the credential helper use when the variable is not set. */
export const TEAM_MEMORY_DEFAULT_GIT_TOKEN_FILE = '/var/run/secrets/threadnote/git-token/token';

/**
 * The age in seconds of the Git token file from its modification time, or -1 when the file is missing or has no
 * modification time. External Secrets replaces the file every 30 minutes, so the age stays below 30 minutes when the
 * rotation works.
 */
export const gitTokenFileAgeSeconds = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* Effect.option(fs.stat(file));
    const modified = Option.flatMap(info, value => value.mtime);
    if (Option.isNone(modified)) return -1;
    const now = yield* Clock.currentTimeMillis;
    return Math.max(0, Math.floor((now - modified.value.getTime()) / 1000));
  });
