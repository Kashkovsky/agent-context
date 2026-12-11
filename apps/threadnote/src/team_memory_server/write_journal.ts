import {
  Array as EffectArray,
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {syncDirectoryBestEffort} from '@threadnote/platform/file/durability';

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
const JournalLine = Schema.Union([WriteRecord, PushedRecord, ConflictRecord, ResolvedRecord]);
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(JournalLine));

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

export const teamMemoryOperationId = (sequence: number) => `tm-${sequence}`;

export function teamMemoryOperationSequence(operationId: string): number | undefined {
  const match = /^tm-(?<sequence>[1-9]\d{0,15})$/u.exec(EffectString.trim(operationId));
  return match?.groups?.sequence === undefined ? undefined : Number(match.groups.sequence);
}

/**
 * The append-only write journal of the team memory writer, one JSON record per line. Each write record takes the
 * next sequence, across every share and handoff, so the sequence grows by one for each write and survives a
 * restart. `pushed` and `conflict` records carry no sequence; they mark the state of earlier writes. Each append is
 * fsynced before it returns, so a receipt never names a sequence that a crash can lose. A torn last line from a
 * crash is skipped on load, and the next append starts on a new line.
 *
 * Memory stays bounded: it keeps the latest record of each URI, the unpushed committed writes, and the conflict
 * writes. An older record that is pushed or replaced leaves memory, and its status is `settled`.
 * TODO(P5 snapshot): compact the journal file on disk; it still grows by one line per write.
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

  const release = (record: TeamMemoryWriteRecord) => {
    if (
      latestByUri.get(record.uri) !== record &&
      !conflicts.has(record.sequence) &&
      !(record.share !== undefined && unpushed.get(record.share)?.has(record.sequence) === true)
    )
      retained.delete(record.sequence);
  };
  const apply = (line: typeof JournalLine.Type) => {
    if (line.type === 'write' && line.kind === 'remote') {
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
  for (const raw of EffectString.split('\n')(text)) {
    const decoded = decodeLine(raw);
    if (Option.isSome(decoded)) apply(decoded.value);
  }
  const lock = yield* Semaphore.make(1);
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

  const writeLine = (line: typeof JournalLine.Type) =>
    Effect.scoped(
      Effect.gen(function* () {
        const created = !(yield* fs.exists(file));
        // Check the file, not memory: an earlier append may have failed after a partial write.
        const prefix = (yield* endsWithoutNewline) ? '\n' : '';
        const handle = yield* fs.open(file, {flag: 'a', mode: 0o600});
        yield* handle.writeAll(new TextEncoder().encode(`${prefix}${JSON.stringify(line)}\n`));
        yield* handle.sync;
        if (created) yield* syncDirectoryBestEffort(fs, directory);
        apply(line);
      }),
    );

  const append = (entry: TeamMemoryWriteAppend) =>
    Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        // The sequence is taken before the write: after a failed write or fsync the line may still reach the disk,
        // so the sequence is never given to another record.
        sequence += 1;
        const record: TeamMemoryWriteRecord = {type: 'write', sequence, at, ...entry};
        yield* writeLine(record);
        return record;
      }),
    ).pipe(Effect.provideContext(services));

  /**
   * Appends several write records with one fsync, for the remote changes of one store follow. Each record takes the
   * next sequence in order.
   */
  const appendMany = (entries: readonly TeamMemoryWriteAppend[]) =>
    entries.length === 0
      ? Effect.succeed([] as readonly TeamMemoryWriteRecord[])
      : Semaphore.withPermits(
          lock,
          1,
        )(
          Effect.scoped(
            Effect.gen(function* () {
              const at = yield* Clock.currentTimeMillis;
              const records = EffectArray.map(entries, (entry): TeamMemoryWriteRecord => {
                sequence += 1;
                return {type: 'write', sequence, at, ...entry};
              });
              const created = !(yield* fs.exists(file));
              const prefix = (yield* endsWithoutNewline) ? '\n' : '';
              const handle = yield* fs.open(file, {flag: 'a', mode: 0o600});
              yield* handle.writeAll(
                new TextEncoder().encode(
                  `${prefix}${EffectArray.join(
                    EffectArray.map(records, record => `${JSON.stringify(record)}\n`),
                    '',
                  )}`,
                ),
              );
              yield* handle.sync;
              if (created) yield* syncDirectoryBestEffort(fs, directory);
              for (const record of records) apply(record);
              return records;
            }),
          ),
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

  const isPushed = (record: TeamMemoryWriteRecord) =>
    record.committed &&
    record.share !== undefined &&
    !conflicts.has(record.sequence) &&
    !resolvedConflicts.has(record.sequence) &&
    record.sequence <= (pushedThrough.get(record.share) ?? 0);

  return {
    append,
    appendMany,
    markConflict,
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
      return operationSequence <= sequence ? {_tag: 'settled'} : undefined;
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
