import {Effect, FileSystem, Path} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import {CodeGraphStoreNoSpaceError, type CodeGraphProgress, type CodeGraphStorageWarning} from '../types.js';

/**
 * The measured floor for one build: one bounded reclaim page or materialization transaction plus its write-ahead log
 * headroom. Below it on the graph database or TEMP volume, a build cannot make progress.
 */
export const CODE_GRAPH_BUILD_STORAGE_FLOOR_BYTES = 1_024 * 1_024 * 1_024;

export interface CodeGraphBuildStoragePlan {
  /** `required` drains superseded snapshots before the build; `deferred` leaves them to cleanup after publish. */
  readonly reclaimMode: 'deferred' | 'required';
  readonly warning?: CodeGraphStorageWarning;
}

/** Free or needed bytes in the words progress, status, and refusals use. */
export const formatCodeGraphStorageGibibytes = (bytes: number) => `${(bytes / 1_073_741_824).toFixed(1)} GiB`;

export const codeGraphStorageVolumeLabel = (filesystem: CodeGraphStorageWarning['filesystem']) =>
  filesystem === 'durable' ? 'graph database volume (THREADNOTE_HOME)' : 'temporary-files volume (TMPDIR)';

/**
 * Decide before any reclaim or extraction work whether the build can start and how it reclaims superseded snapshots.
 * Below the floor it refuses with the number and the volume. Below the size of the graph database plus the floor it
 * warns on the build's current progress phase and drains superseded snapshots first, so the build reuses their pages.
 * The whole-build materialization estimate stays advisory; it is not known yet here. With more space, the drain is
 * deferred so the build starts at once, and post-build maintenance drains the superseded rows in bounded pages.
 */
export const planCodeGraphBuildStorage = Effect.fn('codeGraph.planBuildStorage')(function* (
  databasePath: string,
  onProgress?: (progress: CodeGraphProgress) => Effect.Effect<void, unknown>,
  current: CodeGraphProgress = {phase: 'registering'},
  /** The build's fresh-capacity probe; defaults to the system free-space reading. */
  observe?: (directory: string) => Effect.Effect<number | undefined, unknown>,
) {
  const system = yield* SystemInfo;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const available = (directory: string) =>
    (observe ?? system.availableDiskBytes)(directory).pipe(Effect.orElseSucceed(() => undefined));
  const fileBytes = (file: string) =>
    fs.stat(file).pipe(
      Effect.map(info => Number(info.size)),
      Effect.orElseSucceed(() => 0),
    );
  const durableAvailableBytes = yield* available(path.dirname(databasePath));
  const temporaryAvailableBytes = yield* available(system.tempDirectory);
  for (const [filesystem, availableBytes] of [
    ['durable', durableAvailableBytes],
    ['temporary', temporaryAvailableBytes],
  ] as const) {
    if (availableBytes !== undefined && availableBytes < CODE_GRAPH_BUILD_STORAGE_FLOOR_BYTES)
      return yield* CodeGraphStoreNoSpaceError.of(
        `Indexing needs at least ${formatCodeGraphStorageGibibytes(CODE_GRAPH_BUILD_STORAGE_FLOOR_BYTES)} free on the ${codeGraphStorageVolumeLabel(filesystem)}; ${formatCodeGraphStorageGibibytes(availableBytes)} is free. Free disk space there, then retry.`,
        {operation: 'plan code graph build storage'},
      );
  }
  if (durableAvailableBytes === undefined) return {reclaimMode: 'required'} satisfies CodeGraphBuildStoragePlan;
  const requiredBytes =
    (yield* fileBytes(databasePath)) + (yield* fileBytes(`${databasePath}-wal`)) + CODE_GRAPH_BUILD_STORAGE_FLOOR_BYTES;
  if (durableAvailableBytes >= requiredBytes) return {reclaimMode: 'deferred'} satisfies CodeGraphBuildStoragePlan;
  const warning: CodeGraphStorageWarning = {
    availableBytes: durableAvailableBytes,
    filesystem: 'durable',
    requiredBytes,
  };
  if (onProgress) yield* onProgress({...current, storage: warning});
  return {reclaimMode: 'required', warning} satisfies CodeGraphBuildStoragePlan;
});
