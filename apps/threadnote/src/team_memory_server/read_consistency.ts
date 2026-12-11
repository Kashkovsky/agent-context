import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Cause, Deferred, Duration, Effect, Option, Predicate} from 'effect';
import type {DerivedIndexRefreshOutcome} from '@threadnote/recall/mcp/refresh';
import {McpInput} from '../effect/ai/mcp.js';

/** A single-server recall waits this long for the index update of its `minSequence` batch. */
export const TEAM_MEMORY_RECALL_WAIT_MILLISECONDS = 5000;
const WAIT_SECONDS = TEAM_MEMORY_RECALL_WAIT_MILLISECONDS / 1000;

/** The description of the `minSequence` input of server recall. */
export const RECALL_MIN_SEQUENCE_DESCRIPTION = `Last write receipt sequence; waits up to ${WAIT_SECONDS} s for its index update`;

/**
 * The `minSequence` input of the server store reads (`read_context`, `list_context`). They read the store, which a
 * write changes before its receipt, so they are current at once; the server accepts the sequence so that a client can
 * pass its last receipt sequence to every read.
 */
export const storeReadMinSequenceInput = (
  server: boolean,
): {readonly minSequence?: ReturnType<typeof McpInput.integer>} =>
  server ? {minSequence: McpInput.integer('Last write receipt sequence; store reads are current', {minimum: 0})} : {};

/**
 * True when recall can find the batch: the lexical index followed it. Vectors may still wait (`unavailable` without an
 * embedding model, or a deferral after the lexical step); recall ranks lexically without them.
 */
const lexicalIndexed = (outcome: DerivedIndexRefreshOutcome) =>
  outcome.state === 'current' ||
  outcome.state === 'unavailable' ||
  (outcome.state === 'deferred' && outcome.lexicalPending !== true);

type Freshness = 'current' | 'stale';

/**
 * Single-server read consistency: which journal sequences the recall index includes. `read_context` and `list_context` read
 * the store, which a write changes before its receipt, so they are current at once and ignore `minSequence`. Recall
 * reads the index. Each tracked batch is unindexed until a lexical index update finishes that started after the batch
 * was registered: the batch registers after its store change, and the lexical update rebuilds from the whole store.
 * So an update that started earlier never marks a later batch indexed, whatever order the updates finish in. A
 * recall waits up to 5 seconds for its `minSequence` while an index update runs or the sequence is not given out yet;
 * when no update runs, waiting cannot help, so it answers at once with a staleness notice. The single server never rejects a
 * call because of `minSequence`.
 */
export const makeTeamMemoryReadConsistency = (lastSequence: () => number) => {
  const unindexed = new Set<number>();
  let running = 0;
  const waiters = new Set<{readonly minimum: number; readonly ready: Deferred.Deferred<Freshness>}>();

  /** The freshness of `minimum` now, or `undefined` while waiting can still change it. */
  const freshness = (minimum: number): Freshness | undefined => {
    if (minimum > lastSequence()) return undefined;
    for (const sequence of unindexed) if (sequence <= minimum) return running > 0 ? undefined : 'stale';
    return 'current';
  };

  const wake = Effect.suspend(() =>
    Effect.forEach(
      [...waiters],
      waiter => {
        const now = freshness(waiter.minimum);
        return now === undefined ? Effect.void : Deferred.succeed(waiter.ready, now);
      },
      {discard: true},
    ),
  );

  /**
   * Runs the index update of one journaled batch, after its store change. When the update finishes its lexical step,
   * it marks indexed this batch and every batch that was registered before it started. An update that fails, or is
   * deferred before the lexical step, leaves them unindexed until a later update finishes.
   */
  const track = <E, R>(sequence: number, update: Effect.Effect<DerivedIndexRefreshOutcome, E, R>) =>
    Effect.suspend(() => register(sequence)(update));

  /**
   * Registers one batch at once and returns its index update, for a caller that changes the store in a lock and runs
   * the update after it. The batch counts as an update that runs until the returned effect ends, so it must run. A
   * step that applies the sequences `first` to `sequence` together gives `first`: every sequence in the range is then
   * unindexed until the update finishes.
   */
  const register = (sequence: number, first = sequence) => {
    unindexed.add(Math.min(first, sequence));
    running += 1;
    return <E, R>(update: Effect.Effect<DerivedIndexRefreshOutcome, E, R>) =>
      Effect.suspend(() => {
        const covered = [...unindexed];
        return update.pipe(
          Effect.map((value): DerivedIndexRefreshOutcome | undefined => value),
          Effect.catchCauseIf(
            cause => !Cause.hasInterrupts(cause),
            cause =>
              Effect.as(
                Effect.logWarning(`Team memory index update of sequence ${sequence} failed.`, cause),
                undefined,
              ),
          ),
          Effect.tap(outcome =>
            Effect.sync(() => {
              if (outcome !== undefined && lexicalIndexed(outcome)) for (const done of covered) unindexed.delete(done);
            }),
          ),
          Effect.ensuring(
            Effect.suspend(() => {
              running -= 1;
              return wake;
            }),
          ),
        );
      });
  };

  /** `current` when the index includes `minSequence` within the wait, otherwise `stale`; it never fails. */
  const awaitSequence = (minSequence: number | undefined) =>
    Effect.gen(function* () {
      if (minSequence === undefined) return 'current' as const;
      const now = freshness(minSequence);
      if (now !== undefined) return now;
      const waiter = {minimum: minSequence, ready: yield* Deferred.make<Freshness>()};
      waiters.add(waiter);
      const reached = yield* Deferred.await(waiter.ready).pipe(
        Effect.timeoutOption(Duration.millis(TEAM_MEMORY_RECALL_WAIT_MILLISECONDS)),
        Effect.ensuring(Effect.sync(() => waiters.delete(waiter))),
      );
      return Option.getOrElse(reached, (): Freshness => 'stale');
    });

  return {
    awaitSequence,
    register,
    /** Answers the waiters again, for a caller whose `lastSequence` moved without a batch to track. */
    recheck: wake,
    track,
  };
};

export type TeamMemoryReadConsistency = ReturnType<typeof makeTeamMemoryReadConsistency>;

const staleNotice = (minSequence: number) =>
  `Staleness notice: the recall index did not include sequence ${minSequence} after a wait of at most ${WAIT_SECONDS} seconds, so these results can miss the newest memories. read_context returns the current memory by URI.`;

/** The parts of a tool result that a read notice changes. */
export interface ToolResultLike {
  readonly content: readonly unknown[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

/** Adds a text block and structured fields to a tool result; an error result is returned as it is. */
export const withNotice = <A extends ToolResultLike>(
  result: A,
  text: string,
  structured: Readonly<Record<string, unknown>>,
): A =>
  result.isError === true
    ? result
    : {
        ...result,
        content: [...result.content, {type: 'text' as const, text} satisfies CallToolResult['content'][number]],
        ...(Predicate.isObject(result.structuredContent)
          ? {structuredContent: {...result.structuredContent, ...structured}}
          : {}),
      };

/**
 * A single-server recall with an optional `minSequence`: it waits for the index update of that batch, then runs the recall
 * on the current index, with a staleness notice when the index did not include the batch.
 */
export const recallAtSequence = <A extends ToolResultLike, E, R>(
  consistency: Pick<TeamMemoryReadConsistency, 'awaitSequence'>,
  minSequence: number | undefined,
  recall: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const freshness = yield* consistency.awaitSequence(minSequence);
    const result = yield* recall;
    return freshness === 'current' || minSequence === undefined
      ? result
      : withNotice(result, staleNotice(minSequence), {indexFreshness: 'stale', minSequence});
  });
