import {
  Array as EffectArray,
  Cause,
  type Context,
  Effect,
  FileSystem,
  type Path,
  type Queue,
  type Semaphore,
  String as EffectString,
} from 'effect';
import {canonicalMemoryDocumentContent} from '@threadnote/memory/document';
import {type BinaryCommandResult, type CommandResult, runBinaryCommandEffect} from '@threadnote/platform/command';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import type {ResourceStore} from '@threadnote/store/resource-store';
import type {ShareWriteLock} from '../effect/share/lock.js';
import {publishShareGitChange, SHARE_GIT_FSYNC_CONFIG, type writeSharedWorktreeFile} from '../share/git.js';
import type {applySharedWorktreeFilesToCanonicalStore} from '../share/sync.js';
import type {ShareRuntime} from '../types.js';
import {runCommand} from '../utils.js';
import type {TeamMemoryConflictStore} from './conflicts.js';
import type {TeamMemoryMetrics, TeamMemoryPushResult} from './metrics.js';
import type {SharePermanentFailure} from './share_health.js';
import type {TeamMemoryWriteJournal} from './write_journal.js';

/** Runs Git for the share pipeline. Tests script it; production runs `git` with Git fsync. */
export interface ShareGitRunner {
  /**
   * Runs `git -C <worktree> <args>` and returns the result; a non-zero exit is a result, not a failure. `input` is
   * sent on standard input.
   */
  readonly run: (worktree: string, args: readonly string[], input?: string) => Effect.Effect<CommandResult, unknown>;
  /**
   * Like `run`, with the standard output as bytes, for output that carries byte lengths such as `cat-file --batch`.
   * A runner without it makes those reads fall back to one `run` per object.
   */
  readonly runBytes?: (
    worktree: string,
    args: readonly string[],
    input?: string,
  ) => Effect.Effect<BinaryCommandResult, unknown>;
  /** Stages and commits one path without a push. */
  readonly commit: (
    worktree: string,
    relativePath: string,
    message: string,
  ) => Effect.Effect<readonly string[], unknown>;
}

/**
 * The environment of server Git: the process environment with the C locale, so the Git messages that the writer
 * parses, such as a missing path in `git show`, are English on every pod.
 */
export const shareGitEnvironment = Effect.gen(function* () {
  const system = yield* SystemInfo;
  return {...system.environment(), LANG: 'C', LC_ALL: 'C'} satisfies NodeJS.ProcessEnv;
});

export const makeDefaultShareGitRunner = Effect.fnUntraced(function* () {
  const services = yield* Effect.context<
    | SystemInfo
    | Effect.Services<ReturnType<typeof runCommand>>
    | Effect.Services<ReturnType<typeof runBinaryCommandEffect>>
    | Effect.Services<ReturnType<typeof publishShareGitChange>>
  >();
  const withEnvironment = <A, E, R>(run: (env: NodeJS.ProcessEnv) => Effect.Effect<A, E, R>) =>
    Effect.flatMap(shareGitEnvironment, run).pipe(Effect.provideContext(services));
  return {
    commit: (worktree, relativePath, message) =>
      withEnvironment(env => publishShareGitChange(worktree, relativePath, message, {env, fsync: true, push: false})),
    run: (worktree, args, input) =>
      withEnvironment(env =>
        runCommand('git', [...SHARE_GIT_FSYNC_CONFIG, '-C', worktree, ...args], {
          allowFailure: true,
          env,
          ...(input === undefined ? {} : {input: new TextEncoder().encode(input)}),
        }),
      ),
    // A non-zero exit fails here; the callers fall back to `run`.
    runBytes: (worktree, args, input) =>
      withEnvironment(env =>
        runBinaryCommandEffect('git', [...SHARE_GIT_FSYNC_CONFIG, '-C', worktree, ...args], {
          env,
          ...(input === undefined ? {} : {input: new TextEncoder().encode(input)}),
        }),
      ),
  } satisfies ShareGitRunner;
});

/**
 * Logs a failure or a defect with `message` and succeeds with `fallback`; an interrupt stays an interrupt, so the
 * fiber still stops.
 */
export const catchLogged =
  <B>(message: string, fallback: B) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    Effect.catchCause(self, cause =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.as(Effect.logError(message, cause), fallback),
    );

/**
 * Writes a JSON file of the writer data home durably: a temporary file is written and fsynced, then renamed over the
 * file, and the directory is fsynced. A reader sees the old or the new content, never a torn file.
 */
export const writeJsonFileDurably = (fs: FileSystem.FileSystem, directory: string, file: string, value: unknown) =>
  Effect.gen(function* () {
    const temporary = `${file}.tmp`;
    yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
    yield* fs.writeFileString(temporary, JSON.stringify(value), {mode: 0o600});
    yield* syncWritableFile(fs, temporary);
    yield* fs.rename(temporary, file);
    yield* syncDirectoryBestEffort(fs, directory);
  });

/** One local commit that the remote does not have yet. Entries are compared by identity. */
export interface PendingCommit {
  /** When the writer first counted the commit: its start, or the local commit after it. */
  readonly at: number;
}

/**
 * The store sync marker of a share: Git brought remote content into HEAD, so the native store and the recall index
 * may lag HEAD since `from`. It is durable from before the rebase until the lost local versions are recorded and the
 * store followed Git; while it is set, the share accepts no durable write (see `storeFollowsGit`).
 */
export interface StoreSyncMarker {
  /**
   * HEAD before the first rebase that the store has not followed yet. `undefined` when the marker file did not
   * parse: the store then follows every owned memory path of HEAD.
   */
  readonly from: string | undefined;
  /**
   * The rebases whose lost local versions are not recorded yet: HEAD before the first of them and the remote commit
   * of the last one. `undefined` once the capture is durable, so the next rebase starts its capture at its own HEAD.
   */
  capture: {readonly from: string; readonly onto: string} | undefined;
  /** When the marker was first set, in epoch milliseconds; a marker older than the stuck age makes the share `stuck`. */
  readonly since: number;
  /**
   * True, in memory only, when the marker covers only commits of the server itself (a volume recovery restore), which
   * have their own journal records, so the follow journals no `remote` records. A marker read after a crash lacks it
   * and journals them again, which is harmless.
   */
  readonly own?: boolean;
  /**
   * True after a config onboarding ingest (see `finishShareOnboarding`), or for a registered share that readers may
   * lack (see `requireShareJournal`): the store has every owned memory file of HEAD (`from` is `undefined`), so the
   * follow does not fill it again; it only journals the files as one `remote` batch, which the feed lacks. A rebase
   * that replaces the marker drops it, and the store follows all of HEAD.
   */
  readonly ingested?: boolean;
}

/** Why the store cannot load a remote file. These refusals do not change when the apply is tried again. */
export type UnresolvedRemoteReason = 'identity-changed' | 'unparseable';

export interface Lane {
  readonly share: string;
  readonly worktree: string;
  /** The share root URI; a memory URI is this root, a slash, and its worktree path. */
  readonly root: string;
  readonly lock: ShareWriteLock;
  /**
   * Serializes the network Git commands of the share, `git fetch` and `git push`, which both update
   * `refs/remotes/origin/<branch>`. It is apart from `lock`, so writes never wait for the network. Lock order: it is a
   * leaf lock. It is held only around one network Git command, never while `lock` is held, and nothing takes `lock`
   * while holding it, so the two locks cannot deadlock.
   */
  readonly network: Semaphore.Semaphore;
  readonly wake: Queue.Queue<void>;
  /** The operator retry: it ends a backoff wait at once. */
  readonly retryNow: Queue.Queue<void>;
  branch: string | undefined;
  lastPush: TeamMemoryPushResult | undefined;
  pending: PendingCommit[];
  retrying: boolean;
  recovering: boolean;
  permanentFailure: SharePermanentFailure | undefined;
  backoffMilliseconds: number;
  /** When the backoff wait of a failed push ends, in epoch milliseconds; `undefined` outside a backoff. */
  retryAt: number | undefined;
  authRetried: boolean;
  /** Set while the store may lag HEAD; see `StoreSyncMarker`. */
  storeSync: StoreSyncMarker | undefined;
  /** Memory files that a crash left uncommitted and that do not match the store; `undefined` when unchecked. */
  unresolvedFiles: readonly string[] | undefined;
  /** The count of all such files; the list is capped. */
  unresolvedTotal: number;
  /**
   * Remote files in HEAD that the store refuses for good, by worktree path. The store keeps its last good copy, reads
   * serve it, and writes to such a memory fail; the share follows Git for every other file.
   */
  unresolvedRemote: Map<string, UnresolvedRemoteReason>;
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
  /**
   * True while volume recovery still brings this memory file of a lost volume into Git (see
   * `TeamMemoryWriterOptions.restoredPendingPath`).
   */
  readonly restoredPendingPath?: (share: string, path: string) => boolean;
}

/** The version prefix of the journal digest of durable content. */
const DIGEST_VERSION = 'sha256c1:';

/**
 * The journal digest of durable content: the versioned SHA-256 of the canonical memory document content, so a store
 * copy and a worktree copy of the same memory compare equal.
 */
export const teamMemoryContentDigest = (content: string) =>
  `${DIGEST_VERSION}${sha256HexSync(canonicalMemoryDocumentContent(content))}`;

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

export type PushFailureClass = Exclude<TeamMemoryPushResult, 'ok'>;

/** Only clearly permanent causes stop a share; a generic `[remote rejected]` such as a ref lock race retries. */
const PERMANENT_PUSH_FAILURE =
  /permission to \S+ denied|repository not found|does not appear to be a git repository|protected branch|permission denied \(publickey\)/iu;
const AUTH_PUSH_FAILURE = /authentication failed|could not read username|invalid username or password|access denied/iu;
const REJECTED_PUSH_FAILURE = /non-fast-forward|\(fetch first\)|\[rejected\]|updates were rejected/iu;
const RATE_LIMITED_PUSH_FAILURE = /rate limit|too many requests|returned error: 429/iu;
const HTTP_STATUS = /returned error: (?<status>\d{3})/u;

/**
 * Classifies the output of a failed push or fetch. The HTTP status decides first where Git prints one: `401` is an
 * expired token that the credential helper reads again, `403` and `404` are lost access, and `5xx` is transient. A
 * rate limit is transient even with `403`. Without a status, a policy rejection and lost access are permanent, an
 * authentication message is `auth`, a non-fast-forward needs a fetch and rebase, and anything else, such as a
 * network error, is transient.
 */
export function classifyPushFailure(output: string): PushFailureClass {
  if (RATE_LIMITED_PUSH_FAILURE.test(output)) return 'transient';
  const status = Number(HTTP_STATUS.exec(output)?.groups?.status ?? Number.NaN);
  if (status === 401) return 'auth';
  if (status === 403 || status === 404) return 'permanent';
  if (status >= 500) return 'transient';
  if (PERMANENT_PUSH_FAILURE.test(output)) return 'permanent';
  if (AUTH_PUSH_FAILURE.test(output)) return 'auth';
  if (REJECTED_PUSH_FAILURE.test(output)) return 'rejected';
  return 'transient';
}
