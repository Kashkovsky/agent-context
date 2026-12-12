import {Clock, Effect, Option, Ref, Semaphore} from 'effect';
import {materializationStorageShortfalls} from '../indexer/materialization.js';
import {codeGraphStorageVolumeLabel, formatCodeGraphStorageGibibytes} from '../indexer/storage_preflight.js';
import {codeGraphEtaMeasurement, makeCodeGraphEtaTracker, observeCodeGraphEta} from '../progress/eta.js';
import {formatCodeGraphStatusDuration} from '../status/render.js';
import type {CodeGraphProgress, CodeGraphStorageWarning} from '../types.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {Array as EffectArray} from 'effect';

interface CodeGraphRepairProgressLine {
  readonly current: number;
  readonly phase:
    'checking' | 'cleaning-snapshots' | 'cleaning-vectors' | 'deferred' | 'discarding' | 'migrating-schema';
  readonly total: number;
}

export function formatCodeGraphIndexProgressLine(progress: CodeGraphProgress, remainingMilliseconds?: number): string {
  const line = formatCodeGraphPhaseProgressLine(progress, remainingMilliseconds);
  return progress.storage === undefined ? line : `${line} · ${codeGraphStorageWarningText(progress.storage)}`;
}

function formatCodeGraphPhaseProgressLine(progress: CodeGraphProgress, remainingMilliseconds?: number): string {
  const eta = formatEtaSuffix(remainingMilliseconds);
  switch (progress.phase) {
    case 'registering':
      return `Registering${eta}`;
    case 'waiting':
      return `${waitingProgressLabel(progress.reason)}${waitingQueueLabel(progress)}${eta}`;
    case 'scanning': {
      if (progress.total <= 0) return `Scanning · discovering files${eta}`;
      // The scan total counts every file the scan visits. Later phases count only the
      // files that produced facts, so name the files the scan set aside.
      const setAside = EffectArray.filter(
        [
          progress.skipped > 0 ? `${progress.skipped.toLocaleString()} skipped` : undefined,
          progress.excluded > 0 ? `${progress.excluded.toLocaleString()} excluded` : undefined,
        ],
        (value): value is string => value !== undefined,
      );
      const aside = setAside.length === 0 ? '' : ` · ${EffectArray.join(setAside, ' · ')}`;
      return `Scanning · ${countProgress(progress.completed, progress.total)} files${aside}${eta}`;
    }
    case 'materializing': {
      const disk =
        progress.metrics?.storage === undefined
          ? ''
          : materializationStorageShortfalls(progress.metrics.storage).length > 0
            ? ' · low disk'
            : '';
      return `Materializing · ${countProgress(progress.completed, progress.total)} files${disk}${eta}`;
    }
    case 'reclaiming':
      // The subphase names the table being drained once a page has run.
      return `Reclaiming · ${countProgress(progress.completed, progress.total)} snapshots${
        progress.subphase === undefined
          ? ''
          : ` · ${EffectString.replace('superseded-snapshots/', '')(progress.subphase)}`
      }${eta}`;
    case 'resolving':
      if (progress.subphase === 'complete') {
        return `Resolved · ${progress.symbols.toLocaleString()} symbols`;
      }
      if (progress.activity) {
        return `Resolving · ${countProgress(progress.activity.referencesCompleted, progress.activity.referencesTotal)} references${eta}`;
      }
      return 'Resolving references';
    case 'embedding':
      return `Embedding · ${countProgress(Math.min(progress.total, progress.embedded + progress.reused), progress.total)}${eta}`;
    case 'sharing':
      return {
        'applying-deltas': 'Applying shared checkpoint',
        'building-local-overlay': 'Building local overlay',
        'discovering-shared-base': 'Discovering shared base',
        'downloading-checkpoint': 'Downloading shared checkpoint',
      }[progress.subphase];
    case 'activating':
      return progress.activity
        ? `Activating · ${Effect2.pipe(progress.activity.stage, EffectString.replaceAll('-', ' '))}`
        : 'Activating snapshot';
  }
}

export function formatCodeGraphDoctorProgressLine(progress: CodeGraphRepairProgressLine): string {
  const database = `${progress.current}/${progress.total} databases`;
  switch (progress.phase) {
    case 'checking':
      return `Checking · checking ${database}`;
    case 'deferred':
      return `Checking · deferred ${database}`;
    default:
      return `Checking · ${Effect2.pipe(progress.phase, EffectString.replaceAll('-', ' '))} · ${database}`;
  }
}

export function formatCodeGraphRepairProgressLine(progress: CodeGraphRepairProgressLine, dryRun = false): string {
  const prefix = dryRun ? 'Would repair' : 'Repairing';
  const database = `${progress.current}/${progress.total} databases`;
  switch (progress.phase) {
    case 'checking':
      return `${prefix} · checking ${database}`;
    case 'migrating-schema':
      return `${prefix} · migrating schema · ${database}`;
    case 'cleaning-snapshots':
      return `${prefix} · cleaning snapshots · ${database}`;
    case 'cleaning-vectors':
      return `${prefix} · cleaning temporary files · ${database}`;
    case 'discarding':
      return `${prefix} · discarding store · ${database}`;
    case 'deferred':
      return `${prefix} · deferred ${database}`;
  }
}

export type CodeGraphCliPurgePhase =
  'acquiring-gates' | 'deleting' | 'quarantining' | 'removing-obsolete' | 'verifying' | 'waiting-builders';

export interface CodeGraphCliPurgeProgress {
  readonly checkoutCurrent?: number;
  readonly checkoutTotal?: number;
  readonly dryRun?: boolean;
  readonly filesRemoved?: number;
  readonly filesTotal?: number;
  readonly phase: CodeGraphCliPurgePhase;
}

export function formatCodeGraphPurgeProgressLine(progress: CodeGraphCliPurgeProgress): string {
  const prefix = progress.dryRun === true ? 'Would purge' : 'Purging';
  const checkout =
    progress.checkoutCurrent !== undefined && progress.checkoutTotal !== undefined
      ? ` · ${progress.checkoutCurrent}/${progress.checkoutTotal} checkouts`
      : '';
  const files =
    progress.filesRemoved !== undefined && progress.filesTotal !== undefined
      ? ` · ${countProgress(progress.filesRemoved, progress.filesTotal)} files`
      : progress.filesRemoved !== undefined
        ? ` · ${progress.filesRemoved.toLocaleString()} files`
        : '';
  return `${prefix} · ${purgePhaseLabel(progress.phase)}${checkout}${files}`;
}

export function formatCodeGraphCompactProgressLine(phase: 'inspecting' | 'waiting-builders' | 'compacting'): string {
  switch (phase) {
    case 'inspecting':
      return 'Compacting · inspecting storage';
    case 'waiting-builders':
      return 'Compacting · waiting for builders';
    case 'compacting':
      return 'Compacting · vacuuming database';
  }
}

export interface CodeGraphHumanProgressSession {
  /** Formats one progress event as a line and records it for heartbeat repeats. */
  readonly format: (progress: CodeGraphProgress) => Effect.Effect<string>;
  /**
   * Returns a repeat of the last line when no event arrived for `silenceMilliseconds`,
   * so a long phase that emits nothing still shows that the build is working.
   */
  readonly heartbeat: (silenceMilliseconds: number) => Effect.Effect<string | undefined>;
}

interface LastProgressLine {
  readonly atMilliseconds: number;
  readonly base: string;
}

export function formatCodeGraphProgressHeartbeatLine(base: string, silentMilliseconds: number): string {
  return `${base} · still working, no new count for ${formatCodeGraphStatusDuration(silentMilliseconds)}`;
}

export const makeCodeGraphHumanProgressSession = Effect.fn('codeGraph.command.makeHumanProgressSession')(function* () {
  const tracker = yield* Ref.make(makeCodeGraphEtaTracker());
  const last = yield* Ref.make<LastProgressLine | undefined>(undefined);
  const gate = yield* Semaphore.make(1);
  const format = (progress: CodeGraphProgress) =>
    gate.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const observed = observeCodeGraphEta(yield* Ref.get(tracker), codeGraphEtaMeasurement(progress), now);
        yield* Ref.set(tracker, observed.tracker);
        yield* Ref.set(last, {
          atMilliseconds: now,
          base: formatCodeGraphIndexProgressLine(progress),
        });
        return formatCodeGraphIndexProgressLine(
          progress,
          Option.getOrUndefined(observed.estimate)?.remainingMilliseconds,
        );
      }),
    );
  const heartbeat = (silenceMilliseconds: number) =>
    gate.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(last);
        if (current === undefined) return undefined;
        const now = yield* Clock.currentTimeMillis;
        const silent = now - current.atMilliseconds;
        if (silent < silenceMilliseconds) return undefined;
        return formatCodeGraphProgressHeartbeatLine(current.base, silent);
      }),
    );
  return {format, heartbeat} satisfies CodeGraphHumanProgressSession;
});

export const makeCodeGraphHumanProgressReporter = Effect.fn('codeGraph.command.makeHumanProgressReporter')(
  function* () {
    return (yield* makeCodeGraphHumanProgressSession()).format;
  },
);

export const CODE_GRAPH_PROGRESS_HEARTBEAT_MILLISECONDS = 30_000;

/** Repeats the last progress line while the wrapped build is silent. The wrapped effect's result is returned. */
export function withCodeGraphProgressHeartbeat<A, E, R>(
  session: CodeGraphHumanProgressSession,
  update: (line: string) => Effect.Effect<void>,
  effect: Effect.Effect<A, E, R>,
  intervalMilliseconds = CODE_GRAPH_PROGRESS_HEARTBEAT_MILLISECONDS,
): Effect.Effect<A, E, R> {
  const loop = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(intervalMilliseconds);
      const line = yield* session.heartbeat(intervalMilliseconds);
      if (line !== undefined) yield* update(line);
    }
  });
  return Effect.raceFirst(effect, loop);
}

export function countProgress(completed: number, total: number): string {
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const safeCompleted = Number.isFinite(completed) ? Math.max(0, completed) : 0;
  // An unknown total has no meaningful percentage; 0/0 must not read as complete.
  if (safeTotal === 0) return `${safeCompleted.toLocaleString()}/${safeTotal.toLocaleString()}`;
  const percent = Math.min(100, Math.round((safeCompleted / safeTotal) * 100));
  return `${safeCompleted.toLocaleString()}/${safeTotal.toLocaleString()} (${percent}%)`;
}

function formatEtaSuffix(remainingMilliseconds: number | undefined): string {
  if (remainingMilliseconds === undefined || !Number.isFinite(remainingMilliseconds) || remainingMilliseconds < 0) {
    return '';
  }
  return ` · ETA ${formatCodeGraphStatusDuration(remainingMilliseconds)}`;
}

function waitingProgressLabel(reason: Extract<CodeGraphProgress, {readonly phase: 'waiting'}>['reason']): string {
  switch (reason) {
    case 'database-writer':
      return 'Waiting for database writer';
    case 'home-builder-cap':
      return 'Waiting for graph builder slot';
    case 'prepared-spool-budget':
      return 'Waiting for prepared graph publication capacity';
    case 'request-lock':
      return 'Waiting for another index of this repository';
    case 'snapshot-build':
      return 'Waiting for snapshot build';
    default:
      return 'Waiting for another build';
  }
}

function waitingQueueLabel(progress: Extract<CodeGraphProgress, {readonly phase: 'waiting'}>): string {
  return progress.reason === 'home-builder-cap' && progress.admission !== undefined
    ? ` · queue ${progress.admission.position.toLocaleString()}/${progress.admission.size.toLocaleString()}`
    : '';
}

function purgePhaseLabel(phase: CodeGraphCliPurgePhase): string {
  switch (phase) {
    case 'acquiring-gates':
      return 'acquiring locks';
    case 'waiting-builders':
      return 'waiting for builders';
    case 'verifying':
      return 'verifying checkout';
    case 'quarantining':
      return 'quarantining files';
    case 'deleting':
      return 'deleting files';
    case 'removing-obsolete':
      return 'removing obsolete stores';
  }
}

/** The low-space warning, in the words both progress and status use. */
export function codeGraphStorageWarningText(storage: CodeGraphStorageWarning): string {
  return `low disk: ${formatCodeGraphStorageGibibytes(storage.availableBytes)} free on the ${codeGraphStorageVolumeLabel(
    storage.filesystem,
  )}; this build may need about ${formatCodeGraphStorageGibibytes(storage.requiredBytes)}`;
}
