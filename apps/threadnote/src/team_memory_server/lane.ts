import {
  Array as EffectArray,
  type Context,
  Effect,
  type FileSystem,
  type Path,
  type Queue,
  String as EffectString,
} from 'effect';
import {canonicalMemoryDocumentContent} from '@threadnote/memory/document';
import type {CommandResult} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import type {ResourceStore} from '@threadnote/store/resource-store';
import type {ShareWriteLock} from '../effect/share/lock.js';
import {publishShareGitChange, SHARE_GIT_FSYNC_CONFIG, type writeSharedWorktreeFile} from '../share/git.js';
import type {applySharedWorktreeFilesToCanonicalStore} from '../share/sync.js';
import type {ShareRuntime} from '../types.js';
import {runCommand} from '../utils.js';
import type {TeamMemoryConflictStore} from './conflicts.js';
import type {TeamMemoryMetrics, TeamMemoryPushResult} from './metrics.js';
import type {TeamMemoryWriteJournal} from './write_journal.js';

/** Runs Git for the share pipeline. Tests script it; production runs `git` with Git fsync. */
export interface ShareGitRunner {
  /**
   * Runs `git -C <worktree> <args>` and returns the result; a non-zero exit is a result, not a failure. `input` is
   * sent on standard input.
   */
  readonly run: (worktree: string, args: readonly string[], input?: string) => Effect.Effect<CommandResult, unknown>;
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
    run: (worktree, args, input) =>
      runCommand('git', [...SHARE_GIT_FSYNC_CONFIG, '-C', worktree, ...args], {
        allowFailure: true,
        ...(input === undefined ? {} : {input: new TextEncoder().encode(input)}),
      }).pipe(Effect.provideContext(services)),
  } satisfies ShareGitRunner;
});

/** One local commit that the remote does not have yet. Entries are compared by identity. */
export interface PendingCommit {
  /** When the writer first counted the commit: its start, or the local commit after it. */
  readonly at: number;
}

/**
 * A request to bring the native store and the journal in line with Git, under the share lock. `conflicted` names
 * the files that a rebase resolved to the remote version; the journal names the others.
 */
export interface ReconcileRequest {
  readonly conflicted: readonly string[];
  readonly base?: string;
  readonly localHead?: string;
}

export interface Lane {
  readonly share: string;
  readonly worktree: string;
  /** The share root URI; a memory URI is this root, a slash, and its worktree path. */
  readonly root: string;
  readonly lock: ShareWriteLock;
  readonly wake: Queue.Queue<void>;
  /** The operator retry: it ends a backoff wait at once. */
  readonly retryNow: Queue.Queue<void>;
  branch: string | undefined;
  lastPush: TeamMemoryPushResult | undefined;
  pending: PendingCommit[];
  retrying: boolean;
  recovering: boolean;
  permanentFailure: 'git-unavailable' | 'permanent-error' | undefined;
  backoffMilliseconds: number;
  /** When the backoff wait of a failed push ends, in epoch milliseconds; `undefined` outside a backoff. */
  retryAt: number | undefined;
  authRetried: boolean;
  /** A reconcile that has not finished; no write of the share is marked `pushed` until it does. */
  reconcile: ReconcileRequest | undefined;
  /** Memory files that a crash left uncommitted and that do not match the store; `undefined` when unchecked. */
  unresolvedFiles: readonly string[] | undefined;
  /** The count of all such files; the list is capped. */
  unresolvedTotal: number;
}

/** The services that the lane modules provide to their store and worktree steps. */
export type LaneServices =
  | FileSystem.FileSystem
  | Path.Path
  | ResourceStore
  | Effect.Services<ReturnType<typeof applySharedWorktreeFilesToCanonicalStore>>
  | Effect.Services<ReturnType<typeof writeSharedWorktreeFile>>;

/** What the reconcile and push lane modules share with the writer. */
export interface LaneDependencies {
  readonly git: ShareGitRunner;
  readonly journal: TeamMemoryWriteJournal;
  readonly conflicts: TeamMemoryConflictStore;
  readonly metrics: Pick<TeamMemoryMetrics, 'sharePush' | 'shareRebaseConflict' | 'shareTokenFailure'>;
  readonly runtime: ShareRuntime;
  readonly services: Context.Context<LaneServices>;
}

/** The version prefix of the journal digest of durable content. A record without it never proves a local write. */
const DIGEST_VERSION = 'sha256c1:';

/**
 * The journal digest of durable content: the versioned SHA-256 of the canonical memory document content, so a store
 * copy and a worktree copy of the same memory compare equal.
 */
export const teamMemoryContentDigest = (content: string) =>
  `${DIGEST_VERSION}${sha256HexSync(canonicalMemoryDocumentContent(content))}`;

/** True when a journal digest has the current version. */
export const isCurrentDigest = (digest: string | undefined) =>
  digest !== undefined && EffectString.startsWith(DIGEST_VERSION)(digest);

export const sameContent = (left: string | undefined, right: string | undefined) =>
  left === undefined || right === undefined
    ? left === right
    : canonicalMemoryDocumentContent(left) === canonicalMemoryDocumentContent(right);

/** Memory files that the writer owns in a share worktree: durable project memories. */
export const OWNED_MEMORY_PATH = /^durable\/projects\/(?:[^/.][^/]*\/)+[^/.][^/]*\.md$/u;
/** The worktree directory of the owned memory files, for path-limited Git commands. */
export const OWNED_MEMORY_DIRECTORY = 'durable/projects';

/** The most uncommitted worktree paths that a share status names. */
export const MAX_UNRESOLVED_FILES = 20;

export const lines = (text: string) => EffectArray.filter(EffectString.split('\n')(EffectString.trim(text)), Boolean);

const COUNT = /^\d{1,9}$/u;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** A count that Git printed, or `undefined` when the command failed or printed anything else. */
export const parseGitCount = (result: CommandResult) => {
  const text = EffectString.trim(result.stdout);
  return result.exitCode === 0 && COUNT.test(text) ? Number(text) : undefined;
};

/** A full object name that Git printed, or `undefined` when the command failed or printed anything else. */
export const parseGitSha = (result: CommandResult) => {
  const text = EffectString.trim(result.stdout);
  return result.exitCode === 0 && SHA.test(text) ? text : undefined;
};
