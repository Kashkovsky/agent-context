import {Effect} from 'effect';
import {
  assertCursorCloudMemoryTeamsReady,
  CURSOR_CLOUD_NO_SHARES_MESSAGE,
  CursorCloudOperationError,
  resolveCursorCloudMemoryScope,
  cursorCloudScopeTeams,
  type CursorCloudMemoryScope,
} from '../../cursor/cloud.js';
import {syncSharedReposBeforeAgentRead} from '../../effect/share.js';
import {TeamMemoryServerReads} from '../../effect/share/lock.js';
import type {TeamMemoryReadConsistency} from '../../team_memory_server/read_consistency.js';
import type {TeamMemoryWriter} from '../../team_memory_server/write_pipeline.js';
import type {RuntimeConfig} from './common.js';

export type MemoryScopeSource =
  | CursorCloudMemoryScope
  | {
      readonly label?: string;
      readonly resolve: () => ReturnType<typeof resolveCursorCloudMemoryScope>;
      /** The team memory writer: durable writes take the server write path and get receipts. */
      readonly writer?: TeamMemoryWriter;
      /**
       * A phase 2 team memory reader: it serves the server reads from its copy. Writes never reach its tools; the
       * reader routes them to the writer.
       */
      readonly reader?: TeamMemoryServerReadSource;
    };

/** What the server read tools need from the writer or a reader: when recall includes a sequence. */
export interface TeamMemoryServerReadSource {
  readonly readConsistency: Pick<TeamMemoryReadConsistency, 'awaitSequence'>;
}

export const memoryScopeWriter = (source: MemoryScopeSource | undefined): TeamMemoryWriter | undefined =>
  source !== undefined && 'resolve' in source ? source.writer : undefined;

/** The team memory server role of the scope, writer or reader; `undefined` outside the team memory server. */
export const memoryScopeServerReads = (
  source: MemoryScopeSource | undefined,
): TeamMemoryServerReadSource | undefined =>
  source !== undefined && 'resolve' in source ? (source.writer ?? source.reader) : undefined;

/** True on a phase 2 reader: it has the server tools, but its writes go to the writer and never reach its handlers. */
export const memoryScopeForwardsWrites = (source: MemoryScopeSource | undefined): boolean =>
  memoryScopeServerReads(source) !== undefined && memoryScopeWriter(source) === undefined;

export const resolveMemoryScope = Effect.fn('mcp.resolveMemoryScope')(function* (
  source: MemoryScopeSource | undefined,
  allowEmpty = false,
) {
  const scope: CursorCloudMemoryScope | undefined = source && 'resolve' in source ? yield* source.resolve() : source;
  if (scope && scope.shares.length === 0 && !allowEmpty) {
    return yield* CursorCloudOperationError.make({message: CURSOR_CLOUD_NO_SHARES_MESSAGE});
  }
  return scope;
});

export function syncCursorCloudMemoryShares(
  config: RuntimeConfig,
  memoryScope: CursorCloudMemoryScope | undefined,
  teamSelector?: string | readonly string[],
) {
  return Effect.flatMap(TeamMemoryServerReads, serverReads =>
    serverReads
      ? Effect.succeed({syncedTeams: [] as readonly string[], warnings: [] as readonly string[]})
      : syncCursorCloudMemorySharesNow(config, memoryScope, teamSelector),
  );
}

function syncCursorCloudMemorySharesNow(
  config: RuntimeConfig,
  memoryScope: CursorCloudMemoryScope | undefined,
  teamSelector?: string | readonly string[],
) {
  if (!memoryScope) return syncSharedReposBeforeAgentRead(config);
  const teams =
    teamSelector === undefined
      ? cursorCloudScopeTeams(memoryScope)
      : typeof teamSelector === 'string'
        ? [teamSelector]
        : teamSelector;
  return assertCursorCloudMemoryTeamsReady(config, teams).pipe(
    Effect.andThen(syncSharedReposBeforeAgentRead(config, teams)),
  );
}
