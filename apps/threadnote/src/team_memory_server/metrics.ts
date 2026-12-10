import {Array as EffectArray, Effect, Metric} from 'effect';
import {PrometheusMetrics} from 'effect/observability';
import {SystemInfo} from '@threadnote/platform/system';
import {TEAM_MEMORY_TOOL_NAMES} from '../mcp/toolset.js';

/**
 * Every label that a team memory metric may carry. Values are fixed enumerations: no label holds a URI, a query, a
 * project, a share-local path or memory text. `le` is the Prometheus histogram bucket label.
 */
export const TEAM_MEMORY_METRIC_LABELS = ['le', 'reason', 'result', 'route', 'status_class', 'tool'] as const;

export type TeamMemoryRoute = 'health' | 'mcp' | 'metrics' | 'other';
export type TeamMemoryToolResultClass = 'busy' | 'deadline' | 'error' | 'ok';
export type TeamMemorySessionRejection = 'cap';

type TeamMemoryToolName = (typeof TEAM_MEMORY_TOOL_NAMES)[number] | 'other';

const isTeamMemoryToolName = (name: string): name is (typeof TEAM_MEMORY_TOOL_NAMES)[number] =>
  EffectArray.some(TEAM_MEMORY_TOOL_NAMES, tool => tool === name);

const toolLabel = (name: string): TeamMemoryToolName => (isTeamMemoryToolName(name) ? name : 'other');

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

export interface TeamMemoryGaugeSnapshot {
  readonly recallQueued: number;
  readonly recallRunning: number;
  readonly sessions: number;
}

export interface TeamMemoryMetrics {
  readonly httpRequest: (route: TeamMemoryRoute, status: number) => Effect.Effect<void>;
  readonly toolCall: (tool: string, result: TeamMemoryToolResultClass, seconds: number) => Effect.Effect<void>;
  readonly recallRejected: Effect.Effect<void>;
  readonly recallFallback: Effect.Effect<void>;
  readonly sessionExpired: Effect.Effect<void>;
  readonly sessionRejected: (reason: TeamMemorySessionRejection) => Effect.Effect<void>;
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
          Metric.update(Metric.withAttributes(toolCalls, {result, tool: toolLabel(tool)}), 1),
          Metric.update(Metric.withAttributes(toolDuration, {tool: toolLabel(tool)}), seconds),
        ),
      ),
    recallRejected: inRegistry(Metric.update(Metric.withAttributes(recallRejected, {reason: 'queue-full'}), 1)),
    recallFallback: inRegistry(Metric.update(recallFallbacks, 1)),
    sessionExpired: inRegistry(Metric.update(sessionsExpired, 1)),
    sessionRejected: reason => inRegistry(Metric.update(Metric.withAttributes(sessionsRejected, {reason}), 1)),
    scrape: gauges =>
      Effect.gen(function* () {
        const usage = (yield* SystemInfo).memoryUsage();
        yield* Metric.update(recallRunning, gauges.recallRunning);
        yield* Metric.update(recallQueued, gauges.recallQueued);
        yield* Metric.update(sessionsActive, gauges.sessions);
        yield* Metric.update(residentMemory, usage.rss);
        yield* Metric.update(heapUsed, usage.heapUsed);
        return yield* PrometheusMetrics.format();
      }).pipe(inRegistry),
  };
}
