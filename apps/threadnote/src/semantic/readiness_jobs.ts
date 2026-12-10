import {
  Array as EffectArray,
  Cause,
  Clock,
  Console,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Path,
  Schema,
  Semaphore,
  String as EffectString,
  Predicate,
} from 'effect';
import {commandEnvironment, CommandExecutor} from '@threadnote/platform/command';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {SecureRandom} from 'effect/crypto';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  hasReadCleanupUnconfirmed,
  makeReadDeadline,
  ReadDeadlineContext,
  readDeadlineRemaining,
  withinReadDeadline,
  type ReadDeadline,
} from '@threadnote/platform/read_deadline';
import {observationKey, type Observation} from '@threadnote/semantic/contracts';
import {
  LspFault,
  runWindowsOwnedOutput,
  SemanticUntrackedContent,
  SemanticWireStartup,
  type UntrackedContentNote,
  windowsOwnedOutputCleanupReserve,
} from './lsp_transport.js';
import {SemanticSessionFault} from './provider.js';
import {
  runtimeAssertPrivateProviderPath,
  runtimeNativeDescriptorOperations,
  runtimePlatform,
  SystemInfo,
} from '@threadnote/platform/system';
import {sha256FileHex} from '@threadnote/platform/digest';
import {getThreadnoteVersion, isStandaloneThreadnoteBuild} from '@threadnote/workspace/runtime-version';
import {decodeSemanticProfileForWorktree, SemanticHostProfileFault} from './host_profile.js';
import {semanticCatalogKey, type SemanticHostCatalog} from './host_catalog.js';
import {readBounded, semanticTreeDigest, semanticTypeScriptProjectDigest} from './fingerprint.js';
import {nativeTypeScriptVerificationMilliseconds} from './providers/typescript_runtime.js';

/** The last computed identity and the executable metadata it was computed for. */
let cachedRuntimeIdentity: {readonly metadata: string; readonly identity: string} | undefined;

/**
 * The existing public standalone identity is shared with its selected-verification child. Hashing the executable
 * takes most of a second, so one process keeps the result while the executable's device, inode, size and change
 * time stay the same: any write or replacement changes the change time or inode, so the bytes are hashed again.
 */
export const semanticCompiledRuntimeIdentity = Effect.gen(function* () {
  if (!isStandaloneThreadnoteBuild()) return yield* SemanticHostProfileFault.make({reason: 'incompatible'});
  const system = yield* SystemInfo;
  const fs = yield* FileSystem.FileSystem;
  const executable = yield* fs.realPath(system.executablePath);
  const stat = yield* fs.stat(executable);
  if (stat.type !== 'File' || Number(stat.size) > 512 * 1024 * 1024)
    return yield* SemanticHostProfileFault.make({reason: 'incompatible'});
  const version = yield* getThreadnoteVersion();
  const info = yield* Effect.try({
    try: () => runtimeNativeDescriptorOperations().lstatSync(executable, {bigint: true}),
    catch: () => SemanticHostProfileFault.make({reason: 'incompatible'}),
  });
  const metadata = JSON.stringify([
    version,
    executable,
    String(info.dev),
    String(info.ino),
    String(info.size),
    String(info.mtimeNs),
    String(info.ctimeNs),
  ]);
  if (cachedRuntimeIdentity?.metadata === metadata) return cachedRuntimeIdentity.identity;
  const digest = yield* sha256FileHex(executable, {chunkSize: 1024 * 1024});
  const identity = sha256HexSync(JSON.stringify(['threadnote-agent-read-v1', version, executable, digest]));
  cachedRuntimeIdentity = {metadata, identity};
  return identity;
});
import {
  semanticReadinessLimits,
  SemanticVerificationFaultReply,
  SemanticVerificationReply,
  SemanticVerificationPairMode,
  SemanticReadinessSource,
  type SemanticReadinessStage,
  type SemanticReadinessProgress,
  type SemanticReadinessResult,
  type SemanticReadinessHandle,
} from './agent_query_protocol.js';

/** Coordinator-owned callbacks; public requests cannot supply progress or process authority. */
export interface SemanticStartupControl {
  readonly deadline: ReadDeadline;
  readonly remaining: Effect.Effect<number>;
  readonly stage: (stage: SemanticReadinessStage) => Effect.Effect<void>;
  readonly termination: (terminate: Effect.Effect<void>) => void;
  readonly cleanup: (disposition: 'drained' | 'unknown') => void;
  readonly cleanupUnknown: () => boolean;
  readonly initializationFailure?: (code: LspFault['code']) => void;
  readonly preparationFailure?: (fault: LspFault) => void;
  readonly untrackedContent?: (note: UntrackedContentNote) => void;
}
/** A retained session owns the native callback; each authenticated attach binds its current startup observer. */
export function makeSemanticStartupBinding(initial?: SemanticStartupControl) {
  let control = initial;
  let terminate: Effect.Effect<void> | undefined;
  let unknown = false;
  const failed = <E>(cause: Cause.Cause<E>) =>
    Effect.sync(() => {
      if (hasReadCleanupUnconfirmed(cause)) {
        unknown = true;
        control?.cleanup('unknown');
      }
      // The value-free fault code tells the caller which bounded project check refused startup.
      const error = Cause.findErrorOption(cause);
      if (Option.isSome(error) && Schema.is(LspFault)(error.value)) control?.preparationFailure?.(error.value);
    });
  const untrackedContent = (note: UntrackedContentNote) => control?.untrackedContent?.(note);
  return {
    wire: {
      termination: (owned: Effect.Effect<void>) => {
        terminate = owned;
        control?.termination(owned);
      },
      cleanup: (disposition: 'drained' | 'unknown') => {
        unknown ||= disposition === 'unknown';
        control?.cleanup(disposition);
      },
    },
    bind: (next?: SemanticStartupControl) => {
      control = next;
      if (terminate) next?.termination(terminate);
      if (unknown) next?.cleanup('unknown');
    },
    failed,
    pythonInitializationFailed: (error: unknown) =>
      Effect.sync(() => {
        if (runtimePlatform === 'win32' && Schema.is(LspFault)(error)) control?.initializationFailure?.(error.code);
      }),
    cleanupUnknown: () => unknown || control?.cleanupUnknown() === true,
    untrackedContent,
    /** A project-basis digest for this startup: its refusal and its untracked-content note reach the job. */
    observeBasis: <A, E, R>(basis: Effect.Effect<A, E, R>) =>
      basis.pipe(
        Effect.onError(failed),
        // A verifier process that dies or times out raises no LspFault; the reply must still say what failed.
        Effect.tapError(error =>
          Effect.sync(() => {
            if (Schema.is(LspFault)(error)) return;
            const timedOut = Predicate.isTagged(error, 'CommandTimedOut');
            control?.preparationFailure?.(
              LspFault.make({
                code: timedOut ? 'timeout' : 'rejected',
                preparationDiagnostic: {reason: 'verifier-failed'},
              }),
            );
          }),
        ),
        Effect.provideService(SemanticUntrackedContent, untrackedContent),
      ),
  };
}
interface Job {
  readonly source: SemanticReadinessSource;
  content: string;
  readonly capability: string;
  readonly started: bigint;
  readonly expires: bigint;
  progress: SemanticReadinessProgress;
  cancelled: boolean;
  claimed?: boolean;
  closing?: boolean;
  observation?: Observation;
  fiber?: Fiber.Fiber<void>;
  terminate?: Effect.Effect<void>;
  terminationRequested: boolean;
}
/**
 * A saved-disk job shares its provider session with every other saved file of the same project. Opening another
 * file advances the project epoch of each open document without a source change, so a saved-disk observation stays
 * current at a later epoch. An owned buffer keeps the exact observation: its claim publishes that exact view.
 */
export const semanticReadinessObservationCurrent = (
  source: SemanticReadinessSource,
  prepared: Observation,
  current: Observation | undefined,
) =>
  current !== undefined &&
  (source.buffer
    ? observationKey(current) === observationKey(prepared)
    : current.projectEpoch >= prepared.projectEpoch &&
      observationKey({...current, projectEpoch: prepared.projectEpoch}) === observationKey(prepared));
const preparationFailureFields = (fault: LspFault) => ({
  preparationFailureCode: fault.code,
  ...(fault.preparationDiagnostic === undefined ? {} : {preparationDiagnostic: fault.preparationDiagnostic}),
});
const terminal = (job: Job) => ['ready', 'failed', 'cancelled', 'stale'].includes(job.progress.state);
const refusal = (): SemanticReadinessResult => ({
  version: 1,
  status: 'unavailable',
  reason: 'Readiness job is unavailable for this scope',
});

export const verifyReadinessProfile = Effect.fn('semantic.readinessProfile')(function* (
  home: string,
  scope: {readonly worktree: string; readonly profile: string; readonly principal: string},
  catalog: string,
) {
  const path = yield* Path.Path;
  if (!/^[a-f0-9]{64}$/u.test(scope.principal)) return yield* LspFault.make({code: 'rejected'});
  const file = path.join(home, 'semantic', 'profiles', scope.principal + '.json');
  const proof = Effect.try({
    try: () => runtimeAssertPrivateProviderPath(file, {kind: 'file'}),
    catch: () => LspFault.make({code: 'rejected'}),
  });
  yield* proof;
  const bytes = yield* readBounded(file, 16384);
  // A repository profile applies only to a worktree that still resolves to its common Git directory.
  const {profile} = yield* decodeSemanticProfileForWorktree(bytes, scope.worktree).pipe(
    Effect.mapError(() => LspFault.make({code: 'rejected'})),
  );
  yield* proof;
  if (!profile.enabled || sha256HexSync(bytes) !== scope.profile || semanticCatalogKey(profile.catalog) !== catalog)
    return yield* LspFault.make({code: 'rejected'});
});

/** One volatile registry in the authenticated coordinator Scope, never a persisted workflow or write grant. */
export const makeSemanticReadinessJobs = Effect.fn('semantic.readinessJobs')(function* <R>(ports: {
  readonly worktree: string;
  readonly prepare: (
    source: SemanticReadinessSource,
    content: string,
    control: SemanticStartupControl,
    reserved?: Observation,
  ) => Effect.Effect<Observation, unknown, R>;
  readonly reserve?: (source: SemanticReadinessSource, content: string) => Effect.Effect<Observation, unknown, R>;
  readonly current: (source: SemanticReadinessSource, observation: Observation) => Effect.Effect<boolean, unknown, R>;
  readonly close: (observation: Observation) => Effect.Effect<void, unknown, R>;
}) {
  const scope = yield* Effect.scope;
  const random = yield* SecureRandom.SecureRandom;
  const jobs = new Map<string, Job>();
  // Saved-disk jobs for one project, language and environment share a provider session. Its update hides the
  // observation of every open document, so one preparation and its final check run at a time per session; later
  // starts wait in the queue. Status rechecks take no turn: they only compare the active writers and turn count. A
  // key is removed with its last retained job.
  const diskSessions = new Map<string, {readonly lock: Semaphore.Semaphore; writers: number; turns: number}>();
  const diskSessionKey = (source: SemanticReadinessSource) =>
    JSON.stringify([source.project, source.language, source.environment ?? null]);
  const diskSession = (source: SemanticReadinessSource) => {
    const key = diskSessionKey(source);
    let session = diskSessions.get(key);
    if (!session) diskSessions.set(key, (session = {lock: Semaphore.makeUnsafe(1), writers: 0, turns: 0}));
    return session;
  };
  const diskWriter = <A, E, R>(source: SemanticReadinessSource, effect: Effect.Effect<A, E, R>) => {
    const session = diskSession(source);
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        session.writers++;
        session.turns++;
      }),
      () => effect,
      () =>
        Effect.sync(() => {
          session.writers--;
        }),
    );
  };
  const diskTurn = <A, E, R>(source: SemanticReadinessSource, effect: Effect.Effect<A, E, R>) =>
    diskSession(source).lock.withPermit(diskWriter(source, effect));
  /** Another ready saved-disk job uses the provider session that this job would otherwise clean up. */
  const sharedWithReady = (job: Job) =>
    !job.source.buffer &&
    EffectArray.some(
      [...jobs.values()],
      other =>
        other !== job &&
        !other.source.buffer &&
        !other.cancelled &&
        other.progress.state === 'ready' &&
        other.observation !== undefined &&
        diskSessionKey(other.source) === diskSessionKey(job.source),
    );
  const terminatePending = (job: Job) =>
    Effect.suspend(() => {
      if (
        job.terminationRequested ||
        !job.terminate ||
        (terminal(job) && job.progress.cleanup !== 'pending' && job.progress.cleanup !== 'unknown')
      )
        return Effect.void;
      job.terminationRequested = true;
      return job.terminate;
    });
  const scheduleTermination = (job: Job, deadline: ReadDeadline) =>
    readDeadlineRemaining(deadline).pipe(
      Effect.flatMap(remaining => Effect.sleep(Math.min(remaining, semanticReadinessLimits.terminationMilliseconds))),
      Effect.andThen(terminatePending(job)),
      Effect.forkIn(scope),
    );
  const closeJob = (job: Job) =>
    Effect.gen(function* () {
      if (job.claimed || job.closing || !job.observation) return;
      job.closing = true;
      job.progress = {...job.progress, cleanup: job.progress.cleanup === 'unknown' ? 'unknown' : 'pending'};
      const closed = yield* ports.close(job.observation).pipe(Effect.result);
      job.progress = {
        ...job.progress,
        cleanup: closed._tag === 'Failure' || job.progress.cleanup === 'unknown' ? 'unknown' : 'drained',
        ...(job.cancelled ? {state: 'cancelled' as const} : {}),
      };
    });
  const prune = (now: bigint) =>
    Effect.forEach(
      jobs,
      ([id, job]) =>
        Effect.gen(function* () {
          if (!terminal(job) || now < job.expires) return;
          if (job.source.buffer && !job.claimed) {
            job.cancelled = true;
            if (!job.closing)
              yield* closeJob(job).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (job.progress.cleanup === 'drained') jobs.delete(id);
                  }),
                ),
                Effect.forkIn(scope),
              );
            return;
          }
          jobs.delete(id);
        }),
      {discard: true},
    ).pipe(
      Effect.andThen(
        Effect.sync(() => {
          const retained = new Set<string>();
          for (const job of jobs.values()) if (!job.source.buffer) retained.add(diskSessionKey(job.source));
          for (const [key, session] of diskSessions)
            if (!retained.has(key) && session.writers === 0) diskSessions.delete(key);
        }),
      ),
    );
  const snapshot = (job: Job) =>
    Clock.monotonicTimeNanos.pipe(
      Effect.map(now => ({
        version: 1 as const,
        status: 'ok' as const,
        progress: {
          ...job.progress,
          elapsedMilliseconds: Math.max(0, Math.floor(Number(now - job.started) / 1_000_000)),
        },
      })),
    );
  const find = (handle: typeof SemanticReadinessHandle.Type, profile: string, principal: string, worktree: string) => {
    const job = jobs.get(handle.id);
    return job &&
      job.capability === handle.capability &&
      job.source.profile === profile &&
      job.source.principal === principal &&
      job.source.worktree === worktree &&
      worktree === ports.worktree
      ? job
      : undefined;
  };
  const start = (source: SemanticReadinessSource, content: string, inheritedDeadline?: ReadDeadline) =>
    Effect.gen(function* () {
      const now = yield* Clock.monotonicTimeNanos;
      yield* prune(now);
      const admittedSource = yield* Schema.decodeEffect(SemanticReadinessSource)(source);
      if (source.worktree !== ports.worktree || jobs.size >= semanticReadinessLimits.maxJobs) return refusal();
      const id = sha256HexSync(yield* random.randomBytes(32));
      const capability = sha256HexSync(yield* random.randomBytes(32));
      const deadline = inheritedDeadline ?? (yield* makeReadDeadline(semanticReadinessLimits.startupMilliseconds));
      // Cleanup consumes the same startup budget; preparation never borrows its final two seconds.
      const workDeadline = {
        expiresAtNanos: deadline.expiresAtNanos - BigInt(semanticReadinessLimits.terminationMilliseconds) * 1_000_000n,
      };
      let adopted = false;
      return yield* Effect.acquireUseRelease(
        admittedSource.buffer
          ? (ports.reserve
              ? ports.reserve(admittedSource, content)
              : Effect.fail(LspFault.make({code: 'prerequisite'}))
            ).pipe(Effect.result, Effect.asSome)
          : Effect.succeedNone,
        reservation =>
          Effect.gen(function* () {
            if (Option.isSome(reservation) && reservation.value._tag === 'Failure') return refusal();
            const reserved =
              Option.isSome(reservation) && reservation.value._tag === 'Success'
                ? reservation.value.success
                : undefined;
            const job: Job = {
              source: structuredClone(admittedSource),
              ...(reserved ? {observation: reserved} : {}),
              content,
              capability,
              started: deadline.expiresAtNanos - BigInt(semanticReadinessLimits.startupMilliseconds) * 1_000_000n,
              expires: now + BigInt(semanticReadinessLimits.ttlMilliseconds) * 1_000_000n,
              cancelled: false,
              terminationRequested: false,
              progress: {
                state: 'accepted',
                stage: 'queued',
                sequence: 0,
                elapsedMilliseconds: 0,
                startupMilliseconds: 120000,
                queryMilliseconds: 10000,
                maxQueryMilliseconds: 45000,
                cleanup: 'not-started',
              },
            };
            // Reservation and job admission transfer together; failed/cancelled callers cannot strand a seed.
            if (jobs.size >= semanticReadinessLimits.maxJobs) return refusal();
            jobs.set(id, job);
            adopted = true;
            let shared = false;
            let initializationFailureCode: LspFault['code'] | undefined;
            let preparationFault: LspFault | undefined;
            const control: SemanticStartupControl = {
              deadline,
              remaining: readDeadlineRemaining(workDeadline),
              stage: stage =>
                Effect.sync(() => {
                  if (!terminal(job) && !job.cancelled) {
                    job.progress = {...job.progress, state: 'running', stage, sequence: job.progress.sequence + 1};
                  }
                }),
              // A detached shared write can report after its job ended; that session belongs to the ready job.
              termination: terminate => {
                if (terminal(job)) return;
                job.terminate = terminate;
                job.progress = {...job.progress, cleanup: 'pending'};
              },
              cleanup: disposition => {
                if (shared && terminal(job)) return;
                if (job.progress.cleanup !== 'unknown') job.progress = {...job.progress, cleanup: disposition};
              },
              cleanupUnknown: () => job.progress.cleanup === 'unknown',
              initializationFailure: code => {
                if (job.progress.stage === 'initializing') initializationFailureCode ??= code;
              },
              // The first value-free fault wins; later stages report the same fault again as the startup unwinds.
              preparationFailure: fault => {
                if (!terminal(job)) preparationFault ??= fault;
              },
              untrackedContent: note => {
                if (!terminal(job)) job.progress = {...job.progress, untrackedContent: note};
              },
            };
            const work = Effect.gen(function* () {
              shared = sharedWithReady(job);
              const prepare = ports.prepare(job.source, job.content, control, reserved);
              // An interrupted write would invalidate the session that a ready job uses. A cancel or deadline stops
              // only this wait; the write itself ends within its own startup budget. Its own writer count keeps
              // rechecks inconclusive after this turn ends. A provider fault in that write still retires the session.
              const observation = yield* shared
                ? Effect.forkIn(diskWriter(job.source, prepare), scope).pipe(Effect.flatMap(Fiber.join))
                : prepare;
              job.observation = observation;
              yield* control.stage('finalizing');
              if (!(yield* ports.current(job.source, observation))) return yield* Effect.fail('source' as const);
            });
            const program = withinReadDeadline(
              workDeadline,
              job.source.buffer ? work : diskTurn(job.source, work),
            ).pipe(
              Effect.onExit(exit =>
                Effect.gen(function* () {
                  // A ready job still uses the shared session; this job's cleanup leaves it running.
                  if (
                    !shared &&
                    (job.cancelled ||
                      Exit.isFailure(exit) ||
                      (job.source.buffer && job.progress.cleanup === 'unknown')) &&
                    job.observation &&
                    (job.terminate || job.source.buffer)
                  )
                    yield* closeJob(job);
                  if (Exit.isFailure(exit) && hasReadCleanupUnconfirmed(exit.cause)) control.cleanup('unknown');
                  const deadlineExpired = (yield* control.remaining) === 0;
                  const errors = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined;
                  const sourceChanged =
                    job.progress.cleanup !== 'unknown' &&
                    errors?._tag === 'Some' &&
                    (errors.value === 'source' ||
                      (Schema.is(SemanticSessionFault)(errors.value) && errors.value.reason === 'stale'));
                  job.progress = {
                    ...job.progress,
                    state: job.cancelled
                      ? 'cancelled'
                      : Exit.isSuccess(exit) && !(job.source.buffer && job.progress.cleanup === 'unknown')
                        ? 'ready'
                        : sourceChanged
                          ? 'stale'
                          : 'failed',
                    sequence: job.progress.sequence + 1,
                    cleanup:
                      job.progress.cleanup === 'unknown'
                        ? 'unknown'
                        : shared || (!job.cancelled && Exit.isSuccess(exit))
                          ? 'retained'
                          : job.progress.cleanup === 'pending'
                            ? 'pending'
                            : 'drained',
                    ...(job.cancelled
                      ? {failureOrigin: 'cancelled' as const}
                      : Exit.isFailure(exit)
                        ? deadlineExpired
                          ? {failureOrigin: 'deadline' as const}
                          : sourceChanged
                            ? {failureOrigin: 'source' as const}
                            : {
                                // A value-free fault from any stage names the cause; a capacity fault keeps its origin.
                                failureOrigin:
                                  preparationFault?.code === 'capacity'
                                    ? ('capacity' as const)
                                    : ('prerequisite' as const),
                                ...(job.progress.stage === 'initializing' && initializationFailureCode
                                  ? {initializationFailureCode}
                                  : {}),
                                ...(preparationFault ? preparationFailureFields(preparationFault) : {}),
                                // Pinned provider inputs fail verification without a code; doctor names the cause and fix.
                                ...(job.progress.stage === 'verifying-inputs' && preparationFault?.code !== 'capacity'
                                  ? {failureNextStep: 'semantic-doctor' as const}
                                  : {}),
                              }
                        : {}),
                  };
                  if (job.source.buffer) job.content = '';
                  if (job.progress.cleanup === 'pending' || job.progress.cleanup === 'unknown')
                    yield* scheduleTermination(job, deadline);
                }),
              ),
              Effect.provideService(ReadDeadlineContext, deadline),
              Effect.provideService(SemanticWireStartup, control),
              Effect.ignoreCause,
            );
            job.fiber = yield* program.pipe(Effect.forkIn(scope));
            if (source.buffer)
              yield* Effect.sleep(semanticReadinessLimits.ttlMilliseconds).pipe(
                Effect.andThen(Clock.monotonicTimeNanos),
                Effect.flatMap(prune),
                Effect.forkIn(scope),
              );
            yield* readDeadlineRemaining(deadline).pipe(
              Effect.flatMap(remaining => Effect.sleep(remaining)),
              Effect.andThen(terminatePending(job)),
              Effect.forkIn(scope),
            );
            return {...(yield* snapshot(job)), job: {id, capability}} satisfies SemanticReadinessResult;
          }),
        reservation =>
          Option.isSome(reservation) && reservation.value._tag === 'Success' && !adopted
            ? ports.close(reservation.value.success).pipe(Effect.ignoreCause)
            : Effect.void,
      );
    });
  const inspect = (
    handle: typeof SemanticReadinessHandle.Type,
    profile: string,
    principal: string,
    worktree: string,
    cancel: boolean,
  ) =>
    Effect.gen(function* () {
      yield* prune(yield* Clock.monotonicTimeNanos);
      const job = find(handle, profile, principal, worktree);
      if (!job) return refusal();
      if (
        cancel &&
        !job.claimed &&
        !job.cancelled &&
        (!terminal(job) || (job.source.buffer && job.progress.state === 'ready'))
      ) {
        job.cancelled = true;
        job.progress = {...job.progress, state: 'cancelling', sequence: job.progress.sequence + 1};
        // Neither acknowledgement nor status waits for an uninterruptible provider finalizer.
        yield* scheduleTermination(job, {
          expiresAtNanos: job.started + BigInt(semanticReadinessLimits.startupMilliseconds) * 1_000_000n,
        });
        if (job.fiber) yield* Fiber.interrupt(job.fiber).pipe(Effect.forkIn(scope));
        if (job.source.buffer && job.observation) yield* closeJob(job).pipe(Effect.forkIn(scope));
      }
      const current = (observation: Observation) =>
        ports.current(job.source, observation).pipe(Effect.orElseSucceed(() => false));
      const currentDisk = (observation: Observation) =>
        Effect.gen(function* () {
          const session = diskSession(job.source);
          const writers = session.writers;
          const turns = session.turns;
          // A miss during another saved-disk job's write is inconclusive; the last verified ready state stands.
          return (yield* current(observation)) || writers > 0 || session.writers > 0 || session.turns !== turns;
        });
      if (
        !cancel &&
        job.progress.state === 'ready' &&
        job.observation &&
        !(yield* job.source.buffer ? current(job.observation) : currentDisk(job.observation))
      ) {
        job.progress = {...job.progress, state: 'stale', sequence: job.progress.sequence + 1, failureOrigin: 'source'};
        if (job.source.buffer && !job.claimed) yield* closeJob(job).pipe(Effect.forkIn(scope));
      }
      return yield* snapshot(job);
    });
  const sourceBinding = (source: SemanticReadinessSource) =>
    JSON.stringify([
      source.worktree,
      source.project,
      source.uri,
      source.language,
      source.environment ?? null,
      source.profile,
      source.principal,
      source.buffer ? ['buffer', source.buffer.content] : null,
    ]);
  const claim = <A>(
    handle: typeof SemanticReadinessHandle.Type,
    source: SemanticReadinessSource,
    publish: (observation: Observation) => A,
  ) =>
    Effect.gen(function* () {
      yield* prune(yield* Clock.monotonicTimeNanos);
      const job = find(handle, source.profile, source.principal, source.worktree);
      if (
        !source.buffer ||
        !job?.source.buffer ||
        sourceBinding(source) !== sourceBinding(job.source) ||
        job.cancelled ||
        job.progress.state !== 'ready' ||
        job.progress.cleanup !== 'retained' ||
        !job.observation
      )
        return yield* LspFault.make({code: 'rejected'});
      // No lock across an asynchronous proof: cancellation must acknowledge while it runs.
      return yield* Effect.gen(function* () {
        if (!(yield* ports.current(job.source, job.observation!)))
          return yield* SemanticSessionFault.make({reason: 'stale'});
        const now = yield* Clock.monotonicTimeNanos;
        if (
          jobs.get(handle.id) !== job ||
          job.cancelled ||
          job.progress.state !== 'ready' ||
          job.progress.cleanup !== 'retained' ||
          now >= job.expires
        )
          return yield* SemanticSessionFault.make({reason: 'stale'});
        return yield* Effect.try({
          try: () => {
            const result = publish(job.observation!);
            job.claimed = true;
            return result;
          },
          catch: () => SemanticSessionFault.make({reason: 'stale'}),
        });
      }).pipe(
        Effect.onError(() => {
          if (job.claimed) return Effect.void;
          job.progress = {
            ...job.progress,
            state: 'stale',
            sequence: job.progress.sequence + 1,
            failureOrigin: 'source',
          };
          return closeJob(job).pipe(Effect.forkIn(scope), Effect.asVoid);
        }),
      );
    });
  yield* Effect.addFinalizer(() =>
    Effect.forEach(jobs, ([, job]) => (job.source.buffer && !job.claimed ? closeJob(job) : Effect.void), {
      discard: true,
    }),
  );
  return {
    start,
    claim,
    status: (handle: typeof SemanticReadinessHandle.Type, profile: string, principal: string, worktree: string) =>
      inspect(handle, profile, principal, worktree, false),
    cancel: (handle: typeof SemanticReadinessHandle.Type, profile: string, principal: string, worktree: string) =>
      inspect(handle, profile, principal, worktree, true),
    idle: Clock.monotonicTimeNanos.pipe(Effect.flatMap(now => prune(now).pipe(Effect.map(() => jobs.size === 0)))),
  };
});

const verifierOutputLimit = 2048;

type SelectedVerifierCandidate = NonNullable<
  SemanticHostCatalog['nativeCandidate' | 'python' | 'go' | 'rust' | 'java']
>;

/** The verifier reads the private bootstrap without claiming the coordinator socket or its lock. */
export const runSemanticVerificationWorker = Effect.fn('semantic.verificationWorker')(function* <E1, R1, E2, R2>(
  arguments_: readonly string[],
  loadBootstrap: (
    file: string,
  ) => Effect.Effect<SemanticHostCatalog & {runtimeIdentity: string; worktree: string}, E1, R1>,
  verifyCandidate: (
    id: string,
    candidate: SelectedVerifierCandidate,
    runtimeVersion: boolean,
  ) => Effect.Effect<void, E2, R2>,
) {
  const flag = arguments_[4] ?? '';
  const pair = arguments_.length === 5 && EffectString.startsWith('--')(flag) ? EffectString.slice(2)(flag) : undefined;
  const pairMode = Schema.is(SemanticVerificationPairMode)(pair) ? pair : undefined;
  if (
    arguments_.length < 4 ||
    arguments_.length > 6 ||
    arguments_[2] !== '--provider' ||
    (pairMode
      ? runtimePlatform !== 'win32' || arguments_[3] !== 'typescript-native'
      : EffectArray.some(
          arguments_.slice(4),
          flag => flag !== '--runtime-version' && flag !== '--configuration-only',
        ) || new Set(arguments_.slice(4)).size !== arguments_.length - 4)
  )
    return yield* LspFault.make({code: 'protocol'});
  const candidateDeadline = pairMode ? yield* makeReadDeadline(nativeTypeScriptVerificationMilliseconds) : undefined;
  const bootstrap = yield* loadBootstrap(arguments_[1]);
  if ((yield* semanticCompiledRuntimeIdentity) !== bootstrap.runtimeIdentity)
    return yield* LspFault.make({code: 'rejected'});
  const id = arguments_[3];
  const candidate =
    id === 'typescript-native'
      ? bootstrap.nativeCandidate
      : id === 'basedpyright'
        ? bootstrap.python
        : id === 'gopls'
          ? bootstrap.go
          : id === 'rust-analyzer'
            ? bootstrap.rust
            : id === 'jdtls'
              ? bootstrap.java
              : undefined;
  if (!candidate || !Schema.is(SemanticVerificationReply.fields.provider)(id))
    return yield* LspFault.make({code: 'prerequisite'});
  const runtimeVersion = arguments_.includes('--runtime-version');
  const configurationOnly = arguments_.includes('--configuration-only');
  const candidateDigest = sha256HexSync(JSON.stringify([id, candidate]));
  let configurationFault: LspFault | undefined;
  let untracked: UntrackedContentNote | undefined;
  const configurationDigest = Effect.gen(function* () {
    const path = yield* Path.Path;
    const worktree = yield* path.fromFileUrl(new URL(bootstrap.worktree));
    return yield* id === 'typescript-native' ? semanticTypeScriptProjectDigest(worktree) : semanticTreeDigest(worktree);
  }).pipe(
    Effect.provideService(SemanticUntrackedContent, note => {
      untracked = note;
    }),
    Effect.tapError(error =>
      Effect.sync(() => {
        if (Schema.is(LspFault)(error)) configurationFault = error;
      }),
    ),
  );
  const reportConfigurationFault = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catch(error =>
        configurationFault === undefined
          ? Effect.fail(error)
          : Console.log(
              JSON.stringify({
                version: 1,
                provider: id,
                fault: configurationFault.code,
                diagnostic: configurationFault.preparationDiagnostic,
              }),
            ).pipe(Effect.as(undefined)),
      ),
    );
  let digest = candidateDigest;
  const verified = yield* reportConfigurationFault(
    Effect.gen(function* () {
      if (pairMode && candidateDeadline) {
        const remaining = yield* readDeadlineRemaining(candidateDeadline);
        if (remaining <= 0) return yield* LspFault.make({code: 'timeout'});
        const verify = verifyCandidate(id, candidate, false).pipe(
          Effect.timeoutOrElse({duration: remaining, orElse: () => LspFault.make({code: 'timeout'})}),
        );
        if (pairMode === 'configuration-then-candidate') {
          digest = yield* configurationDigest;
          yield* verify;
        } else {
          yield* verify;
          digest = yield* configurationDigest;
        }
        if (
          JSON.stringify(yield* loadBootstrap(arguments_[1])) !== JSON.stringify(bootstrap) ||
          (yield* semanticCompiledRuntimeIdentity) !== bootstrap.runtimeIdentity
        )
          return yield* LspFault.make({code: 'rejected'});
      } else if (configurationOnly) digest = yield* configurationDigest;
      else yield* verifyCandidate(id, candidate, runtimeVersion);
      return true;
    }),
  );
  if (verified === undefined) return;
  return yield* Console.log(
    JSON.stringify({
      version: 1,
      provider: id,
      candidate: candidateDigest,
      mode: pairMode ?? (configurationOnly ? 'configuration' : 'candidate'),
      digest,
      runtimeVersion,
      untrackedContent: untracked,
    }),
  );
});

export const runSemanticSelectedVerification = Effect.fn('semantic.selectedVerificationWorker')(function* (
  file: string,
  id: string,
  expected: string,
  runtimeVersion: boolean,
  configurationOnly: boolean,
  pairMode?: SemanticVerificationPairMode,
) {
  const system = yield* SystemInfo;
  const command = yield* CommandExecutor;
  if (pairMode && (system.platform !== 'win32' || id !== 'typescript-native' || runtimeVersion || configurationOnly))
    return yield* LspFault.make({code: 'protocol'});
  const inherited = yield* Effect.serviceOption(ReadDeadlineContext);
  const milliseconds = Option.isSome(inherited)
    ? yield* readDeadlineRemaining(inherited.value, windowsOwnedOutputCleanupReserve)
    : 8000;
  if (milliseconds <= 0) return yield* LspFault.make({code: 'timeout'});
  const name = EffectString.toLowerCase(
    EffectString.split('/')(EffectString.replaceAll('\\', '/')(system.executablePath)).at(-1) ?? '',
  );
  const args = [
    ...(name === 'bun' || name === 'bun.exe' ? [system.developmentEntrypoint] : []),
    '__semantic-coordinator',
    '--verify-config',
    file,
    '--provider',
    id,
    ...(runtimeVersion ? ['--runtime-version'] : []),
    ...(pairMode ? ['--' + pairMode] : configurationOnly ? ['--configuration-only'] : []),
  ];
  const environment = system.environment();
  const intended = system.intendedChildEnvironment(environment, 'semantic-coordinator');
  const stdout =
    system.platform === 'win32'
      ? yield* runWindowsOwnedOutput({
          label: 'threadnote',
          executable: system.executablePath,
          args,
          cwd: system.currentDirectory(),
          environment:
            commandEnvironment(system.executablePath, intended, environment, yield* ChildEnvironmentPolicy) ?? {},
          milliseconds,
          maxOutputBytes: verifierOutputLimit,
          deadline: Option.getOrUndefined(inherited),
        })
      : (yield* command.execute(system.executablePath, args, {
          env: intended,
          timeoutMs: milliseconds,
          maxOutputBytes: verifierOutputLimit,
          sensitiveOutput: true,
          forceKillAfterMilliseconds: 0,
          detached: true,
          verifyOwnedProcessExit: 'group',
        })).stdout;
  const reply = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Union([SemanticVerificationReply, SemanticVerificationFaultReply])),
    {onExcessProperty: 'error'},
  )(stdout);
  if ('fault' in reply)
    return yield* reply.provider === id
      ? LspFault.make({code: reply.fault, preparationDiagnostic: reply.diagnostic})
      : LspFault.make({code: 'rejected'});
  if (
    reply.provider !== id ||
    reply.candidate !== expected ||
    reply.runtimeVersion !== runtimeVersion ||
    reply.mode !== (pairMode ?? (configurationOnly ? 'configuration' : 'candidate')) ||
    (!pairMode && !configurationOnly && reply.digest !== expected)
  )
    return yield* LspFault.make({code: 'rejected'});
  if (reply.untrackedContent !== undefined) (yield* SemanticUntrackedContent)(reply.untrackedContent);
  return reply.digest;
});
