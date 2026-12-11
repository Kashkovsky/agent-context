import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
  Array as EffectArray,
  Cause,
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
import type {CommandResult} from '@threadnote/platform/command';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import {makeShareWriteLocks, type SharedMemoryServerMode, type ShareWriteLock} from '../effect/share/lock.js';
import {recordPendingShareConflicts} from '../share/conflicts.js';
import {publishShareGitChange, SHARE_GIT_FSYNC_CONFIG} from '../share/git.js';
import type {ShareRuntime} from '../types.js';
import {runCommand} from '../utils.js';
import type {TeamMemoryMetrics, TeamMemoryPushResult, TeamMemoryShareGauge} from './metrics.js';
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
  teamMemoryOperationId,
  teamMemoryOperationSequence,
  type TeamMemoryWriteJournal,
  type TeamMemoryWriteRecord,
} from './write_journal.js';

/** Runs Git for the share pipeline. Tests script it; production runs `git` with Git fsync. */
export interface ShareGitRunner {
  /** Runs `git -C <worktree> <args>` and returns the result; a non-zero exit is a result, not a failure. */
  readonly run: (worktree: string, args: readonly string[]) => Effect.Effect<CommandResult, unknown>;
  /** Stages and commits one path without a push. */
  readonly commit: (
    worktree: string,
    relativePath: string,
    message: string,
  ) => Effect.Effect<readonly string[], unknown>;
}

export const makeDefaultShareGitRunner = Effect.fnUntraced(function* () {
  const services = yield* Effect.context<
    Effect.Services<ReturnType<typeof runCommand>> | Effect.Services<ReturnType<typeof publishShareGitChange>>
  >();
  return {
    commit: (worktree, relativePath, message) =>
      publishShareGitChange(worktree, relativePath, message, {fsync: true, push: false}).pipe(
        Effect.provideContext(services),
      ),
    run: (worktree, args) =>
      runCommand('git', [...SHARE_GIT_FSYNC_CONFIG, '-C', worktree, ...args], {allowFailure: true}).pipe(
        Effect.provideContext(services),
      ),
  } satisfies ShareGitRunner;
});

export type PushFailureClass = Exclude<TeamMemoryPushResult, 'ok'>;

const PERMANENT_PUSH_FAILURE =
  /returned error: 403|permission to \S+ denied|repository not found|does not appear to be a git repository|\[remote rejected\]|protected branch|permission denied \(publickey\)/iu;
const AUTH_PUSH_FAILURE =
  /returned error: 401|authentication failed|could not read username|invalid username or password|access denied/iu;
const REJECTED_PUSH_FAILURE = /non-fast-forward|\(fetch first\)|\[rejected\]|updates were rejected/iu;

/**
 * Classifies the output of a failed push. A remote rejection by policy and lost access are permanent; `401` is an
 * expired token that the credential helper reads again; a non-fast-forward needs a fetch and rebase; anything else,
 * such as a network error or a `5xx`, is transient.
 */
export function classifyPushFailure(output: string): PushFailureClass {
  if (PERMANENT_PUSH_FAILURE.test(output)) return 'permanent';
  if (AUTH_PUSH_FAILURE.test(output)) return 'auth';
  if (REJECTED_PUSH_FAILURE.test(output)) return 'rejected';
  return 'transient';
}

export interface PushBackoff {
  readonly initialMilliseconds: number;
  readonly maxMilliseconds: number;
}

export const DEFAULT_PUSH_BACKOFF: PushBackoff = Object.freeze({
  initialMilliseconds: 2000,
  maxMilliseconds: 5 * 60 * 1000,
});

/** The batch window: a write waits this long for others in its share before the push starts. */
export const DEFAULT_PUSH_BATCH_WINDOW_MILLISECONDS = 250;

const MAX_REBASE_STEPS = 1000;
const MAX_REBASES_IN_A_ROW = 3;

export type TeamMemoryOperationState = 'conflict' | 'pending' | 'pushed' | 'stored' | 'stuck';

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
  readonly healthLimits?: ShareHealthLimits;
}

export interface TeamMemoryShareStatus {
  readonly share: string;
  readonly state: ShareHealthState;
  readonly reason?: ShareHealth['reason'];
  readonly unpushedCommits: number;
}

interface PendingCommit {
  readonly at: number;
  readonly sequence: number;
}

interface Lane {
  readonly share: string;
  readonly worktree: string;
  /** The share root URI; a memory URI is this root, a slash, and its worktree path. */
  readonly root: string;
  readonly lock: ShareWriteLock;
  readonly wake: Queue.Queue<void>;
  branch: string | undefined;
  pending: PendingCommit[];
  retrying: boolean;
  recovering: boolean;
  permanentFailure: 'git-unavailable' | 'permanent-error' | undefined;
  backoffMilliseconds: number;
  authRetried: boolean;
}

interface WriteCall {
  record?: TeamMemoryWriteRecord;
  update: boolean;
}

const lines = (text: string) => EffectArray.filter(EffectString.split('\n')(EffectString.trim(text)), Boolean);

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
 * returns a receipt; one pipeline fiber per share pushes the commits later in batches, with classified retries.
 * Shares never wait for each other: each has its own lock, queue and fiber, and the journal append is the only step
 * that all writes share. The pipeline fibers live in the current scope.
 */
export const makeTeamMemoryWriter = Effect.fnUntraced(function* (options: TeamMemoryWriterOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | Effect.Services<ReturnType<typeof recordPendingShareConflicts>>
  >();
  const git = options.git ?? (yield* makeDefaultShareGitRunner());
  const journal: TeamMemoryWriteJournal = yield* makeTeamMemoryWriteJournal(options.runtime.agentContextHome);
  const backoff = options.backoff ?? DEFAULT_PUSH_BACKOFF;
  const limits = options.healthLimits ?? DEFAULT_SHARE_HEALTH_LIMITS;
  const batchWindow = options.batchWindowMilliseconds ?? DEFAULT_PUSH_BATCH_WINDOW_MILLISECONDS;
  const locks = makeShareWriteLocks();
  const lanes = new Map<string, Lane>();
  for (const share of options.shares)
    lanes.set(share.id, {
      authRetried: false,
      backoffMilliseconds: backoff.initialMilliseconds,
      branch: undefined,
      lock: locks.forShare(share.id),
      pending: [],
      permanentFailure: undefined,
      recovering: false,
      retrying: false,
      root: cursorCloudMemoryRoot(options.runtime.user, share.id),
      share: share.id,
      wake: yield* Queue.sliding<void>(1),
      worktree: share.worktree,
    });

  const healthOf = (lane: Lane, now: number) =>
    evaluateShareHealth(
      {
        oldestPendingAt: lane.pending[0]?.at,
        pendingCommits: lane.pending.length,
        permanentFailure: lane.permanentFailure,
        recovering: lane.recovering,
        retrying: lane.retrying,
      },
      now,
      limits,
    );

  const wake = (lane: Lane) => Effect.asVoid(Queue.offer(lane.wake, undefined));

  /**
   * Reads the branch and the commits that are ahead of the remote. Commits left by a crash make the share
   * `degraded` (recovering) until the pipeline pushes them; only then is it `healthy` again.
   */
  const prepareLane = (lane: Lane) =>
    lane.lock(
      Effect.gen(function* () {
        const head = yield* git.run(lane.worktree, ['rev-parse', '--abbrev-ref', 'HEAD']);
        const branch = EffectString.trim(head.stdout);
        if (head.exitCode !== 0 || branch.length === 0 || branch === 'HEAD') {
          lane.permanentFailure = 'git-unavailable';
          return;
        }
        lane.branch = branch;
        lane.permanentFailure = undefined;
        const ahead = yield* git.run(lane.worktree, ['log', '--format=%ct', `origin/${branch}..HEAD`]);
        const times = ahead.exitCode === 0 ? EffectArray.reverse(lines(ahead.stdout)) : [];
        lane.pending = EffectArray.map(times, seconds => ({at: Number(seconds) * 1000, sequence: 0}));
        if (lane.pending.length > 0) {
          lane.recovering = true;
          yield* wake(lane);
        } else yield* journal.markPushed(lane.share, journal.lastSequence(lane.share));
      }),
    );

  /** Keeps the remote version of each conflicting memory file and records a share conflict for it. */
  const recordConflict = (lane: Lane, base: string, files: readonly string[]) =>
    Effect.gen(function* () {
      const sequences = EffectArray.map(
        EffectArray.filter(journal.unpushedWrites(lane.share), record =>
          EffectArray.contains(files, record.path ?? ''),
        ),
        record => record.sequence,
      );
      yield* journal.markConflict(lane.share, sequences);
      yield* recordPendingShareConflicts(
        options.runtime,
        lane.share,
        EffectArray.map(files, relativePath => ({
          path: path.join(lane.worktree, relativePath),
          previousRevision: base,
          relativePath,
          status: 'modified' as const,
        })),
      );
      yield* options.metrics.shareRebaseConflict(lane.share);
    });

  /**
   * Fetches and rebases the unpushed commits on the remote branch. A file that conflicts keeps the remote version in
   * Git, the native canonical store keeps the local one, and the share conflict flow lists both; the operations
   * that changed it become `conflict`, and the other commits still push.
   */
  const rebase = (lane: Lane, branch: string) =>
    lane.lock(
      Effect.gen(function* () {
        const upstream = `origin/${branch}`;
        const fetched = yield* git.run(lane.worktree, ['fetch', 'origin', branch]);
        if (fetched.exitCode !== 0) return false;
        const base = EffectString.trim((yield* git.run(lane.worktree, ['merge-base', 'HEAD', upstream])).stdout);
        let result = yield* git.run(lane.worktree, ['rebase', upstream]);
        const conflicted = new Set<string>();
        for (let step = 0; result.exitCode !== 0 && step < MAX_REBASE_STEPS; step += 1) {
          const unmerged = lines((yield* git.run(lane.worktree, ['diff', '--name-only', '--diff-filter=U'])).stdout);
          if (unmerged.length === 0) break;
          for (const file of unmerged) conflicted.add(file);
          // During a rebase, "ours" is the branch being rebased onto: the remote version.
          yield* git.run(lane.worktree, ['checkout', '--ours', '--', ...unmerged]);
          yield* git.run(lane.worktree, ['add', '--', ...unmerged]);
          const staged = yield* git.run(lane.worktree, ['diff', '--cached', '--quiet', 'HEAD']);
          result = yield* git.run(
            lane.worktree,
            staged.exitCode === 0 ? ['rebase', '--skip'] : ['-c', 'core.editor=true', 'rebase', '--continue'],
          );
        }
        if (result.exitCode !== 0) {
          yield* git.run(lane.worktree, ['rebase', '--abort']);
          return false;
        }
        const ahead = Number(
          EffectString.trim((yield* git.run(lane.worktree, ['rev-list', '--count', `${upstream}..HEAD`])).stdout),
        );
        if (Number.isInteger(ahead) && ahead >= 0)
          lane.pending = lane.pending.slice(Math.max(0, lane.pending.length - ahead));
        if (conflicted.size > 0) yield* recordConflict(lane, base, [...conflicted]);
        return true;
      }),
    );

  /** One push of everything committed so far. */
  const pushOnce = (lane: Lane, branch: string) =>
    Effect.gen(function* () {
      const target = yield* lane.lock(
        Effect.gen(function* () {
          const head = yield* git.run(lane.worktree, ['rev-parse', 'HEAD']);
          return {
            covered: lane.pending.length,
            sha: EffectString.trim(head.stdout),
            through: journal.lastSequence(lane.share),
          };
        }),
      );
      const pushed = yield* git.run(lane.worktree, ['push', 'origin', `${target.sha}:refs/heads/${branch}`]);
      if (pushed.exitCode !== 0) return classifyPushFailure(`${pushed.stderr}\n${pushed.stdout}`);
      lane.pending = lane.pending.slice(target.covered);
      lane.retrying = false;
      lane.recovering = false;
      lane.authRetried = false;
      lane.backoffMilliseconds = backoff.initialMilliseconds;
      yield* journal.markPushed(lane.share, target.through);
      return 'ok' as const;
    }).pipe(
      // A Git runner that cannot even start is a transient failure, not a lost pipeline.
      Effect.orElseSucceed(() => 'transient' as const),
    );

  /** Pushes until the backlog is empty or a permanent failure stops the share. */
  const drain = (lane: Lane) =>
    Effect.gen(function* () {
      let rebases = 0;
      while (lane.pending.length > 0 && lane.permanentFailure === undefined) {
        const branch = lane.branch;
        if (branch === undefined) return;
        const outcome = yield* pushOnce(lane, branch);
        yield* options.metrics.sharePush(lane.share, outcome);
        if (outcome === 'ok') {
          rebases = 0;
          continue;
        }
        if (outcome === 'permanent') {
          lane.permanentFailure = 'permanent-error';
          lane.retrying = false;
          return;
        }
        if (outcome === 'auth' && !lane.authRetried) {
          // The credential helper reads the token file on each call, so a rotated token works at once.
          lane.authRetried = true;
          continue;
        }
        if (outcome === 'auth') yield* options.metrics.shareTokenFailure(lane.share);
        else lane.authRetried = false;
        if (outcome === 'rejected' && rebases < MAX_REBASES_IN_A_ROW) {
          rebases += 1;
          if (yield* rebase(lane, branch)) continue;
        }
        lane.retrying = true;
        yield* Effect.sleep(lane.backoffMilliseconds);
        lane.backoffMilliseconds = Math.min(lane.backoffMilliseconds * 2, backoff.maxMilliseconds);
      }
    });

  const runLane = (lane: Lane) =>
    Effect.forever(
      Effect.gen(function* () {
        yield* Queue.take(lane.wake);
        if (batchWindow > 0) yield* Effect.sleep(batchWindow);
        yield* drain(lane).pipe(
          Effect.catchCauseIf(
            cause => !Cause.hasInterrupts(cause),
            cause =>
              Effect.gen(function* () {
                yield* Effect.logError(`Team memory share ${lane.share} push pipeline failed.`, cause);
                lane.retrying = true;
                yield* Effect.sleep(lane.backoffMilliseconds);
                yield* wake(lane);
              }),
          ),
        );
      }),
    );

  const commitInLane = (lane: Lane, call: WriteCall) => (worktree: string, relativePath: string, message: string) =>
    Effect.gen(function* () {
      const messages = yield* git.commit(worktree, relativePath, message);
      const committed = !EffectArray.some(messages, line => EffectString.includes('nothing to commit')(line));
      const absolute = path.join(worktree, relativePath);
      // Git fsyncs its objects (core.fsync); the memory file and its directory are fsynced here.
      yield* syncWritableFile(fs, absolute);
      yield* syncDirectoryBestEffort(fs, path.dirname(absolute));
      const record = yield* journal.append({
        committed,
        kind: 'durable',
        path: relativePath,
        share: lane.share,
        uri: `${lane.root}/${relativePath}`,
      });
      call.record = record;
      call.update = EffectString.startsWith('cloud: update')(message);
      if (committed) {
        lane.pending.push({at: record.at, sequence: record.sequence});
        yield* wake(lane);
      }
      return [
        ...EffectArray.filter(messages, line => !EffectString.startsWith('git push skipped')(line)),
        `Committed locally as sequence ${record.sequence}; the share pipeline pushes it in a batch.`,
      ];
    }).pipe(Effect.provideContext(services));

  const modeFor = (lane: Lane, call: WriteCall): SharedMemoryServerMode => ({
    commit: commitInLane(lane, call),
    impliedExpectedHash: (expected, existing) =>
      expected ?? (existing === undefined ? undefined : memoryRecordCallerContentHash(existing)),
    lock: lane.lock,
  });

  const shareStuck = (lane: Lane, health: ShareHealth) =>
    teamMemoryWriteFailure(
      'share-stuck',
      `Share ${lane.share} is stuck (${health.reason ?? 'unknown'}): its pushes do not reach Git, so it accepts no writes now. Reads still work. Do not retry at once; operators are alerted.`,
      {share: lane.share, shareHealth: 'stuck', ...(health.reason === undefined ? {} : {reason: health.reason})},
    );

  const receiptFields = (lane: Lane, record: TeamMemoryWriteRecord, now: number) => ({
    operationId: teamMemoryOperationId(record.sequence),
    pushState: journal.isPushed(record) ? ('pushed' as const) : ('pending' as const),
    sequence: record.sequence,
    share: lane.share,
    shareHealth: healthOf(lane, now).state,
  });

  const receipt = (lane: Lane, call: WriteCall, expectedContentHash: string | undefined, result: CallToolResult) =>
    Effect.gen(function* () {
      const structured = structuredOf(result);
      const memoryUri = typeof structured.memoryUri === 'string' ? structured.memoryUri : undefined;
      if (result.isError === true) {
        if (structured.failureCode !== 'memory-conflict') return withFailureCode(result, 'write-rejected');
        yield* options.metrics.memoryConflict;
        const last = memoryUri === undefined ? undefined : journal.lastWriteForUri(memoryUri);
        return {
          ...result,
          structuredContent: {...structured, share: lane.share, ...(last ? {sequence: last.sequence} : {})},
        } satisfies CallToolResult;
      }
      let record = call.record;
      if (record === undefined && structured.unchanged === true && memoryUri !== undefined) {
        // An unchanged retry returns the sequence of the write that stored this content. Content that no receipt
        // named, for example a commit made just before a crash, gets its sequence now.
        record =
          journal.lastWriteForUri(memoryUri) ??
          (yield* journal.append({
            committed: false,
            kind: 'durable',
            share: lane.share,
            uri: memoryUri,
            ...(EffectString.startsWith(`${lane.root}/`)(memoryUri)
              ? {path: EffectString.slice(lane.root.length + 1)(memoryUri)}
              : {}),
          }));
      }
      if (call.record !== undefined && call.update && expectedContentHash === undefined)
        yield* options.metrics.updateWithoutHash;
      if (record === undefined) return result;
      const fields = receiptFields(lane, record, yield* Clock.currentTimeMillis);
      return {
        ...result,
        content: [
          ...result.content,
          {
            type: 'text' as const,
            text: `Receipt: share ${fields.share}, sequence ${fields.sequence}, operationId ${fields.operationId}, push ${fields.pushState}.`,
          },
        ],
        structuredContent: {...structured, ...fields},
      } satisfies CallToolResult;
    }).pipe(
      Effect.orElseSucceed(() =>
        teamMemoryWriteFailure(
          'journal-unavailable',
          'The memory was written, but its receipt could not be journaled. Send the same write again to get its sequence.',
        ),
      ),
    );

  /** Runs one durable write in server mode for a share and turns its result into a receipt. */
  const writeDurable = <R>(
    share: string,
    expectedContentHash: string | undefined,
    run: (mode: SharedMemoryServerMode) => Effect.Effect<CallToolResult, never, R>,
  ): Effect.Effect<CallToolResult, never, R> =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined)
        return teamMemoryWriteFailure('share-not-allowed', `Share ${share} is not served by this writer.`);
      const health = healthOf(lane, yield* Clock.currentTimeMillis);
      if (health.state === 'stuck') return shareStuck(lane, health);
      const call: WriteCall = {update: false};
      const result = yield* run(modeFor(lane, call));
      return yield* receipt(lane, call, expectedContentHash, result);
    });

  /** Journals a server handoff. It stays on the writer volume and is never committed to Git. */
  const journalHandoff = (result: CallToolResult) =>
    Effect.gen(function* () {
      if (result.isError === true) return withFailureCode(result, 'write-rejected');
      const structured = structuredOf(result);
      if (typeof structured.memoryUri !== 'string') return result;
      const record = yield* journal.append({committed: false, kind: 'handoff', uri: structured.memoryUri});
      const operationId = teamMemoryOperationId(record.sequence);
      return {
        ...result,
        content: [
          ...result.content,
          {type: 'text' as const, text: `Receipt: handoff sequence ${record.sequence}, operationId ${operationId}.`},
        ],
        structuredContent: {...structured, operationId, pushState: 'local', sequence: record.sequence},
      } satisfies CallToolResult;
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
    conflict:
      'A newer change to the same memory reached Git first. Both versions are kept. Read the memory, merge, and write again with its contentHash.',
    pending: 'The write is durable on the server and waits for its push. Do not resubmit it.',
    pushed: 'The write is in Git.',
    stored: 'The handoff is stored on the server volume. Handoffs are not pushed to Git.',
    stuck:
      'The write is durable on the server, but its share is stuck and does not push. Do not resubmit it; operators are alerted.',
  };

  /** The state of a server write operation, or `undefined` when the ID is not a server operation. */
  const writeStatus = (operationId: string) =>
    Effect.gen(function* () {
      const sequence = teamMemoryOperationSequence(operationId);
      if (sequence === undefined) return undefined;
      const operation = journal.operation(sequence);
      if (operation === undefined)
        return teamMemoryWriteFailure('unknown-operation', `No team memory write has operationId ${operationId}.`, {
          operationId,
        });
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

  const shareStatuses = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return EffectArray.map([...lanes.values()], (lane): TeamMemoryShareStatus => {
      const health = healthOf(lane, now);
      return {
        share: lane.share,
        state: health.state,
        unpushedCommits: lane.pending.length,
        ...(health.reason === undefined ? {} : {reason: health.reason}),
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
   * The operator retry of a share. It clears a permanent failure, reads the branch again, resets the backoff, and
   * starts a push at once. An age or count `stuck` state clears by itself when the backlog pushes.
   */
  const retryShare = (share: string) =>
    Effect.gen(function* () {
      const lane = lanes.get(share);
      if (lane === undefined) return undefined;
      lane.permanentFailure = undefined;
      lane.authRetried = false;
      lane.backoffMilliseconds = backoff.initialMilliseconds;
      yield* prepareLane(lane);
      yield* wake(lane);
      return Option.getOrUndefined(EffectArray.findFirst(yield* shareStatuses, status => status.share === share));
    }).pipe(Effect.provideContext(services));

  for (const lane of lanes.values()) {
    yield* prepareLane(lane).pipe(
      Effect.catchCause(cause =>
        Effect.sync(() => {
          lane.permanentFailure = 'git-unavailable';
        }).pipe(
          Effect.andThen(Effect.logError(`Team memory share ${lane.share} is not a usable Git worktree.`, cause)),
        ),
      ),
    );
    yield* Effect.forkScoped(runLane(lane));
  }

  return {
    journal,
    journalHandoff,
    retryShare,
    route,
    shareGauges: Effect.map(shareStatuses, statuses =>
      EffectArray.map(statuses, (status): TeamMemoryShareGauge => ({
        share: status.share,
        state: status.state,
        unpushedCommits: status.unpushedCommits,
      })),
    ),
    shareStatuses,
    stuckShareNotices,
    writeDurable,
    writeStatus,
  };
});

export type TeamMemoryWriter = Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>;

/** Requirements of `makeTeamMemoryWriter` besides its scope. */
export type TeamMemoryWriterServices = Exclude<Effect.Services<ReturnType<typeof makeTeamMemoryWriter>>, Scope.Scope>;
