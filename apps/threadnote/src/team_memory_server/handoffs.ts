import {
  Array as EffectArray,
  Effect,
  FileSystem,
  Option,
  Path,
  Random,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ResourceStore} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/workspace/manifest';
import {writeJsonFileDurably} from './lane.js';
import {type ToolResultLike, withNotice} from './tool_notice.js';
import {teamMemoryHandoffsRoot} from './snapshots.js';
import type {TeamMemoryWriteAppend, TeamMemoryWriteJournal} from './write_journal.js';

/**
 * The handoff URIs whose store change may be ahead of the journal: a cleanup step records them before it changes the
 * store, and a failed journal append records its batch. The next handoff batch journals them again.
 */
const TEAM_MEMORY_PENDING_HANDOFF_JOURNAL_PATH = ['threadnote', 'team-memory', 'handoff-journal-pending.json'] as const;

/**
 * One pending URI. `owner` names the cleanup step that marked it before its store change; an entry without an owner
 * has a complete store change. An owner that is not live in this process (a step that ended, or an earlier run)
 * counts as no owner.
 */
const PendingEntry = Schema.Struct({owner: Schema.optional(Schema.String), uri: Schema.String});
type PendingEntry = typeof PendingEntry.Type;

const decodePending = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, PendingEntry]))),
);

type HandoffAppend = TeamMemoryWriteAppend & {readonly kind: 'handoff'};

/**
 * The handoff journal of the writer: it keeps the change feed equal to the store when a handoff change and its
 * journal append do not both finish. The change feed reads the store for each journaled URI, so journaling a URI
 * again is always safe. `markPending` makes URIs durable before a store change and returns an owner; `append` journals
 * one batch with every pending URI first. After a successful append, it removes only the pending entries whose store
 * change is complete: entries without a live owner, and the entries of its own owner. So a batch of another writer
 * call never clears the URIs of a cleanup step that has not changed the store yet. A failed append keeps its URIs
 * pending, so the next batch or the next start journals them. `release` ends an owner when its step ends.
 */
export const makeTeamMemoryHandoffJournal = Effect.fnUntraced(function* (
  home: string,
  journal: Pick<TeamMemoryWriteJournal, 'appendMany'>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(home, ...TEAM_MEMORY_PENDING_HANDOFF_JOURNAL_PATH);
  const lock = yield* Semaphore.make(1);
  // Owners are unique to this journal instance, so an owner in the file from an earlier run is never live.
  const instance = (yield* Random.nextInt).toString(36);
  const liveOwners = new Set<string>();
  let nextOwner = 0;
  const read = Effect.map(fs.readFileString(file).pipe(Effect.option), text =>
    EffectArray.map(
      Option.getOrElse(Option.flatMap(text, decodePending), () => []),
      (entry): PendingEntry => (typeof entry === 'string' ? {uri: entry} : entry),
    ),
  );
  const save = (entries: readonly PendingEntry[]) =>
    entries.length === 0
      ? fs.remove(file, {force: true})
      : writeJsonFileDurably(
          fs,
          path.dirname(file),
          file,
          EffectArray.dedupeWith(entries, (left, right) => left.uri === right.uri && left.owner === right.owner),
        );
  const complete = (entry: PendingEntry, owner: string | undefined) =>
    entry.owner === undefined || entry.owner === owner || !liveOwners.has(entry.owner);

  const markPending = (uris: readonly string[]) =>
    Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.gen(function* () {
        const owner = `${instance}-${(nextOwner += 1)}`;
        const pending = yield* read;
        yield* save([...pending, ...EffectArray.map(uris, uri => ({owner, uri}))]);
        liveOwners.add(owner);
        return owner;
      }),
    );

  /** Ends an owner: its remaining entries count as complete, so any later batch journals and clears them. */
  const release = (owner: string) => Effect.sync(() => liveOwners.delete(owner));

  /** Journals one batch, pending URIs first; `undefined` when there is nothing to journal. */
  const append = (entries: readonly HandoffAppend[], owner?: string) =>
    Semaphore.withPermits(
      lock,
      1,
    )(
      Effect.gen(function* () {
        const pending = yield* read;
        const named = new Set(EffectArray.map(entries, entry => entry.uri));
        const batch: readonly HandoffAppend[] = [
          ...EffectArray.map(
            EffectArray.dedupe(
              EffectArray.filter(
                EffectArray.map(pending, entry => entry.uri),
                uri => !named.has(uri),
              ),
            ),
            (uri): HandoffAppend => ({committed: false, kind: 'handoff', uri}),
          ),
          ...entries,
        ];
        const uris = EffectArray.map(batch, entry => entry.uri);
        const records = yield* Effect.onError(journal.appendMany(batch), () =>
          Effect.ignore(save([...pending, ...EffectArray.map(entries, entry => ({uri: entry.uri}))])),
        );
        const sequence = records[0]?.sequence;
        if (sequence === undefined) return undefined;
        // A pending file that stays only journals its URIs once more.
        if (pending.length > 0)
          yield* Effect.ignore(save(EffectArray.filter(pending, entry => !complete(entry, owner))));
        return {sequence, uris};
      }),
    );

  return {append, markPending, release};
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
