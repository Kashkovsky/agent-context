import {Clock, DateTime, Effect, FileSystem, Option, Path, Schema, String as EffectString} from 'effect';
import {
  formatMemoryDocument,
  memoryArchiveBody,
  memoryArchiveMetadata,
  parseMemoryDocument,
} from '@threadnote/memory/document';
import {serverHandoffCleanupAction} from '@threadnote/memory/hygiene';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ResourceStore} from '@threadnote/store/resource-store';
import {catchLogged, writeJsonFileDurably} from './lane.js';
import {teamMemoryHandoffsRoot} from './snapshots.js';
import type {TeamMemoryWriter} from './write_pipeline.js';

/** The handoff cleanup job of the writer runs once a day. */
export const TEAM_MEMORY_HANDOFF_CLEANUP_INTERVAL_MILLISECONDS = 24 * 60 * 60 * 1000;

/** The first pass waits this long after the writer starts, so volume recovery and onboarding come first. */
export const TEAM_MEMORY_HANDOFF_CLEANUP_START_DELAY_MILLISECONDS = 60_000;

/** The time of the last cleanup pass, on the writer volume, so a restart does not move the next pass. */
const TEAM_MEMORY_HANDOFF_CLEANUP_STATE_PATH = ['threadnote', 'team-memory', 'handoff-cleanup.json'] as const;

const decodeCleanupState = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({lastRunAt: Schema.Finite})));

export interface TeamMemoryHandoffCleanupResult {
  /** The active handoffs that the job archived. */
  readonly archived: readonly string[];
  /** The archived handoffs that the job deleted. */
  readonly deleted: readonly string[];
}

/**
 * The archive URI of an active handoff: in its archived project directory, named from the active file and its
 * content, so a retry of the same archive writes the same file.
 */
const archiveUriFor = (activeUri: string, content: string) =>
  `${EffectString.replace(/\/handoffs\/active\/([^/]+)\/([^/]*)\.md$/u, '/handoffs/archived/$1/$2')(activeUri)}-${EffectString.slice(0, 12)(sha256HexSync(content))}.md`;

/**
 * One pass of the daily handoff cleanup of the writer (R-HANDOFF-CLEANUP). It reads only the handoffs on the writer
 * volume, never a durable memory, and applies `serverHandoffCleanupAction`: an archive writes the archived copy and
 * removes the active handoff; a delete removes an archived handoff. Each step runs in the memory URI locks and checks
 * that the handoff did not change since it was read. It makes its URIs pending, changes the store, and then journals
 * them as one batch, so the change feed uploads an upsert for the archive and a delete for each removed URI, and
 * volume recovery never brings a removed handoff back. When the store change or the journal append fails, the URIs
 * stay pending: the next batch or pass journals them from the store as it is, and the archive name does not depend on
 * the time, so a retry writes no second archive. A step that fails is logged and tried again on the next pass.
 */
export const runTeamMemoryHandoffCleanup = Effect.fnUntraced(function* (
  runtime: {readonly account: string; readonly agentContextHome: string; readonly user: string},
  writer: Pick<TeamMemoryWriter, 'journal' | 'journalHandoffChanges' | 'markHandoffsPending'>,
) {
  const fs = yield* FileSystem.FileSystem;
  const store = yield* ResourceStore;
  const location = {account: runtime.account, home: runtime.agentContextHome, user: runtime.user};
  const at = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
  const now = DateTime.toDateUtc(at);
  // The URIs that an earlier step left pending.
  yield* writer
    .journalHandoffChanges([])
    .pipe(catchLogged('Team memory handoff cleanup: the pending handoff journal batch failed.', undefined));
  const entries = yield* store
    .list(location, teamMemoryHandoffsRoot(runtime.user), {recursive: true})
    .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([])));
  const archived: string[] = [];
  const deleted: string[] = [];
  for (const entry of entries) {
    if (entry.type !== 'file') continue;
    const content = Option.getOrUndefined(yield* store.read(location, entry.uri).pipe(Effect.option));
    const record = content === undefined ? undefined : parseMemoryDocument(entry.uri, content);
    if (content === undefined || record === undefined) continue;
    // The journal time of the last write gives the age of a handoff whose own times are not valid.
    const action = serverHandoffCleanupAction(record, now, writer.journal.lastWriteForUri(entry.uri)?.at);
    if (action === undefined) continue;
    const archiveUri = action.action === 'archive' ? archiveUriFor(entry.uri, content) : undefined;
    const uris = archiveUri === undefined ? [entry.uri] : [entry.uri, archiveUri];
    const step = Effect.gen(function* () {
      const current = yield* store.read(location, entry.uri).pipe(Effect.option);
      if (Option.isNone(current) || current.value !== content) return false;
      yield* writer.markHandoffsPending(uris);
      if (archiveUri !== undefined) {
        const metadata = memoryArchiveMetadata(record.metadata, {
          archivedFrom: entry.uri,
          kind: 'handoff',
          sourceAgentClient: 'threadnote',
          timestamp: DateTime.formatIso(at),
        });
        const archive = yield* Effect.try(() =>
          formatMemoryDocument('MEMORY', metadata, memoryArchiveBody(record.body)),
        );
        yield* store.write(location, archiveUri, archive, {mode: 'upsert'});
      }
      yield* store.remove(location, entry.uri);
      yield* writer.journalHandoffChanges(uris);
      return true;
    });
    const done = yield* withMemoryUriLocks(fs, runtime.agentContextHome, [entry.uri, archiveUri], step).pipe(
      catchLogged(`Team memory handoff cleanup: ${entry.uri} was not ${action.action}d (${action.reason}).`, false),
    );
    if (done) (action.action === 'archive' ? archived : deleted).push(entry.uri);
  }
  if (archived.length > 0 || deleted.length > 0)
    yield* Effect.logInfo(
      `Team memory handoff cleanup archived ${archived.length} and deleted ${deleted.length} handoffs.`,
    );
  return {archived, deleted} satisfies TeamMemoryHandoffCleanupResult;
});

/**
 * Runs the daily cleanup `pass`: at the earliest a minute after the start, and a day after the last pass, which the
 * writer volume keeps. A writer that restarts often still cleans up once a day, and a restart does not move the next
 * pass later. A pass that fails counts as run, so a failing pass does not run again at once.
 */
export const scheduleTeamMemoryHandoffCleanup = <E, R>(home: string, pass: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(home, ...TEAM_MEMORY_HANDOFF_CLEANUP_STATE_PATH);
    const start = yield* Clock.currentTimeMillis;
    let last = Option.getOrUndefined(
      Option.map(
        Option.flatMap(yield* fs.readFileString(file).pipe(Effect.option), decodeCleanupState),
        state => state.lastRunAt,
      ),
    );
    for (;;) {
      const due = Math.max(
        start + TEAM_MEMORY_HANDOFF_CLEANUP_START_DELAY_MILLISECONDS,
        last === undefined ? 0 : last + TEAM_MEMORY_HANDOFF_CLEANUP_INTERVAL_MILLISECONDS,
      );
      const now = yield* Clock.currentTimeMillis;
      if (due > now) yield* Effect.sleep(due - now);
      yield* pass.pipe(catchLogged('Team memory handoff cleanup failed.', undefined));
      const ranAt = yield* Clock.currentTimeMillis;
      last = ranAt;
      yield* writeJsonFileDurably(fs, path.dirname(file), file, {lastRunAt: ranAt}).pipe(
        catchLogged('Team memory handoff cleanup could not record its pass time.', undefined),
      );
    }
  });
