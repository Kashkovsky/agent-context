import {Array as EffectArray, Effect, FileSystem, Option, Order, Path, Schema, String as EffectString} from 'effect';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {sha256HexSync} from '@threadnote/platform/sha256';

/**
 * The server conflict records, one JSON file per conflict in the writer data home. They are on the writer volume,
 * never in Git, and separate from the laptop pending-reindex file, so laptop share sync never reads or rewrites them.
 */
export const TEAM_MEMORY_CONFLICTS_PATH = ['threadnote', 'team-memory', 'conflicts'] as const;

/** The most conflict summaries that one admin listing returns. */
export const MAX_TEAM_MEMORY_CONFLICT_SUMMARIES = 100;

const ConflictRecord = Schema.Struct({
  id: Schema.String,
  share: Schema.String,
  uri: Schema.String,
  relativePath: Schema.String,
  reason: Schema.String,
  /** The journal sequences of the local writes that Git does not have. */
  sequences: Schema.Array(Schema.Int),
  /** The local version that Git lost; the native store held it when the conflict was recorded. */
  localContent: Schema.optionalKey(Schema.String),
  /** The Git version that replaced it; absent when Git removed the file. */
  sharedContent: Schema.optionalKey(Schema.String),
  /** The commit that the local version was based on, when the rebase knew it. */
  base: Schema.optionalKey(Schema.String),
  at: Schema.Finite,
  /** When the operator marked the conflict resolved; a resolved record is not loaded at start. */
  resolvedAt: Schema.optionalKey(Schema.Finite),
});
const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(ConflictRecord));

export type TeamMemoryServerConflict = typeof ConflictRecord.Type;
export type TeamMemoryConflictInput = Omit<TeamMemoryServerConflict, 'at' | 'id' | 'resolvedAt'>;
export type TeamMemoryConflictSummary = Pick<TeamMemoryServerConflict, 'at' | 'id' | 'reason' | 'relativePath' | 'uri'>;

const CONFLICT_ID = /^tc-[0-9a-f]{24}$/u;

/** The ID of a conflict: the same lost version of the same file gets the same ID, so recording it again is a no-op. */
export const teamMemoryConflictId = (share: string, relativePath: string, localContent: string | undefined) =>
  `tc-${EffectString.slice(0, 24)(sha256HexSync(`${share}\0${relativePath}\0${localContent ?? ''}`))}`;

const summaryOf = (record: TeamMemoryServerConflict): TeamMemoryConflictSummary => ({
  at: record.at,
  id: record.id,
  reason: record.reason,
  relativePath: record.relativePath,
  uri: record.uri,
});

/**
 * The conflict store of the team memory writer. Memory keeps only the summaries; the two versions are read from
 * disk for one conflict at a time. A record is fsynced before `record` returns, so a `conflict` journal mark that
 * follows it always names a recoverable local version. Reads take no share lock.
 */
export const makeTeamMemoryConflictStore = Effect.fn('teamMemory.conflictStore')(function* (agentContextHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(agentContextHome, ...TEAM_MEMORY_CONFLICTS_PATH);
  yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
  const summaries = new Map<string, {readonly share: string; readonly summary: TeamMemoryConflictSummary}>();
  const fileOf = (id: string) => path.join(directory, `${id}.json`);
  const readRecord = (id: string) =>
    fs.readFileString(fileOf(id)).pipe(
      Effect.map(text => Option.getOrUndefined(decodeRecord(text))),
      Effect.orElseSucceed(() => undefined),
    );
  for (const entry of yield* fs.readDirectory(directory)) {
    const id = EffectString.endsWith('.json')(entry) ? EffectString.slice(0, -'.json'.length)(entry) : '';
    if (!CONFLICT_ID.test(id)) continue;
    const record = yield* readRecord(id);
    if (record?.id === id && record.resolvedAt === undefined)
      summaries.set(id, {share: record.share, summary: summaryOf(record)});
  }
  const services = yield* Effect.context<FileSystem.FileSystem>();

  const writeRecord = (conflict: TeamMemoryServerConflict) =>
    Effect.gen(function* () {
      const file = fileOf(conflict.id);
      const temporary = `${file}.tmp`;
      yield* fs.writeFileString(temporary, JSON.stringify(conflict), {mode: 0o600});
      yield* syncWritableFile(fs, temporary);
      yield* fs.rename(temporary, file);
      yield* syncDirectoryBestEffort(fs, directory);
    });

  /**
   * Records a conflict durably; returns false when the same conflict is already recorded, open or resolved. When
   * the same lost version comes back with new write sequences, the record gains them. A resolved record keeps its
   * resolve time, so a capture again, for example after a restart, never opens it again.
   */
  const record = (input: TeamMemoryConflictInput, at: number) =>
    Effect.gen(function* () {
      const id = teamMemoryConflictId(input.share, input.relativePath, input.localContent);
      const existing = yield* readRecord(id);
      if (existing === undefined && summaries.has(id)) return false;
      if (existing?.id === id) {
        if (EffectArray.every(input.sequences, sequence => existing.sequences.includes(sequence))) return false;
        yield* writeRecord({...existing, sequences: EffectArray.union(existing.sequences, input.sequences)});
        return false;
      }
      const conflict: TeamMemoryServerConflict = {...input, at, id};
      yield* writeRecord(conflict);
      summaries.set(id, {share: input.share, summary: summaryOf(conflict)});
      return true;
    }).pipe(Effect.provideContext(services));

  /** Marks a conflict of a share resolved and returns it, or `undefined` when the share has no such open conflict. */
  const resolve = (share: string, id: string, at: number) =>
    Effect.gen(function* () {
      if (!CONFLICT_ID.test(id) || summaries.get(id)?.share !== share) return undefined;
      const existing = yield* readRecord(id);
      if (existing === undefined) return undefined;
      const resolved: TeamMemoryServerConflict = {...existing, resolvedAt: at};
      yield* writeRecord(resolved);
      summaries.delete(id);
      return resolved;
    }).pipe(Effect.provideContext(services));

  return {
    directory,
    record,
    resolve,
    /** The newest conflicts of a share first, at most `limit`, and the total count. */
    list: (share: string, limit = MAX_TEAM_MEMORY_CONFLICT_SUMMARIES) => {
      const all = EffectArray.sort(
        EffectArray.flatMap([...summaries.values()], entry => (entry.share === share ? [entry.summary] : [])),
        Order.flip(Order.mapInput(Order.Number, (summary: TeamMemoryConflictSummary) => summary.at)),
      );
      return {conflicts: all.slice(0, Math.max(0, limit)), total: all.length};
    },
    /** One conflict of a share, open or resolved, or `undefined`. */
    read: (share: string, id: string) =>
      Effect.gen(function* () {
        if (!CONFLICT_ID.test(id)) return undefined;
        const record = yield* readRecord(id);
        return record?.id === id && record.share === share ? record : undefined;
      }).pipe(Effect.provideContext(services)),
    /** One open conflict of a share with both versions, or `undefined`. */
    get: (share: string, id: string) =>
      Effect.gen(function* () {
        if (!CONFLICT_ID.test(id) || summaries.get(id)?.share !== share) return undefined;
        return yield* readRecord(id);
      }).pipe(Effect.provideContext(services)),
  };
});

export type TeamMemoryConflictStore = Effect.Success<ReturnType<typeof makeTeamMemoryConflictStore>>;
