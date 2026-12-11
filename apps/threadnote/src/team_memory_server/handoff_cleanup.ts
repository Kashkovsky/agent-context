import {Clock, DateTime, Effect, FileSystem, Option, String as EffectString} from 'effect';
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
import {catchLogged} from './lane.js';
import {teamMemoryHandoffsRoot} from './snapshots.js';
import type {TeamMemoryWriter} from './write_pipeline.js';

/** The handoff cleanup job of the writer runs once a day. */
export const TEAM_MEMORY_HANDOFF_CLEANUP_INTERVAL_MILLISECONDS = 24 * 60 * 60 * 1000;

/** The first pass waits this long after the writer starts, so volume recovery and onboarding come first. */
export const TEAM_MEMORY_HANDOFF_CLEANUP_START_DELAY_MILLISECONDS = 60_000;

export interface TeamMemoryHandoffCleanupResult {
  /** The active handoffs that the job archived. */
  readonly archived: readonly string[];
  /** The archived handoffs that the job deleted. */
  readonly deleted: readonly string[];
}

/** The archive URI of an active handoff: its archived project directory, with a name from the time and content. */
const archiveUriFor = (activeUri: string, content: string, at: DateTime.Utc) => {
  const directory = EffectString.replace(
    '/handoffs/active/',
    '/handoffs/archived/',
  )(EffectString.replace(/\/[^/]*$/u, '')(activeUri));
  const stamp = EffectString.replaceAll(/[-:.TZ]/gu, '')(DateTime.formatIso(at));
  return `${directory}/threadnote-${stamp}-${EffectString.slice(0, 12)(sha256HexSync(content))}.md`;
};

/**
 * One pass of the daily handoff cleanup of the writer (R-HANDOFF-CLEANUP). It reads only the handoffs on the writer
 * volume, never a durable memory, and applies `serverHandoffCleanupAction`: an archive writes the archived copy and
 * removes the active handoff; a delete removes an archived handoff. Each step runs in the memory URI locks, checks that
 * the handoff did not change since it was read, changes the store first, and then journals the changed URIs as one
 * batch, so the change feed uploads an upsert for the archive and a delete for each removed URI, and volume recovery
 * never brings a removed handoff back. A step that fails is logged and tried again on the next pass.
 */
export const runTeamMemoryHandoffCleanup = Effect.fnUntraced(function* (
  runtime: {readonly account: string; readonly agentContextHome: string; readonly user: string},
  writer: Pick<TeamMemoryWriter, 'journalHandoffChanges'>,
) {
  const fs = yield* FileSystem.FileSystem;
  const store = yield* ResourceStore;
  const location = {account: runtime.account, home: runtime.agentContextHome, user: runtime.user};
  const at = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
  const now = DateTime.toDateUtc(at);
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
    const action = serverHandoffCleanupAction(record, now);
    if (action === undefined) continue;
    const archiveUri = action.action === 'archive' ? archiveUriFor(entry.uri, content, at) : undefined;
    const step = Effect.gen(function* () {
      const current = yield* store.read(location, entry.uri).pipe(Effect.option);
      if (Option.isNone(current) || current.value !== content) return false;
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
        yield* store.write(location, archiveUri, archive, {mode: 'create'});
      }
      yield* store.remove(location, entry.uri);
      yield* writer.journalHandoffChanges(archiveUri === undefined ? [entry.uri] : [entry.uri, archiveUri]);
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
