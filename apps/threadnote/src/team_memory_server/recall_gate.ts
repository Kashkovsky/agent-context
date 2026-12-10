import {Array as EffectArray, Clock, Effect, Predicate, Semaphore, String as EffectString} from 'effect';
import {McpRecallSemanticGateMode, RECALL_SEMANTIC_LEXICAL_FALLBACK_NOTICE} from '@threadnote/recall/semantic_scores';
import type {McpToolHandlerWrapper, McpToolResult} from '../effect/ai/mcp.js';
import type {TeamMemoryMetrics, TeamMemoryToolResultClass} from './metrics.js';

export const TEAM_MEMORY_BUSY_RETRY_AFTER_SECONDS = 2;

export type TeamMemoryFailureCode = 'busy' | 'deadline-exceeded';

/** A server refusal that a caller can retry. `failureCode` lets the production log label it. */
export function teamMemoryRetryResult(
  failureCode: TeamMemoryFailureCode,
  message: string,
  retryAfterSeconds: number,
): McpToolResult {
  return {
    content: [{type: 'text', text: `${message} Retry after ${retryAfterSeconds} seconds.`}],
    isError: true,
    structuredContent: {failureCode, retryAfterSeconds},
  };
}

export interface TeamMemoryRecallGateOptions {
  /** Recalls that run at the same time. */
  readonly concurrency: number;
  /** Recalls that may wait for a permit. One more is refused at once. */
  readonly queue: number;
  readonly retryAfterSeconds?: number;
}

export interface TeamMemoryRecallGate {
  /** Runs the recall under a permit, or returns a busy result at once when the queue is full. */
  readonly admit: <E, R>(recall: Effect.Effect<McpToolResult, E, R>) => Effect.Effect<McpToolResult, E, R>;
  readonly snapshot: Effect.Effect<{readonly running: number; readonly queued: number}>;
}

export const makeTeamMemoryRecallGate = Effect.fnUntraced(function* (
  options: TeamMemoryRecallGateOptions,
  onRejected: Effect.Effect<void> = Effect.void,
) {
  const permits = yield* Semaphore.make(options.concurrency);
  const retryAfterSeconds = options.retryAfterSeconds ?? TEAM_MEMORY_BUSY_RETRY_AFTER_SECONDS;
  let admitted = 0;
  let running = 0;
  const busy = teamMemoryRetryResult(
    'busy',
    'Threadnote team memory is busy: the recall queue is full.',
    retryAfterSeconds,
  );
  const admit = <E, R>(recall: Effect.Effect<McpToolResult, E, R>): Effect.Effect<McpToolResult, E, R> =>
    Effect.suspend(() => {
      if (admitted >= options.concurrency + options.queue) return Effect.as(onRejected, busy);
      admitted += 1;
      return permits
        .withPermits(1)(
          Effect.suspend(() => {
            running += 1;
            return recall.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  running -= 1;
                }),
              ),
            );
          }),
        )
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              admitted -= 1;
            }),
          ),
        );
    });
  return {
    admit,
    snapshot: Effect.sync(() => ({queued: admitted - running, running})),
  } satisfies TeamMemoryRecallGate;
});

/** True when a recall result carries the lexical fallback notice of a semantic timeout. */
export function hasSemanticFallbackNotice(result: McpToolResult): boolean {
  return EffectArray.some(
    result.content,
    item =>
      Predicate.isObject(item) &&
      'text' in item &&
      typeof item.text === 'string' &&
      EffectString.includes(RECALL_SEMANTIC_LEXICAL_FALLBACK_NOTICE)(item.text),
  );
}

const resultClass = (result: McpToolResult): TeamMemoryToolResultClass => {
  if (result.isError !== true) return 'ok';
  const structured = result.structuredContent;
  const code = Predicate.isObject(structured) && 'failureCode' in structured ? structured.failureCode : undefined;
  return code === 'busy' ? 'busy' : code === 'deadline-exceeded' ? 'deadline' : 'error';
};

export interface TeamMemoryToolWrapperOptions {
  readonly deadlineSeconds: number;
  readonly metrics: TeamMemoryMetrics;
  readonly recallGate: TeamMemoryRecallGate;
}

/**
 * `remember_context` is never stopped by the deadline. An interrupted write leaves its outcome unknown, and the
 * `memory_write_status` contract tells a caller never to resubmit a pending or unknown write, so a retry hint would be
 * unsafe. This only removes the deadline: a client abort or a gateway timeout can still interrupt the request fiber.
 * Phase P3 (writer pipeline with fast receipts) makes writes durable. `memory_write_status` only reads, so it keeps
 * the normal deadline.
 */
const TEAM_MEMORY_UNBOUNDED_TOOLS: readonly string[] = ['remember_context'];

/**
 * Bounds every team memory tool call: a deadline below the gateway limit for the read tools, the recall queue for
 * `recall_context`, the server mode of the semantic gate, and the request metrics.
 */
export function teamMemoryToolHandlerWrapper(options: TeamMemoryToolWrapperOptions): McpToolHandlerWrapper {
  return (name, handle) =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const serverHandle = Effect.provideService(handle, McpRecallSemanticGateMode, 'server');
      const admitted = name === 'recall_context' ? options.recallGate.admit(serverHandle) : serverHandle;
      // The deadline covers the queue wait too, so a queued recall still answers before the gateway limit. The
      // interruption waits for uninterruptible cleanup in the handler, so a call can still end a little after it.
      const result = yield* EffectArray.contains(TEAM_MEMORY_UNBOUNDED_TOOLS, name)
        ? admitted
        : admitted.pipe(
            Effect.timeoutOrElse({
              duration: options.deadlineSeconds * 1000,
              orElse: () =>
                Effect.succeed(
                  teamMemoryRetryResult(
                    'deadline-exceeded',
                    `Threadnote team memory stopped ${name} at its ${options.deadlineSeconds}-second deadline.`,
                    TEAM_MEMORY_BUSY_RETRY_AFTER_SECONDS,
                  ),
                ),
            }),
          );
      const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
      yield* options.metrics.toolCall(name, resultClass(result), seconds);
      if (name === 'recall_context' && hasSemanticFallbackNotice(result)) yield* options.metrics.recallFallback;
      return result;
    });
}
