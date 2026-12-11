import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Cause, Deferred, Duration, Effect, Option, Predicate} from 'effect';
import {parseMemoryDocument} from '@threadnote/memory/document';
import type {DerivedIndexRefreshOutcome} from '@threadnote/recall/mcp/refresh';
import {ResourceStore} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/workspace/manifest';
import {teamMemoryHandoffsRoot} from './snapshots.js';

/** A phase 1 recall waits this long for the index update of its `minSequence` batch. */
export const TEAM_MEMORY_RECALL_WAIT_MILLISECONDS = 5000;

export interface TeamMemoryReadConsistencyOptions {
  /** The last sequence of the write journal. */
  readonly lastSequence: () => number;
  readonly waitMilliseconds?: number;
}

/**
 * True when recall can find the batch: the lexical index followed it. Vectors may still wait (`unavailable` without an
 * embedding model, or a deferral after the lexical step); recall ranks lexically without them.
 */
const lexicalIndexed = (outcome: DerivedIndexRefreshOutcome) =>
  outcome.state === 'current' ||
  outcome.state === 'unavailable' ||
  (outcome.state === 'deferred' && outcome.lexicalPending !== true);

/**
 * Phase 1 read consistency: which journal sequences the recall index includes. `read_context` and `list_context` read
 * the store, which a write changes before its receipt, so they are current at once and ignore `minSequence`. Recall
 * reads the index. A batch is unindexed until its lexical index update finishes. A later update that finishes covers
 * every earlier batch, because it rebuilds from a store that has them. A sequence that the journal has not given out
 * yet is not indexed. A recall waits up to 5 seconds for its `minSequence` and then answers from the current index;
 * phase 1 never rejects a call because of `minSequence`.
 */
export const makeTeamMemoryReadConsistency = (options: TeamMemoryReadConsistencyOptions) => {
  const unindexed = new Set<number>();
  const waiters = new Set<{readonly minimum: number; readonly ready: Deferred.Deferred<void>}>();
  const wait = Duration.millis(options.waitMilliseconds ?? TEAM_MEMORY_RECALL_WAIT_MILLISECONDS);

  const indexed = (minimum: number) => {
    if (minimum > options.lastSequence()) return false;
    for (const sequence of unindexed) if (sequence <= minimum) return false;
    return true;
  };

  const wake = Effect.suspend(() =>
    Effect.forEach(
      [...waiters],
      waiter => (indexed(waiter.minimum) ? Deferred.succeed(waiter.ready, undefined) : Effect.void),
      {discard: true},
    ),
  );

  /**
   * Runs the index update of one journaled batch. The batch counts as unindexed until its lexical index update
   * finishes; an update that fails, or is deferred before the lexical step, leaves it unindexed until a later update
   * finishes.
   */
  const track = <E, R>(sequence: number, update: Effect.Effect<DerivedIndexRefreshOutcome, E, R>) =>
    Effect.gen(function* () {
      unindexed.add(sequence);
      const outcome = yield* update.pipe(
        Effect.map((value): DerivedIndexRefreshOutcome | undefined => value),
        Effect.catchCauseIf(
          cause => !Cause.hasInterrupts(cause),
          cause =>
            Effect.as(Effect.logWarning(`Team memory index update of sequence ${sequence} failed.`, cause), undefined),
        ),
      );
      if (outcome !== undefined && lexicalIndexed(outcome))
        for (const pending of [...unindexed]) if (pending <= sequence) unindexed.delete(pending);
      yield* wake;
      return outcome;
    });

  /** `current` when the index includes `minSequence` within the wait, otherwise `stale`; it never fails. */
  const awaitSequence = (minSequence: number | undefined) =>
    Effect.gen(function* () {
      if (minSequence === undefined || indexed(minSequence)) return 'current' as const;
      const waiter = {minimum: minSequence, ready: yield* Deferred.make<void>()};
      waiters.add(waiter);
      const reached = yield* Deferred.await(waiter.ready).pipe(
        Effect.timeoutOption(wait),
        Effect.ensuring(Effect.sync(() => waiters.delete(waiter))),
      );
      return Option.isSome(reached) ? ('current' as const) : ('stale' as const);
    });

  return {awaitSequence, indexed, track};
};

export type TeamMemoryReadConsistency = ReturnType<typeof makeTeamMemoryReadConsistency>;

const staleNotice = (minSequence: number) =>
  `Staleness notice: the recall index did not include sequence ${minSequence} within 5 seconds, so these results can miss the newest memories. read_context returns the current memory by URI.`;

/** The parts of a tool result that a read notice changes. */
interface ToolResultLike {
  readonly content: readonly unknown[];
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
}

/** Adds a text block and structured fields to a tool result; an error result is returned as it is. */
const withNotice = <A extends ToolResultLike>(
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
 * A phase 1 recall with an optional `minSequence`: it waits for the index update of that batch, then runs the recall
 * on the current index, with a staleness notice when the wait ended first.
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

/** The URI of the active server handoff of a project and a topic (a branch name or a run ID). */
export const serverHandoffUri = (user: string, project: string, topic: string) =>
  `${teamMemoryHandoffsRoot(user)}/active/${uriSegment(project)}/${uriSegment(topic)}.md`;

/**
 * The active server handoff whose project and topic equal `project` and `handoffScope` exactly (decision
 * D-HANDOFF-TOPIC: one active handoff per project and scope), or `undefined`.
 */
export const readScopedServerHandoff = (
  runtime: {readonly account: string; readonly agentContextHome: string; readonly user: string},
  project: string,
  handoffScope: string,
) =>
  Effect.gen(function* () {
    const store = yield* ResourceStore;
    const uri = serverHandoffUri(runtime.user, project, handoffScope);
    const content = yield* store
      .read({account: runtime.account, home: runtime.agentContextHome, user: runtime.user}, uri)
      .pipe(Effect.option);
    if (Option.isNone(content)) return undefined;
    const record = parseMemoryDocument(uri, content.value);
    return record?.metadata.kind === 'handoff' &&
      record.metadata.status === 'active' &&
      record.metadata.project === project &&
      record.metadata.topic === handoffScope
      ? uri
      : undefined;
  });

/** Adds the scoped handoff pointer to a server recall result. */
export const withScopedHandoff = <A extends ToolResultLike>(result: A, handoffUri: string | undefined): A =>
  handoffUri === undefined
    ? result
    : withNotice(result, `Active handoff for this project and handoffScope (unread pointer): ${handoffUri}`, {
        handoff: {uri: handoffUri},
      });
