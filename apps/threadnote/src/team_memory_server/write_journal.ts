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
  kind: Schema.Literals(['durable', 'handoff']),
  uri: Schema.String,
  share: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  /** False when the write made no commit, for example an unchanged retry adopted after a crash. */
  committed: Schema.Boolean,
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
const JournalLine = Schema.Union([WriteRecord, PushedRecord, ConflictRecord]);
const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(JournalLine));

export type TeamMemoryWriteRecord = typeof WriteRecord.Type;

export interface TeamMemoryWriteAppend {
  readonly kind: TeamMemoryWriteRecord['kind'];
  readonly uri: string;
  readonly share?: string;
  readonly path?: string;
  readonly committed: boolean;
}

export interface TeamMemoryJournalOperation {
  readonly record: TeamMemoryWriteRecord;
  readonly conflict: boolean;
  readonly pushed: boolean;
}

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
 * crash is skipped on load.
 */
export const makeTeamMemoryWriteJournal = Effect.fn('teamMemory.writeJournal')(function* (agentContextHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(agentContextHome, ...TEAM_MEMORY_WRITE_JOURNAL_PATH);
  const directory = path.dirname(file);
  yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''));
  const writes = new Map<number, TeamMemoryWriteRecord>();
  const lastByUri = new Map<string, number>();
  const pushedThrough = new Map<string, number>();
  const lastByShare = new Map<string, number>();
  const conflicts = new Set<number>();
  let sequence = 0;
  const apply = (line: typeof JournalLine.Type) => {
    if (line.type === 'write') {
      writes.set(line.sequence, line);
      lastByUri.set(line.uri, line.sequence);
      if (line.share !== undefined) lastByShare.set(line.share, line.sequence);
      sequence = Math.max(sequence, line.sequence);
    } else if (line.type === 'pushed')
      pushedThrough.set(line.share, Math.max(pushedThrough.get(line.share) ?? 0, line.through));
    else for (const conflicted of line.sequences) conflicts.add(conflicted);
  };
  for (const raw of EffectString.split('\n')(text)) {
    const decoded = decodeLine(raw);
    if (Option.isSome(decoded)) apply(decoded.value);
  }
  const lock = yield* Semaphore.make(1);
  const services = yield* Effect.context<FileSystem.FileSystem>();
  // A torn last line must not join the next record.
  let needsNewline = text.length > 0 && !EffectString.endsWith('\n')(text);

  const writeLine = (line: typeof JournalLine.Type) =>
    Effect.scoped(
      Effect.gen(function* () {
        const created = !(yield* fs.exists(file));
        const handle = yield* fs.open(file, {flag: 'a', mode: 0o600});
        const prefix = needsNewline ? '\n' : '';
        yield* handle.writeAll(new TextEncoder().encode(`${prefix}${JSON.stringify(line)}\n`));
        yield* handle.sync;
        needsNewline = false;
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
        const record: TeamMemoryWriteRecord = {type: 'write', sequence: sequence + 1, at, ...entry};
        yield* writeLine(record);
        return record;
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

  const isPushed = (record: TeamMemoryWriteRecord) =>
    record.share !== undefined && record.sequence <= (pushedThrough.get(record.share) ?? 0);

  return {
    append,
    markConflict,
    markPushed,
    file,
    isPushed,
    /** The last write record of a URI, for the sequence of an unchanged retry or a conflict. */
    lastWriteForUri: (uri: string) => {
      const last = lastByUri.get(uri);
      return last === undefined ? undefined : writes.get(last);
    },
    /** The highest sequence of the share, or of every write when no share is given. */
    lastSequence: (share?: string) => (share === undefined ? sequence : (lastByShare.get(share) ?? 0)),
    operation: (operationSequence: number): TeamMemoryJournalOperation | undefined => {
      const record = writes.get(operationSequence);
      return record === undefined
        ? undefined
        : {conflict: conflicts.has(record.sequence), pushed: isPushed(record), record};
    },
    /** The committed writes of a share that the remote does not have yet. */
    unpushedWrites: (share: string) =>
      EffectArray.filter(
        [...writes.values()],
        record => record.share === share && record.committed && !isPushed(record) && !conflicts.has(record.sequence),
      ),
  };
});

export type TeamMemoryWriteJournal = Effect.Success<ReturnType<typeof makeTeamMemoryWriteJournal>>;
