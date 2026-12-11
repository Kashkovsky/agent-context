import {Array as EffectArray, Effect, FileSystem, Option, Path, Predicate, Queue, Schema, Semaphore} from 'effect';
import {ResourceStore} from '@threadnote/store/resource-store';
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import {foldChangeFeedAfter, makeTeamMemoryChangeFeed, type TeamMemoryChangeFeedRecord} from './change_feed.js';
import {runTeamMemoryHandoffCleanup, scheduleTeamMemoryHandoffCleanup} from './handoff_cleanup.js';
import {catchLogged, writeJsonFileDurably} from './lane.js';
import {requireShareJournal} from './reconcile.js';
import type {TeamMemoryMetrics} from './metrics.js';
import type {TeamMemoryObjectStore} from './object_store.js';
import {
  collectTeamMemorySnapshotParts,
  decodeSnapshotArchive,
  listSnapshotKeys,
  makeTeamMemorySnapshots,
  readSnapshotManifest,
  readWorktreeMemoryFile,
  isSnapshotArchivePart,
  isTeamMemoryDurableUri,
  isTeamMemoryHandoffUri,
  readSnapshotParts,
  snapshotPartShare,
  type TeamMemoryFeedUpload,
  type TeamMemorySnapshotArchiveEntry,
} from './snapshots.js';
import {makeTeamMemoryWriteJournal, TEAM_MEMORY_WRITE_JOURNAL_PATH} from './write_journal.js';
import {makeTeamMemoryWriter, type TeamMemoryWriter, type TeamMemoryWriterOptions} from './write_pipeline.js';

/**
 * The durable memories that a volume recovery restored and that wait for their share: written before the journal
 * exists, removed entry by entry as each memory is settled in Git, so a crash during recovery resumes it.
 */
export const TEAM_MEMORY_RECOVERY_PATH = ['threadnote', 'team-memory', 'recovery.json'] as const;

/**
 * The restored durable memories that recovery gave up because their share left the config, kept for the operator.
 * Each drop adds its entries.
 */
const TEAM_MEMORY_RECOVERY_DROPPED_PATH = ['threadnote', 'team-memory', 'recovery-dropped.json'] as const;

/** The replay keeps at most this many recent versions of one memory; the newest one that Git has is the base. */
const MAX_RESTORED_VERSIONS = 20;

/** A share whose recovery answered `retry` tries again after a wait that doubles up to the maximum. */
const RESTORE_RETRY_MILLISECONDS = 5000;
const MAX_RESTORE_RETRY_MILLISECONDS = 60_000;

const RestoredDurable = Schema.Struct({
  share: Schema.String,
  path: Schema.String,
  uri: Schema.String,
  /** The bodies of the memory in feed order; `null` is a delete or a memory that the remote branch did not have. */
  versions: Schema.Array(Schema.NullOr(Schema.String)),
  /** The sequence of the write of the lost volume that the latest version comes from, when it is known. */
  sequence: Schema.optionalKey(Schema.Int),
});
const RecoveryFile = Schema.Struct({
  floor: Schema.Int,
  /** The writer epoch of the lost volume, absent when its operation IDs had none. */
  previousEpoch: Schema.optionalKey(Schema.String),
  durables: Schema.Array(RestoredDurable),
});
const decodeRecoveryFile = Schema.decodeUnknownOption(Schema.fromJsonString(RecoveryFile));
const decodeDroppedFile = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(RestoredDurable)));
type RestoredDurableEntry = typeof RestoredDurable.Type;
type RecoveryState = typeof RecoveryFile.Type;

export class TeamMemoryRecoveryError extends Schema.TaggedError<
  TeamMemoryRecoveryError,
  {readonly brand: unique symbol}
>()('TeamMemoryRecoveryError', {message: Schema.String}) {}

/** The restore state while the snapshot and the feed replay: the latest versions by URI. */
interface Replay {
  readonly durables: Map<
    string,
    {share: string; path: string; versions: (string | null)[]; sequence?: number; restore: boolean}
  >;
  readonly handoffs: Map<string, string | undefined>;
  rejected: number;
}

/**
 * Restores a lost writer volume from the object store, before the writer starts. It runs only on a data home without
 * a write journal, the sign of a new empty volume, or to resume a recovery that a crash cut short. It reads the
 * latest snapshot that restores whole (a missing or damaged part falls back to the next older kept snapshot) and the
 * change-feed records after it, writes the handoffs to the store at once (they are never in Git), and keeps the
 * durable memories that may be missing in Git in the recovery file until their share is served (`restoreShare`).
 * Then the journal starts a new writer epoch above the last restored sequence, so new writes continue the feed and an
 * operation of the lost volume is never taken for a new one. Only a batch that was acknowledged but never uploaded is
 * missing. A missing or damaged feed record fails the start: the writer never serves a partial restore. Only a
 * handoff under the handoff root and a durable memory whose URI is its share root and owned path are restored; any
 * other entry is refused and counted.
 */
const restoreTeamMemoryVolume = Effect.fnUntraced(function* (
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
  /**
   * Writes the restored memories that still wait (`durables`) to the recovery file, with the floor and the epoch of
   * the recovery. Shares restore in their own fibers; one write runs at a time, and each writes the list as it is when
   * the write starts, so a slower write never puts back an entry that another one removed.
   */
  const persist = (recovery: Pick<RecoveryState, 'floor' | 'previousEpoch'>) =>
    Semaphore.withPermits(
      persistLock,
      1,
    )(
      Effect.suspend(() =>
        durables.length === 0
          ? fs.remove(recoveryFile, {force: true})
          : writeJsonFileDurably(fs, path.dirname(recoveryFile), recoveryFile, {
              durables,
              floor: recovery.floor,
              ...(recovery.previousEpoch === undefined ? {} : {previousEpoch: recovery.previousEpoch}),
            }),
      ),
    );

  const isHandoff = (uri: string) => isTeamMemoryHandoffUri(runtime.user, uri);
  const isDurable = (share: string, relativePath: string, uri: string) =>
    isTeamMemoryDurableUri(runtime.user, share, relativePath, uri);

  const addVersion = (
    replay: Replay,
    change: {readonly share: string; readonly path: string; readonly uri: string},
    body: string | null,
    restore: boolean,
    sequence: number | undefined,
  ) => {
    const entry = replay.durables.get(change.uri) ?? {path: change.path, restore, share: change.share, versions: []};
    // A `remote` version with the content of the restore-eligible version before it is that write seen again, for
    // example an unpushed restored file that a store follow journaled as remote after the writer lost its `own`
    // marker: it keeps the restore and the sequence of the write.
    const sameWrite = !restore && entry.restore && body !== null && body === entry.versions.at(-1);
    entry.versions.push(body);
    if (entry.versions.length > MAX_RESTORED_VERSIONS) entry.versions.shift();
    if (sameWrite) {
      replay.durables.set(change.uri, entry);
      return;
    }
    entry.restore = restore;
    if (sequence === undefined) delete entry.sequence;
    else entry.sequence = sequence;
    replay.durables.set(change.uri, entry);
  };

  /** Applies one archive entry of a snapshot part. */
  const applyArchiveEntry = (replay: Replay, partName: string, entry: TeamMemorySnapshotArchiveEntry) => {
    if (partName === 'handoffs') {
      if (isHandoff(entry.uri)) replay.handoffs.set(entry.uri, entry.content);
      else replay.rejected += 1;
      return;
    }
    const share = snapshotPartShare(partName);
    if (share === undefined || entry.path === undefined || !isDurable(share, entry.path, entry.uri)) {
      replay.rejected += 1;
      return;
    }
    const change = {path: entry.path, share, uri: entry.uri};
    // An unpushed memory starts from the version that the remote branch had, so recovery can tell whether Git
    // moved since.
    if (entry.unpushed === true) addVersion(replay, change, entry.base ?? null, false, undefined);
    addVersion(replay, change, entry.content, entry.unpushed === true, entry.sequence);
  };

  /** Applies one change-feed record. */
  const applyRecord = (replay: Replay, record: TeamMemoryChangeFeedRecord) => {
    for (const change of record.changes) {
      const body = change.op === 'delete' ? undefined : change.body;
      if (record.kind === 'handoff') {
        if (isHandoff(change.uri)) replay.handoffs.set(change.uri, body);
        else replay.rejected += 1;
      } else if (change.share === undefined || change.path === undefined) replay.rejected += 1;
      else if (!isDurable(change.share, change.path, change.uri)) replay.rejected += 1;
      else
        addVersion(
          replay,
          {path: change.path, share: change.share, uri: change.uri},
          // A remote change that the feed uploaded without its body (see `CHANGE_FEED_MAX_RECORD_BYTES`) is an
          // unknown version: it is never a base, so a server write after it restores only as a share conflict.
          body ?? null,
          // A remote change is the version that Git holds; only a server write may be missing in Git.
          record.kind === 'durable',
          record.kind === 'durable' ? record.sequence : undefined,
        );
    }
  };

  /** Loads one snapshot whole, or fails with the reason. */
  const loadSnapshot = (key: string) =>
    Effect.gen(function* () {
      const manifest = yield* readSnapshotManifest(objectStore, key);
      if (manifest === undefined) return yield* Effect.fail('the manifest is missing or does not parse');
      const replay: Replay = {durables: new Map(), handoffs: new Map(), rejected: 0};
      for (const part of yield* readSnapshotParts(objectStore, manifest, isSnapshotArchivePart)) {
        const entries = decodeSnapshotArchive(part.bytes);
        if (entries === undefined) return yield* Effect.fail(`part ${part.name} does not decode`);
        for (const entry of entries) applyArchiveEntry(replay, part.name, entry);
      }
      return {manifest, replay};
    });

  /** The newest snapshot that loads whole, after each newer one that does not; `undefined` without any snapshot. */
  const loadNewestSnapshot = Effect.gen(function* () {
    const keys = yield* listSnapshotKeys(objectStore);
    for (const key of EffectArray.reverse(keys)) {
      const loaded = yield* loadSnapshot(key).pipe(
        Effect.catch(reason =>
          Effect.as(
            Effect.logError(`Team memory volume recovery: snapshot ${key} cannot be restored (${String(reason)}).`),
            undefined,
          ),
        ),
      );
      if (loaded !== undefined) return loaded;
    }
    if (keys.length > 0)
      return yield* TeamMemoryRecoveryError.make({
        message: 'No kept snapshot can be restored; the writer does not start. Check the object store.',
      });
    return undefined;
  });

  const recoveryText = yield* fs.readFileString(recoveryFile).pipe(Effect.option);
  let state: RecoveryState | undefined = Option.getOrUndefined(Option.flatMap(recoveryText, decodeRecoveryFile));
  if (Option.isSome(recoveryText) && state === undefined)
    return yield* TeamMemoryRecoveryError.make({
      message: `The volume recovery file ${recoveryFile} does not parse; the writer does not start. Check it, or remove it to give up the durable memories that it holds.`,
    });
  const journalExists = yield* fs.exists(path.join(home, ...TEAM_MEMORY_WRITE_JOURNAL_PATH));
  if (state === undefined && !journalExists) {
    const snapshot = yield* loadNewestSnapshot;
    const after = snapshot?.manifest.sequence ?? 0;
    const replay: Replay = snapshot?.replay ?? {durables: new Map(), handoffs: new Map(), rejected: 0};
    let records = 0;
    let previousEpoch = snapshot?.manifest.epoch;
    const last = yield* foldChangeFeedAfter(objectStore, after, record =>
      Effect.sync(() => {
        records += 1;
        previousEpoch = record.epoch;
        applyRecord(replay, record);
      }),
    ).pipe(
      Effect.mapError(reason =>
        Predicate.isString(reason)
          ? TeamMemoryRecoveryError.make({
              message: `Team memory volume recovery cannot replay the change feed: ${reason}. The writer does not start, so it never serves a partial restore. Restore the record in the object store, or remove the records from that sequence on to give up their batches.`,
            })
          : reason,
      ),
    );
    if (snapshot !== undefined || records > 0) {
      if (replay.rejected > 0)
        yield* Effect.logError(
          `Team memory volume recovery refused ${replay.rejected} entries whose URI is outside their handoff or share root.`,
        );
      // Handoffs first: a crash before the recovery file repeats the whole recovery, which writes them again.
      for (const [uri, content] of replay.handoffs)
        yield* content === undefined
          ? Effect.ignore(store.remove(location, uri))
          : Effect.asVoid(store.write(location, uri, content, {mode: 'upsert'}));
      state = {
        durables: EffectArray.flatMap([...replay.durables], ([uri, entry]) =>
          !entry.restore || entry.versions.length === 0 || entry.versions.at(-1) === null
            ? []
            : [
                {
                  path: entry.path,
                  share: entry.share,
                  uri,
                  versions: entry.versions,
                  ...(entry.sequence === undefined ? {} : {sequence: entry.sequence}),
                },
              ],
        ),
        floor: last,
        ...(previousEpoch === undefined ? {} : {previousEpoch}),
      };
      yield* writeJsonFileDurably(fs, path.dirname(recoveryFile), recoveryFile, state);
      yield* Effect.logWarning(
        `Team memory volume recovery: restored snapshot ${after} and the change feed through ${last}: ${replay.handoffs.size} handoffs, ${state.durables.length} durable memories to check against Git.`,
      );
    }
  }
  if (state !== undefined) {
    // The journal continues after the restored sequence in a new epoch; a resumed recovery keeps both.
    const journal = yield* makeTeamMemoryWriteJournal(home);
    yield* journal.raiseFloor(state.floor, state.previousEpoch);
    if (state.durables.length === 0) yield* fs.remove(recoveryFile, {force: true});
  }
  const restored = state;
  let durables: readonly RestoredDurableEntry[] = state?.durables ?? [];
  const droppedFile = path.join(home, ...TEAM_MEMORY_RECOVERY_DROPPED_PATH);
  const readDropped = Effect.map(fs.readFileString(droppedFile).pipe(Effect.option), text =>
    Option.getOrElse(Option.flatMap(text, decodeDroppedFile), () => [] as readonly RestoredDurableEntry[]),
  );
  /** The writes of the lost volume that recovery gave up; their status is `lost`. */
  const droppedSequences = new Set(
    EffectArray.flatMap(yield* readDropped, entry => (entry.sequence === undefined ? [] : [entry.sequence])),
  );
  /** Shares whose restore fiber runs; a second onboarding of one of them starts no second fiber. */
  const restoring = new Set<string>();

  /**
   * Brings the restored durable memories of one served share into Git through the writer pipeline (see
   * `restoreDurable`), and removes each settled one from the recovery file. A share that answers `retry`, for
   * example while it refreshes its store, tries again after a wait that doubles up to a minute, for the process
   * lifetime.
   */
  const restoreShare = (writer: Pick<TeamMemoryWriter, 'restoreDurable'>, share: string) =>
    Effect.suspend(() => {
      if (restored === undefined || restoring.has(share)) return Effect.void;
      restoring.add(share);
      return restoreShareLoop(writer, share, restored).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoring.delete(share);
          }),
        ),
      );
    });

  const restoreShareLoop = (writer: Pick<TeamMemoryWriter, 'restoreDurable'>, share: string, base: RecoveryState) =>
    Effect.gen(function* () {
      let wait = RESTORE_RETRY_MILLISECONDS;
      let saved = true;
      for (;;) {
        const waiting = EffectArray.filter(durables, entry => entry.share === share);
        if (waiting.length === 0 && saved) return;
        const settled = new Set<RestoredDurableEntry>();
        for (const entry of waiting) {
          const outcome = yield* writer
            .restoreDurable(
              share,
              entry.path,
              EffectArray.map(entry.versions, version => version ?? undefined),
              entry.sequence,
            )
            .pipe(catchLogged(`Team memory volume recovery: ${entry.uri} was not restored yet.`, 'retry' as const));
          if (outcome === 'conflict')
            yield* Effect.logWarning(
              `Team memory volume recovery: Git changed ${entry.uri} since the restored version; a share conflict keeps it.`,
            );
          if (outcome !== 'retry' && outcome !== 'not-served') settled.add(entry);
        }
        durables = EffectArray.filter(durables, entry => !settled.has(entry));
        // A failed write of the recovery file retries with the loop: a settled entry is not restored again, and the
        // fiber ends only after the file no longer holds the entries of the share.
        saved = yield* persist(base).pipe(
          Effect.as(true),
          catchLogged(`Team memory volume recovery: the recovery file of share ${share} was not written.`, false),
        );
        if (saved && EffectArray.every(durables, entry => entry.share !== share)) return;
        yield* Effect.sleep(wait);
        wait = Math.min(wait * 2, MAX_RESTORE_RETRY_MILLISECONDS);
      }
    });

  /**
   * Gives up the restored durable memories of shares that are not in `configured`, the shares of the current config:
   * a share that left the config is never served again in this run, and its entries would keep the snapshots paused
   * for good. The entries are added to the dropped file for the operator, and an error log names them.
   */
  const dropUnconfigured = (configured: ReadonlySet<string>) =>
    Effect.gen(function* () {
      if (restored === undefined) return;
      const dropped = EffectArray.filter(durables, entry => !configured.has(entry.share));
      if (dropped.length === 0) return;
      yield* writeJsonFileDurably(fs, path.dirname(droppedFile), droppedFile, [...(yield* readDropped), ...dropped]);
      for (const entry of dropped) if (entry.sequence !== undefined) droppedSequences.add(entry.sequence);
      durables = EffectArray.filter(durables, entry => configured.has(entry.share));
      yield* persist(restored);
      yield* Effect.logError(
        `Team memory volume recovery gave up ${dropped.length} restored durable memories of shares that left the config: ${EffectArray.join(
          EffectArray.map(dropped, entry => entry.uri),
          ', ',
        )}. They are kept in ${droppedFile}.`,
      );
    }).pipe(catchLogged('Team memory volume recovery could not give up the memories of removed shares.', undefined));

  return {
    dropUnconfigured,
    /** True when recovery gave up this write of the lost volume because its share left the config. */
    droppedSequence: (sequence: number) => droppedSequences.has(sequence),
    /** The number of restored durable memories that wait for their share. */
    pendingCount: () => durables.length,
    /** True while the write of the lost volume with this sequence waits to be restored. */
    pendingSequence: (sequence: number) => EffectArray.some(durables, entry => entry.sequence === sequence),
    /** True while this memory file of a share waits to be restored. */
    pendingPath: (share: string, path: string) =>
      EffectArray.some(durables, entry => entry.share === share && entry.path === path),
    restoreShare,
  };
});

/** The change feed and snapshot timings of the writer role; tests shorten them. */
export interface TeamMemoryWriterRoleTuning {
  readonly feedUploadDelayMilliseconds: number;
  readonly feedMaxRecordBytes: number;
  readonly snapshotIntervalMilliseconds: number;
  readonly snapshotEarlyChanges: number;
  readonly snapshotKeep: number;
}

export interface TeamMemoryWriterRoleOptions extends Omit<TeamMemoryWriterOptions, 'metrics' | 'shares'> {
  readonly metrics: TeamMemoryMetrics;
  readonly objectStore: TeamMemoryObjectStore;
  readonly shares?: TeamMemoryWriterOptions['shares'];
  readonly tuning?: Partial<TeamMemoryWriterRoleTuning>;
}

/**
 * The writer role: volume recovery first, then the write pipeline, the change feed uploader and the snapshot
 * publisher, all in the caller scope. The feed reports each upload pass on a queue that the snapshot publisher reads.
 * The returned onboarding target restores the durable memories of a lost volume as each share is served; until they
 * are restored, no scheduled snapshot publishes, so the restored snapshot and feed records stay.
 */
export const startTeamMemoryWriterRole = Effect.fnUntraced(function* (options: TeamMemoryWriterRoleOptions) {
  const store = yield* ResourceStore;
  const runtime = options.runtime;
  const tuning = options.tuning ?? {};
  const recovery = yield* restoreTeamMemoryVolume(runtime, options.objectStore);
  const writer = yield* makeTeamMemoryWriter({
    ...options,
    restoredDropped: recovery.droppedSequence,
    restoredPending: recovery.pendingSequence,
    restoredPendingPath: recovery.pendingPath,
    shares: [],
  });
  const location = {account: runtime.account, home: runtime.agentContextHome, user: runtime.user};
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof collectTeamMemorySnapshotParts>>>();
  const uploads = yield* Queue.unbounded<TeamMemoryFeedUpload>();

  const feed = yield* makeTeamMemoryChangeFeed({
    home: runtime.agentContextHome,
    journal: writer.journal,
    objectStore: options.objectStore,
    onResult: options.metrics.changeFeedUpload,
    onUploaded: (changes, through) => Effect.asVoid(Queue.offer(uploads, {changes, through})),
    // A durable body is the worktree file that Git committed, read in the share lock, so a rebase in flight never
    // shows a partial state; only a regular file inside the worktree is read. A handoff, or a share that is not
    // served, reads the store.
    readBody: record =>
      Effect.gen(function* () {
        const share = record.share;
        const worktree = share === undefined ? undefined : writer.shareWorktree(share);
        const lock = share === undefined ? undefined : writer.lockFor(share);
        if (worktree !== undefined && lock !== undefined && record.path !== undefined)
          return yield* lock(readWorktreeMemoryFile(worktree, record.path));
        return Option.getOrUndefined(yield* store.read(location, record.uri).pipe(Effect.option));
      }).pipe(Effect.provideContext(services)),
    ...(tuning.feedUploadDelayMilliseconds === undefined
      ? {}
      : {uploadDelayMilliseconds: tuning.feedUploadDelayMilliseconds}),
    ...(tuning.feedMaxRecordBytes === undefined ? {} : {maxRecordBytes: tuning.feedMaxRecordBytes}),
  });
  const epoch = writer.journal.epoch();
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
                  unpushed: (paths: readonly string[]) => writer.unpushedBases(status.share, paths),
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
    paused: () => recovery.pendingCount() > 0,
    uploads,
    ...(epoch === undefined ? {} : {epoch}),
    ...(tuning.snapshotIntervalMilliseconds === undefined
      ? {}
      : {intervalMilliseconds: tuning.snapshotIntervalMilliseconds}),
    ...(tuning.snapshotEarlyChanges === undefined ? {} : {earlyChanges: tuning.snapshotEarlyChanges}),
    ...(tuning.snapshotKeep === undefined ? {} : {keep: tuning.snapshotKeep}),
  });

  /**
   * The configured shares that the start snapshot found served (see `publishStartSnapshot`); `undefined` until then.
   * Once it is set, the writer is running, and a share that it starts to serve after that was not served in this run,
   * so its memories may be in no snapshot or feed record that readers at the head hold (it left the config before a
   * snapshot of this or the last run, and came back).
   */
  let startSnapshotShares: ReadonlySet<string> | undefined;

  /** The newest snapshot, or `undefined` without one; its manifest is `undefined` when it does not parse. */
  const newestManifest = Effect.gen(function* () {
    const newest = (yield* listSnapshotKeys(options.objectStore)).at(-1);
    return newest === undefined ? undefined : {manifest: yield* readSnapshotManifest(options.objectStore, newest)};
  });

  /**
   * True when the memories of a share that the writer starts to serve may be missing for readers at the feed head:
   * the writer is running, or the newest snapshot lacks the share (it left the config while the server was down, or
   * while an earlier run published snapshots). At the start of an existing volume, a share in the newest snapshot has
   * its later changes in the feed already: nothing changes the worktree of a share that the writer does not serve.
   * Without a snapshot, the start snapshot is the first one, and holds it. When the bucket cannot tell, it journals.
   */
  const feedMayLackShare = (share: string) =>
    Effect.gen(function* () {
      if (startSnapshotShares !== undefined) return true;
      const newest = yield* newestManifest;
      if (newest === undefined) return false;
      return (
        newest.manifest === undefined ||
        !EffectArray.some(newest.manifest.parts, part => part.name === `share/${share}`)
      );
    }).pipe(
      catchLogged(
        `Team memory share ${share}: the newest snapshot could not be read; its memories are journaled.`,
        true,
      ),
    );

  /**
   * Serves a share. When readers at the feed head may lack its memories (see `feedMayLackShare`), the store sync
   * marker first makes the writer journal its tracked memory files as one `remote` batch before it serves the share
   * (see `requireShareJournal`); a share that config onboarding cloned has that marker already.
   *
   * The check, the marker and the serve run in the snapshot publish lock. Otherwise a snapshot could publish between
   * them: its sequence would cover the journaled batch while it has no part for the share, so a reader that starts
   * from it, or adopts it while behind, would lose the memories of the share; and at the start, a snapshot without the
   * share could publish after the check found the share in an older one. The cost: a snapshot waits for one
   * `prepareLane`. That never publishes or waits for a publish, so the lock cannot deadlock. The restore runs after the
   * lock.
   */
  const addShare = (share: {readonly id: string; readonly worktree: string}) =>
    Effect.gen(function* () {
      const served = yield* snapshots.exclusive(
        Effect.gen(function* () {
          if (!writer.hasShare(share.id) && (yield* feedMayLackShare(share.id))) {
            // Without the marker the share is not served; the next onboarding pass tries again.
            const marked = yield* requireShareJournal(runtime.agentContextHome, share.id).pipe(
              Effect.as(true),
              Effect.provideContext(services),
              catchLogged(
                `Team memory share ${share.id}: the marker that journals its memories was not written.`,
                false,
              ),
            );
            if (!marked) return false;
          }
          yield* writer.addShare(share);
          return true;
        }),
      );
      if (served && recovery.pendingCount() > 0 && writer.hasShare(share.id))
        yield* Effect.forkIn(
          recovery
            .restoreShare(writer, share.id)
            .pipe(catchLogged(`Team memory volume recovery of share ${share.id} failed.`, undefined)),
          scope,
        );
    });
  for (const share of options.shares ?? []) yield* addShare(share);
  // Handoff changes that the last run left out of the journal.
  yield* writer
    .journalHandoffChanges([])
    .pipe(catchLogged('Team memory: the pending handoff journal batch failed at start.', undefined));
  // The daily handoff cleanup. It changes only handoffs on this volume, through the journal and the change feed.
  yield* Effect.forkIn(scheduleTeamMemoryHandoffCleanup(runTeamMemoryHandoffCleanup(runtime, writer)), scope);

  /**
   * The snapshot after the start-up ingest. Config onboarding calls it after each pass with the configured shares.
   * While a configured share is not served yet, or volume recovery still needs the restored snapshot, it publishes
   * nothing, so a reader never becomes ready from a snapshot without a configured share. The newest snapshot is
   * current when its sequence is at the feed head and it has a part for each configured share; otherwise it publishes
   * one, so a reader that starts before the first write starts from a snapshot with the memories of each share clone.
   * The memories of a share that onboarding cloned are in the change feed already (see `finishShareOnboarding`), so
   * readers that follow the feed need no snapshot for them. After that it does nothing for the same shares: the
   * snapshot schedule publishes the next ones. A share that left the config leaves that set, so it is checked again
   * when it returns; a failed publish is tried again on the next pass.
   */
  const publishStartSnapshot = (configured: readonly string[]) =>
    Effect.gen(function* () {
      const checked = startSnapshotShares;
      if (checked !== undefined) {
        const retained = new Set(EffectArray.filter([...checked], share => configured.includes(share)));
        startSnapshotShares = retained;
        if (EffectArray.every(configured, share => retained.has(share))) return 'current' as const;
      }
      if (!EffectArray.every(configured, share => writer.hasShare(share))) return 'shares-pending' as const;
      if (recovery.pendingCount() > 0) return 'recovery-pending' as const;
      const head = yield* feed.flush;
      const manifest = (yield* newestManifest)?.manifest;
      const parts = new Set(EffectArray.map(manifest?.parts ?? [], part => part.name));
      const outcome =
        manifest !== undefined &&
        manifest.sequence >= head &&
        EffectArray.every(configured, share => parts.has(`share/${share}`))
          ? ('current' as const)
          : ('published' as const);
      if (outcome === 'published')
        yield* snapshots.publish.pipe(
          Effect.tapError(() => Effect.ignore(options.metrics.snapshotPublish('error'))),
          Effect.tap(() => Effect.ignore(options.metrics.snapshotPublish('ok'))),
        );
      startSnapshotShares = new Set(configured);
      return outcome;
    });

  return {
    feed,
    onboarding: {
      addShare,
      hasShare: writer.hasShare,
      // Each config pass also gives up the restored memories of shares that left the config.
      retainRefreshes: (configured: ReadonlySet<string>) =>
        Effect.andThen(writer.retainRefreshes(configured), recovery.dropUnconfigured(configured)),
    },
    publishStartSnapshot,
    recovery,
    snapshots,
    writer,
  };
});

export type TeamMemoryWriterRole = Effect.Success<ReturnType<typeof startTeamMemoryWriterRole>>;
