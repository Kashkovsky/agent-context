import {
  Array as EffectArray,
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
import {catchLogged, writeJsonFileDurably} from './lane.js';
import type {TeamMemoryObjectStore} from './object_store.js';
import type {TeamMemoryWriteJournal, TeamMemoryWriteRecord} from './write_journal.js';

/**
 * The format version of a change-feed record that the writer writes. Readers read it and the next one, so they deploy
 * before a writer that changes it; the next format may only add fields.
 */
const CHANGE_FEED_FORMAT = 1;
const CHANGE_FEED_NEXT_FORMAT = 2;

/** The key prefix of the change-feed records in the object store. */
export const CHANGE_FEED_PREFIX = 'feed/';

/** A write waits this long for others before its record uploads, so the feed lags a write by 1 to 2 seconds. */
const CHANGE_FEED_UPLOAD_DELAY_MILLISECONDS = 1000;

/** The longest wait after a failed upload; the wait doubles from the upload delay up to it. */
const MAX_RETRY_MILLISECONDS = 30_000;

/** The upload cursor in the writer data home: every record up to this sequence is in the object store. */
const TEAM_MEMORY_CHANGE_FEED_CURSOR_PATH = ['threadnote', 'team-memory', 'change-feed-cursor.json'] as const;

const SEQUENCE_DIGITS = 16;

/**
 * Volume recovery refuses a change-feed record larger than this, and the uploader keeps a `remote` record under it
 * by leaving out its bodies.
 */
export const CHANGE_FEED_MAX_RECORD_BYTES = 64 * 1024 * 1024;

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
  /**
   * The scrubbed body as the writer stored it; absent for a delete, and for each change of a `remote` record that
   * would be larger than the record cap with its bodies (Git has those versions).
   */
  body: Schema.optionalKey(Schema.String),
});

/**
 * One change-feed record: one write batch of the journal. `lost` is a batch whose sequence was taken but whose
 * journal line never reached the disk; it has no changes and keeps the sequence contiguous.
 */
const FeedRecord = Schema.Struct({
  format: Schema.Literals([CHANGE_FEED_FORMAT, CHANGE_FEED_NEXT_FORMAT]),
  sequence: Schema.Int,
  /** The writer epoch of the journal that wrote the batch; absent before any volume recovery. */
  epoch: Schema.optionalKey(Schema.String),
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

/** Writes the upload cursor durably. */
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
  /**
   * The current body of a journaled change, `undefined` when the memory is gone, or `null` when the file is refused
   * (for example a symbolic link): the record leaves that change out. A failure fails the upload pass, which retries.
   */
  readonly readBody: (record: TeamMemoryWriteRecord) => Effect.Effect<string | undefined | null, unknown>;
  /** Called after each upload pass with the number of changed memories that it uploaded and its last sequence. */
  readonly onUploaded?: (changes: number, through: number) => Effect.Effect<void>;
  readonly onResult?: (result: 'error' | 'ok') => Effect.Effect<void>;
  readonly uploadDelayMilliseconds?: number;
  /** The record cap; see `CHANGE_FEED_MAX_RECORD_BYTES`. */
  readonly maxRecordBytes?: number;
}

/**
 * The change feed uploader of the writer. It tails the write journal and uploads one record per write batch with the
 * batch sequence, so a scaled-deployment reader can follow the writer, and volume recovery can replay the batches after
 * a snapshot. A receipt never waits for it: a write is acknowledged after the journal fsync, and its record uploads
 * after the upload delay. The cursor is durable in the data home, so a restart uploads every record that a crash or an
 * object store failure left behind. The body is read when the record uploads, so a record can carry a newer body of the
 * same memory; the replay of the feed in order still ends at the latest body. The cursor never starts below the journal
 * floor of a volume recovery, so a lost cursor never replaces restored records with `lost` ones.
 *
 * Scaled-deployment readers follow the feed as an overlay on a snapshot. The uploader fiber lives in the caller scope.
 */
export const makeTeamMemoryChangeFeed = Effect.fnUntraced(function* (options: TeamMemoryChangeFeedOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cursorFile = path.join(options.home, ...TEAM_MEMORY_CHANGE_FEED_CURSOR_PATH);
  const delay = options.uploadDelayMilliseconds ?? CHANGE_FEED_UPLOAD_DELAY_MILLISECONDS;
  const maxRecordBytes = options.maxRecordBytes ?? CHANGE_FEED_MAX_RECORD_BYTES;
  const cursorText = yield* fs.readFileString(cursorFile).pipe(Effect.option);
  const cursor = Option.flatMap(cursorText, decodeCursor);
  if (Option.isSome(cursorText) && Option.isNone(cursor))
    yield* Effect.logError(`The change feed cursor ${cursorFile} does not parse; every journaled batch uploads again.`);
  let uploadedThrough = Math.max(
    Option.isSome(cursor) ? cursor.value.uploadedThrough : 0,
    options.journal.recovered()?.floor ?? 0,
  );
  const saveCursor = Effect.suspend(() =>
    writeJsonFileDurably(fs, path.dirname(cursorFile), cursorFile, {uploadedThrough}),
  );
  const epoch = options.journal.epoch();
  /** The journal bytes that were read already. */
  let offset = 0;
  /** Journaled batches that are not uploaded yet, by sequence. */
  const pending = new Map<number, TeamMemoryWriteRecord[]>();
  const lock = yield* Semaphore.make(1);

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
          ...(epoch === undefined ? {} : {epoch}),
        } satisfies TeamMemoryChangeFeedRecord;
      const changes = EffectArray.flatten(
        yield* Effect.forEach(batch, record =>
          Effect.map(options.readBody(record), (body): TeamMemoryChangeFeedChange[] =>
            body === null
              ? []
              : [
                  {
                    op: body === undefined ? 'delete' : 'upsert',
                    uri: record.uri,
                    ...(record.share === undefined ? {} : {share: record.share}),
                    ...(record.path === undefined ? {} : {path: record.path}),
                    ...(body === undefined ? {} : {body}),
                  },
                ],
          ),
        ),
      );
      return {
        at: first.at,
        changes,
        format: CHANGE_FEED_FORMAT,
        kind: first.kind,
        sequence,
        ...(epoch === undefined ? {} : {epoch}),
      } satisfies TeamMemoryChangeFeedRecord;
    });

  /**
   * The bytes of a record. A `remote` record, such as a full store follow of a large share, that is larger than the
   * cap uploads without its bodies: volume recovery refuses a larger record, and it restores only server writes, for
   * which a remote version is only a possible base. A write record of the server keeps its bodies.
   */
  const encodeWithinCap = (record: TeamMemoryChangeFeedRecord) => {
    const bytes = new TextEncoder().encode(JSON.stringify(record));
    if (bytes.length <= maxRecordBytes || record.kind !== 'remote') return bytes;
    return new TextEncoder().encode(
      JSON.stringify({
        ...record,
        changes: EffectArray.map(record.changes, ({body: _body, ...change}) => change),
      } satisfies TeamMemoryChangeFeedRecord),
    );
  };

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
      let last = uploadedThrough;
      for (const sequence of pending.keys()) if (sequence > last) last = sequence;
      let changes = 0;
      const start = uploadedThrough;
      for (let sequence = uploadedThrough + 1; sequence <= last; sequence += 1) {
        const record = yield* recordOf(sequence, pending.get(sequence));
        yield* options.objectStore.put(changeFeedKey(sequence), encodeWithinCap(record));
        pending.delete(sequence);
        uploadedThrough = sequence;
        changes += record.changes.length;
      }
      if (uploadedThrough === start) return uploadedThrough;
      yield* saveCursor;
      if (options.onUploaded !== undefined) yield* options.onUploaded(changes, uploadedThrough);
      return uploadedThrough;
    }).pipe(
      // The records that uploaded before a failure still count, so the cursor follows them.
      Effect.onError(() => Effect.ignore(saveCursor)),
    ),
  );

  /** One upload pass; a failure or a defect is logged and reported, never ends the uploader. */
  const pass = flush.pipe(
    Effect.as(true),
    catchLogged('The change feed upload failed; it retries after a wait.', false),
  );

  const run = Effect.gen(function* () {
    let retry = delay;
    // The first pass uploads the records that the last run journaled and did not upload.
    let wait = 0;
    for (;;) {
      if (wait > 0) yield* Effect.sleep(wait);
      const ok = yield* pass;
      if (options.onResult !== undefined) yield* Effect.ignore(options.onResult(ok ? 'ok' : 'error'));
      if (!ok) {
        wait = retry;
        retry = Math.min(retry * 2, MAX_RETRY_MILLISECONDS);
        continue;
      }
      retry = delay;
      yield* Queue.take(options.journal.appended);
      wait = delay;
    }
  });
  yield* Effect.forkScoped(run);

  return {
    /** Uploads every journaled batch now and returns the last uploaded sequence; snapshots call it first. */
    flush,
    /** The last sequence in the object store. */
    uploadedThrough: () => uploadedThrough,
  };
});

/**
 * Volume recovery: reads the change-feed records after `after` one at a time, in sequence order, and hands each to
 * `apply`, so memory holds one record at a time. It fails closed: a missing sequence, a record that is too large or
 * does not parse, or a record whose sequence does not match its key fails with a reason, and the writer does not
 * start. Returns the last sequence.
 */
export const foldChangeFeedAfter = <E, R>(
  objectStore: TeamMemoryObjectStore,
  after: number,
  apply: (record: TeamMemoryChangeFeedRecord) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const keys = EffectArray.filter(yield* objectStore.list(CHANGE_FEED_PREFIX), key => {
      const sequence = changeFeedKeySequence(key);
      return sequence !== undefined && sequence > after;
    });
    let last = after;
    for (const key of keys) {
      const sequence = changeFeedKeySequence(key)!;
      if (sequence !== last + 1)
        return yield* Effect.fail(`the change feed has no record ${last + 1}; the next record is ${sequence}`);
      const bytes = yield* objectStore.get(key);
      if (bytes === undefined) return yield* Effect.fail(`the change-feed record ${key} is missing`);
      if (bytes.length > CHANGE_FEED_MAX_RECORD_BYTES)
        return yield* Effect.fail(`the change-feed record ${key} is too large`);
      const record = decodeChangeFeedRecord(bytes);
      if (record === undefined || record.sequence !== sequence)
        return yield* Effect.fail(`the change-feed record ${key} does not parse`);
      yield* apply(record);
      last = sequence;
    }
    return last;
  });
