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
import {syncDirectoryBestEffort} from '@threadnote/platform/file/durability';
import {randomHex} from './object_store.js';

/** The journal file in the writer data home. It is on the writer volume and is never committed to Git. */
export const TEAM_MEMORY_WRITE_JOURNAL_PATH = ['threadnote', 'team-memory', 'write-journal.jsonl'] as const;

const WriteRecord = Schema.Struct({
  type: Schema.Literal('write'),
  sequence: Schema.Int,
  /**
   * `durable` and `handoff` are writes through the server. `remote` is a change that a share refresh or a rebase
   * brought in from Git: the store followed it, so later reads and the change feed see it. It is never committed by
   * the writer and never pushed; its status is `settled`.
   */
  kind: Schema.Literals(['durable', 'handoff', 'remote']),
  uri: Schema.String,
  share: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  /**
   * True when Git has the content of this durable write in a local commit. Only such a record can become `pushed`.
   * Handoffs are never committed.
   */
  committed: Schema.Boolean,
  /**
   * The content key that lets a retry of the same content find this record. It has one meaning per kind: for a
   * durable write, the versioned SHA-256 of the canonical memory document content that Git committed (see
   * `teamMemoryContentDigest`); for a handoff, the caller `contentHash` of the stored handoff. The two are never
   * compared with each other. A digest only finds a retry; lost local versions come from Git, never from it.
   */
  digest: Schema.optionalKey(Schema.String),
  at: Schema.Finite,
});
const PushedRecord = Schema.Struct({
  type: Schema.Literal('pushed'),
  share: Schema.String,
  /** Every write record of the share up to this sequence is in the remote. */
  through: Schema.Int,
  at: Schema.Finite,
});
const ConflictRecord = Schema.Struct({
  type: Schema.Literal('conflict'),
  share: Schema.String,
  sequences: Schema.Array(Schema.Int),
  at: Schema.Finite,
});
/** The operator resolved the conflicts of these writes; they leave the conflict set and settle. */
const ResolvedRecord = Schema.Struct({
  type: Schema.Literal('resolved'),
  share: Schema.String,
  sequences: Schema.Array(Schema.Int),
  at: Schema.Finite,
});
/**
 * Volume recovery: the change feed of the lost volume reached this sequence, so the next write takes a higher one and
 * the feed sequence never moves back. The journal is a new writer epoch: its operation IDs name `epoch`, so an
 * operation of the lost volume whose batch never reached the feed is never taken for a new write with the same
 * sequence. `previousEpoch` is the epoch of the lost volume, absent when its IDs had none.
 */
const FloorRecord = Schema.Struct({
  type: Schema.Literal('floor'),
  sequence: Schema.Int,
  epoch: Schema.optionalKey(Schema.String),
  previousEpoch: Schema.optionalKey(Schema.String),
  at: Schema.Finite,
});
/**
 * The writer epoch of a journal that was created with one: the first line of every new journal. Operation IDs name
 * it, so an epoch-less ID of an earlier volume that never reached the object store is never taken for a new write.
 * A journal from before epochs has no such line and keeps its epoch-less IDs.
 */
const EpochRecord = Schema.Struct({
  type: Schema.Literal('epoch'),
  epoch: Schema.String,
  at: Schema.Finite,
});
/** Volume recovery kept these writes of the lost volume as share conflicts: Git changed the memory since. */
const RestoredConflictRecord = Schema.Struct({
  type: Schema.Literal('restored-conflict'),
  sequences: Schema.Array(Schema.Int),
  at: Schema.Finite,
});
const JournalLine = Schema.Union([
  WriteRecord,
  PushedRecord,
  ConflictRecord,
  ResolvedRecord,
  FloorRecord,
  EpochRecord,
  RestoredConflictRecord,
]);

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(JournalLine));
type JournalLineType = typeof JournalLine.Type;

export type TeamMemoryWriteRecord = typeof WriteRecord.Type;

export interface TeamMemoryWriteAppend {
  readonly kind: TeamMemoryWriteRecord['kind'];
  readonly uri: string;
  readonly share?: string;
  readonly path?: string;
  readonly committed: boolean;
  readonly digest?: string;
}

/** The state of one journaled write. `settled` is an older write whose record left memory; see the journal. */
export type TeamMemoryJournalOperation =
  | {
      readonly _tag: 'known';
      readonly record: TeamMemoryWriteRecord;
      readonly conflict: boolean;
      readonly pushed: boolean;
    }
  | {readonly _tag: 'settled'};

/** A new random writer epoch: 8 lowercase hex digits. */
const newWriterEpoch = Effect.sync(() => randomHex(4));

/** `tm-<sequence>` for a journal from before epochs, `tm-<epoch>-<sequence>` otherwise. */
const teamMemoryOperationId = (sequence: number, epoch?: string) =>
  epoch === undefined ? `tm-${sequence}` : `tm-${epoch}-${sequence}`;

/** The epoch and the sequence of an operation ID; `undefined` for another ID. */
export function teamMemoryOperationSequence(
  operationId: string,
): {readonly epoch: string | undefined; readonly sequence: number} | undefined {
  const match = /^tm-(?:(?<epoch>[0-9a-f]{8})-)?(?<sequence>[1-9]\d{0,15})$/u.exec(EffectString.trim(operationId));
  return match?.groups?.sequence === undefined
    ? undefined
    : {epoch: match.groups.epoch, sequence: Number(match.groups.sequence)};
}

/**
 * The append-only write journal of the team memory writer, one JSON record per line. Each write batch takes the
 * next sequence, across every share and handoff, so the sequence grows by one for each batch and survives a
 * restart; the change feed uploads one record per batch with that sequence (see `change_feed.ts`). `pushed` and
 * `conflict` records carry no sequence; they mark the state of earlier writes. Each append is fsynced before it
 * returns, so a receipt never names a sequence that a crash can lose. A torn last line from a crash is skipped on
 * load, and the next append starts on a new line.
 *
 * Memory stays bounded: it keeps the latest record of each URI, the unpushed committed writes, and the conflict
 * writes. An older record that is pushed or replaced leaves memory, and its status is `settled`.
 * TODO(journal compaction): compact the journal file on disk; it still grows by one line per write.
 */
export const makeTeamMemoryWriteJournal = Effect.fn('teamMemory.writeJournal')(function* (agentContextHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(agentContextHome, ...TEAM_MEMORY_WRITE_JOURNAL_PATH);
  const directory = path.dirname(file);
  yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''));
  /** The records in memory: the latest of each URI, the unpushed committed writes, and the conflict writes. */
  const retained = new Map<number, TeamMemoryWriteRecord>();
  const latestByUri = new Map<string, TeamMemoryWriteRecord>();
  /**
   * The latest `remote` record of each URI. It is kept apart, so a remote change never releases the record of a
   * server write, whose status stays known; it is never an operation of its own.
   */
  const latestRemoteByUri = new Map<string, TeamMemoryWriteRecord>();
  /** The committed writes of each share that the remote does not have yet, in sequence order. */
  const unpushed = new Map<string, Map<number, TeamMemoryWriteRecord>>();
  const conflicts = new Set<number>();
  /** Conflict writes that the operator resolved: their status is `settled`, never `pushed`. */
  const resolvedConflicts = new Set<number>();
  const pushedThrough = new Map<string, number>();
  const lastByShare = new Map<string, number>();
  let sequence = 0;
  /**
   * The epoch of this journal, absent only for a journal from before epochs, and the recovery that started it,
   * absent before any volume recovery.
   */
  let epoch: string | undefined;
  let recovered: {readonly floor: number; readonly previousEpoch: string | undefined} | undefined;
  /** Writes of the lost volume that volume recovery kept as share conflicts. */
  const restoredConflicts = new Set<number>();

  const release = (record: TeamMemoryWriteRecord) => {
    if (
      latestByUri.get(record.uri) !== record &&
      !conflicts.has(record.sequence) &&
      !(record.share !== undefined && unpushed.get(record.share)?.has(record.sequence) === true)
    )
      retained.delete(record.sequence);
  };
  const apply = (line: JournalLineType) => {
    if (line.type === 'epoch') epoch ??= line.epoch;
    else if (line.type === 'floor') {
      sequence = Math.max(sequence, line.sequence);
      if (recovered === undefined) {
        epoch = line.epoch;
        recovered = {floor: line.sequence, previousEpoch: line.previousEpoch};
      }
    } else if (line.type === 'restored-conflict')
      for (const conflicted of line.sequences) restoredConflicts.add(conflicted);
    else if (line.type === 'write' && line.kind === 'remote') {
      latestRemoteByUri.set(line.uri, line);
      if (line.share !== undefined) lastByShare.set(line.share, line.sequence);
      sequence = Math.max(sequence, line.sequence);
    } else if (line.type === 'write') {
      const previous = latestByUri.get(line.uri);
      retained.set(line.sequence, line);
      latestByUri.set(line.uri, line);
      if (previous !== undefined) release(previous);
      if (line.share !== undefined) {
        lastByShare.set(line.share, line.sequence);
        if (line.committed && line.sequence > (pushedThrough.get(line.share) ?? 0)) {
          const shareUnpushed = unpushed.get(line.share) ?? new Map<number, TeamMemoryWriteRecord>();
          shareUnpushed.set(line.sequence, line);
          unpushed.set(line.share, shareUnpushed);
        }
      }
      sequence = Math.max(sequence, line.sequence);
    } else if (line.type === 'pushed') {
      pushedThrough.set(line.share, Math.max(pushedThrough.get(line.share) ?? 0, line.through));
      const shareUnpushed = unpushed.get(line.share);
      // Records are in sequence order, so the pushed ones are at the front.
      for (const [pushedSequence, record] of shareUnpushed ?? []) {
        if (pushedSequence > line.through) break;
        shareUnpushed!.delete(pushedSequence);
        release(record);
      }
    } else if (line.type === 'resolved')
      for (const resolved of line.sequences) {
        const record = retained.get(resolved);
        if (!conflicts.delete(resolved)) continue;
        resolvedConflicts.add(resolved);
        if (record !== undefined) release(record);
      }
    else
      for (const conflicted of line.sequences) {
        const record = retained.get(conflicted);
        if (record === undefined) continue;
        conflicts.add(conflicted);
        if (record.share !== undefined) unpushed.get(record.share)?.delete(conflicted);
      }
  };
  let decodedLines = 0;
  for (const raw of EffectString.split('\n')(text)) {
    const decoded = decodeLine(raw);
    if (Option.isNone(decoded)) continue;
    apply(decoded.value);
    decodedLines += 1;
  }
  const lock = yield* Semaphore.make(1);
  /** Signals each append, for the change feed uploader. */
  const appended = yield* Queue.sliding<void>(1);
  const services = yield* Effect.context<FileSystem.FileSystem>();

  /** True when the journal file has bytes and its last byte is not a newline, for example after a torn append. */
  const endsWithoutNewline = Effect.gen(function* () {
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info) || info.value.size === BigInt(0)) return false;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(file, {flag: 'r'});
        yield* handle.seek(info.value.size - BigInt(1), 'start');
        const tail = yield* handle.readAlloc(1);
        return Option.isSome(tail) && tail.value[0] !== 0x0a;
      }),
    );
  });

  /** Appends lines with one fsync. */
  const writeLines = (lines: readonly JournalLineType[]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const created = !(yield* fs.exists(file));
        // Check the file, not memory: an earlier append may have failed after a partial write.
        const prefix = (yield* endsWithoutNewline) ? '\n' : '';
        const handle = yield* fs.open(file, {flag: 'a', mode: 0o600});
        yield* handle.writeAll(
          new TextEncoder().encode(
            `${prefix}${EffectArray.join(
              EffectArray.map(lines, line => `${JSON.stringify(line)}\n`),
              '',
            )}`,
          ),
        );
        yield* handle.sync;
        if (created) yield* syncDirectoryBestEffort(fs, directory);
        for (const line of lines) apply(line);
        yield* Queue.offer(appended, undefined);
      }),
    );
  const writeLine = (line: JournalLineType) => writeLines([line]);

  // A new journal starts with its epoch. A journal without any line never gave out an operation ID.
  if (decodedLines === 0)
    yield* writeLine({type: 'epoch', epoch: yield* newWriterEpoch, at: yield* Clock.currentTimeMillis}).pipe(
      Effect.provideContext(services),
    );

  /**
   * Appends the write records of one batch with one fsync. The batch takes the next sequence, and every record of it
   * carries that sequence, so the sequence grows by one for each batch and the change feed has one record for it. The
   * sequence is taken before the write: after a failed write or fsync the line may still reach the disk, so the
   * sequence is never given to another batch.
   */
  const appendBatch = (entries: EffectArray.NonEmptyReadonlyArray<TeamMemoryWriteAppend>) =>
    Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        sequence += 1;
        const batch = sequence;
        const records = EffectArray.map(entries, (entry): TeamMemoryWriteRecord => ({
          type: 'write',
          sequence: batch,
          at,
          ...entry,
        }));
        yield* writeLines(records);
        return records;
      }),
    ).pipe(Effect.provideContext(services));

  const append = (entry: TeamMemoryWriteAppend) => Effect.map(appendBatch([entry]), EffectArray.headNonEmpty);

  /**
   * Appends the records of one batch with one sequence and one fsync: the `remote` records of one store follow, or
   * the `handoff` records of one handoff change that touches more than one URI (an archive that removes the active
   * handoff, or a cleanup step). A durable server write is one batch of its own, so its sequence names its
   * operation.
   */
  const appendMany = (entries: readonly (TeamMemoryWriteAppend & {readonly kind: 'handoff' | 'remote'})[]) =>
    EffectArray.isReadonlyArrayNonEmpty(entries)
      ? appendBatch(entries)
      : Effect.succeed<readonly TeamMemoryWriteRecord[]>([]);

  /**
   * Volume recovery: the next batch takes a sequence above `floor`, the last sequence of the restored change feed,
   * and the journal starts a new epoch. A journal that a recovery started already keeps its floor and epoch, so a
   * resumed recovery changes nothing.
   */
  const raiseFloor = (floor: number, previousEpoch: string | undefined) =>
    Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.gen(function* () {
        if (recovered !== undefined) return;
        yield* writeLine({
          type: 'floor',
          sequence: Math.max(floor, sequence),
          // The journal was just created with its epoch; the recovery keeps it.
          epoch: epoch ?? (yield* newWriterEpoch),
          ...(previousEpoch === undefined ? {} : {previousEpoch}),
          at: yield* Clock.currentTimeMillis,
        });
      }),
    ).pipe(Effect.provideContext(services));

  const markRestoredConflict = (sequences: readonly number[]) =>
    sequences.length === 0
      ? Effect.void
      : Semaphore.withPermits(
          lock,
          1,
        )(
          Effect.gen(function* () {
            yield* writeLine({
              type: 'restored-conflict',
              sequences: [...sequences],
              at: yield* Clock.currentTimeMillis,
            });
          }),
        ).pipe(Effect.provideContext(services));

  const markPushed = (share: string, through: number) =>
    Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.gen(function* () {
        if ((pushedThrough.get(share) ?? 0) >= through) return;
        yield* writeLine({type: 'pushed', share, through, at: yield* Clock.currentTimeMillis});
      }),
    ).pipe(Effect.provideContext(services));

  const markConflict = (share: string, sequences: readonly number[]) =>
    sequences.length === 0
      ? Effect.void
      : Semaphore.withPermits(
          lock,
          1,
        )(
          Effect.gen(function* () {
            yield* writeLine({type: 'conflict', share, sequences: [...sequences], at: yield* Clock.currentTimeMillis});
          }),
        ).pipe(Effect.provideContext(services));

  const markResolved = (share: string, sequences: readonly number[]) =>
    sequences.length === 0
      ? Effect.void
      : Semaphore.withPermits(
          lock,
          1,
        )(
          Effect.gen(function* () {
            yield* writeLine({type: 'resolved', share, sequences: [...sequences], at: yield* Clock.currentTimeMillis});
          }),
        ).pipe(Effect.provideContext(services));

  /**
   * The complete journal lines after byte `offset`, read under the append lock, so no append is in flight and each
   * complete line belongs to a whole batch. A torn line from a failed append does not decode and is skipped. Returns
   * the lines and the byte offset after the last complete line.
   */
  const readFrom = (offset: number) =>
    Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.scoped(
        Effect.gen(function* () {
          const info = yield* fs.stat(file).pipe(Effect.option);
          const size = Option.isNone(info) ? 0 : Number(info.value.size);
          if (size <= offset) return {lines: [] as readonly JournalLineType[], offset: Math.min(offset, size)};
          const handle = yield* fs.open(file, {flag: 'r'});
          yield* handle.seek(BigInt(offset), 'start');
          const bytes = Option.getOrElse(yield* handle.readAlloc(size - offset), () => new Uint8Array());
          const end = bytes.lastIndexOf(0x0a);
          if (end < 0) return {lines: [] as readonly JournalLineType[], offset};
          const lines = EffectArray.flatMap(
            EffectString.split('\n')(new TextDecoder().decode(bytes.subarray(0, end + 1))),
            raw => {
              const decoded = decodeLine(raw);
              return Option.isSome(decoded) ? [decoded.value] : [];
            },
          );
          return {lines, offset: offset + end + 1};
        }),
      ),
    ).pipe(Effect.provideContext(services));

  const isPushed = (record: TeamMemoryWriteRecord) =>
    record.committed &&
    record.share !== undefined &&
    !conflicts.has(record.sequence) &&
    !resolvedConflicts.has(record.sequence) &&
    record.sequence <= (pushedThrough.get(record.share) ?? 0);

  return {
    append,
    appendMany,
    /** Signals each append; the change feed uploader waits on it. */
    appended,
    /** The writer epoch of this journal; `undefined` only for a journal from before epochs. */
    epoch: () => epoch,
    /** The volume recovery that started this journal: its floor and the epoch of the lost volume. */
    recovered: () => recovered,
    /** The operation ID of a sequence of this journal. */
    operationId: (operationSequence: number) => teamMemoryOperationId(operationSequence, epoch),
    raiseFloor,
    readFrom,
    markConflict,
    markRestoredConflict,
    /** True when volume recovery kept this write of the lost volume as a share conflict. */
    isRestoredConflict: (operationSequence: number) => restoredConflicts.has(operationSequence),
    markPushed,
    markResolved,
    file,
    isPushed,
    /**
     * The last write record of a URI, for the sequence of an unchanged retry or a conflict: a server write, or the
     * `remote` record of a refresh that changed the file later.
     */
    lastWriteForUri: (uri: string) => {
      const local = latestByUri.get(uri);
      const remote = latestRemoteByUri.get(uri);
      return remote !== undefined && (local === undefined || remote.sequence > local.sequence) ? remote : local;
    },
    /** The highest sequence of the share, or of every write when no share is given. */
    lastSequence: (share?: string) => (share === undefined ? sequence : (lastByShare.get(share) ?? 0)),
    operation: (operationSequence: number): TeamMemoryJournalOperation | undefined => {
      const record = retained.get(operationSequence);
      if (record !== undefined && !resolvedConflicts.has(operationSequence))
        return {_tag: 'known', conflict: conflicts.has(record.sequence), pushed: isPushed(record), record};
      // A sequence at or below the recovery floor belongs to an earlier epoch, never to this journal.
      return operationSequence <= sequence && operationSequence > (recovered?.floor ?? 0)
        ? {_tag: 'settled'}
        : undefined;
    },
    /** The number of records in memory; it stays bounded by URIs, unpushed writes and conflicts. */
    retainedRecords: () => retained.size,
    /** The writes of a share that a conflict replaced in Git, oldest first. */
    conflictWrites: (share: string): readonly TeamMemoryWriteRecord[] =>
      EffectArray.flatMap(
        [...conflicts].sort((left, right) => left - right),
        conflicted => {
          const record = retained.get(conflicted);
          return record?.share === share ? [record] : [];
        },
      ),
    /** The committed writes of a share that the remote does not have yet, oldest first. */
    unpushedWrites: (share: string): readonly TeamMemoryWriteRecord[] => [...(unpushed.get(share)?.values() ?? [])],
  };
});

export type TeamMemoryWriteJournal = Effect.Success<ReturnType<typeof makeTeamMemoryWriteJournal>>;
