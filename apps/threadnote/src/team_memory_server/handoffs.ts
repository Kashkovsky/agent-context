import {
  Array as EffectArray,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ResourceStore} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/workspace/manifest';
import {writeJsonFileDurably} from './lane.js';
import {type ToolResultLike, withNotice} from './read_consistency.js';
import {teamMemoryHandoffsRoot} from './snapshots.js';
import type {TeamMemoryWriteAppend, TeamMemoryWriteJournal} from './write_journal.js';

/**
 * The handoff URIs whose store change may be ahead of the journal: a cleanup step records them before it changes the
 * store, and a failed journal append records its batch. Later handoff batches journal them again.
 */
const TEAM_MEMORY_PENDING_HANDOFF_JOURNAL_PATH = ['threadnote', 'team-memory', 'handoff-journal-pending.json'] as const;

const decodePendingUris = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)));

type HandoffAppend = TeamMemoryWriteAppend & {readonly kind: 'handoff'};

/**
 * The handoff journal of the writer: it keeps the change feed equal to the store when a handoff change and its
 * journal append do not both finish. The change feed reads the store for each journaled URI, so journaling a URI
 * again is always safe. `markPending` makes URIs durable before a store change; `append` journals one batch with
 * every pending URI first. After a successful append, it removes from the pending file only the URIs that its own
 * batch names, so a batch of another call never clears the URIs of a cleanup step that has not changed the store yet.
 * A batch that names no URI clears every pending URI: the writer runs one at start, before any cleanup step, so it
 * clears what a crashed step left. A failed append adds its URIs to the pending file.
 */
export const makeTeamMemoryHandoffJournal = Effect.fnUntraced(function* (
  home: string,
  journal: Pick<TeamMemoryWriteJournal, 'appendMany'>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(home, ...TEAM_MEMORY_PENDING_HANDOFF_JOURNAL_PATH);
  const lock = yield* Semaphore.make(1);
  const read = Effect.map(fs.readFileString(file).pipe(Effect.option), text =>
    Option.getOrElse(Option.flatMap(text, decodePendingUris), () => [] as readonly string[]),
  );
  const save = (uris: readonly string[]) =>
    uris.length === 0
      ? fs.remove(file, {force: true})
      : writeJsonFileDurably(fs, path.dirname(file), file, EffectArray.dedupe(uris));

  const markPending = (uris: readonly string[]) =>
    Semaphore.withPermits(lock, 1)(Effect.flatMap(read, pending => save([...pending, ...uris])));

  /** Journals one batch, pending URIs first; `undefined` when there is nothing to journal. */
  const append = (entries: readonly HandoffAppend[]) =>
    Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.gen(function* () {
        const pending = yield* read;
        const named = new Set(EffectArray.map(entries, entry => entry.uri));
        const batch: readonly HandoffAppend[] = [
          ...EffectArray.map(
            EffectArray.filter(pending, uri => !named.has(uri)),
            (uri): HandoffAppend => ({committed: false, kind: 'handoff', uri}),
          ),
          ...entries,
        ];
        const uris = EffectArray.map(batch, entry => entry.uri);
        const records = yield* Effect.onError(journal.appendMany(batch), () =>
          Effect.ignore(save([...pending, ...named])),
        );
        const sequence = records[0]?.sequence;
        if (sequence === undefined) return undefined;
        if (pending.length > 0)
          yield* Effect.ignore(save(named.size === 0 ? [] : EffectArray.filter(pending, uri => !named.has(uri))));
        return {sequence, uris};
      }),
    );

  return {append, markPending};
});

/**
 * The file name of the active server handoff of a project and a topic. `uriSegment` alone is not injective (it
 * lowercases and replaces `/`), so topics such as `feature/x` and `Feature-X` would share one file. A short hash of the
 * exact project and topic keeps one file per pair (decision D-HANDOFF-TOPIC), and the readable part stays path-safe.
 * The laptop keeps its own names.
 */
export const serverHandoffFileName = (project: string | undefined, topic: string) =>
  `${uriSegment(topic)}-${EffectString.slice(0, 10)(sha256HexSync(`${project ?? ''}\n${topic}`))}.md`;

/** The URI of the active server handoff of a project and a topic (a branch name or a run ID). */
export const serverHandoffUri = (user: string, project: string, topic: string) =>
  `${teamMemoryHandoffsRoot(user)}/active/${uriSegment(project)}/${serverHandoffFileName(project, topic)}`;

/**
 * The active server handoff whose project and topic equal `project` and `handoffScope` exactly (decision
 * D-HANDOFF-TOPIC: one active handoff per project and scope), or `undefined`.
 */
export const readScopedServerHandoff = (
  runtime: {readonly account: string; readonly agentContextHome: string; readonly user: string},
  project: string,
  handoffScope: string,
) =>
  Effect.gen(function* () {
    const store = yield* ResourceStore;
    const uri = serverHandoffUri(runtime.user, project, handoffScope);
    const content = yield* store
      .read({account: runtime.account, home: runtime.agentContextHome, user: runtime.user}, uri)
      .pipe(Effect.option);
    if (Option.isNone(content)) return undefined;
    const record = parseMemoryDocument(uri, content.value);
    return record?.metadata.kind === 'handoff' &&
      record.metadata.status === 'active' &&
      record.metadata.project === project &&
      record.metadata.topic === handoffScope
      ? uri
      : undefined;
  });

/** Adds the scoped handoff pointer to a server recall result. */
export const withScopedHandoff = <A extends ToolResultLike>(result: A, handoffUri: string | undefined): A =>
  handoffUri === undefined
    ? result
    : withNotice(result, `Active handoff for this project and handoffScope (unread pointer): ${handoffUri}`, {
        handoff: {uri: handoffUri},
      });
