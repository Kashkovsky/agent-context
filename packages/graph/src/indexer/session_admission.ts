import {Array as EffectArray, Clock, Effect, FileSystem, Option, Schema} from 'effect';
import {readExclusiveFileLockOwner} from '@threadnote/platform/file/lock';
import {readCodeGraphBuildStatuses} from '../build_status.js';
import type {CodeGraphLayout} from '../layout.js';
import type {CodeGraphIndexOptions} from './types.js';
import {CodeGraphStoreBusyError} from '../types.js';

/** The store operation that fails when another writer holds the checkout database while a writer session opens. */
export const CODE_GRAPH_SESSION_ADMISSION_OPERATION = 'initialize code graph database session';
const CODE_GRAPH_SESSION_ADMISSION_WAIT_MILLISECONDS = 10 * 60_000;
export const CODE_GRAPH_SESSION_ADMISSION_POLL_MILLISECONDS = 1_000;

/** True when a writer session could not open because another code graph writer owns the checkout database. */
export function isCodeGraphSessionAdmissionBusy(cause: unknown): cause is CodeGraphStoreBusyError {
  return Schema.is(CodeGraphStoreBusyError)(cause) && cause.operation === CODE_GRAPH_SESSION_ADMISSION_OPERATION;
}

/**
 * Open a writer session, and wait while another code graph writer owns the checkout database. The session effect
 * has not started when admission is busy, so the retry repeats only the open. After admission the build reuses the
 * owner's ready snapshot when it matches. When the bound expires, the build fails with a retryable busy error that
 * names the holder, so a caller can retry later instead of reading a hard failure.
 */
export const withCodeGraphSessionAdmissionWait = <A, E, R>(
  openSession: Effect.Effect<A, E, R>,
  options: {
    /** Runs once, when the first busy admission starts the wait. */
    readonly onWaiting: () => Effect.Effect<void>;
    /** A privacy-safe description of the process that owns the writer, such as `process 123 (phase indexing)`. */
    readonly describeHolder: () => Effect.Effect<string | void, never, R>;
    readonly waitMilliseconds?: number;
  },
): Effect.Effect<A, E | CodeGraphStoreBusyError, R> =>
  Effect.gen(function* () {
    const waitMilliseconds = options.waitMilliseconds ?? CODE_GRAPH_SESSION_ADMISSION_WAIT_MILLISECONDS;
    const startedAt = yield* Clock.currentTimeMillis;
    let waiting = false;
    const attempt: Effect.Effect<A, E | CodeGraphStoreBusyError, R> = openSession.pipe(
      Effect.catchIf(isCodeGraphSessionAdmissionBusy, () =>
        Effect.gen(function* () {
          if ((yield* Clock.currentTimeMillis) - startedAt >= waitMilliseconds) {
            const holder = yield* options.describeHolder();
            return yield* CodeGraphStoreBusyError.of(
              `Another code graph writer still owns this checkout after ${Math.round(waitMilliseconds / 1_000)} seconds${
                typeof holder === 'string' ? `: ${holder}` : ''
              }. Retry the graph build later.`,
              {operation: CODE_GRAPH_SESSION_ADMISSION_OPERATION},
            );
          }
          if (!waiting) {
            waiting = true;
            yield* options.onWaiting();
          }
          yield* Effect.sleep(CODE_GRAPH_SESSION_ADMISSION_POLL_MILLISECONDS);
          return yield* attempt;
        }),
      ),
    );
    return yield* attempt;
  });

/** The process that owns the checkout writer lock, with the phase its build status reports, when one is known. */
export const describeCodeGraphWriterHolder = (fs: FileSystem.FileSystem, layout: CodeGraphLayout) =>
  Effect.gen(function* () {
    const owner = yield* readExclusiveFileLockOwner(fs, layout.databaseWriteLockPath);
    if (Option.isNone(owner)) return undefined;
    const build = EffectArray.findFirst(
      yield* readCodeGraphBuildStatuses(layout),
      status => status.owner.processId === owner.value.processId && status.observation.liveness === 'active',
    );
    return Option.match(build, {
      onNone: () => `process ${owner.value.processId}`,
      onSome: status => `process ${owner.value.processId} (build phase ${status.phase})`,
    });
  }).pipe(Effect.orElseSucceed(() => undefined));

/** Session admission wait options for an indexer build: `waiting/database-writer` progress and the named holder. */
export const codeGraphSessionAdmissionWaitOptions = (
  fs: FileSystem.FileSystem,
  layout: CodeGraphLayout,
  onProgress: CodeGraphIndexOptions['onProgress'],
) => ({
  onWaiting: () => (onProgress?.({phase: 'waiting', reason: 'database-writer'}) ?? Effect.void).pipe(Effect.ignore),
  describeHolder: () => describeCodeGraphWriterHolder(fs, layout),
});
