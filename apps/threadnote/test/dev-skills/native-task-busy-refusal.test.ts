import {Deferred, Effect, Fiber, Schema} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {describe, expect, it, vi} from 'vitest';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {decodeNativeTaskActionRef} from '@threadnote/workflow-automations/task';
import {CommandExecutor} from '@threadnote/platform/command';
import {busyTaskRefusal, jobResumeHint, withBusyRetry} from '../../src/workflow_automation/busy_refusal.js';
import {CurrentNativeJobAutoLaunch} from '../../src/workflow_automation/native_jobs.js';
import {runNativeTaskAction as runNativeTaskActionCore} from '../../src/workflow_automation/task_actions.js';
import {readNativeWorkflowState} from '../../src/workflow_automation/store.js';
import {withWorkflowLock} from '../../src/workflow_memory/journal.js';
import {completeLocalPhase, object, run} from './native-cycle-lifecycle-fixture.js';
import {fixture, proposal, runNativeTaskAction} from './native-task-actions-fixture.js';

const build = vi.hoisted(() => ({standalone: false}));
vi.mock('@threadnote/workspace/runtime-version', async importOriginal => ({
  ...(await importOriginal<typeof import('@threadnote/workspace/runtime-version')>()),
  isStandaloneThreadnoteBuild: () => build.standalone,
}));

const refusal = (code: string, fields: Partial<WorkflowAutomationError> = {}) =>
  WorkflowAutomationError.make({code, message: `${code}.`, retryable: true, ...fields});

describe('busy refusal next', () => {
  it('repeats the proposal in next.arguments and names it by placeholder in next.cli', () => {
    const input = {command: 'finish', runId: 'run', callerCwd: '/repo', proposal: {summary: 'large'}};
    const busy = busyTaskRefusal(input, refusal('admission-busy'));
    expect(busy).toMatchObject({retryAfterMilliseconds: 5_000, next: {arguments: {proposal: input.proposal}}});
    expect(busy.next?.cli).toContain("--proposal '<proposal>'");
    expect(busy.next?.cli).not.toContain('large');
    expect(busy.message).toContain('replace <proposal>');
  });

  it('repeats a prepareRef request with its own wait and keeps no proposal', () => {
    const busy = busyTaskRefusal(
      {command: 'finish', runId: 'run', callerCwd: '/repo', proposal: {}, prepareRef: 'ref', resume: true},
      refusal('admission-busy', {retryAfterMilliseconds: 30_000}),
    );
    // The request already continues its preparation, so the contention that refused it still sets the wait.
    expect(busy).toMatchObject({
      retryAfterMilliseconds: 30_000,
      next: {arguments: {runId: 'run', callerCwd: '/repo', prepareRef: 'ref', resume: true}},
    });
    expect(busy.next?.arguments).not.toHaveProperty('proposal');
    expect(busy.next?.cli).toContain('--prepare-ref ref --resume');
    expect(busy.message).not.toContain('replace <');
  });

  it('caps the compact confirm wait and drops a job resume hint that next replaces', () => {
    const confirm = busyTaskRefusal(
      {command: 'compact-confirm', runId: 'run', callerCwd: '/repo', presentedIntentHash: 'h', bindings: {}},
      refusal('job-busy', {
        message: `The job lock is busy. ${jobResumeHint('run', 'job-1')}`,
        retryAfterMilliseconds: 600_000,
      }),
    );
    expect(confirm).toMatchObject({retryAfterMilliseconds: 60_000, next: {tool: 'workflow_task_compact_confirm'}});
    expect(confirm.next?.cli).toContain("--intent-hash h --bindings '{}'");
    expect(confirm.message).not.toContain('job-1');
    expect(confirm.message).toContain('it repeats this request');
  });

  it('keeps the job resume hint and makes no repeat claim without a next', () => {
    const plain = withBusyRetry(refusal('job-busy', {message: `Busy. ${jobResumeHint('run', 'job-1')}`}));
    expect(plain.message).toContain('resume job job-1');
    expect(plain.message).not.toContain('it repeats this request');
  });
});

describe('busy finish', () => {
  effectIt.effect('refuses a finish without ready graph evidence at once with a wait and a next that repeats it', () =>
    Effect.gen(function* () {
      const f = yield* fixture(['one'], 'local');
      yield* completeLocalPhase(f, 'one');
      const query = yield* CodeGraphQueryService;
      const executor = yield* CommandExecutor;
      const spawned: (readonly string[])[] = [];
      // No ready snapshot; detached spawns are recorded, never run.
      const unready = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(
            CodeGraphQueryService,
            CodeGraphQueryService.of({
              ...query,
              status: (...args) =>
                query.status(...args).pipe(Effect.map(({readySnapshot: _ready, ...status}) => status)),
            }),
          ),
          Effect.provideService(
            CommandExecutor,
            CommandExecutor.of({
              ...executor,
              spawnDetached: (_executable, args) => Effect.sync(() => spawned.push(args)).pipe(Effect.as(true)),
            }),
          ),
        );
      const input = {command: 'finish', runId: 'native-run', callerCwd: f.repo, proposal};
      // A released runtime starts one detached build and returns at once; it never waits on that build's locks.
      build.standalone = true;
      const released = yield* runNativeTaskActionCore(f.config, input).pipe(
        unready,
        Effect.flip,
        Effect.ensuring(Effect.sync(() => (build.standalone = false))),
      );
      expect(released).toMatchObject({code: 'evidence-not-ready', retryable: true});
      expect(spawned).toEqual([['graph', 'index', '--no-vectors']]);
      // A source runtime starts nothing and names the command to run first.
      const refused = yield* runNativeTaskActionCore(f.config, input).pipe(unready, Effect.flip);
      if (!Schema.is(WorkflowAutomationError)(refused)) throw new Error('Expected a workflow refusal.');
      expect(spawned).toHaveLength(1);
      expect(refused).toMatchObject({
        code: 'evidence-not-ready',
        retryable: true,
        next: {
          tool: 'workflow_task_finish',
          command: 'finish',
          arguments: {runId: 'native-run', callerCwd: f.repo, proposal},
        },
      });
      expect(refused.retryAfterMilliseconds).toBeLessThanOrEqual(60_000);
      expect(refused.next?.cli).toContain('task-action finish --run-id native-run');
      // The next call reproduces the request: once the graph is ready it admits the preparation.
      const prepared = object(
        yield* runNativeTaskAction(f.config, {command: 'finish', ...refused.next?.arguments}).pipe(
          Effect.provideService(CurrentNativeJobAutoLaunch, false),
        ),
      );
      expect(prepared).toMatchObject({status: 'pending', stage: 'prepare'});
      // Once the preparation is admitted, the same refused proposal continues it by its prepareRef at once.
      const admitted = yield* runNativeTaskActionCore(f.config, input).pipe(unready, Effect.flip);
      if (!Schema.is(WorkflowAutomationError)(admitted)) throw new Error('Expected a workflow refusal.');
      expect(admitted).toMatchObject({
        code: 'evidence-not-ready',
        retryAfterMilliseconds: 0,
        next: {
          tool: 'workflow_task_finish',
          arguments: {runId: 'native-run', callerCwd: f.repo, prepareRef: prepared.prepareRef},
        },
      });
      expect(admitted.next?.arguments).not.toHaveProperty('proposal');
    }).pipe(run),
  );

  effectIt.effect('resumes a prepared finish while a closeout job holds the journal lock', () =>
    Effect.gen(function* () {
      const f = yield* fixture(['one'], 'local');
      yield* completeLocalPhase(f, 'one');
      const prepared = object(
        yield* runNativeTaskAction(f.config, {
          command: 'finish',
          runId: 'native-run',
          callerCwd: f.repo,
          proposal,
        }).pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false)),
      );
      expect(prepared).toMatchObject({status: 'pending', stage: 'prepare'});
      const stored = yield* readNativeWorkflowState(f.config, 'native-run');
      if (!stored) throw new Error('The native run is missing.');
      const acquired = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // Fork from the unlocked caller so the finish cannot inherit the holder's reentrant lock.
      const holder = yield* withWorkflowLock(
        f.config,
        stored.state.bindingId,
        Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(acquired).pipe(Effect.timeout('5 seconds'));
      const resumed = yield* runNativeTaskAction(f.config, {
        command: 'finish',
        runId: 'native-run',
        callerCwd: f.repo,
        prepareRef: prepared.prepareRef,
        resume: true,
      }).pipe(
        Effect.provideService(CurrentNativeJobAutoLaunch, false),
        Effect.timeout('30 seconds'),
        Effect.ensuring(Deferred.succeed(release, undefined)),
      );
      expect(object(resumed)).toMatchObject({status: 'pending', stage: 'prepare'});
      yield* Fiber.join(holder);
    }).pipe(run),
  );
});

describe('finish guidance and contention', () => {
  effectIt.effect('names the proposal fields and the exact acceptance criteria when finish has no proposal', () =>
    Effect.gen(function* () {
      const f = yield* fixture(['one'], 'local');
      yield* completeLocalPhase(f, 'one');
      const refused = yield* runNativeTaskAction(f.config, {
        command: 'finish',
        runId: 'native-run',
        callerCwd: f.repo,
      }).pipe(Effect.flip);
      if (!Schema.is(WorkflowAutomationError)(refused)) throw new Error('Expected a workflow refusal.');
      expect(refused).toMatchObject({
        code: 'invalid-request',
        next: {
          tool: 'workflow_task_finish',
          arguments: {
            runId: 'native-run',
            callerCwd: f.repo,
            proposal: {
              phaseEvidence: [{id: 'one', acceptance: [{criterion: 'one works', evidence: '<evidence>'}]}],
              decisions: [{id: 'delivery'}],
            },
          },
        },
      });
      expect(refused.message).toContain('architectureVerification');
      // The template cannot be submitted as it is.
      const unfilled = yield* runNativeTaskAction(f.config, {command: 'finish', ...refused.next?.arguments}).pipe(
        Effect.flip,
      );
      expect(unfilled).toMatchObject({code: 'invalid-request'});
      expect(String(object(unfilled).message)).toContain('Replace the template placeholder');
    }).pipe(run),
  );

  effectIt.effect(
    'resumes a preparation that only contention blocked, and keeps other blocks for explicit resume',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture(['one'], 'local');
        yield* completeLocalPhase(f, 'one');
        const finish = (prepareRef?: string) =>
          runNativeTaskAction(f.config, {
            command: 'finish',
            runId: 'native-run',
            callerCwd: f.repo,
            ...(prepareRef === undefined ? {proposal} : {prepareRef}),
          }).pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false), Effect.map(object));
        const prepared = yield* finish();
        const prepareRef = String(prepared.prepareRef);
        const jobId = decodeNativeTaskActionRef(prepareRef)?.jobId;
        if (!jobId) throw new Error('Expected the closeout prepare job.');
        const file = f.path.join(f.home, 'workflow-automations', 'native-v1', 'jobs', 'native-run', jobId + '.json');
        const block = (code: string, stopRequested = false) =>
          Effect.gen(function* () {
            const job = object(JSON.parse(yield* f.fs.readFileString(file)));
            yield* f.fs.writeFileString(
              file,
              JSON.stringify({...job, status: 'blocked-with-progress', code, stopRequested}) + '\n',
            );
          });
        yield* block('memory-busy');
        expect(yield* finish(prepareRef)).toMatchObject({
          status: 'pending',
          stage: 'prepare',
          prepareRef,
          job: {status: 'accepted'},
          retryAfterMilliseconds: 5_000,
          next: {tool: 'workflow_task_finish', arguments: {runId: 'native-run', callerCwd: f.repo, prepareRef}},
        });
        // A block for a real error, or a stop request, waits for an explicit resume.
        yield* block('job-source-drift');
        expect(yield* finish(prepareRef)).toMatchObject({
          status: 'blocked',
          stage: 'prepare',
          job: {code: 'job-source-drift'},
        });
        yield* block('memory-busy', true);
        expect(yield* finish(prepareRef)).toMatchObject({status: 'blocked', stage: 'prepare'});
      }).pipe(run),
  );
});
