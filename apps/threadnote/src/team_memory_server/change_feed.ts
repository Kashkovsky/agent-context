import {
  Array as EffectArray,
  Cause,
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Queue,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {writeJsonFileDurably} from './lane.js';
import type {TeamMemoryObjectStore} from './object_store.js';
import {
  TEAM_MEMORY_WRITE_JOURNAL_PATH,
  type TeamMemoryWriteJournal,
  type TeamMemoryWriteRecord,
} from './write_journal.js';

/** The format version of a change-feed record. A reader that reads two formats deploys before a writer changes it. */
export const CHANGE_FEED_FORMAT = 1;

/** The key prefix of the change-feed records in the object store. */
export const CHANGE_FEED_PREFIX = 'feed/';

/** A write waits this long for others before its record uploads, so the feed lags a write by 1 to 2 seconds. */
export const CHANGE_FEED_UPLOAD_DELAY_MILLISECONDS = 1000;

/** The longest wait after a failed upload; the wait doubles from the upload delay up to it. */
const MAX_RETRY_MILLISECONDS = 30_000;

/** The upload cursor in the writer data home: every record up to this sequence is in the object store. */
export const TEAM_MEMORY_CHANGE_FEED_CURSOR_PATH = ['threadnote', 'team-memory', 'change-feed-cursor.json'] as const;

const SEQUENCE_DIGITS = 16;

/** The object key of the change-feed record of a sequence; keys sort in sequence order. */
export const changeFeedKey = (sequence: number) =>
  `${CHANGE_FEED_PREFIX}${EffectString.padStart(SEQUENCE_DIGITS, '0')(String(sequence))}.json`;

/** The sequence of a change-feed key, or `undefined` for another key. */
export const changeFeedKeySequence = (key: string) => {
  const match = /^feed\/(?<sequence>\d{16})\.json$/u.exec(key);
  return match?.groups?.sequence === undefined ? undefined : Number(match.groups.sequence);
};

const FeedChange = Schema.Struct({
  uri: Schema.String,
  share: Schema.optionalKey(Schema.String),
  /** The worktree path of a durable memory in its share. */
  path: Schema.optionalKey(Schema.String),
  op: Schema.Literals(['upsert', 'delete']),
  /** The scrubbed body as the writer stored it; absent for a delete. */
  body: Schema.optionalKey(Schema.String),
});

/**
 * One change-feed record: one write batch of the journal. `lost` is a batch whose sequence was taken but whose
 * journal line never reached the disk; it has no changes and keeps the sequence contiguous.
 */
const FeedRecord = Schema.Struct({
  format: Schema.Literal(CHANGE_FEED_FORMAT),
  sequence: Schema.Int,
  kind: Schema.Literals(['durable', 'handoff', 'remote', 'lost']),
  at: Schema.Finite,
  changes: Schema.Array(FeedChange),
});

export type TeamMemoryChangeFeedRecord = typeof FeedRecord.Type;
export type TeamMemoryChangeFeedChange = typeof FeedChange.Type;

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(FeedRecord));

/** Decodes one change-feed object; `undefined` when it does not parse. */
export const decodeChangeFeedRecord = (bytes: Uint8Array) =>
  Option.getOrUndefined(decodeRecord(new TextDecoder().decode(bytes)));

const Cursor = Schema.Struct({uploadedThrough: Schema.Int});
const decodeCursor = Schema.decodeUnknownOption(Schema.fromJsonString(Cursor));

/** Writes the upload cursor durably; volume recovery sets it to the last restored sequence. */
export const writeChangeFeedCursor = Effect.fnUntraced(function* (home: string, uploadedThrough: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(home, ...TEAM_MEMORY_CHANGE_FEED_CURSOR_PATH);
  yield* writeJsonFileDurably(fs, path.dirname(file), file, {uploadedThrough});
});

export interface TeamMemoryChangeFeedOptions {
  readonly home: string;
  readonly journal: TeamMemoryWriteJournal;
  readonly objectStore: TeamMemoryObjectStore;
  /** The current body of a journaled change, or `undefined` when the memory is gone. */
  readonly readBody: (record: TeamMemoryWriteRecord) => Effect.Effect<string | undefined>;
  /** Called after each upload pass with the number of changed memories that it uploaded. */
  readonly onUploaded?: (changes: number) => Effect.Effect<void>;
  readonly onResult?: (result: 'error' | 'ok') => Effect.Effect<void>;
  readonly uploadDelayMilliseconds?: number;
}

/**
 * The change feed uploader of the writer. It tails the write journal and uploads one record per write batch with the
 * batch sequence, so a phase 2 reader can follow the writer, and volume recovery can replay the batches after a
 * snapshot. A receipt never waits for it: a write is acknowledged after the journal fsync, and its record uploads
 * after the upload delay. The cursor is durable in the data home, so a restart uploads every record that a crash or
 * an object store failure left behind. The body is read when the record uploads, so a record can carry a newer body
 * of the same memory; the replay of the feed in order still ends at the latest body.
 *
 * The feed is write-only in phase 1. The uploader fiber lives in the caller scope.
 */
export const makeTeamMemoryChangeFeed = Effect.fnUntraced(function* (options: TeamMemoryChangeFeedOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cursorFile = path.join(options.home, ...TEAM_MEMORY_CHANGE_FEED_CURSOR_PATH);
  const journalFile = path.join(options.home, ...TEAM_MEMORY_WRITE_JOURNAL_PATH);
  const delay = options.uploadDelayMilliseconds ?? CHANGE_FEED_UPLOAD_DELAY_MILLISECONDS;
  const cursorText = yield* fs.readFileString(cursorFile).pipe(Effect.option);
  const cursor = Option.flatMap(cursorText, decodeCursor);
  if (Option.isSome(cursorText) && Option.isNone(cursor))
    yield* Effect.logError(`The change feed cursor ${cursorFile} does not parse; every journaled batch uploads again.`);
  let uploadedThrough = Option.isSome(cursor) ? cursor.value.uploadedThrough : 0;
  /** The journal bytes that were read already. */
  let offset = 0;
  /** Journaled batches that are not uploaded yet, by sequence. */
  const pending = new Map<number, TeamMemoryWriteRecord[]>();
  const lock = yield* Semaphore.make(1);
  const scope = yield* Effect.scope;

  const collect = Effect.gen(function* () {
    const read = yield* options.journal.readFrom(offset);
    offset = read.offset;
    for (const line of read.lines) {
      if (line.type !== 'write' || line.sequence <= uploadedThrough) continue;
      const batch = pending.get(line.sequence) ?? [];
      batch.push(line);
      pending.set(line.sequence, batch);
    }
  });

  const recordOf = (sequence: number, batch: readonly TeamMemoryWriteRecord[] | undefined) =>
    Effect.gen(function* () {
      const first = batch?.[0];
      if (batch === undefined || first === undefined)
        return {
          at: yield* Clock.currentTimeMillis,
          changes: [],
          format: CHANGE_FEED_FORMAT,
          kind: 'lost',
          sequence,
        } satisfies TeamMemoryChangeFeedRecord;
      const changes = yield* Effect.forEach(batch, record =>
        Effect.map(options.readBody(record), (body): TeamMemoryChangeFeedChange => ({
          op: body === undefined ? 'delete' : 'upsert',
          uri: record.uri,
          ...(record.share === undefined ? {} : {share: record.share}),
          ...(record.path === undefined ? {} : {path: record.path}),
          ...(body === undefined ? {} : {body}),
        })),
      );
      return {
        at: first.at,
        changes,
        format: CHANGE_FEED_FORMAT,
        kind: first.kind,
        sequence,
      } satisfies TeamMemoryChangeFeedRecord;
    });

  /**
   * Uploads every journaled batch after the cursor, in sequence order, then makes the cursor durable. A sequence
   * that the journal skips, because its append never reached the disk, uploads as a `lost` record once a later batch
   * is on disk. Returns the sequence that the feed holds after the pass. A failed upload keeps the rest pending.
   */
  const flush = Semaphore.withPermits(
    lock,
    1,
  )(
    Effect.gen(function* () {
      yield* collect;
      const last = Math.max(uploadedThrough, ...pending.keys());
      let changes = 0;
      const start = uploadedThrough;
      for (let sequence = uploadedThrough + 1; sequence <= last; sequence += 1) {
        const record = yield* recordOf(sequence, pending.get(sequence));
        yield* options.objectStore.put(changeFeedKey(sequence), new TextEncoder().encode(JSON.stringify(record)));
        pending.delete(sequence);
        uploadedThrough = sequence;
        changes += record.changes.length;
      }
      if (uploadedThrough === start) return uploadedThrough;
      yield* writeJsonFileDurably(fs, path.dirname(cursorFile), cursorFile, {uploadedThrough});
      if (options.onUploaded !== undefined) yield* options.onUploaded(changes);
      return uploadedThrough;
    }).pipe(
      // The records that uploaded before a failure still count, so the cursor follows them.
      Effect.onError(() =>
        Effect.ignore(writeJsonFileDurably(fs, path.dirname(cursorFile), cursorFile, {uploadedThrough})),
      ),
    ),
  );

  const run = Effect.gen(function* () {
    let retry = delay;
    // The first pass uploads the records that the last run journaled and did not upload.
    let wait = 0;
    for (;;) {
      if (wait > 0) yield* Effect.sleep(wait);
      const result = yield* Effect.result(flush);
      if (options.onResult !== undefined) yield* options.onResult(result._tag === 'Success' ? 'ok' : 'error');
      if (result._tag === 'Failure') {
        yield* Effect.logError(`The change feed upload failed; it retries in ${retry} ms.`, result.failure);
        wait = retry;
        retry = Math.min(retry * 2, MAX_RETRY_MILLISECONDS);
        continue;
      }
      retry = delay;
      yield* Queue.take(options.journal.appended);
      wait = delay;
    }
  }).pipe(
    Effect.catchCause(cause =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.logError('The change feed uploader stopped.', cause),
    ),
  );
  yield* Effect.forkIn(run, scope);

  return {
    /** Uploads every journaled batch now and returns the last uploaded sequence; snapshots call it first. */
    flush,
    journalFile,
    /** The last sequence in the object store. */
    uploadedThrough: () => uploadedThrough,
  };
});

export type TeamMemoryChangeFeed = Effect.Success<ReturnType<typeof makeTeamMemoryChangeFeed>>;

/** The change-feed records after `after`, in sequence order; a record that does not parse is skipped and logged. */
export const readChangeFeedAfter = (objectStore: TeamMemoryObjectStore, after: number) =>
  Effect.gen(function* () {
    const keys = EffectArray.filter(yield* objectStore.list(CHANGE_FEED_PREFIX), key => {
      const sequence = changeFeedKeySequence(key);
      return sequence !== undefined && sequence > after;
    });
    const records: TeamMemoryChangeFeedRecord[] = [];
    for (const key of keys) {
      const bytes = yield* objectStore.get(key);
      const record = bytes === undefined ? undefined : decodeChangeFeedRecord(bytes);
      if (record === undefined) yield* Effect.logError(`The change-feed record ${key} does not parse; it is skipped.`);
      else records.push(record);
    }
    return records;
  });
