import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
  Array as EffectArray,
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Queue,
  type Scope,
  String as EffectString,
} from 'effect';
import {memoryRecordCallerContentHash} from '@threadnote/memory/content-hash';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {
  type DerivedIndexRefreshOutcome,
  refreshRecallDerivedIndexesAfterCanonicalMutation,
} from '@threadnote/recall/mcp/refresh';
import {ResourceStore} from '@threadnote/store/resource-store';
import {
  makeShareWriteLocks,
  type SharedMemoryServerMode,
  type ShareWriteLock,
  ShareWriteRefused,
} from '../effect/share/lock.js';
import {
  isSharedWorktreeDiverged,
  ShareWorktreeFileFsync,
  ShareWorktreeRefuseMissingTracked,
  writeSharedWorktreeFile,
} from '../share/git.js';
import type {applySharedWorktreeFilesToCanonicalStore} from '../share/sync.js';
import type {ShareRuntime} from '../types.js';
import {
  makeTeamMemoryConflictStore,
  type TeamMemoryConflictSummary,
  type TeamMemoryServerConflict,
} from './conflicts.js';
import {
  type Lane,
  lines,
  makeDefaultShareGitRunner,
  sameContent,
  MAX_UNRESOLVED_FILES,
  OWNED_MEMORY_DIRECTORY,
  OWNED_MEMORY_PATH,
  type ShareGitRunner,
  parseGitSha,
  teamMemoryContentDigest,
  type UnresolvedRemoteReason,
} from './lane.js';
import type {TeamMemoryMetrics, TeamMemoryPushResult, TeamMemoryShareGauge} from './metrics.js';
import {
  DEFAULT_PUSH_BACKOFF,
  DEFAULT_PUSH_BATCH_WINDOW_MILLISECONDS,
  makePushLane,
  type PushBackoff,
  type PushBackoffSleep,
} from './push_lane.js';
import {makeTeamMemoryHandoffJournal} from './handoffs.js';
import {makeTeamMemoryReadConsistency} from './read_consistency.js';
import {makeLane, makeLaneReconciler, pendingCommit, type TeamMemoryRetryFailureCause, wakeLane} from './reconcile.js';
import {TEAM_MEMORY_INDEX_PENDING_GUIDANCE} from './recall_gate.js';
import {makeShareRefreshQueue} from './refresh_queue.js';
import {routeDurableWrite, shareProjects, type DurableWriteRouteInput} from './routing.js';
import {
  DEFAULT_SHARE_HEALTH_LIMITS,
  evaluateShareHealth,
  type ShareHealth,
  type ShareHealthLimits,
  type ShareHealthState,
} from './share_health.js';
import {
  makeTeamMemoryWriteJournal,
  teamMemoryOperationSequence,
  type TeamMemoryWriteAppend,
  type TeamMemoryWriteJournal,
  type TeamMemoryWriteRecord,
} from './write_journal.js';

export {makeDefaultShareGitRunner, type ShareGitRunner, teamMemoryContentDigest} from './lane.js';
export {
  classifyPushFailure,
  DEFAULT_PUSH_BACKOFF,
  DEFAULT_PUSH_BATCH_WINDOW_MILLISECONDS,
  type PushBackoff,
  type PushBackoffSleep,
  type PushFailureClass,
} from './push_lane.js';
export type {TeamMemoryRetryFailureCause} from './reconcile.js';

/** The retry hint of a `share-refreshing` refusal: the store follow is local work. */
const SHARE_REFRESHING_RETRY_AFTER_MILLISECONDS = 2000;

/** The retry hint of a `share-starting` refusal: config onboarding runs every 15 seconds. */
const SHARE_STARTING_RETRY_AFTER_MILLISECONDS = 15_000;

/** What volume recovery did with one durable memory; see `restoreDurable`. */
export type TeamMemoryRestoreOutcome = 'committed' | 'conflict' | 'in-git' | 'not-served' | 'retry';

/** Volume recovery looks for a restored version in this many commits of the memory file. */
const RESTORE_HISTORY_COMMITS = 200;

/**
 * `settled` is an older write whose record left memory: a durable write in Git, or a stored or replaced handoff.
 * `lost` is a write of a lost writer volume whose batch never reached the change feed.
 */
export type TeamMemoryOperationState = 'conflict' | 'lost' | 'pending' | 'pushed' | 'settled' | 'stored' | 'stuck';

export interface TeamMemoryWriterShare {
  readonly id: string;
  readonly worktree: string;
}

export interface TeamMemoryWriterOptions {
  readonly runtime: ShareRuntime;
  readonly shares: readonly TeamMemoryWriterShare[];
  readonly metrics: Pick<
    TeamMemoryMetrics,
    'memoryConflict' | 'sharePush' | 'shareRebaseConflict' | 'shareTokenFailure' | 'updateWithoutHash'
  >;
  readonly git?: ShareGitRunner;
  readonly batchWindowMilliseconds?: number;
  readonly backoff?: PushBackoff;
  /** Test hook: the wait of a push backoff. Production sleeps on the clock. */
  readonly backoffSleep?: PushBackoffSleep;
  readonly healthLimits?: ShareHealthLimits;
  /**
   * Test hook: the debounce window of the share refresh queue. The writer Git integration test sets a window that
   * never ends, so the refresh that an operator retry queues cannot race the push lane rebase that it checks.
   */
  readonly refreshDebounceMilliseconds?: number;
  /** True when volume recovery still waits to bring this write of the lost volume into Git. */
  readonly restoredPending?: (sequence: number) => boolean;
  /** True when volume recovery gave up this restored write of the lost volume because its share left the config. */
  readonly restoredDropped?: (sequence: number) => boolean;
  /** True when volume recovery still waits to bring this memory file of a share into Git. */
  readonly restoredPendingPath?: (share: string, path: string) => boolean;
  /**
   * The recall index update after a server write. Production refreshes the derived recall indexes for the changed
   * URIs; tests can control it.
   */
  readonly indexUpdate?: (uris: readonly string[]) => Effect.Effect<DerivedIndexRefreshOutcome>;
}

export interface TeamMemoryShareStatus {
  readonly share: string;
  readonly state: ShareHealthState;
  readonly reason?: ShareHealth['reason'];
  readonly unpushedCommits: number;
  /** The age of the oldest unpushed commit, in whole seconds, counted from the writer start at most. */
  readonly oldestUnpushedAgeSeconds?: number;
  /** The class of the last push attempt. */
  readonly lastPushResult?: TeamMemoryPushResult;
  /** When the backoff wait after a failed push ends, in epoch milliseconds. */
  readonly retryAt?: number;
  /** Memory files that a crash left uncommitted and that the operator must check, at most 20; empty when unchecked. */
  readonly unresolvedFiles?: readonly string[];
  /** The count of all such files. */
  readonly unresolvedFilesTotal?: number;
  /**
   * Files in Git that the server store cannot load, at most 20, with a bounded reason. Reads serve the last good
   * store copy of each, and writes to them fail with `remote-file-unresolved`.
   */
  readonly unresolvedRemoteFiles?: readonly {readonly path: string; readonly reason: UnresolvedRemoteReason}[];
  /** The count of all such files. */
  readonly unresolvedRemoteFilesTotal?: number;
  /** What the operator does next, for an unhealthy share that needs the operator. */
  readonly operatorHint?: string;
}

/** A local version of a memory file that a rebase conflict replaced with the remote version. */
export type TeamMemoryShareConflict = TeamMemoryServerConflict;

/** The bounded conflict listing of one share: the newest summaries and the total count. */
export interface TeamMemoryShareConflictList {
  readonly conflicts: readonly TeamMemoryConflictSummary[];
  readonly total: number;
}

interface WriteCall {
  record?: TeamMemoryWriteRecord;
  update: boolean;
  /** A commit exists, but no journal record names it yet. */
  committedWithoutRecord: boolean;
  /** The write committed content that Git did not have, for example after a crash before the commit. */
  recovered: boolean;
  /** An unchanged write found that Git holds other content than the store; Git wins. */
  conflict?: {readonly contentHash?: string; readonly deleted: boolean; readonly sequence?: number};
  /** The shared write refused to replace a worktree file that differs from the store. */
  diverged: boolean;
  /** Files whose native store copy must follow Git after the share lock is released. */
  refresh: string[];
  /** The unchanged-write settle failed. */
  settleFailed: boolean;
  /** The share refused the write while its store follows Git; nothing was written. */
  refreshing: boolean;
  /** The share refused the write because Git holds a version of its memory that the store cannot load. */
  unresolvedRemote?: {readonly memoryUri: string; readonly reason: UnresolvedRemoteReason};
}

const structuredOf = (result: CallToolResult): Readonly<Record<string, unknown>> =>
  Predicate.isObject(result.structuredContent) ? result.structuredContent : {};

/** A server error result with a bounded `failureCode`, so the client and the production log can classify it. */
export function teamMemoryWriteFailure(
  failureCode: string,
  message: string,
  details: Readonly<Record<string, unknown>> = {},
): CallToolResult {
  return {content: [{type: 'text', text: message}], isError: true, structuredContent: {...details, failureCode}};
}

const withFailureCode = (result: CallToolResult, failureCode: string): CallToolResult => {
  const structured = structuredOf(result);
  return typeof structured.failureCode === 'string'
    ? result
    : {...result, structuredContent: {...structured, failureCode}};
};

/**
 * The team memory writer. A durable write takes its share lock, commits locally, fsyncs, journals a sequence, and
 * returns a receipt; one pipeline fiber per share pushes the commits later in batches, with classified retries (see
 * `push_lane.ts`). Shares never wait for each other: each has its own lock, queue and fiber, and the journal append
 * is the only step that all writes share. The pipeline fibers live in the current scope.
 */
export const makeTeamMemoryWriter = Effect.fnUntraced(function* (options: TeamMemoryWriterOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | ResourceStore
    | Effect.Services<ReturnType<typeof applySharedWorktreeFilesToCanonicalStore>>
    | Effect.Services<ReturnType<typeof writeSharedWorktreeFile>>
  >();
  const git = options.git ?? (yield* makeDefaultShareGitRunner());
  const journal: TeamMemoryWriteJournal = yield* makeTeamMemoryWriteJournal(options.runtime.agentContextHome);
  const conflicts = yield* makeTeamMemoryConflictStore(options.runtime.agentContextHome);
  const backoff = options.backoff ?? DEFAULT_PUSH_BACKOFF;
  const limits = options.healthLimits ?? DEFAULT_SHARE_HEALTH_LIMITS;
  const storeLocation = {
    account: options.runtime.account,
    home: options.runtime.agentContextHome,
    user: options.runtime.user,
  };
  const dependencies = {
    conflicts,
    git,
    journal,
    metrics: options.metrics,
    runtime: options.runtime,
    services,
    ...(options.restoredPendingPath === undefined ? {} : {restoredPendingPath: options.restoredPendingPath}),
  };
  const reconciler = yield* makeLaneReconciler(dependencies);
  const pushLane = makePushLane(dependencies, reconciler, {
    backoff,
    batchWindowMilliseconds: options.batchWindowMilliseconds ?? DEFAULT_PUSH_BATCH_WINDOW_MILLISECONDS,
    ...(options.backoffSleep === undefined ? {} : {backoffSleep: options.backoffSleep}),
  });
  const locks = makeShareWriteLocks();
  const lanes = new Map<string, Lane>();
  const readConsistency = makeTeamMemoryReadConsistency(() => journal.lastSequence());
  const handoffJournal = yield* makeTeamMemoryHandoffJournal(options.runtime.agentContextHome, journal);
  const indexUpdate =
    options.indexUpdate ??
    ((uris: readonly string[]) =>
      refreshRecallDerivedIndexesAfterCanonicalMutation(options.runtime, uris).pipe(Effect.provideContext(services)));

  /**
   * The index update of one journaled batch, after its store change and outside the share lock. Server writes defer
   * their own refresh to it, so the read consistency tracker knows when recall includes the batch.
   */
  const indexBatch = (sequence: number, uris: readonly string[]) =>
    readConsistency.track(sequence, indexUpdate(EffectArray.dedupe(uris)));

  /**
   * A blocked index update adds a warning; the write itself succeeded. A remote agent cannot run local commands, so
   * the warning gives server guidance instead of the laptop repair command.
   */
  const withIndexWarning = (
    result: CallToolResult,
    outcome: DerivedIndexRefreshOutcome | undefined,
    uri: string,
  ): CallToolResult =>
    outcome?.state !== 'blocked'
      ? result
      : {
          ...result,
          content: [
            ...result.content,
            {
              type: 'text' as const,
              text: `Memory committed at ${uri}; lexical recall is pending. ${TEAM_MEMORY_INDEX_PENDING_GUIDANCE} Read the existing record instead of creating it again.`,
            },
          ],
          structuredContent: {...structuredOf(result), recallReadiness: 'lexical-pending'},
        };

  /**
   * Journals the handoff records of one batch, after their store change, with the handoff URIs that an earlier batch
   * left pending, then runs its index update; `undefined` when there was nothing to journal.
   */
  const journalBatch = (entries: readonly (TeamMemoryWriteAppend & {readonly kind: 'handoff'})[]) =>
    Effect.gen(function* () {
      const batch = yield* handoffJournal.append(entries);
      if (batch === undefined) return undefined;
      return {outcome: yield* indexBatch(batch.sequence, batch.uris), sequence: batch.sequence};
    });
  const scope = yield* Effect.scope;

  const healthOf = (lane: Lane, now: number) =>
    evaluateShareHealth(
      {
        oldestPendingAt: lane.pending[0]?.at,
        pendingCommits: lane.pending.length,
        permanentFailure: lane.permanentFailure,
        recovering: lane.recovering,
        retrying: lane.retrying,
        storeSync: lane.storeSync === undefined ? undefined : {since: lane.storeSync.since},
        uncheckedFiles: lane.unresolvedFiles === undefined,
        unresolvedFiles: lane.unresolvedFiles !== undefined && lane.unresolvedFiles.length > 0,
        unresolvedRemoteFiles: lane.unresolvedRemote.size > 0,
      },
      now,
      limits,
    );

  const relativePathOf = (lane: Lane, uri: string) =>
    EffectString.startsWith(`${lane.root}/`)(uri) ? EffectString.slice(lane.root.length + 1)(uri) : undefined;

  /**
   * The journal record of content that Git has. A new commit gets a new record. Without a new commit, Git already
   * had the content: the last record of the URI is reused when it names the same content, so a retry returns
   * the original sequence; otherwise, for example after a crash between the commit and the journal append, the
   * content gets a committed record now. It is marked pushed at once when the share has no unpushed commits.
   */
  const recordFor = (lane: Lane, uri: string, relativePath: string, digest: string, committed: boolean) =>
    Effect.gen(function* () {
      const last = journal.lastWriteForUri(uri);
      if (!committed && last?.committed === true && last.digest === digest) return last;
      const record = yield* journal.append({
        committed: true,
        digest,
        kind: 'durable',
        path: relativePath,
        share: lane.share,
        uri,
      });
      if (!committed && lane.pending.length === 0) yield* journal.markPushed(lane.share, record.sequence);
      return record;
    });

  /**
   * Commits one memory file in the share lock. The shared worktree write already fsynced the file before its rename
   * and its directory after it (`ShareWorktreeFileFsync`), and Git fsyncs its objects (core.fsync).
   */
  const commitInLane =
    (lane: Lane, call: WriteCall, recovery = false) =>
    (worktree: string, relativePath: string, message: string) =>
      Effect.gen(function* () {
        const messages = yield* git.commit(worktree, relativePath, message);
        const committed = !EffectArray.some(messages, line => EffectString.includes('nothing to commit')(line));
        if (committed) {
          // The commit is in the backlog before any later step can fail, so it still pushes and counts in health.
          call.committedWithoutRecord = true;
          lane.pending.push(yield* pendingCommit);
          yield* wakeLane(lane);
        }
        const digest = teamMemoryContentDigest(yield* fs.readFileString(path.join(worktree, relativePath)));
        const record = yield* recordFor(lane, `${lane.root}/${relativePath}`, relativePath, digest, committed);
        call.record = record;
        call.committedWithoutRecord = false;
        call.recovered = recovery && committed;
        call.update = !recovery && committed && EffectString.startsWith('cloud: update')(message);
        return [
          ...EffectArray.filter(messages, line => !EffectString.startsWith('git push skipped')(line)),
          `Committed locally as sequence ${record.sequence}; the share pipeline pushes it in a batch.`,
        ];
      }).pipe(Effect.provideContext(services));

  /**
   * Settles an unchanged write in the same share lock section as its write decision. When the worktree holds the
   * stored content, the commit proves it: it commits nothing when Git has it, and commits a write that a crash left
   * uncommitted. When the worktree differs, Git wins, and the stored content is never written to Git: the store sync
   * marker refuses writes until the store followed every change that Git brought in, and the capture before it
   * recorded every lost local version, so a store copy that differs from the worktree here is not a newer local
   * write. The write gets a `memory-conflict` with the Git hash (or `memory-deleted`), and the store follows Git
   * after the lock.
   */
  const settleUnchanged = (lane: Lane, call: WriteCall, memoryUri: string) =>
    Effect.gen(function* () {
      const relativePath = relativePathOf(lane, memoryUri);
      if (relativePath === undefined) return;
      const store = yield* ResourceStore;
      const stored = yield* store.read(storeLocation, memoryUri);
      const current = yield* fs
        .readFileString(path.join(lane.worktree, relativePath))
        .pipe(Effect.orElseSucceed(() => undefined));
      const commit = commitInLane(lane, call, true);
      if (sameContent(current, stored))
        return yield* commit(lane.worktree, relativePath, `cloud: update ${relativePath}`);
      const head = yield* reconciler.showAt(lane, 'HEAD', relativePath);
      // The store already matches Git, so the worktree holds a change that is not the writer's.
      if (sameContent(stored, head)) {
        call.diverged = true;
        return;
      }
      const last = journal.lastWriteForUri(memoryUri);
      const record = head === undefined ? undefined : parseMemoryDocument(memoryUri, head);
      call.conflict = {
        deleted: head === undefined,
        ...(last === undefined ? {} : {sequence: last.sequence}),
        ...(record === undefined ? {} : {contentHash: memoryRecordCallerContentHash(record)}),
      };
      if (sameContent(current, head)) call.refresh.push(relativePath);
      else
        yield* Effect.logError(
          `Team memory share ${lane.share}: ${relativePath} differs from Git in the worktree; the store is not refreshed.`,
        );
    }).pipe(Effect.provideService(ShareWorktreeFileFsync, true), Effect.provideContext(services));

  /** The unchanged result of a write, as the shared write returns it inside the share lock. */
  const unchangedUri = (result: unknown) => {
    if (!Predicate.isObject(result) || result.isError === true) return undefined;
    const structured = result.structuredContent;
    return Predicate.isObject(structured) && structured.unchanged === true && typeof structured.memoryUri === 'string'
      ? structured.memoryUri
      : undefined;
  };

  const modeFor = (lane: Lane, call: WriteCall): SharedMemoryServerMode => ({
    commit: commitInLane(lane, call),
    // A memory whose Git version the store cannot load keeps its last good store copy; a write to it is refused.
    refuseTarget: memoryUri =>
      Effect.suspend(() => {
        const relativePath = relativePathOf(lane, memoryUri);
        const reason = relativePath === undefined ? undefined : lane.unresolvedRemote.get(relativePath);
        if (reason === undefined) return Effect.void;
        call.unresolvedRemote = {memoryUri, reason};
        return Effect.fail(
          ShareWriteRefused.make({message: `Git holds a version of ${memoryUri} that the store cannot load.`}),
        );
      }),
    impliedExpectedHash: (expected, existing) =>
      expected ?? (existing === undefined ? undefined : memoryRecordCallerContentHash(existing)),
    // An unchanged write settles before the share lock is released, so no other write can come between. A write that
    // waited for the lock while a rebase set the store sync marker is refused before it reads the store.
    lock: criticalSection =>
      lane.lock(
        Effect.suspend(() =>
          lane.storeSync === undefined
            ? Effect.void
            : Effect.andThen(
                Effect.sync(() => {
                  call.refreshing = true;
                }),
                Effect.fail(ShareWriteRefused.make({message: `Share ${lane.share} refreshes its store from Git.`})),
              ),
        ).pipe(
          Effect.andThen(criticalSection),
          Effect.tapError(error =>
            Effect.sync(() => {
              if (isSharedWorktreeDiverged(error)) call.diverged = true;
            }),
          ),
          Effect.tap(result => {
            const memoryUri = unchangedUri(result);
            return memoryUri === undefined || call.record !== undefined
              ? Effect.void
              : settleUnchanged(lane, call, memoryUri).pipe(
                  Effect.catchCause(cause =>
                    Effect.andThen(
                      Effect.sync(() => {
                        call.settleFailed = true;
                      }),
                      Effect.logError(`Team memory share ${lane.share}: unchanged write not settled.`, cause),
                    ),
                  ),
                );
          }),
        ),
      ),
  });

  const shareStuck = (lane: Lane, health: ShareHealth) =>
    teamMemoryWriteFailure(
      'share-stuck',
      `Share ${lane.share} is stuck (${health.reason ?? 'unknown'}): its pushes do not reach Git, so it accepts no writes now. Reads still work. Do not retry at once; operators are alerted.`,
      {share: lane.share, shareHealth: 'stuck', ...(health.reason === undefined ? {} : {reason: health.reason})},
    );

  /**
   * The write was refused, not applied: Git brought in remote content, and the server store has not followed it yet.
   * It fails at once instead of waiting, with the `failed` state of the write-status contract and a retry hint.
   */
  const shareRefreshing = (lane: Lane) =>
    teamMemoryWriteFailure(
      'share-refreshing',
      `Share ${lane.share} is bringing the server store in line with changes that reached Git. Nothing was written. It is safe to send the same write again after retryAfterMs.`,
      {retryAfterMs: SHARE_REFRESHING_RETRY_AFTER_MILLISECONDS, retrySafe: true, share: lane.share, state: 'failed'},
    );

  /** The write was refused, not applied: Git holds a version of this memory that the server store cannot load. */
  const remoteFileUnresolved = (lane: Lane, unresolved: NonNullable<WriteCall['unresolvedRemote']>) =>
    teamMemoryWriteFailure(
      'remote-file-unresolved',
      `Git holds a version of ${unresolved.memoryUri} that the server cannot load (${unresolved.reason}). Nothing was written. Reads return the last good server copy. Writes to this memory fail until the file is fixed in Git; other memories of share ${lane.share} accept writes.`,
      {
        memoryUri: unresolved.memoryUri,
        reason: unresolved.reason,
        retrySafe: false,
        share: lane.share,
        state: 'failed',
      },
    );

  const receiptFields = (lane: Lane, record: TeamMemoryWriteRecord, now: number) => {
    const operation = journal.operation(record.sequence);
    return {
      operationId: journal.operationId(record.sequence),
      pushState:
        operation?._tag === 'known' && operation.conflict
          ? ('conflict' as const)
          : journal.isPushed(record)
            ? ('pushed' as const)
            : ('pending' as const),
      sequence: record.sequence,
      share: lane.share,
      shareHealth: healthOf(lane, now).state,
    };
  };

  const worktreeDiverged = (lane: Lane) =>
    teamMemoryWriteFailure(
      'worktree-diverged',
      `The server store and Git disagree on this memory in share ${lane.share}. Read the memory again; the server follows Git. Then write your change with the contentHash of that read. Do not resend the content that you read before.`,
      {share: lane.share},
    );

  const journalUnavailable = teamMemoryWriteFailure(
    'journal-unavailable',
    'The memory is committed on the server and will be pushed, but its receipt could not be journaled. Send the same write again to get its sequence.',
  );

  const gitWins = (lane: Lane, memoryUri: string | undefined, conflict: NonNullable<WriteCall['conflict']>) => {
    const details = {
      share: lane.share,
      ...(conflict.sequence === undefined ? {} : {sequence: conflict.sequence}),
      ...(memoryUri === undefined ? {} : {memoryUri}),
    };
    const memory = memoryUri ?? 'the memory';
    if (conflict.deleted || conflict.contentHash === undefined)
      return teamMemoryWriteFailure(
        'memory-deleted',
        `memory-deleted: ${memory} was removed in Git after this content was written. Git keeps the removal. To keep the memory, write it again as a new memory.`,
        details,
      );
    return teamMemoryWriteFailure(
      'memory-conflict',
      `memory-conflict: ${memory} changed in Git after this content was written (current contentHash ${conflict.contentHash}). Git keeps that version; the operator can recover yours from the share conflicts. Read the memory, merge, and write again with its contentHash.`,
      {...details, contentHash: conflict.contentHash},
    );
  };

  const receipt = (lane: Lane, call: WriteCall, expectedContentHash: string | undefined, result: CallToolResult) =>
    Effect.gen(function* () {
      const structured = structuredOf(result);
      const memoryUri = typeof structured.memoryUri === 'string' ? structured.memoryUri : undefined;
      if (call.refreshing) return shareRefreshing(lane);
      if (call.unresolvedRemote !== undefined) return remoteFileUnresolved(lane, call.unresolvedRemote);
      if (call.diverged && call.record === undefined) return worktreeDiverged(lane);
      if (result.isError === true) {
        if (call.committedWithoutRecord) return journalUnavailable;
        if (structured.failureCode !== 'memory-conflict') return withFailureCode(result, 'write-rejected');
        yield* options.metrics.memoryConflict;
        const last = memoryUri === undefined ? undefined : journal.lastWriteForUri(memoryUri);
        return {
          ...result,
          structuredContent: {...structured, share: lane.share, ...(last ? {sequence: last.sequence} : {})},
        } satisfies CallToolResult;
      }
      if (call.conflict !== undefined) {
        yield* options.metrics.memoryConflict;
        return gitWins(lane, memoryUri, call.conflict);
      }
      if (call.settleFailed) return yield* Effect.fail('settle-failed' as const);
      const record = call.record;
      if (call.record !== undefined && call.update && expectedContentHash === undefined)
        yield* options.metrics.updateWithoutHash;
      if (record === undefined) return result;
      const fields = receiptFields(lane, record, yield* Clock.currentTimeMillis);
      return {
        ...result,
        content: [
          ...result.content,
          ...(call.recovered
            ? [{type: 'text' as const, text: 'Committed the stored content, which Git did not have yet.'}]
            : []),
          {
            type: 'text' as const,
            text: `Receipt: share ${fields.share}, sequence ${fields.sequence}, operationId ${fields.operationId}, push ${fields.pushState}.`,
          },
        ],
        structuredContent: {...structured, ...fields},
      } satisfies CallToolResult;
    }).pipe(
      Effect.orElseSucceed(() =>
        call.committedWithoutRecord
          ? journalUnavailable
          : teamMemoryWriteFailure(
              'journal-unavailable',
              'The memory is stored, but its receipt could not be journaled. Send the same write again to get its sequence.',
            ),
      ),
    );

  /** Runs one durable write in server mode for a share and turns its result into a receipt. */
  const writeDurable = <R>(
    share: string,
    expectedContentHash: string | undefined,
    run: (mode: SharedMemoryServerMode) => Effect.Effect<CallToolResult, never, R>,
    /** The URI that the write replaced, when it moved a memory; the index update covers it too. */
    replacedUri?: string,
  ): Effect.Effect<CallToolResult, never, R> =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      // The share is configured, as routing allowed it, and its onboarding has not finished yet.
      if (lane === undefined)
        return teamMemoryWriteFailure(
          'share-starting',
          `Share ${share} is starting on the server: it is cloned or prepared now. Nothing was written. It is safe to send the same write again after retryAfterMs.`,
          {retryAfterMs: SHARE_STARTING_RETRY_AFTER_MILLISECONDS, retrySafe: true, share, state: 'failed'},
        );
      const health = healthOf(lane, yield* Clock.currentTimeMillis);
      if (health.state === 'stuck') return shareStuck(lane, health);
      if (lane.storeSync !== undefined) return shareRefreshing(lane);
      const call: WriteCall = {
        committedWithoutRecord: false,
        diverged: false,
        recovered: false,
        refresh: [],
        refreshing: false,
        settleFailed: false,
        update: false,
      };
      const result = yield* run(modeFor(lane, call)).pipe(
        Effect.provideService(ShareWorktreeFileFsync, true),
        Effect.provideService(ShareWorktreeRefuseMissingTracked, true),
      );
      // After the share lock: the store copy of a file that Git replaced follows Git.
      yield* reconciler.refreshStore(lane, call.refresh);
      const answer = yield* receipt(lane, call, expectedContentHash, result);
      const memoryUri = structuredOf(answer).memoryUri;
      if (answer.isError === true || call.record === undefined || typeof memoryUri !== 'string') return answer;
      const outcome = yield* indexBatch(call.record.sequence, [
        memoryUri,
        ...(replacedUri === undefined ? [] : [replacedUri]),
      ]);
      return withIndexWarning(answer, outcome, memoryUri);
    });

  /**
   * Journals a server handoff. It stays on the writer volume and is never committed to Git. A retry of the same
   * handoff content returns the sequence of the first write. When the write replaced another handoff, for example an
   * archive that removes the active one, both URIs are one batch, the replaced one first, so the change feed deletes
   * it and volume recovery never brings it back. The index update follows the journal append.
   */
  const journalHandoff = (result: CallToolResult, replacedUri?: string) =>
    Effect.gen(function* () {
      if (result.isError === true) return withFailureCode(result, 'write-rejected');
      const structured = structuredOf(result);
      const memoryUri = structured.memoryUri;
      if (typeof memoryUri !== 'string') return result;
      const digest = typeof structured.contentHash === 'string' ? structured.contentHash : undefined;
      const last = journal.lastWriteForUri(memoryUri);
      const replaced = replacedUri === undefined || replacedUri === memoryUri ? [] : [replacedUri];
      const batch =
        digest !== undefined && last?.kind === 'handoff' && last.digest === digest
          ? {outcome: yield* indexBatch(last.sequence, [memoryUri, ...replaced]), sequence: last.sequence}
          : yield* journalBatch([
              ...EffectArray.map(replaced, uri => ({committed: false, kind: 'handoff' as const, uri})),
              {committed: false, kind: 'handoff' as const, uri: memoryUri, ...(digest === undefined ? {} : {digest})},
            ]);
      if (batch === undefined) return result;
      const operationId = journal.operationId(batch.sequence);
      return withIndexWarning(
        {
          ...result,
          content: [
            ...result.content,
            {type: 'text' as const, text: `Receipt: handoff sequence ${batch.sequence}, operationId ${operationId}.`},
          ],
          structuredContent: {...structured, operationId, pushState: 'local', sequence: batch.sequence},
        },
        batch.outcome,
        memoryUri,
      );
    }).pipe(
      Effect.orElseSucceed(() =>
        teamMemoryWriteFailure(
          'journal-unavailable',
          'The handoff was written, but its receipt could not be journaled. Send the same handoff again.',
        ),
      ),
    );

  /** Routes a durable write to one share; see `routeDurableWrite`. */
  const route = (input: Omit<DurableWriteRouteInput, 'allowed'> & {readonly allowedShares: readonly string[]}) =>
    Effect.gen(function* () {
      const allowed = yield* Effect.forEach(input.allowedShares, share =>
        Effect.map(
          lanes.get(share) === undefined
            ? Effect.succeed([] as readonly string[])
            : shareProjects(lanes.get(share)!.worktree),
          projects => ({projects, share}),
        ),
      );
      const routed = routeDurableWrite({...input, allowed});
      return routed._tag === 'routed'
        ? routed
        : {
            _tag: 'rejected' as const,
            result: teamMemoryWriteFailure(routed.failureCode, routed.message, {allowedShares: routed.allowedShares}),
          };
    }).pipe(Effect.provideContext(services));

  const statusText: Readonly<Record<TeamMemoryOperationState, string>> = {
    lost: 'The writer volume was lost, and the server could not restore this write: it never reached the change feed, or its share left the server config. If it was pushed before the loss, Git has it. Read the memory, and write it again when it is missing.',
    conflict:
      'A newer change to the same memory reached Git first. Git and the server now hold that version; the operator can recover yours from the share conflicts. Read the memory, merge, and write again with its contentHash.',
    pending: 'The write is durable on the server and waits for its push. Do not resubmit it.',
    pushed: 'The write is in Git.',
    settled:
      'The write is finished: a durable write is in Git, and a handoff is stored or replaced by a later handoff.',
    stored: 'The handoff is stored on the server volume. Handoffs are not pushed to Git.',
    stuck:
      'The write is durable on the server, but its share is stuck and does not push. Do not resubmit it; operators are alerted.',
  };

  const unknownOperation = (operationId: string) =>
    teamMemoryWriteFailure('unknown-operation', `No team memory write has operationId ${operationId}.`, {
      operationId,
    });

  /**
   * The state of a write of the volume that the last recovery replaced. A sequence above the recovery floor never
   * reached the feed and is `lost`, as is a restored write that recovery gave up because its share left the config; one at or below it was restored, so it is `conflict` when recovery kept it as a
   * share conflict, `pending` while recovery still waits to bring it into Git, and `settled` otherwise. A write of an
   * older volume is unknown.
   */
  const earlierEpochStatus = (operationId: string, epoch: string | undefined, sequence: number) => {
    const recovered = journal.recovered();
    if (recovered === undefined || epoch !== recovered.previousEpoch) return unknownOperation(operationId);
    const state: TeamMemoryOperationState =
      sequence > recovered.floor || options.restoredDropped?.(sequence) === true
        ? 'lost'
        : journal.isRestoredConflict(sequence)
          ? 'conflict'
          : options.restoredPending?.(sequence) === true
            ? 'pending'
            : 'settled';
    return {
      content: [{type: 'text' as const, text: `${operationId}: ${state}. ${statusText[state]}`}],
      structuredContent: {operationId, retrySafe: false, sequence, state},
    } satisfies CallToolResult;
  };

  /** The state of a server write operation, or `undefined` when the ID is not a server operation. */
  const writeStatus = (operationId: string) =>
    Effect.gen(function* () {
      const parsed = teamMemoryOperationSequence(operationId);
      if (parsed === undefined) return undefined;
      const sequence = parsed.sequence;
      if (parsed.epoch !== journal.epoch()) return earlierEpochStatus(operationId, parsed.epoch, sequence);
      const operation = journal.operation(sequence);
      if (operation === undefined) return unknownOperation(operationId);
      if (operation._tag === 'settled')
        return {
          content: [{type: 'text' as const, text: `${operationId}: settled. ${statusText.settled}`}],
          structuredContent: {operationId, retrySafe: false, sequence, state: 'settled'},
        } satisfies CallToolResult;
      const record = operation.record;
      const lane = record.share === undefined ? undefined : lanes.get(record.share);
      const now = yield* Clock.currentTimeMillis;
      const state: TeamMemoryOperationState =
        record.kind === 'handoff'
          ? 'stored'
          : operation.conflict
            ? 'conflict'
            : operation.pushed
              ? 'pushed'
              : lane !== undefined && healthOf(lane, now).state === 'stuck'
                ? 'stuck'
                : 'pending';
      return {
        content: [{type: 'text' as const, text: `${operationId}: ${state}. ${statusText[state]}`}],
        structuredContent: {
          operationId,
          retrySafe: false,
          sequence: record.sequence,
          state,
          uri: record.uri,
          ...(record.share === undefined ? {} : {share: record.share}),
          ...(lane === undefined ? {} : {shareHealth: healthOf(lane, now).state}),
        },
      } satisfies CallToolResult;
    });

  const operatorHintOf = (lane: Lane, health: ShareHealth) => {
    switch (health.reason) {
      case 'unresolved-files':
      case 'unchecked-files':
        return `Check the uncommitted memory files in the share worktree, commit or remove them, then run: threadnote serve admin retry-share ${lane.share}`;
      case 'permanent-error':
      case 'git-unavailable':
        return `Restore Git access for the share, then run: threadnote serve admin retry-share ${lane.share}`;
      case 'rebase-stuck':
        return `A rebase in the share worktree could not be aborted. Abort it in the worktree, then run: threadnote serve admin retry-share ${lane.share}`;
      case 'store-sync-age':
        return `The server store does not follow Git. Check the writer log for the files that fail, fix them, then run: threadnote serve admin retry-share ${lane.share}`;
      case 'unresolved-remote-files':
        return `Fix or remove the listed files in Git, which the server cannot load, then run: threadnote serve admin retry-share ${lane.share}`;
      default:
        return undefined;
    }
  };

  const shareStatuses = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return EffectArray.map([...lanes.values()], (lane): TeamMemoryShareStatus => {
      const health = healthOf(lane, now);
      const oldest = lane.pending[0]?.at;
      const hint = operatorHintOf(lane, health);
      return {
        share: lane.share,
        state: health.state,
        unpushedCommits: lane.pending.length,
        ...(health.reason === undefined ? {} : {reason: health.reason}),
        ...(oldest === undefined ? {} : {oldestUnpushedAgeSeconds: Math.max(0, Math.floor((now - oldest) / 1000))}),
        ...(lane.lastPush === undefined ? {} : {lastPushResult: lane.lastPush}),
        ...(lane.retryAt === undefined ? {} : {retryAt: lane.retryAt}),
        ...(lane.unresolvedFiles === undefined || lane.unresolvedFiles.length > 0
          ? {unresolvedFiles: lane.unresolvedFiles ?? [], unresolvedFilesTotal: lane.unresolvedTotal}
          : {}),
        ...(lane.unresolvedRemote.size === 0
          ? {}
          : {
              unresolvedRemoteFiles: EffectArray.map(
                [...lane.unresolvedRemote].slice(0, MAX_UNRESOLVED_FILES),
                ([file, reason]) => ({path: file, reason}),
              ),
              unresolvedRemoteFilesTotal: lane.unresolvedRemote.size,
            }),
        ...(hint === undefined ? {} : {operatorHint: hint}),
      };
    });
  });

  /** Notices for recall results that name a `stuck` share. */
  const stuckShareNotices = (uris: readonly string[]) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const named = new Set(
        EffectArray.flatMap(uris, uri => {
          const match = /memories\/shared\/(?<share>[^/]+)\//u.exec(uri);
          return match?.groups?.share === undefined ? [] : [match.groups.share];
        }),
      );
      return EffectArray.flatMap([...named], share => {
        const lane = lanes.get(share);
        return lane !== undefined && healthOf(lane, now).state === 'stuck' ? [share] : [];
      });
    });

  /**
   * The operator retry of a share. It reads the branch again, which clears a permanent failure when the branch is
   * usable (a rebase that still cannot be aborted keeps `rebase-stuck`), resets the backoff, ends a backoff wait,
   * starts a push at once, and queues a refresh, so a fix that reached Git is fetched and followed. An age or count
   * `stuck` state clears by itself when the backlog pushes. A failure has a bounded cause code.
   */
  const retryShare = (share: string) =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined) return undefined;
      lane.authRetried = false;
      lane.backoffMilliseconds = backoff.initialMilliseconds;
      yield* reconciler
        .prepareLane(lane, false)
        .pipe(
          Effect.mapError((error): TeamMemoryRetryFailureCause =>
            error === 'journal-unavailable' ? error : 'git-unavailable',
          ),
        );
      yield* Effect.asVoid(Queue.offer(lane.retryNow, undefined));
      yield* wakeLane(lane);
      yield* refreshes.request(share, {urgent: true});
      return Option.getOrUndefined(EffectArray.findFirst(yield* shareStatuses, status => status.share === share));
    }).pipe(Effect.provideContext(services));

  /**
   * The newest open conflicts of one share, as summaries without content, for the loopback admin route. It reads
   * the server conflict records and takes no share lock. `undefined` when the writer does not serve the share.
   */
  const shareConflicts = (share: string, limit?: number) =>
    Effect.sync((): TeamMemoryShareConflictList | undefined =>
      lanes.has(share) ? conflicts.list(share, limit) : undefined,
    );

  /** One conflict of a share with the local and the Git version, or `undefined`. */
  const shareConflict = (share: string, id: string) =>
    Effect.gen(function* () {
      if (!lanes.has(share)) return undefined;
      return yield* conflicts.get(share, id);
    });

  /**
   * The operator marks one conflict resolved: the record stays on disk with its resolve time but leaves the open
   * listing, and its writes leave the journal conflict set and settle. Both steps run in the share lock, the journal
   * first: a failure after it leaves the conflict open, and a retry completes it. A retry of a resolved conflict
   * succeeds with a note. `undefined` when the share has no such conflict.
   */
  const resolveShareConflict = (share: string, id: string) =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined) return undefined;
      return yield* lane.lock(
        Effect.gen(function* () {
          const existing = yield* conflicts.read(share, id);
          if (existing === undefined) return undefined;
          const summary = {id: existing.id, relativePath: existing.relativePath, share};
          if (existing.resolvedAt !== undefined)
            return {...summary, note: 'The conflict was already resolved.', resolvedAt: existing.resolvedAt};
          yield* journal.markResolved(share, existing.sequences);
          const resolved = yield* conflicts.resolve(share, id, yield* Clock.currentTimeMillis);
          return resolved === undefined ? undefined : {...summary, resolvedAt: resolved.resolvedAt};
        }),
      );
    });

  /**
   * Volume recovery: brings one durable memory that the snapshot and the change feed restored into Git when Git does
   * not have it. `versions` are the bodies of the memory in feed order, the latest last. In the share lock, the latest
   * version is `in-git` when HEAD or a recent commit of the file holds it. Otherwise the newest earlier version that
   * Git has is the base of the missing write: when HEAD still holds that base (or neither has the file), the latest
   * version is written to the worktree and committed like a write, with a journal record, and the push lane pushes
   * it. When Git changed the memory since that base, Git wins as in a rebase conflict: a conflict record keeps the
   * restored version for the operator, and the journal marks `sequence`, the write of the lost volume, as a restored
   * conflict. The snapshot puts the pushed version of an unpushed memory first in `versions`, so a memory whose
   * update was committed but not pushed restores when Git still holds the pushed version. An `in-git` or `conflict`
   * outcome where HEAD differs from the latest version journals a `remote` record of the path, so readers that follow
   * the change feed move from the restored version to the one that the writer serves. A share that refreshes its
   * store, or that is stuck, answers `retry`.
   */
  const restoreDurable = (
    share: string,
    relativePath: string,
    versions: readonly (string | undefined)[],
    sequence?: number,
  ) =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined) return 'not-served' as const;
      const content = versions.at(-1);
      if (!OWNED_MEMORY_PATH.test(relativePath)) return 'in-git' as const;
      const call: WriteCall = {
        committedWithoutRecord: false,
        diverged: false,
        recovered: false,
        refresh: [],
        refreshing: false,
        settleFailed: false,
        update: false,
      };
      const outcome = yield* lane
        .lock(
          Effect.gen(function* () {
            if (lane.storeSync !== undefined || lane.permanentFailure !== undefined) return 'retry' as const;
            const head = yield* reconciler.showAt(lane, 'HEAD', relativePath);
            if (sameContent(head, content)) return 'in-git' as const;
            // Readers that follow the change feed hold `content`, the restored version of the lost volume, but the
            // writer serves HEAD, and the clone batch of the share left this path out (see `restoredPendingPath`).
            // An outcome that commits nothing journals a `remote` record of the path, so the feed carries what the
            // worktree and the store hold now (HEAD wins over a restored conflict), and readers converge on it.
            const servedHead = <A>(outcome: A) =>
              Effect.as(reconciler.journalRemoteChanges(lane, [relativePath]), outcome);
            if (content === undefined) return yield* servedHead('in-git' as const);
            const log = yield* git.run(lane.worktree, [
              'log',
              '--format=%H',
              `-n${RESTORE_HISTORY_COMMITS}`,
              'HEAD',
              '--',
              relativePath,
            ]);
            if (log.exitCode !== 0) return 'retry' as const;
            const commits = lines(log.stdout);
            const known = yield* reconciler.showMany(
              lane,
              EffectArray.map(commits, commit => [commit, relativePath] as const),
            );
            const inGit = (version: string | undefined) =>
              version !== undefined &&
              EffectArray.some(commits, commit => sameContent(known.get(`${commit}:${relativePath}`), version));
            if (inGit(content)) return yield* servedHead('in-git' as const);
            const base = EffectArray.findLast(versions.slice(0, -1), inGit);
            if (sameContent(head, Option.getOrUndefined(base))) {
              // The store sync marker is durable before the commit: a crash before the store follows leaves it, and
              // the next start completes it, so a resumed restore that finds the version in Git never leaves the
              // store stale.
              yield* reconciler.markStoreLag(lane);
              yield* writeSharedWorktreeFile(lane.worktree, relativePath, content);
              yield* commitInLane(lane, call, true)(lane.worktree, relativePath, `cloud: restore ${relativePath}`);
              return 'committed' as const;
            }
            yield* conflicts.record(
              {
                localContent: content,
                reason: 'The writer volume was lost before this version reached Git, and Git changed the memory since.',
                relativePath,
                sequences: [],
                share,
                uri: `${lane.root}/${relativePath}`,
                ...(head === undefined ? {} : {sharedContent: head}),
                ...(Option.isSome(base) && base.value !== undefined ? {base: base.value} : {}),
              },
              yield* Clock.currentTimeMillis,
            );
            if (sequence !== undefined) yield* journal.markRestoredConflict([sequence]);
            return yield* servedHead('conflict' as const);
          }).pipe(
            Effect.provideService(ShareWorktreeFileFsync, true),
            Effect.provideService(ShareWorktreeRefuseMissingTracked, true),
            Effect.provideContext(services),
          ),
        )
        .pipe(
          // Also after a failed commit; without a marker it does nothing. A store that did not follow keeps the marker:
          // writes stay refused, and the push lane or the next start completes it.
          Effect.ensuring(Effect.asVoid(reconciler.storeFollowsGit(lane))),
        );
      return outcome;
    });

  /**
   * For a snapshot, in the share lock that the caller holds: the memory files among `paths` whose worktree content
   * differs from the last remote commit that HEAD contains (the merge base of HEAD and the remote branch), each with
   * its content at that commit (`undefined` when it does not have the file) and the sequence of its last write.
   * Volume recovery uses that pushed version as the base of the unpushed one. The merge base, not the remote-tracking
   * tip: a fetch that is not integrated yet can hold a newer remote version, and taking it as the base would make
   * recovery commit the writer version over it. Without a remote branch, every file is unpushed. It fails when Git
   * cannot tell.
   */
  const unpushedBases = (share: string, paths: readonly string[]) =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined || lane.branch === undefined) return yield* Effect.fail('share-branch-unknown' as const);
      const upstream = `refs/remotes/origin/${lane.branch}`;
      const hasUpstream =
        (yield* git.run(lane.worktree, ['rev-parse', '--verify', '--quiet', upstream])).exitCode === 0;
      if (!hasUpstream)
        return new Map(
          EffectArray.map(paths, file => {
            const sequence = journal.lastWriteForUri(`${lane.root}/${file}`)?.sequence;
            return [file, sequence === undefined ? {} : {sequence}] as const;
          }),
        );
      const base = parseGitSha(yield* git.run(lane.worktree, ['merge-base', 'HEAD', upstream]));
      if (base === undefined) return yield* Effect.fail('git-merge-base-failed' as const);
      const diff = yield* git.run(lane.worktree, [
        'diff',
        '--no-renames',
        '--name-only',
        '-z',
        base,
        '--',
        OWNED_MEMORY_DIRECTORY,
      ]);
      if (diff.exitCode !== 0) return yield* Effect.fail('git-diff-failed' as const);
      const differing = new Set(EffectString.split('\0')(diff.stdout));
      const changed = EffectArray.filter(paths, file => differing.has(file));
      const bases = yield* reconciler.showMany(
        lane,
        EffectArray.map(changed, file => [base, file] as const),
      );
      return new Map(
        EffectArray.map(changed, file => {
          const sequence = journal.lastWriteForUri(`${lane.root}/${file}`)?.sequence;
          const pushed = bases.get(`${base}:${file}`);
          return [
            file,
            {...(pushed === undefined ? {} : {base: pushed}), ...(sequence === undefined ? {} : {sequence})},
          ] as const;
        }),
      );
    });

  /**
   * One refresh of a share, from the refresh queue: the fetch runs outside the share lock, then the remote is
   * integrated in the lock with the share conflict flow (`integrateRemote`), and the store follows only the files
   * that changed (`storeFollowsGit`), which journals them. A remote branch that HEAD already has changes nothing. A
   * rebased local backlog is pushed by the push lane. A share with a permanent failure waits for the operator.
   */
  const refreshShare = (share: string) =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined) return;
      const branch = lane.branch;
      if (branch === undefined || lane.permanentFailure !== undefined) return;
      const integrated = yield* reconciler
        .integrateRemote(lane, branch, {skipWhenContained: true})
        .pipe(Effect.orElseSucceed(() => 'transient' as const));
      if (integrated === 'auth') yield* options.metrics.shareTokenFailure(share);
      if (integrated !== 'ok' && integrated !== 'unchanged') {
        if (lane.storeSync !== undefined) yield* wakeLane(lane);
        yield* Effect.logWarning(
          `Team memory share ${share}: the refresh did not integrate the remote (${integrated}).`,
        );
        return;
      }
      yield* reconciler.storeFollowsGit(lane);
      if (lane.pending.length > 0 || lane.storeSync !== undefined) yield* wakeLane(lane);
    });

  const refreshes = yield* makeShareRefreshQueue(
    refreshShare,
    share => {
      const lane = lanes.get(share);
      return lane === undefined ? Effect.succeed(false) : reconciler.remoteChanged(lane);
    },
    options.refreshDebounceMilliseconds,
  );

  /**
   * Serves a share: its lane reads the branch and the store sync state, and only then is it registered, so no write
   * reaches it before its store sync marker is read; its push fiber and refresh fiber start in the writer scope. A
   * share that the writer serves already is left as it is. A worktree that Git cannot use makes the share `stuck` with
   * `git-unavailable` until the operator retries it. The caller never adds one share twice at the same time: config
   * onboarding keeps one onboarding in flight per share.
   */
  const addShare = (share: TeamMemoryWriterShare) =>
    Effect.gen(function* () {
      if (lanes.has(share.id)) return;
      const lane = yield* makeLane(share, options.runtime.user, locks.forShare(share.id), backoff.initialMilliseconds);
      yield* reconciler.prepareLane(lane, true).pipe(
        Effect.provideContext(services),
        Effect.catchCause(cause =>
          Effect.sync(() => {
            lane.permanentFailure = 'git-unavailable';
          }).pipe(
            Effect.andThen(Effect.logError(`Team memory share ${lane.share} is not a usable Git worktree.`, cause)),
          ),
        ),
      );
      lanes.set(share.id, lane);
      yield* Effect.forkIn(pushLane.runLane(lane).pipe(Effect.provideContext(services)), scope);
      yield* refreshes.add(share.id);
    });

  for (const share of options.shares) yield* addShare(share);

  return {
    addShare,
    /** True when the writer serves the share. */
    hasShare: (share: string) => lanes.has(share),
    journal,
    journalHandoff,
    /**
     * Journals one handoff change of the server itself, such as a cleanup step, as one batch with the pending handoff
     * URIs, then updates the index. The store change comes first, so the change feed reads it. With no URI, it
     * journals and clears every pending one; the writer does that only at start.
     */
    journalHandoffChanges: (uris: readonly string[]) =>
      Effect.asVoid(journalBatch(EffectArray.map(uris, uri => ({committed: false, kind: 'handoff' as const, uri})))),
    /** Makes handoff URIs pending before a store change, so a failure before their journal batch loses no change. */
    markHandoffsPending: handoffJournal.markPending,
    readConsistency,
    /**
     * The write lock of a share, for other share work such as the P4 refresh queue. It is the lock that durable
     * writes, the rebase and the push snapshot take; `undefined` when the writer does not serve the share. It is not
     * reentrant, and its critical section is not interruptible: never take it again inside a section, and keep
     * network waits out of it.
     */
    lockFor: (share: string): ShareWriteLock | undefined => lanes.get(share)?.lock,
    /**
     * Signals that a share changed in Git, for a publish notification or a webhook: the refresh queue coalesces it
     * and keeps the minimum signal interval. Returns false when the writer does not serve the share.
     */
    requestRefresh: (share: string) => refreshes.request(share),
    /**
     * Refreshes only the served shares in `configured`: a share that left the config stops its refreshes, and its
     * lane stays, so it gets them back when it returns to the config.
     */
    retainRefreshes: (configured: ReadonlySet<string>) =>
      Effect.gen(function* () {
        yield* refreshes.retain(configured);
        for (const share of lanes.keys()) if (configured.has(share)) yield* refreshes.add(share);
      }),
    resolveShareConflict,
    restoreDurable,
    retryShare,
    route,
    shareConflict,
    shareConflicts,
    shareGauges: Effect.map(shareStatuses, statuses =>
      EffectArray.map(statuses, (status): TeamMemoryShareGauge => ({
        share: status.share,
        state: status.state,
        unpushedCommits: status.unpushedCommits,
      })),
    ),
    shareStatuses,
    /** The worktree of a served share, or `undefined`. */
    shareWorktree: (share: string) => lanes.get(share)?.worktree,
    stuckShareNotices,
    unpushedBases,
    writeDurable,
    writeStatus,
  };
});

export type TeamMemoryWriter = Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>;

/** Requirements of `makeTeamMemoryWriter` besides its scope. */
export type TeamMemoryWriterServices = Exclude<Effect.Services<ReturnType<typeof makeTeamMemoryWriter>>, Scope.Scope>;
