import {
  Array as EffectArray,
  Cause,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ResourceStore} from '@threadnote/store/resource-store';
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import {
  makeTeamMemoryChangeFeed,
  readChangeFeedAfter,
  TEAM_MEMORY_CHANGE_FEED_CURSOR_PATH,
  writeChangeFeedCursor,
} from './change_feed.js';
import {writeJsonFileDurably} from './lane.js';
import type {TeamMemoryMetrics} from './metrics.js';
import type {TeamMemoryObjectStore} from './object_store.js';
import {
  collectTeamMemorySnapshotParts,
  decodeSnapshotArchive,
  makeTeamMemorySnapshots,
  readLatestSnapshot,
  snapshotPartKey,
} from './snapshots.js';
import {makeTeamMemoryWriteJournal, TEAM_MEMORY_WRITE_JOURNAL_PATH} from './write_journal.js';
import {makeTeamMemoryWriter, type TeamMemoryWriter, type TeamMemoryWriterOptions} from './write_pipeline.js';

/**
 * The durable memories that a volume recovery restored and that wait for their share: written before the journal
 * exists, removed entry by entry as each memory is settled in Git, so a crash during recovery resumes it.
 */
export const TEAM_MEMORY_RECOVERY_PATH = ['threadnote', 'team-memory', 'recovery.json'] as const;

/** The replay keeps at most this many recent versions of one memory; the newest one that Git has is the base. */
const MAX_RESTORED_VERSIONS = 20;

/** A share whose recovery answered `retry` tries again after this wait, at most this many times per onboarding. */
const RESTORE_RETRY_MILLISECONDS = 5000;
const RESTORE_ATTEMPTS = 60;

const RestoredDurable = Schema.Struct({
  share: Schema.String,
  path: Schema.String,
  uri: Schema.String,
  /** The bodies of the memory in feed order; `null` is a delete. */
  versions: Schema.Array(Schema.NullOr(Schema.String)),
});
const RecoveryFile = Schema.Struct({floor: Schema.Int, durables: Schema.Array(RestoredDurable)});
const decodeRecoveryFile = Schema.decodeUnknownOption(Schema.fromJsonString(RecoveryFile));
type RestoredDurableEntry = typeof RestoredDurable.Type;

export class TeamMemoryRecoveryError extends Schema.TaggedError<
  TeamMemoryRecoveryError,
  {readonly brand: unique symbol}
>()('TeamMemoryRecoveryError', {message: Schema.String}) {}

/**
 * Restores a lost writer volume from the object store, before the writer starts. It runs only on a data home without
 * a write journal, the sign of a new empty volume, or to resume a recovery that a crash cut short. It reads the
 * latest snapshot and the change-feed records after it, writes the handoffs to the store at once (they are never in
 * Git), and keeps the durable memories in the recovery file until their share is served (`restoreShare`). Then it
 * raises the journal floor and the feed cursor to the last restored sequence, so new writes continue the feed. Only
 * a batch that was acknowledged but never uploaded is missing. A snapshot part that is missing or whose hash does
 * not match fails the start: the writer never serves a partial restore.
 */
export const restoreTeamMemoryVolume = Effect.fnUntraced(function* (
  runtime: TeamMemoryWriterOptions['runtime'],
  objectStore: TeamMemoryObjectStore,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* ResourceStore;
  const home = runtime.agentContextHome;
  const recoveryFile = path.join(home, ...TEAM_MEMORY_RECOVERY_PATH);
  const location = {account: runtime.account, home, user: runtime.user};

  const persistLock = yield* Semaphore.make(1);
  /** Shares restore in their own fibers; one write of the recovery file runs at a time. */
  const persist = (floor: number, durables: readonly RestoredDurableEntry[]) =>
    Semaphore.withPermits(
      persistLock,
      1,
    )(
      durables.length === 0
        ? fs.remove(recoveryFile, {force: true})
        : writeJsonFileDurably(fs, path.dirname(recoveryFile), recoveryFile, {durables, floor}),
    );

  const recoveryText = yield* fs.readFileString(recoveryFile).pipe(Effect.option);
  let state = Option.getOrUndefined(Option.flatMap(recoveryText, decodeRecoveryFile));
  if (Option.isSome(recoveryText) && state === undefined)
    return yield* TeamMemoryRecoveryError.make({
      message: `The volume recovery file ${recoveryFile} does not parse; the writer does not start. Check it, or remove it to give up the durable memories that it holds.`,
    });
  const journalExists = yield* fs.exists(path.join(home, ...TEAM_MEMORY_WRITE_JOURNAL_PATH));
  if (state === undefined && !journalExists) {
    const manifest = yield* readLatestSnapshot(objectStore);
    const after = manifest?.sequence ?? 0;
    const records = yield* readChangeFeedAfter(objectStore, after);
    if (manifest !== undefined || records.length > 0) {
      const durables = new Map<string, {share: string; path: string; versions: (string | null)[]}>();
      const handoffs = new Map<string, string | undefined>();
      for (const part of manifest?.parts ?? []) {
        const isShare = EffectString.startsWith('share/')(part.name);
        if (part.name !== 'handoffs' && !isShare) continue;
        const bytes = yield* objectStore.get(snapshotPartKey(part.hash));
        const entries =
          bytes === undefined || sha256HexSync(bytes) !== part.hash ? undefined : decodeSnapshotArchive(bytes);
        if (entries === undefined)
          return yield* TeamMemoryRecoveryError.make({
            message: `Snapshot ${after} part ${part.name} is missing or damaged; the writer does not start.`,
          });
        for (const entry of entries)
          if (!isShare) handoffs.set(entry.uri, entry.content);
          else if (entry.path !== undefined)
            durables.set(entry.uri, {
              path: entry.path,
              share: EffectString.slice('share/'.length)(part.name),
              versions: [entry.content],
            });
      }
      let last = after;
      for (const record of records) {
        if (record.sequence !== last + 1)
          yield* Effect.logWarning(
            `The change feed has no record between ${last} and ${record.sequence}; those batches are not restored.`,
          );
        last = Math.max(last, record.sequence);
        for (const change of record.changes) {
          const body = change.op === 'delete' ? undefined : change.body;
          if (record.kind === 'handoff') handoffs.set(change.uri, body);
          else if (change.share !== undefined && change.path !== undefined) {
            const entry = durables.get(change.uri) ?? {path: change.path, share: change.share, versions: []};
            entry.versions.push(body ?? null);
            if (entry.versions.length > MAX_RESTORED_VERSIONS) entry.versions.shift();
            durables.set(change.uri, entry);
          }
        }
      }
      // Handoffs first: a crash before the recovery file repeats the whole recovery, which writes them again.
      for (const [uri, content] of handoffs)
        yield* content === undefined
          ? Effect.ignore(store.remove(location, uri))
          : Effect.asVoid(store.write(location, uri, content, {mode: 'upsert'}));
      state = {
        durables: EffectArray.flatMap([...durables], ([uri, entry]) =>
          entry.versions.at(-1) === null || entry.versions.length === 0 ? [] : [{...entry, uri}],
        ),
        floor: last,
      };
      yield* writeJsonFileDurably(fs, path.dirname(recoveryFile), recoveryFile, state);
      yield* Effect.logWarning(
        `Team memory volume recovery: restored snapshot ${after} and the change feed through ${last}: ${handoffs.size} handoffs, ${state.durables.length} durable memories to check against Git.`,
      );
    }
  }
  if (state !== undefined) {
    // The journal and the feed continue after the restored sequence; both steps are idempotent.
    const journal = yield* makeTeamMemoryWriteJournal(home);
    yield* journal.raiseFloor(state.floor);
    const cursorFile = path.join(home, ...TEAM_MEMORY_CHANGE_FEED_CURSOR_PATH);
    if (!(yield* fs.exists(cursorFile))) yield* writeChangeFeedCursor(home, state.floor);
    if (state.durables.length === 0) yield* fs.remove(recoveryFile, {force: true});
  }
  let durables: readonly RestoredDurableEntry[] = state?.durables ?? [];
  const floor = state?.floor ?? 0;

  /**
   * Brings the restored durable memories of one served share into Git through the writer pipeline (see
   * `restoreDurable`), and removes each settled one from the recovery file. A share that answers `retry`, for
   * example while it refreshes its store, tries again after a wait.
   */
  const restoreShare = (writer: Pick<TeamMemoryWriter, 'restoreDurable'>, share: string) =>
    Effect.gen(function* () {
      for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt += 1) {
        const waiting = EffectArray.filter(durables, entry => entry.share === share);
        if (waiting.length === 0) return;
        const settled = new Set<RestoredDurableEntry>();
        for (const entry of waiting) {
          const outcome = yield* writer
            .restoreDurable(
              share,
              entry.path,
              EffectArray.map(entry.versions, version => version ?? undefined),
            )
            .pipe(
              Effect.catchCauseIf(
                cause => !Cause.hasInterrupts(cause),
                cause =>
                  Effect.as(
                    Effect.logError(`Team memory volume recovery: ${entry.uri} was not restored yet.`, cause),
                    'retry' as const,
                  ),
              ),
            );
          if (outcome === 'conflict')
            yield* Effect.logWarning(
              `Team memory volume recovery: Git changed ${entry.uri} since the restored version; a share conflict keeps it.`,
            );
          if (outcome !== 'retry' && outcome !== 'not-served') settled.add(entry);
        }
        durables = EffectArray.filter(durables, entry => !settled.has(entry));
        yield* Effect.suspend(() => persist(floor, durables));
        if (EffectArray.every(durables, entry => entry.share !== share)) return;
        yield* Effect.sleep(RESTORE_RETRY_MILLISECONDS);
      }
    });

  return {
    /** True while restored durable memories wait for a share. */
    pending: () => durables.length > 0,
    restoreShare,
  };
});

export type TeamMemoryVolumeRecovery = Effect.Success<ReturnType<typeof restoreTeamMemoryVolume>>;

export interface TeamMemoryWriterRoleOptions extends Omit<TeamMemoryWriterOptions, 'metrics' | 'shares'> {
  readonly metrics: TeamMemoryMetrics;
  readonly objectStore: TeamMemoryObjectStore;
  readonly shares?: TeamMemoryWriterOptions['shares'];
  /** Test seams for the change feed and the snapshot schedule. */
  readonly feedUploadDelayMilliseconds?: number;
  readonly snapshotIntervalMilliseconds?: number;
  readonly snapshotEarlyChanges?: number;
  readonly snapshotKeep?: number;
}

/**
 * The writer role: volume recovery first, then the write pipeline, the change feed uploader and the snapshot
 * publisher, all in the caller scope. The returned onboarding target restores the durable memories of a lost volume
 * as each share is served.
 */
export const startTeamMemoryWriterRole = Effect.fnUntraced(function* (options: TeamMemoryWriterRoleOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* ResourceStore;
  const runtime = options.runtime;
  const recovery = yield* restoreTeamMemoryVolume(runtime, options.objectStore);
  const writer = yield* makeTeamMemoryWriter({...options, shares: []});
  const location = {account: runtime.account, home: runtime.agentContextHome, user: runtime.user};
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof collectTeamMemorySnapshotParts>>>();

  /** The feed reports its uploads to the snapshots, which start after it because they flush it first. */
  const uploads: {notify: (count: number) => Effect.Effect<void>} = {notify: () => Effect.void};
  const feed = yield* makeTeamMemoryChangeFeed({
    home: runtime.agentContextHome,
    journal: writer.journal,
    objectStore: options.objectStore,
    onResult: options.metrics.changeFeedUpload,
    onUploaded: count => uploads.notify(count),
    // A durable body is the worktree file that Git committed, read in the share lock, so a rebase in flight never
    // shows a partial state. A handoff, or a share that is not served, reads the store.
    readBody: record =>
      Effect.gen(function* () {
        const share = record.share;
        const worktree = share === undefined ? undefined : writer.shareWorktree(share);
        const lock = share === undefined ? undefined : writer.lockFor(share);
        if (worktree !== undefined && lock !== undefined && record.path !== undefined)
          return Option.getOrUndefined(
            yield* lock(fs.readFileString(path.join(worktree, record.path)).pipe(Effect.option)),
          );
        return Option.getOrUndefined(yield* store.read(location, record.uri).pipe(Effect.option));
      }),
    ...(options.feedUploadDelayMilliseconds === undefined
      ? {}
      : {uploadDelayMilliseconds: options.feedUploadDelayMilliseconds}),
  });
  const snapshots = yield* makeTeamMemorySnapshots({
    collect: Effect.gen(function* () {
      const statuses = yield* writer.shareStatuses;
      return yield* collectTeamMemorySnapshotParts(
        runtime,
        EffectArray.flatMap(statuses, status => {
          const worktree = writer.shareWorktree(status.share);
          const lock = writer.lockFor(status.share);
          return worktree === undefined
            ? []
            : [
                {
                  id: status.share,
                  root: cursorCloudMemoryRoot(runtime.user, status.share),
                  worktree,
                  ...(lock === undefined ? {} : {lock}),
                },
              ];
        }),
      );
    }).pipe(Effect.provideContext(services)),
    flush: feed.flush,
    objectStore: options.objectStore,
    onResult: options.metrics.snapshotPublish,
    ...(options.snapshotIntervalMilliseconds === undefined
      ? {}
      : {intervalMilliseconds: options.snapshotIntervalMilliseconds}),
    ...(options.snapshotEarlyChanges === undefined ? {} : {earlyChanges: options.snapshotEarlyChanges}),
    ...(options.snapshotKeep === undefined ? {} : {keep: options.snapshotKeep}),
  });
  uploads.notify = snapshots.noteChanges;

  const addShare = (share: {readonly id: string; readonly worktree: string}) =>
    Effect.gen(function* () {
      yield* writer.addShare(share);
      if (recovery.pending() && writer.hasShare(share.id))
        yield* Effect.forkIn(
          recovery.restoreShare(writer, share.id).pipe(
            Effect.catchCauseIf(
              cause => !Cause.hasInterrupts(cause),
              cause => Effect.logError(`Team memory volume recovery of share ${share.id} failed.`, cause),
            ),
          ),
          scope,
        );
    });
  for (const share of options.shares ?? []) yield* addShare(share);

  return {
    feed,
    onboarding: {addShare, hasShare: writer.hasShare, retainRefreshes: writer.retainRefreshes},
    recovery,
    snapshots,
    writer,
  };
});

export type TeamMemoryWriterRole = Effect.Success<ReturnType<typeof startTeamMemoryWriterRole>>;
