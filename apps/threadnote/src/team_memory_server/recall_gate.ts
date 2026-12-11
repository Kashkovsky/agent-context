import {Array as EffectArray, Clock, Effect, Option, Predicate, Semaphore, String as EffectString} from 'effect';
import {McpRecallSemanticGateMode, RECALL_SEMANTIC_LEXICAL_FALLBACK_NOTICE} from '@threadnote/recall/semantic_scores';
import type {McpToolHandlerWrapper, McpToolResult} from '../effect/ai/mcp.js';
import {TeamMemoryServerReads} from '../effect/share/lock.js';
import type {TeamMemoryMetrics, TeamMemoryToolResultClass} from './metrics.js';
import {recordTeamMemoryToolOutcome} from './request_log.js';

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
  /** The shares among the named ones that are `stuck`; a recall that returns their memories gets a notice. */
  readonly stuckShares?: (sharedPaths: readonly string[]) => Effect.Effect<readonly string[]>;
}

const SHARED_MEMORY_PATH = /memories\/shared\/[a-z0-9][a-z0-9._-]*\//gu;

/** Adds one notice for each `stuck` share whose memories the recall returned. Reads of a stuck share still work. */
const withStuckShareNotices = (
  result: McpToolResult,
  stuckShares: NonNullable<TeamMemoryToolWrapperOptions['stuckShares']>,
) =>
  Effect.gen(function* () {
    if (result.isError === true) return result;
    const text = JSON.stringify([result.content, result.structuredContent ?? null]);
    const stuck = yield* stuckShares([
      ...new Set(Option.getOrElse(EffectString.match(SHARED_MEMORY_PATH)(text), () => [])),
    ]);
    if (stuck.length === 0) return result;
    const structured = Predicate.isObject(result.structuredContent) ? result.structuredContent : {};
    return {
      ...result,
      content: [
        ...result.content,
        ...EffectArray.map(stuck, share => ({
          type: 'text' as const,
          text: `Notice: share ${share} is stuck. Its memories are readable, but its recent writes are not in Git yet and new writes to it are refused.`,
        })),
      ],
      structuredContent: {
        ...structured,
        shareNotices: EffectArray.map(stuck, share => ({share, shareHealth: 'stuck'})),
      },
    } satisfies McpToolResult;
  });

/**
 * Bounds every team memory tool call: a deadline below the gateway limit for the read tools, the recall queue for
 * `recall_context`, the server mode of the semantic gate, the request metrics, and the outcome in the request log.
 */
export function teamMemoryToolHandlerWrapper(options: TeamMemoryToolWrapperOptions): McpToolHandlerWrapper {
  return (name, handle) =>
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      // Server reads skip the shared sync before read: the writer holds the data-home lock and owns the shares.
      const serverHandle = handle.pipe(
        Effect.provideService(McpRecallSemanticGateMode, 'server'),
        Effect.provideService(TeamMemoryServerReads, true),
      );
      const admitted = name === 'recall_context' ? options.recallGate.admit(serverHandle) : serverHandle;
      // The deadline covers the queue wait too, so a queued recall still answers before the gateway limit. The
      // interruption waits for uninterruptible cleanup in the handler, so a call can still end a little after it.
      // Every tool has the deadline, `remember_context` too: a server write commits inside an uninterruptible share
      // lock section and returns its receipt after the fsync, and a same-content retry makes no new commit and
      // returns the original sequence (with the same keyword arguments too). A same-content handoff retry returns
      // its original sequence when it names the stored handoff with replaceUri; without it, the handoff write
      // answers that the handoff already exists. The message says so.
      const bounded = admitted.pipe(
        Effect.timeoutOrElse({
          duration: options.deadlineSeconds * 1000,
          orElse: () =>
            Effect.succeed(
              teamMemoryRetryResult(
                'deadline-exceeded',
                name === 'remember_context'
                  ? `Threadnote team memory stopped remember_context at its ${options.deadlineSeconds}-second deadline. The write may be stored. Sending the same durable write again is safe and returns its receipt. To send a handoff again, pass replaceUri with its memory URI; without it, a stored handoff answers that it already exists.`
                  : `Threadnote team memory stopped ${name} at its ${options.deadlineSeconds}-second deadline.`,
                TEAM_MEMORY_BUSY_RETRY_AFTER_SECONDS,
              ),
            ),
        }),
      );
      const result =
        name === 'recall_context' && options.stuckShares !== undefined
          ? yield* Effect.flatMap(bounded, recalled => withStuckShareNotices(recalled, options.stuckShares!))
          : yield* bounded;
      const seconds = ((yield* Clock.currentTimeMillis) - started) / 1000;
      yield* options.metrics.toolCall(name, resultClass(result), seconds);
      yield* recordTeamMemoryToolOutcome(name, result);
      if (name === 'recall_context' && hasSemanticFallbackNotice(result)) yield* options.metrics.recallFallback;
      return result;
    });
}
