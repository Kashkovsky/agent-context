import {
  Array as EffectArray,
  String as EffectString,
  Effect,
  Exit,
  Deferred,
  Fiber,
  FileSystem,
  Record as EffectRecord,
  Result,
  Schema,
  Option,
} from 'effect';
import * as Effect2 from 'effect';
import {mkdtemp, mkdir, rm, writeFile} from '@threadnote/testing/node-fs-promises';
import {existsSync} from '@threadnote/testing/node-fs';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {it as effectIt} from '@effect/vitest';
import {TestClock} from 'effect/testing';
import {describe, expect, it} from 'vitest';
import fc from 'fast-check';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {readRetainedCodeGraphCitationEvidence} from '@threadnote/graph/citation/capsule';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {ResourceStore, ResourceIoFailed} from '@threadnote/store/resource-store';
import {
  expireRecallIndexValidation,
  loadRecallMemoryIdentities,
  recallIndexDatabaseFilename,
} from '@threadnote/recall/index';
import {decodeNativeAuthoringDocument} from '@threadnote/workflow-automations/authoring';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {sha256HexSync} from '../../src/workflow_memory/native_digest.js';
import {stableJson} from '../../src/workflow_memory/protocol.js';
import {withWorkflowLock} from '../../src/workflow_memory/journal.js';
import {decodeWorkflowJournal} from '../../src/workflow_memory/journal_codec.js';
import {decodeWorkflowJournalStorageImage} from '../../src/workflow_memory/journal_storage.js';
import {
  advanceNativeJobProgress,
  type NativeJobProgress,
  CurrentNativeJobAutoLaunch,
  nativeJobId,
  nativeJobStatus,
  runNativeJob,
  runNativeJobWorker,
} from '../../src/workflow_automation/native_jobs.js';
import {nativeFixture, provideNative} from './native-automation-fixture.js';
import {contentionBlockedJob} from '../../src/workflow_automation/busy_refusal.js';
import {nativeWorkflowError} from '../../src/workflow_automation/memory.js';
import {MemoryCodeCitationCaptureError} from '@threadnote/context/citation/capture';
import {nativeCloseoutFixture} from './native-closeout-fixture.js';
import {runCloseout} from './native-closeout-diagnostics.js';

const run = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(TestClock.withLive, provideNative, Effect.provideService(CurrentNativeJobAutoLaunch, false));
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const withRest = <const S extends Schema.StructWithRest.Objects>(schema: S) =>
  Schema.StructWithRest(schema, [JsonRecordSchema]);
const NativeStateSchema = withRest(Schema.Struct({operations: Schema.Array(Schema.Unknown)}));
const NativeStateStatusSchema = withRest(
  Schema.Struct({
    operations: Schema.Array(Schema.Struct({status: Schema.optionalKey(Schema.String)}).pipe(withRest)).pipe(
      Schema.optionalKey,
    ),
  }),
);
const RetainedInputSchema = withRest(
  Schema.Struct({
    witness: withRest(
      Schema.Struct({
        citations: Schema.optionalKey(JsonRecordSchema.pipe(Schema.Array)),
        files: Schema.Array(Schema.Struct({object: withRest(Schema.Struct({bytes: Schema.String}))}).pipe(withRest)),
      }),
    ),
  }),
);
const JournalImageSchema = withRest(
  Schema.Struct({
    artifacts: JsonRecordSchema,
    operations: Schema.Record(
      Schema.String,
      withRest(Schema.Struct({artifact: withRest(Schema.Struct({canonicalUri: Schema.String}))})),
    ),
  }),
);
const ReservedCloseoutSchema = withRest(
  Schema.Struct({
    closeoutSave: Schema.optionalKey(
      Schema.Struct({transactionId: Schema.String, operationIds: Schema.Array(Schema.String)}).pipe(withRest),
    ),
  }),
);
const PreparedJournalSchema = withRest(
  Schema.Struct({
    transactionId: Schema.String,
    status: Schema.String,
    archives: JsonRecordSchema,
    outputs: JsonRecordSchema,
  }),
);
const FinalJournalSchema = withRest(Schema.Struct({transactionId: Schema.String, status: Schema.String}));
const object = (value: unknown): Readonly<Record<string, unknown>> => Schema.decodeUnknownSync(JsonRecordSchema)(value);
const arrayValue = (value: unknown): readonly unknown[] =>
  Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(value);
const recordArray = (value: unknown): readonly Readonly<Record<string, unknown>>[] =>
  Schema.decodeUnknownSync(Schema.Array(JsonRecordSchema))(value);
const requiredString = (value: unknown): string => {
  if (typeof value !== 'string') throw new Error('Expected a string field.');
  return value;
};
const document = (
  source: {head: string; files: {path: string; sha256: string}[]} | null = null,
  codeRefs: string[] = [],
) =>
  decodeNativeAuthoringDocument({
    format: 'threadnote-native-authoring',
    schemaVersion: 1,
    kind: 'spec',
    id: 'feature',
    project: 'fixture',
    title: 'Native job fixture',
    objective: 'Retain an exact source-backed native job request.',
    requirements: [{id: 'req-save', behavior: 'Save the complete authoring document.'}],
    context: {codeRefs, evidenceRefs: [], note: 'Exact test source.'},
    source,
    ...(source ? {} : {sourceFreeReason: 'The source-free path still requires a clean committed checkout.'}),
    actors: ['author'],
    inScope: ['Save and load the complete document.'],
    outOfScope: [],
    constraints: ['Keep canonical operation identities.'],
    observations: [],
    scenarios: [
      {
        id: 'scenario-save',
        requirementIds: ['req-save'],
        given: 'A committed source.',
        when: 'A native job saves the document.',
        then: 'The original root is independently readable.',
      },
    ],
    assumptions: [],
    questions: [],
    artifacts: [],
    review: {required: true, reason: 'Source-backed writing requires exact review.'},
  });

// Test-only reconstruction also creates an explicit legacy v1 fixture from retained raw proof.
const readRetainedInput = Effect.fn('test.readRetainedInput')(function* (
  f: Effect.Success<ReturnType<typeof nativeFixture>>,
  inputFile: string,
) {
  const input = object(JSON.parse(yield* f.fs.readFileString(inputFile)));
  if (input.version === 1) return input;
  const witness = object(input.witness);
  const materialize = Effect.fn(function* (value: unknown) {
    const metadata = object(value);
    const {size: _size, ...rest} = metadata;
    const bytes = yield* f.fs.readFile(
      EffectString.replace(/\.input\.json$/u, '.objects/')(inputFile) + requiredString(metadata.sha256),
    );
    return {...rest, bytes: Buffer.from(bytes).toString('base64')};
  });
  const commitObject = yield* materialize(witness.commitObject);
  const treeObject = yield* materialize(witness.treeObject);
  const files = [];
  for (const entry of recordArray(witness.files))
    files.push({path: entry.path, object: yield* materialize(entry.object)});
  return {...input, version: 1, witness: {...witness, commitObject, treeObject, files}};
});

const commit = (repo: string, message: string) =>
  Effect.gen(function* () {
    yield* runCommandEffect('git', ['-C', repo, 'add', '--all']);
    yield* runCommandEffect('git', [
      '-C',
      repo,
      '-c',
      'user.name=Native Jobs',
      '-c',
      'user.email=native@example.invalid',
      'commit',
      '-m',
      message,
    ]);
    return Effect2.pipe((yield* runCommandEffect('git', ['-C', repo, 'rev-parse', 'HEAD'])).stdout, EffectString.trim);
  });
/** A complete closeout proposal for the private closeout fixture, citing its committed source. */
const closeoutProposal = Effect.fn('test.closeoutProposal')(function* (
  f: Effect.Success<ReturnType<typeof nativeCloseoutFixture>>,
) {
  const validation = object(yield* f.closeout('validation-input'));
  const phases = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({id: Schema.String, acceptanceCriteria: Schema.Array(Schema.String)}).pipe(withRest)),
  )(validation.phases);
  const decisions = yield* Schema.decodeUnknownEffect(
    Schema.Array(Schema.Struct({id: Schema.String, selected: Schema.String}).pipe(withRest)),
  )(validation.decisions);
  const proposal = {
    architecture: {
      summary: 'The completed reader returns all saved data.',
      components: ['Reader', 'Store'],
      contracts: ['Preserve complete results.'],
      diagram: 'flowchart TD\n Reader --> Store',
      invariants: ['Complete reads retain all fields.'],
      unknowns: ['No full load measurement.'],
      deviations: [],
      codeRefs: ['source.ts'],
    },
    architectureVerification: 'Inspected committed source and complete result.',
    combinedChecks: [{command: 'private combined check', result: 'passed', evidence: 'Observed complete read.'}],
    phaseEvidence: EffectArray.map(phases, phase => ({
      id: phase.id,
      acceptance: EffectArray.map(phase.acceptanceCriteria, criterion => ({
        criterion,
        evidence: 'Observed ' + criterion,
      })),
    })),
    scenarios: [],
    decisions: EffectArray.map(decisions, item => ({
      id: item.id,
      implemented: item.selected,
      rationale: 'Applied the approved choice with complete evidence: ' + item.id,
    })),
  };
  return proposal;
});
const submit = (f: Effect.Success<ReturnType<typeof nativeFixture>>, work: Record<string, unknown>, jobId?: string) =>
  f.call({...f.base('job'), command: 'submit', work, ...(jobId ? {jobId} : {})});
const readyMetadata = (f: Effect.Success<ReturnType<typeof nativeFixture>>, doc: ReturnType<typeof document>) =>
  Effect.gen(function* () {
    const packet = object(
      object(yield* f.call({...f.base('authoring'), command: 'acceptance-packet', document: doc})).authoring,
    );
    return {
      confirmation: {intentHash: packet.intentHash, decision: 'approved', response: 'Approved exact test intent.'},
      review: {documentHash: packet.documentHash, outcome: 'accepted', blockingIssueCount: 0},
    };
  });
const contentionFixture = (pinned = false) =>
  Effect.gen(function* () {
    const f = yield* nativeFixture();
    yield* commit(f.repo, 'source');
    yield* f.init();
    const prior = pinned ? object(object(yield* f.call(f.write())).artifact) : undefined;
    const doc = document();
    const work = {
      ...f.base('authoring'),
      command: 'save',
      document: prior
        ? {
            ...doc,
            context: {
              ...doc.context,
              evidenceRefs: [{uri: prior.uri, memoryId: prior.memoryId, revision: prior.revision}],
            },
          }
        : doc,
      ready: false,
      expectedRevision: null,
    };
    const accepted = object(yield* submit(f, work));
    const jobId = requiredString(accepted.jobId);
    const home = yield* f.fs.realPath(f.home);
    const receipt = f.path.join(home, 'workflow-automations', 'native-v1', 'jobs', 'native-run', jobId + '.json');
    const memoryGate = f.path.join(
      home,
      'threadnote',
      'memory-locks',
      sha256HexSync('threadnote-internal://deferred-code-anchor-mutations/local/tester') + '.lock',
    );
    const system = yield* SystemInfo;
    const rawStart = 'private-job-holder-start';
    const rawToken = 'private-job-holder-token';
    const owner = JSON.stringify({
      version: 1,
      processId: system.processId,
      processStartIdentity: rawStart,
      token: rawToken,
    });
    const hold = (file: string) =>
      f.fs
        .makeDirectory(f.path.dirname(file), {recursive: true})
        .pipe(Effect.andThen(f.fs.writeFileString(file, owner)));
    const operations = f.fs.readFileString(f.statePath()).pipe(
      Effect.map(raw => Schema.decodeUnknownSync(NativeStateSchema)(JSON.parse(raw)).operations),
      Effect.map(items => EffectArray.filter(items, item => object(item).status === 'verified')),
      Effect.map(items =>
        EffectArray.map(items, item => ({
          id: object(object(item).intent).operationId,
          revision: object(object(item).artifact).revision,
        })),
      ),
    );
    return {...f, accepted, jobId, receipt, memoryGate, system, rawStart, rawToken, hold, operations, prior};
  });

describe('native private job lifecycle', () => {
  effectIt.effect('admits selected-scope job citations when the memory project names another scope', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const selectedProject = 'Alpha Project';
      yield* commit(f.repo, 'source');
      yield* f.fs.writeFileString(
        f.config.manifestPath,
        JSON.stringify({
          version: 1,
          projects: [
            {name: selectedProject, path: f.repo, seed: [], uri: 'threadnote://resources/repos/alpha'},
            {
              name: 'fixture',
              path: f.repo,
              seed: [],
              uri: 'threadnote://resources/repos/fixture',
              graph: {closure: 'dependencies', roots: ['other']},
            },
          ],
        }),
      );
      const initialized = object(
        yield* f.call({...f.base('init'), project: 'fixture', featureId: 'feature', graphProject: selectedProject}),
      );
      expect(initialized.graphProject).toBe(selectedProject);
      yield* (yield* CodeGraphIndexer).index({
        cwd: f.repo,
        threadnoteHome: f.home,
        project: {uri: 'threadnote://resources/repos/alpha'},
      });
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(null, ['source.ts']),
        ready: false,
        expectedRevision: null,
      };
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = false;\n');
      yield* commit(f.repo, 'changed source');
      const denied = yield* submit(f, work).pipe(Effect.result);
      expect(denied).toMatchObject({failure: {code: 'job-capability'}});
      if (Result.isFailure(denied)) expect(denied.failure.message).toContain("--project 'Alpha Project'");
      const expectedJobId = nativeJobId(requiredString(initialized.bindingId), work);
      expect(
        yield* f.fs.exists(
          f.path.join(f.home, 'workflow-automations', 'native-v1', 'jobs', 'native-run', expectedJobId + '.json'),
        ),
      ).toBe(false);
      yield* (yield* CodeGraphIndexer).index({
        cwd: f.repo,
        threadnoteHome: f.home,
        project: {uri: 'threadnote://resources/repos/alpha'},
      });
      const accepted = object(yield* submit(f, work));
      expect(accepted.status).toBe('accepted');
      expect(accepted.jobId).toBeTruthy();
      const jobId = requiredString(accepted.jobId);
      yield* f.fs.writeFileString(
        f.config.manifestPath,
        JSON.stringify({
          version: 1,
          projects: [{name: 'fixture', path: f.repo, seed: [], uri: 'threadnote://resources/repos/fixture'}],
        }),
      );
      expect(object(yield* f.call({...f.base('job'), command: 'status', jobId}))).toMatchObject({jobId});
      expect(object(yield* f.call({...f.base('job'), command: 'result', jobId}))).toMatchObject({jobId});
      expect(yield* f.call({...f.base('job'), command: 'cancel', jobId}).pipe(Effect.result)).toMatchObject({
        failure: {code: 'graph-scope-unavailable'},
      });
    }).pipe(run),
  );

  for (const stage of ['zero', 'partial'] as const)
    effectIt.effect(`resumes pure memory contention with ${stage} canonical progress and the same identities`, () =>
      Effect.gen(function* () {
        const f = yield* contentionFixture();
        const retainedInput = yield* f.fs.readFileString(f.receipt + '.input.json');
        const stateFile = yield* f.fs.realPath(f.statePath());
        let held = false;
        if (stage === 'zero') {
          yield* f.hold(f.memoryGate);
          held = true;
        }
        const observed = FileSystem.FileSystem.of({
          ...f.fs,
          rename: (from, to) =>
            f.fs.rename(from, to).pipe(
              Effect.tap(() =>
                to !== stateFile || held
                  ? Effect.void
                  : f.operations.pipe(
                      Effect.flatMap(operations => {
                        if (operations.length === 0) return Effect.void;
                        held = true;
                        return f.fs.exists(f.memoryGate).pipe(
                          Effect.tap(exists => Effect.sync(() => expect(exists).toBe(false))),
                          Effect.andThen(f.hold(f.memoryGate)),
                        );
                      }),
                    ),
              ),
            ),
        });
        const blocked = object(
          yield* runNativeJobWorker(f.config, 'native-run', f.jobId, f.call).pipe(
            Effect.provideService(FileSystem.FileSystem, observed),
          ),
        );
        expect(held, JSON.stringify(blocked)).toBe(true);
        expect(blocked).toMatchObject({
          jobId: f.jobId,
          runId: 'native-run',
          status: 'blocked-with-progress',
          code: 'memory-busy',
        });
        const action = requiredString(blocked.nextAction);
        expect(action).toContain(f.jobId);
        expect(action).toContain('resume');
        expect(action).not.toMatch(/re-review|reconcile.*source|authority/u);
        expect(action).toContain(`PID ${f.system.processId}`);
        for (const unsafe of [f.home, f.rawStart, f.rawToken]) expect(action).not.toContain(unsafe);
        const prefix = yield* f.operations;
        expect(prefix.length > 0).toBe(stage === 'partial');
        if (stage === 'partial')
          expect(object(blocked.progress)).toMatchObject({verifiedOperations: 1, rootVerified: false});
        const result = object(yield* f.call({...f.base('job'), command: 'result', jobId: f.jobId}));
        expect(result.status).toBe('blocked-with-progress');
        expect(result.result).toBeUndefined();
        expect(object(yield* f.call({...f.base('job'), command: 'status', jobId: f.jobId})).progress).toEqual(
          blocked.progress,
        );
        yield* f.fs.remove(f.memoryGate);
        if (stage === 'partial') {
          yield* f.call({...f.base('job'), command: 'cancel', jobId: f.jobId});
          expect(object(yield* runNativeJobWorker(f.config, 'native-run', f.jobId, f.call)).status).toBe(
            'stopped-with-progress',
          );
          expect(yield* f.operations).toEqual(prefix);
        }
        const resumed = object(yield* f.call({...f.base('job'), command: 'resume', jobId: f.jobId}));
        expect(resumed).toMatchObject({jobId: f.jobId, status: 'accepted'});
        // A resumed job keeps no code or next action of its earlier block.
        expect(resumed.code).toBeUndefined();
        expect(resumed.nextAction).toBeUndefined();
        expect(object(yield* runNativeJobWorker(f.config, 'native-run', f.jobId, f.call)).status).toBe('completed');
        const completed = yield* f.operations;
        expect(completed.slice(0, prefix.length)).toEqual(prefix);
        expect(new Set(EffectArray.map(completed, item => item.id)).size).toBe(completed.length);
        expect(yield* f.fs.readFileString(f.receipt + '.input.json')).toBe(retainedInput);
        expect(object(yield* runNativeJobWorker(f.config, 'native-run', f.jobId, f.call)).status).toBe('completed');
        expect(yield* f.operations).toEqual(completed);
      }).pipe(run),
    );

  effectIt.effect('rebuilds readiness after a blocked job before taking any shared memory lock', () =>
    Effect.gen(function* () {
      const f = yield* contentionFixture(true);
      if (!f.prior) throw new Error('Expected pinned evidence');
      yield* loadRecallMemoryIdentities(f.config, {
        allowedUriScopes: [requiredString(f.prior.uri)],
        memoryIds: [requiredString(f.prior.memoryId)],
      });
      yield* expireRecallIndexValidation(f.home, false);
      const lexical = f.path.join(f.home, 'locks', 'indexes', 'lexical', recallIndexDatabaseFilename(false) + '.lock');
      yield* f.hold(lexical);
      const before = yield* f.operations;
      let memoryAttempts = 0;
      const observed = FileSystem.FileSystem.of({
        ...f.fs,
        writeFileString: (file, content, options) => {
          if (options?.flag === 'wx' && EffectString.includes('memory-locks')(file)) memoryAttempts++;
          return f.fs.writeFileString(file, content, options);
        },
      });
      const blocked = object(
        yield* runNativeJobWorker(f.config, 'native-run', f.jobId, f.call).pipe(
          Effect.provideService(FileSystem.FileSystem, observed),
        ),
      );
      expect(blocked).toMatchObject({jobId: f.jobId, status: 'blocked-with-progress', code: 'admission-busy'});
      expect(memoryAttempts).toBe(0);
      expect(yield* f.operations).toEqual(before);
      expect(requiredString(blocked.nextAction)).not.toContain('re-review');
      yield* f.fs.remove(lexical);
      yield* f.call({...f.base('job'), command: 'resume', jobId: f.jobId});
      expect(object(yield* runNativeJobWorker(f.config, 'native-run', f.jobId, f.call)).status).toBe('completed');
    }).pipe(run),
  );

  effectIt.effect('retains evidence reconciliation when pinned canonical evidence changes after admission', () =>
    Effect.gen(function* () {
      const f = yield* contentionFixture(true);
      if (!f.prior) throw new Error('Expected pinned evidence');
      yield* f.call(
        f.write({
          operationId: 'changed-evidence',
          uri: f.prior.uri,
          expectedRevision: f.prior.revision,
          body: 'Changed canonical evidence.\n',
        }),
      );
      const blocked = object(yield* runNativeJobWorker(f.config, 'native-run', f.jobId, f.call));
      expect(blocked).toMatchObject({jobId: f.jobId, status: 'blocked-with-progress', code: 'evidence-conflict'});
      expect(requiredString(blocked.nextAction)).toContain('re-review');
      // The next action names the cause before the generic reconciliation step.
      expect(requiredString(blocked.nextAction)).toMatch(/^Evidence changed .+ Reconcile the original source/u);
      expect(object(yield* f.call({...f.base('job'), command: 'result', jobId: f.jobId})).result).toBeUndefined();
    }).pipe(run),
  );

  for (const stage of ['initial', 'final-receipt'] as const)
    effectIt.effect(`preserves durable status when ${stage} metadata contention prevents a job transition`, () =>
      Effect.gen(function* () {
        const f = yield* contentionFixture();
        const receiptBefore = yield* f.fs.readFileString(f.receipt);
        const metadata = f.receipt + '.lock';
        if (stage === 'initial') yield* f.hold(metadata);
        const attempt = yield* runNativeJobWorker(f.config, 'native-run', f.jobId, input =>
          f
            .call(input)
            .pipe(Effect.tap(() => (stage === 'final-receipt' ? f.hold(metadata).pipe(Effect.orDie) : Effect.void))),
        ).pipe(Effect.result);
        expect(attempt).toMatchObject({_tag: 'Failure', failure: {code: 'job-busy', retryable: true}});
        if (Result.isSuccess(attempt) || !Schema.is(WorkflowAutomationError)(attempt.failure))
          throw new Error('Expected metadata busy');
        expect(attempt.failure.message).toContain(f.jobId);
        expect(attempt.failure.message).toContain('resume');
        expect(attempt.failure.message).not.toContain('re-review');
        const status = object(yield* f.call({...f.base('job'), command: 'status', jobId: f.jobId}));
        const result = object(yield* f.call({...f.base('job'), command: 'result', jobId: f.jobId}));
        expect(status).toMatchObject({jobId: f.jobId, status: stage === 'initial' ? 'accepted' : 'running'});
        expect(result.result).toBeUndefined();
        if (stage === 'initial') expect(yield* f.fs.readFileString(f.receipt)).toBe(receiptBefore);
        else expect(object(status.progress)).toMatchObject({rootVerified: true, stage: 'finalizing'});
        const canonical = yield* f.operations;
        expect(canonical.length === 0).toBe(stage === 'initial');
        expect(yield* f.fs.exists(f.receipt + '.worker.lock')).toBe(false);
        yield* f.fs.remove(metadata);
        yield* f.call({...f.base('job'), command: 'resume', jobId: f.jobId});
        expect(object(yield* runNativeJobWorker(f.config, 'native-run', f.jobId, f.call)).status).toBe('completed');
        const after = yield* f.operations;
        if (stage === 'final-receipt') expect(after).toEqual(canonical);
        expect(new Set(EffectArray.map(after, item => item.id)).size).toBe(after.length);
      }).pipe(run),
    );

  effectIt.effect('direct workers establish acquisition accounting before their first lease admission', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const accepted = object(
        yield* submit(f, {
          ...f.base('authoring'),
          command: 'save',
          document: document(null),
          ready: false,
          expectedRevision: null,
        }),
      );
      const jobId = requiredString(accepted.jobId);
      const system = yield* SystemInfo;
      const rawStart = 'private-worker-start /sensitive/path';
      const rawToken = 'private-worker-token';
      const lock = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json.worker.lock',
      );
      yield* f.fs.writeFileString(
        lock,
        JSON.stringify({version: 1, processId: system.processId, processStartIdentity: rawStart, token: rawToken}),
      );
      let dispatched = false;
      const result = yield* runNativeJobWorker(f.config, 'native-run', jobId, input => {
        dispatched = true;
        return f.call(input);
      }).pipe(Effect.result);
      expect(result).toMatchObject({_tag: 'Failure', failure: {code: 'job-busy', retryable: true}});
      if (Result.isSuccess(result)) throw new Error('Expected contended worker');
      const error = result.failure;
      if (!Schema.is(WorkflowAutomationError)(error)) throw new Error('Expected native error');
      expect(error.message).toContain('native-worker');
      expect(error.message).toContain(`PID ${system.processId}`);
      expect(error.message).toMatch(/start [a-f0-9]{16}/u);
      expect(error.message).toContain('ms in this attempt');
      expect(error.message).not.toContain(lock);
      expect(error.message).not.toContain(rawStart);
      expect(error.message).not.toContain(rawToken);
      expect(dispatched).toBe(false);
      yield* f.fs.remove(lock);
      expect(object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call)).status).toBe('completed');
    }).pipe(run),
  );

  it('keeps derived identity and bounded status independent of request ordering and payload size', () => {
    fc.assert(
      fc.property(fc.string({minLength: 1, maxLength: 1200}), fc.string({minLength: 1, maxLength: 1200}), (a, b) => {
        const left = {action: 'authoring', command: 'save', runId: 'run', generation: 'g', document: {a, b}};
        const right = {generation: 'g', runId: 'run', document: {b, a}, command: 'save', action: 'authoring'};
        expect(nativeJobId(Effect2.pipe('0', EffectString.repeat(64)), left)).toBe(
          nativeJobId(Effect2.pipe('0', EffectString.repeat(64)), right),
        );
        expect(nativeJobId(Effect2.pipe('0', EffectString.repeat(64)), left)).toMatch(/^job-[a-f0-9]{48}$/u);
        const firstEpoch = sha256HexSync(a);
        const nextEpoch = sha256HexSync(b + '\0' + a);
        if (firstEpoch !== nextEpoch) {
          expect(nativeJobId(EffectString.repeat(64)('0'), left, firstEpoch)).not.toBe(
            nativeJobId(EffectString.repeat(64)('0'), left, nextEpoch),
          );
          expect(nativeJobId(EffectString.repeat(64)('0'), left, firstEpoch)).toBe(
            nativeJobId(EffectString.repeat(64)('0'), right, firstEpoch),
          );
        }
        const summary = nativeJobStatus({
          jobId: 'job',
          runId: 'run',
          generation: 'g',
          status: 'accepted',
          stopRequested: false,
          updatedAt: 0,
        });
        expect(JSON.stringify(summary).length).toBeLessThan(300);
      }),
      {numRuns: 40},
    );
  });

  effectIt.effect('accepts only after exact source witness readback and resumes the same canonical save', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const head = yield* commit(f.repo, 'source');
      yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home});
      yield* f.init();
      const source = {head, files: [{path: 'source.ts', sha256: sha256HexSync('export const fixture = true;\n')}]};
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(source, ['source.ts']),
        ready: false,
        expectedRevision: null,
      };
      const accepted = object(yield* submit(f, work));
      expect(accepted.status).toBe('accepted');
      const jobId = requiredString(accepted.jobId);
      const receipt = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json',
      );
      const persisted = object(JSON.parse(yield* f.fs.readFileString(receipt)));
      const retained = yield* readRetainedInput(f, receipt + '.input.json');
      expect(persisted.intentDigest).toBe(sha256HexSync(stableJson(work)));
      const witness = object(retained.witness);
      expect(persisted.witnessDigest).toBe(sha256HexSync(stableJson(witness)));
      expect(witness.head).toBe(head);
      expect(witness.citationRefs).toEqual(['source.ts']);
      const citations = recordArray(witness.citations);
      expect(citations).toHaveLength(1);
      expect(citations[0].path).toBe('source.ts');
      expect(citations[0].sourceCommit).toBe(head);
      expect(citations[0].evidenceRetention).toBe('capsule-retained');
      const retainedFile = object(arrayValue(witness.files)[0]);
      expect(Buffer.from(requiredString(object(retainedFile.object).bytes), 'base64').toString('utf8')).toBe(
        'export const fixture = true;\n',
      );
      expect((yield* f.fs.stat(receipt)).size).toBeLessThan(4096n);
      expect(object(yield* submit(f, work)).jobId).toBe(jobId);
      const alternate = yield* submit(f, work, 'alternate-job-id').pipe(Effect.result);
      expect(Result.isFailure(alternate)).toBe(true);
      const changed = yield* submit(f, {...work, ready: true}, jobId).pipe(Effect.result);
      expect(Result.isFailure(changed)).toBe(true);
      const completed = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(completed.status).toBe('completed');
      const result = object(yield* f.call({...f.base('job'), command: 'result', jobId}));
      expect(result.status).toBe('completed');
      expect(object(result.result).status).toBe('ok');
      const native = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(native.operations.length).toBeGreaterThan(2);
      expect(new Set(EffectArray.map(native.operations, item => object(object(item).intent).operationId)).size).toBe(
        native.operations.length,
      );
      const journalBytes = yield* f.fs.readFileString(f.journalPath(requiredString(persisted.bindingId)));
      const journalText = yield* Effect.promise(() => decodeWorkflowJournal(journalBytes));
      const manifestUri = requiredString(
        object(decodeWorkflowJournalStorageImage(JSON.parse(journalText))).manifestUri,
      );
      const manifest = yield* f.store.read(f.location, manifestUri);
      yield* f.store.write(f.location, manifestUri, manifest + '\nChanged external manifest.\n', {
        mode: 'replace',
        expectedFingerprint: yield* f.store.fingerprint(manifest),
      });
      expect(object(yield* f.call({...f.base('job'), command: 'status', jobId}))).toMatchObject({status: 'completed'});
      expect(yield* f.call({...f.base('job'), command: 'result', jobId}).pipe(Effect.result)).toMatchObject({
        failure: {code: 'task-state-lost'},
      });
    }).pipe(run),
  );

  effectIt.effect('admits a cited file above the evidence capsule limit from its retained witness blob', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      // An indexed source file larger than the 256 KiB evidence capsule limit gets no capsule.
      const large = `export const large = ${JSON.stringify(EffectString.repeat(300 * 1024)('x'))};\n`;
      yield* f.fs.writeFileString(f.path.join(f.repo, 'large.ts'), large);
      const head = yield* commit(f.repo, 'large source');
      yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home});
      yield* f.init();
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document({head, files: [{path: 'large.ts', sha256: sha256HexSync(large)}]}, ['large.ts']),
        ready: false,
        expectedRevision: null,
      };
      const accepted = object(yield* submit(f, work));
      expect(accepted.status).toBe('accepted');
      const jobId = requiredString(accepted.jobId);
      const receipt = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json',
      );
      const witness = object((yield* readRetainedInput(f, receipt + '.input.json')).witness);
      const citations = recordArray(witness.citations);
      expect(citations).toHaveLength(1);
      expect(citations[0]).toMatchObject({path: 'large.ts', sourceCommit: head, evidenceRetention: 'unavailable'});
      const retainedFile = object(arrayValue(witness.files)[0]);
      expect(Buffer.from(requiredString(object(retainedFile.object).bytes), 'base64').toString('utf8')).toBe(large);
      const completed = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(completed.status, JSON.stringify(completed)).toBe('completed');
    }).pipe(run),
  );

  effectIt.effect('blocks a job that lacks graph evidence with the cause, without a busy resume loop', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const head = yield* commit(f.repo, 'source');
      yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home});
      yield* f.init();
      const source = {head, files: [{path: 'source.ts', sha256: sha256HexSync('export const fixture = true;\n')}]};
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(source, ['source.ts']),
        ready: false,
        expectedRevision: null,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const root = yield* f.fs.realPath(f.repo);
      const fail = (error: MemoryCodeCitationCaptureError) => () => Effect.fail(nativeWorkflowError(error));
      // A foreign capture failure keeps its own cause: local paths stay runnable and credentials are redacted.
      const token = 'ghp_' + Effect2.pipe('a', EffectString.repeat(36));
      const foreign = object(
        yield* runNativeJobWorker(
          f.config,
          'native-run',
          jobId,
          fail(MemoryCodeCitationCaptureError.of(`Cannot read ${root}/source.ts with ${token}.`)),
        ),
      );
      expect(foreign).toMatchObject({status: 'blocked-with-progress', code: 'evidence-unavailable'});
      const foreignAction = requiredString(foreign.nextAction);
      expect(foreignAction).toContain(`Cannot read ${root}/source.ts with `);
      expect(foreignAction).not.toContain(token);
      yield* f.call({...f.base('job'), command: 'resume', jobId});
      // A capture that needs the checkout graph gets the admission refusal. A ready snapshot at HEAD already exists,
      // so no background index can help: the block needs the user and is not resumed by polls.
      const recovery = {
        type: 'memory-code-citation-capture-recovery',
        version: 1,
        code: 'exact-current-evidence-unavailable',
        indexingStarted: false,
        observedGraph: {freshness: 'stale', readySnapshot: 'available', stale: true},
        preparation: {
          action: 'index-current-graph',
          arguments: [],
          command: 'threadnote graph index --no-vectors',
          target: 'callerCwd',
        },
        recovery: 'prepare-current-graph',
        retryCondition: 'after-current-graph-ready',
        retryable: true,
      } as const;
      const blocked = object(
        yield* runNativeJobWorker(
          f.config,
          'native-run',
          jobId,
          fail(MemoryCodeCitationCaptureError.of('No exact evidence.', recovery)),
        ),
      );
      expect(blocked).toMatchObject({status: 'blocked-with-progress', code: 'job-capability'});
      expect(contentionBlockedJob(blocked)).toBe(false);
      const action = requiredString(blocked.nextAction);
      expect(action).toContain(`No ready graph snapshot has the cited source of admitted commit ${head}`);
      // A live job is indexed in its own checkout, never in a temporary worktree.
      expect(action).toContain(`run \`threadnote graph index --no-vectors\` in ${root}.`);
      expect(action).not.toContain('worktree add');
      expect(action).toContain(`Then resume job ${jobId} in run native-run.`);
      const resumed = object(yield* f.call({...f.base('job'), command: 'resume', jobId}));
      expect(resumed).toMatchObject({status: 'accepted'});
      expect(resumed.code).toBeUndefined();
      expect(object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call)).status).toBe('completed');
    }).pipe(run),
  );

  effectIt.effect('reports stale graph recovery before accepting an exact citation job', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home});
      const initialized = object(yield* f.init());
      const sourceContent = 'export const fixture = false;\n';
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), sourceContent);
      const head = yield* commit(f.repo, 'changed source');
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document({head, files: [{path: 'source.ts', sha256: sha256HexSync(sourceContent)}]}, ['source.ts']),
        ready: false,
        expectedRevision: null,
      };
      const jobId = nativeJobId(requiredString(initialized.bindingId), work);
      const receipt = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json',
      );
      const denied = yield* submit(f, work).pipe(Effect.result);
      expect(denied).toMatchObject({failure: {code: 'job-capability'}});
      if (Result.isFailure(denied)) expect(denied.failure.message).toContain('threadnote graph index --no-vectors');
      expect(yield* f.fs.exists(receipt)).toBe(false);
      yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home});
      expect(object(yield* submit(f, work)).status).toBe('accepted');
    }).pipe(run),
  );

  it('keeps job progress monotone and invariant under duplicate and reordered proof replay', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            count: fc.integer({min: 0, max: 4096}),
            root: fc.boolean(),
            at: fc.integer({min: 0, max: 100_000}),
          }),
          {minLength: 1, maxLength: 20},
        ),
        proofs => {
          const fold = (items: typeof proofs) => {
            let current: NativeJobProgress | undefined;
            for (const proof of items) {
              const previous = current;
              current = advanceNativeJobProgress(current, proof.count, proof.root, proof.at);
              expect(current.verifiedOperations).toBeGreaterThanOrEqual(previous?.verifiedOperations ?? 0);
              expect(current.lastProgressAt).toBeGreaterThanOrEqual(previous?.lastProgressAt ?? 0);
              if (previous?.rootVerified) expect(current.rootVerified).toBe(true);
              expect(current.stage).toBe(current.rootVerified ? 'finalizing' : 'canonical-work');
            }
            return current;
          };
          expect(fold(EffectArray.flatMap(EffectArray.reverse(proofs), proof => [proof, proof]))).toEqual(fold(proofs));
        },
      ),
      {numRuns: 30},
    );
  });

  effectIt.effect('shows exact job-owned canonical progress while finalization remains running', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const head = yield* commit(f.repo, 'source');
      yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home});
      yield* f.init();
      yield* f.call(f.write({operationId: 'unrelated-old', artifactKey: 'unrelated-old'}));
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(
          {head, files: [{path: 'source.ts', sha256: sha256HexSync('export const fixture = true;\n')}]},
          ['source.ts'],
        ),
        ready: false,
        expectedRevision: null,
      };
      const accepted = object(yield* submit(f, work));
      const jobId = requiredString(accepted.jobId);
      const finalizing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const worker = yield* runNativeJobWorker(f.config, 'native-run', jobId, input =>
        f.call(input).pipe(
          Effect.tap(() => Deferred.succeed(finalizing, undefined)),
          Effect.tap(() => Deferred.await(release)),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(finalizing);
      const statusRequest = {...f.base('job'), command: 'status', jobId};
      const status = object(yield* f.call(statusRequest));
      expect(status.status).toBe('running');
      const progress = object(status.progress);
      expect(progress.rootVerified).toBe(true);
      expect(progress.stage).toBe('finalizing');
      const native = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(progress.verifiedOperations).toBe(native.operations.length - 1);
      expect(progress.lastProgressAt).toBeGreaterThan(0);
      expect(JSON.stringify(status).length).toBeLessThan(1024);
      expect(object(yield* f.call(statusRequest)).progress).toEqual(status.progress);
      expect(object(yield* f.call({...f.base('job'), command: 'result', jobId})).result).toBeUndefined();
      yield* Deferred.succeed(release, undefined);
      expect(object(yield* Fiber.join(worker)).status).toBe('completed');
      expect(object(yield* f.call(statusRequest)).progress).toEqual(status.progress);
    }).pipe(run),
  );

  effectIt.effect('reads retained progress while the canonical workflow journal writer is held', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      const initialized = yield* f.init();
      const bindingId = requiredString(initialized.bindingId);
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const receipt = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json',
      );
      const progress = {verifiedOperations: 3, rootVerified: false, stage: 'canonical-work', lastProgressAt: 17};
      yield* f.fs.writeFileString(
        receipt,
        stableJson({
          ...object(JSON.parse(yield* f.fs.readFileString(receipt))),
          status: 'running',
          started: true,
          progress,
        }),
      );
      const beforeReceipt = yield* f.fs.readFileString(receipt);
      const beforeJournal = yield* f.fs.readFileString(f.journalPath(bindingId));
      const beforeRun = yield* f.fs.readFileString(f.statePath());
      const acquired = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const journal = yield* withWorkflowLock(
        f.config,
        bindingId,
        Effect.gen(function* () {
          yield* Deferred.succeed(acquired, undefined);
          yield* Deferred.await(release);
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(acquired).pipe(Effect.timeout('5 seconds'));
      yield* Effect.gen(function* () {
        for (const command of ['status', 'result']) {
          const response = object(yield* f.call({...f.base('job'), command, jobId}).pipe(Effect.timeout('5 seconds')));
          expect(response).toMatchObject({jobId, status: 'running', progress});
          expect(response.result).toBeUndefined();
        }
        expect(Option.isNone(yield* Deferred.poll(release))).toBe(true);
        const otherUser = yield* runNativeJob(
          {...f.config, user: 'foreign-user'},
          {...f.base('job'), command: 'status', jobId},
          f.call,
        ).pipe(Effect.result);
        expect(otherUser).toMatchObject({failure: {code: 'binding-drift'}});
        const wrongGeneration = yield* f
          .call({...f.base('job'), generation: 'foreign-generation', command: 'status', jobId})
          .pipe(Effect.result);
        expect(wrongGeneration).toMatchObject({failure: {code: 'job-not-found'}});
        expect(
          yield* f.call({...f.base('job'), runId: 'foreign-run', command: 'status', jobId}).pipe(Effect.result),
        ).toMatchObject({failure: {code: 'job-not-found'}});
        expect(yield* f.fs.readFileString(receipt)).toBe(beforeReceipt);
        expect(yield* f.fs.readFileString(f.journalPath(bindingId))).toBe(beforeJournal);
        expect(yield* f.fs.readFileString(f.statePath())).toBe(beforeRun);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      yield* Fiber.join(journal);
    }).pipe(run),
  );

  effectIt.effect('qualifies pending journal lineage for progress and rejects an invalid atomic image', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      const initialized = yield* f.init();
      const journalPath = f.journalPath(requiredString(initialized.bindingId));
      const readJournal = () =>
        f.fs.readFileString(journalPath).pipe(
          Effect.flatMap(bytes => Effect.promise(() => decodeWorkflowJournal(bytes))),
          Effect.map(bytes => object(decodeWorkflowJournalStorageImage(JSON.parse(bytes)))),
        );
      const empty = yield* readJournal();
      yield* f.call(f.write({operationId: 'pending-first', artifactKey: 'pending-first'}));
      const predecessor = yield* readJournal();
      yield* f.call(f.write({operationId: 'pending-second', artifactKey: 'pending-second'}));
      const current = yield* readJournal();
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const prepared = {...current, manifestCommitted: false, previousManifestContent: predecessor.manifestContent};
      yield* f.fs.writeFileString(journalPath, stableJson(prepared));
      const manifestUri = requiredString(current.manifestUri);
      const manifestBytes = yield* f.store.read(f.location, manifestUri);
      const readonlyStore = ResourceStore.of({
        ...f.store,
        read: (location, uri, options) => {
          expect(uri).not.toBe(manifestUri);
          return f.store.read(location, uri, options);
        },
      });
      const status = object(
        yield* f
          .call({...f.base('job'), command: 'status', jobId})
          .pipe(Effect.provideService(ResourceStore, readonlyStore)),
      );
      expect(status).toMatchObject({jobId, status: 'accepted'});
      expect(yield* f.fs.readFileString(journalPath)).toBe(stableJson(prepared));
      const invalid = stableJson({...prepared, previousManifestContent: empty.manifestContent});
      yield* f.fs.writeFileString(journalPath, invalid);
      expect(yield* f.call({...f.base('job'), command: 'status', jobId}).pipe(Effect.result)).toMatchObject({
        failure: {code: 'invalid-journal'},
      });
      expect(yield* f.fs.readFileString(journalPath)).toBe(invalid);
      expect(yield* f.store.read(f.location, manifestUri)).toBe(manifestBytes);
    }).pipe(run),
  );

  effectIt.effect('refuses dirty input before acceptance and blocks changed HEAD with retained child receipts', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const head = yield* commit(f.repo, 'source');
      yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home});
      yield* f.init();
      const source = {head, files: [{path: 'source.ts', sha256: sha256HexSync('export const fixture = true;\n')}]};
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(source, ['source.ts']),
        ready: false,
        expectedRevision: null,
      };
      yield* f.fs.writeFileString(f.path.join(f.repo, 'dirty.txt'), 'uncommitted');
      const refused = yield* submit(f, work).pipe(Effect.result);
      expect(Result.isFailure(refused)).toBe(true);
      yield* f.fs.remove(f.path.join(f.repo, 'dirty.txt'));
      const accepted = object(yield* submit(f, work));
      const jobId = requiredString(accepted.jobId);
      yield* f.fs.writeFileString(f.path.join(f.repo, 'unrelated.txt'), 'unrelated');
      yield* commit(f.repo, 'unrelated');
      const blocked = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(blocked.status).toBe('blocked-with-progress');
      const native = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(native.operations.length, JSON.stringify(blocked)).toBeGreaterThan(0);
      const root = Option.getOrElse(
        EffectArray.findFirst(native.operations, item => object(object(item).intent).role === 'authoring-root'),
        () => undefined,
      );
      expect(root).toBeDefined();
      expect(object(root).status).toBe('verified');
      expect(object(object(root).intent).body).toContain('"readiness":"draft"');
      const originalCitations = [];
      for (const item of native.operations) {
        const artifact = object(object(item).artifact);
        const content = yield* f.store.read(f.location, requiredString(artifact.uri));
        const record = parseMemoryDocument(requiredString(artifact.uri), content);
        originalCitations.push(...(record?.metadata.codeCitations ?? []));
      }
      expect(originalCitations.length).toBeGreaterThan(0);
      expect(EffectArray.every(originalCitations, citation => citation.sourceCommit === head)).toBe(true);
      expect(EffectArray.every(originalCitations, citation => citation.evidenceRetention === 'capsule-retained')).toBe(
        true,
      );
      const status = object(yield* f.call({...f.base('job'), command: 'status', jobId}));
      expect(JSON.stringify(status).length).toBeLessThan(1024);
    }).pipe(run),
  );

  effectIt.effect('keeps admitted code evidence when its source file changes before draft work', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const originalBytes = 'export const fixture = true;\n';
      const head = yield* commit(f.repo, 'source');
      yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home});
      const checkout = yield* resolveRepositoryIdentity(f.repo);
      yield* f.init();
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document({head, files: [{path: 'source.ts', sha256: sha256HexSync(originalBytes)}]}, ['source.ts']),
        ready: false,
        expectedRevision: null,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const inputFile = f.path.join(
        f.home,
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json.input.json',
      );
      const retained = yield* Schema.decodeUnknownEffect(RetainedInputSchema)(yield* readRetainedInput(f, inputFile));
      expect(Buffer.from(retained.witness.files[0].object.bytes, 'base64').toString('utf8')).toBe(originalBytes);
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = false;\n');
      const changedHead = yield* commit(f.repo, 'changed cited source');
      expect(changedHead).not.toBe(head);
      const blocked = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(blocked.status).toBe('blocked-with-progress');
      const state = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      const root = Option.getOrElse(
        EffectArray.findFirst(state.operations, item => object(object(item).intent).role === 'authoring-root'),
        () => undefined,
      );
      expect(root).toBeDefined();
      expect(object(root).status).toBe('verified');
      expect(object(object(root).intent).body).toContain('"readiness":"draft"');
      const citations = [];
      for (const item of state.operations) {
        const artifact = object(object(item).artifact);
        const content = yield* f.store.read(f.location, requiredString(artifact.uri));
        citations.push(...(parseMemoryDocument(requiredString(artifact.uri), content)?.metadata.codeCitations ?? []));
      }
      expect(citations.length).toBeGreaterThan(0);
      expect(EffectArray.every(citations, citation => citation.sourceCommit === head)).toBe(true);
      expect(EffectArray.every(citations, citation => citation.evidenceRetention === 'capsule-retained')).toBe(true);
      const citation = citations[0];
      if (!citation) throw new Error('Expected one saved code citation.');
      const capsule = yield* readRetainedCodeGraphCitationEvidence(f.home, checkout.checkoutId, {
        extractorSet: citation.extractorSet,
        fileContentHash: citation.fileContentHash.value,
        path: citation.path,
        repositoryId: citation.repositoryId,
        sourceCommit: citation.sourceCommit,
        sourceDirty: citation.sourceDirty,
        sourceSnapshotId: citation.sourceSnapshotId,
      });
      expect(capsule).toBeDefined();
      expect(new TextDecoder().decode(capsule?.bytes)).toBe(originalBytes);
      expect(capsule?.capsule.source).toMatchObject({
        path: 'source.ts',
        repositoryId: citation.repositoryId,
        sourceCommit: head,
        sourceDirty: false,
        fileContentHash: citation.fileContentHash.value,
      });
      expect((yield* readRetainedInput(f, inputFile)).witness).toEqual(retained.witness);
    }).pipe(run),
  );

  effectIt.effect('reads prior native state and journal through a new job without changing older receipts', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      const initialized = yield* f.init();
      const prior = object(yield* f.call(f.write({operationId: 'historical-root', artifactKey: 'historical-root'})));
      const priorArtifact = object(prior.artifact);
      const originalContent = yield* f.store.read(f.location, requiredString(priorArtifact.uri));
      const originalState = object(JSON.parse(yield* f.fs.readFileString(f.statePath())));
      const originalOperation = object(arrayValue(originalState.operations)[0]);
      const originalJournalBytes = yield* f.fs.readFileString(f.journalPath(initialized.bindingId));
      const originalLogical = yield* Effect.promise(() => decodeWorkflowJournal(originalJournalBytes));
      const originalJournal = yield* Schema.decodeUnknownEffect(JournalImageSchema)(
        decodeWorkflowJournalStorageImage(JSON.parse(originalLogical)),
      );
      const priorJournalOperation = Option.getOrElse(
        EffectArray.findFirst(
          EffectRecord.toEntries(originalJournal.operations),
          ([, operation]) => operation.artifact.canonicalUri === priorArtifact.uri,
        ),
        () => undefined,
      );
      expect(originalJournal.artifacts[requiredString(priorArtifact.uri)]).toBeDefined();
      expect(priorJournalOperation).toBeDefined();
      if (!priorJournalOperation) throw new Error('Expected the original keyed journal operation.');
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      expect(object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call)).status).toBe('completed');
      const currentState = object(JSON.parse(yield* f.fs.readFileString(f.statePath())));
      expect(currentState.bindingId).toBe(originalState.bindingId);
      expect(currentState.generation).toBe(originalState.generation);
      expect(object(arrayValue(currentState.operations)[0])).toEqual(originalOperation);
      expect(yield* f.store.read(f.location, requiredString(priorArtifact.uri))).toBe(originalContent);
      const currentJournalBytes = yield* f.fs.readFileString(f.journalPath(initialized.bindingId));
      const currentLogical = yield* Effect.promise(() => decodeWorkflowJournal(currentJournalBytes));
      const currentJournal = yield* Schema.decodeUnknownEffect(JournalImageSchema)(
        decodeWorkflowJournalStorageImage(JSON.parse(currentLogical)),
      );
      expect(currentJournal.artifacts[requiredString(priorArtifact.uri)]).toEqual(
        originalJournal.artifacts[requiredString(priorArtifact.uri)],
      );
      expect(currentJournal.operations[priorJournalOperation[0]]).toEqual(priorJournalOperation[1]);
      expect(
        new Set(EffectArray.map(arrayValue(currentState.operations), item => object(object(item).intent).operationId))
          .size,
      ).toBe(arrayValue(currentState.operations).length);
    }).pipe(run),
  );

  effectIt.effect('rejects unsupported nested work and stale declared source before any job receipt', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const head = yield* commit(f.repo, 'source');
      const initialized = yield* f.init();
      const base = {...f.base('authoring'), command: 'save', document: document(), ready: false};
      const invalid = [
        {...base, protocolVersion: 2},
        {...base, unrecognized: true},
        {...base, ready: true},
        {
          ...base,
          document: document({
            head: Effect2.pipe('0', EffectString.repeat(40)),
            files: [{path: 'source.ts', sha256: sha256HexSync('export const fixture = true;\n')}],
          }),
        },
        {...f.base('closeout'), command: 'prepare'},
        {...f.base('closeout'), command: 'finish'},
      ];
      expect(head).not.toBe(Effect2.pipe('0', EffectString.repeat(40)));
      for (const work of invalid) {
        const denied = yield* submit(f, work).pipe(Effect.result);
        expect(Result.isFailure(denied), JSON.stringify(work)).toBe(true);
        const receipt = f.path.join(
          f.home,
          'workflow-automations',
          'native-v1',
          'jobs',
          'native-run',
          nativeJobId(initialized.bindingId, work) + '.json',
        );
        expect(yield* f.fs.exists(receipt)).toBe(false);
      }
      const capabilities = object(yield* f.call({protocolVersion: 1, executorVersion: 1, action: 'capabilities'}));
      expect(capabilities.operations).toContain('job');
    }).pipe(run),
  );

  effectIt.effect('stops before a child, then resumes the exact accepted operation IDs', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const accepted = object(yield* submit(f, work));
      const jobId = requiredString(accepted.jobId);
      const stoppedRequest = object(yield* f.call({...f.base('job'), command: 'cancel', jobId}));
      expect(stoppedRequest.stopRequested).toBe(true);
      const stopped = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(stopped.status, JSON.stringify(stopped)).toBe('stopped-with-progress');
      const empty = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(empty.operations).toHaveLength(0);
      const resumed = object(yield* f.call({...f.base('job'), command: 'resume', jobId}));
      expect(resumed.status).toBe('accepted');
      const completed = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(completed.status).toBe('completed');
      const operationIds = EffectArray.map(
        (yield* Schema.decodeUnknownEffect(NativeStateSchema)(JSON.parse(yield* f.fs.readFileString(f.statePath()))))
          .operations,
        item => object(object(item).intent).operationId,
      );
      expect(operationIds.length).toBeGreaterThan(2);
      expect(new Set(operationIds).size).toBe(operationIds.length);
    }).pipe(run),
  );

  effectIt.effect('recovers an abandoned running receipt with the same immutable job identity', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const work = {...f.base('authoring'), command: 'save', document: document(), ready: false};
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const receipt = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json',
      );
      const state = object(JSON.parse(yield* f.fs.readFileString(receipt)));
      yield* f.fs.writeFileString(receipt, stableJson({...state, status: 'running', started: true}) + '\n');
      const resumed = object(yield* f.call({...f.base('job'), command: 'resume', jobId}));
      expect(resumed.status).toBe('accepted');
      expect(resumed.jobId).toBe(jobId);
      expect(object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call)).status).toBe('completed');
    }).pipe(run),
  );

  effectIt.effect('records detached-launch failure and resumes the durable input without changing identity', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const work = {...f.base('authoring'), command: 'save', document: document(), ready: false};
      const command = yield* CommandExecutor;
      const unavailable = CommandExecutor.of({...command, spawnDetached: () => Effect.succeed(false)});
      const failed = object(
        yield* submit(f, work).pipe(
          Effect.provideService(CurrentNativeJobAutoLaunch, true),
          Effect.provideService(CommandExecutor, unavailable),
        ),
      );
      expect(failed.status).toBe('failed');
      expect(failed.code).toBe('job-startup-failed');
      const jobId = requiredString(failed.jobId);
      expect(object(yield* f.call({...f.base('job'), command: 'status', jobId})).code).toBe('job-startup-failed');
      expect(object(yield* f.call({...f.base('job'), command: 'result', jobId})).jobId).toBe(jobId);
      expect(object(yield* f.call({...f.base('job'), command: 'resume', jobId})).status).toBe('accepted');
      expect(object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call)).status).toBe('completed');
    }).pipe(run),
  );

  effectIt.effect('cancels after one verified child and resumes without replacing that receipt', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const original = yield* FileSystem.FileSystem;
      const stateFile = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'native-run.json',
      );
      let cancelled = false;
      let liveResume: Record<string, unknown> | undefined;
      const cancelling = FileSystem.FileSystem.of({
        ...original,
        rename: (from, to) =>
          to === stateFile && !cancelled
            ? original.readFileString(from).pipe(
                Effect.flatMap(raw => {
                  const state = Schema.decodeUnknownSync(NativeStateStatusSchema)(JSON.parse(raw));
                  if (state.operations && EffectArray.some(state.operations, item => item.status === 'verified')) {
                    cancelled = true;
                    return original.rename(from, to).pipe(
                      Effect.tap(() =>
                        Effect.gen(function* () {
                          yield* f.call({...f.base('job'), command: 'cancel', jobId});
                          liveResume = object(yield* f.call({...f.base('job'), command: 'resume', jobId}));
                        }).pipe(provideNative, Effect.orDie),
                      ),
                    );
                  }
                  return original.rename(from, to);
                }),
              )
            : original.rename(from, to),
      });
      const stopped = object(
        yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call).pipe(
          Effect.provideService(FileSystem.FileSystem, cancelling),
        ),
      );
      expect(cancelled).toBe(true);
      expect(liveResume?.status).toBe('running');
      expect(liveResume?.stopRequested).toBe(true);
      expect(stopped.status, JSON.stringify(stopped)).toBe('stopped-with-progress');
      const before = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(before.operations.length).toBeGreaterThan(0);
      expect(EffectArray.some(before.operations, item => object(object(item).intent).role === 'authoring-root')).toBe(
        false,
      );
      const prefix = EffectArray.map(before.operations, item => ({
        id: object(object(item).intent).operationId,
        revision: object(object(item).artifact).revision,
      }));
      yield* f.call({...f.base('job'), command: 'resume', jobId});
      const completed = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(completed.status).toBe('completed');
      const after = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(
        EffectArray.map(after.operations.slice(0, prefix.length), item => ({
          id: object(object(item).intent).operationId,
          revision: object(object(item).artifact).revision,
        })),
      ).toEqual(prefix);
      expect(new Set(EffectArray.map(after.operations, item => object(object(item).intent).operationId)).size).toBe(
        after.operations.length,
      );
    }).pipe(run),
  );

  effectIt.effect('checks original HEAD inside the lower root write after outer source admission', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const head = yield* commit(f.repo, 'source');
      yield* f.init();
      const source = {head, files: [{path: 'source.ts', sha256: sha256HexSync('export const fixture = true;\n')}]};
      const doc = document(source);
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: doc,
        ready: true,
        expectedRevision: null,
        ...(yield* readyMetadata(f, doc)),
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const original = yield* ResourceStore;
      const commands = yield* CommandExecutor;
      let drifted = false;
      const racing = ResourceStore.of({
        ...original,
        writeChecked: (location, uri, content, options, check) =>
          Effect2.pipe(content, EffectString.includes('threadnote-native-authoring-root')) && !drifted
            ? Effect.gen(function* () {
                drifted = true;
                yield* f.fs.writeFileString(f.path.join(f.repo, 'after-admission.txt'), 'new HEAD').pipe(Effect.orDie);
                yield* commit(f.repo, 'race').pipe(Effect.provideService(CommandExecutor, commands), Effect.orDie);
                return yield* original.writeChecked(location, uri, content, options, check);
              })
            : original.writeChecked(location, uri, content, options, check),
      });
      const blocked = object(
        yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call).pipe(
          Effect.provideService(ResourceStore, racing),
        ),
      );
      expect(drifted).toBe(true);
      expect(blocked.status).toBe('blocked-with-progress');
      const native = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(native.operations.length).toBeGreaterThan(0);
      expect(EffectArray.some(native.operations, item => object(object(item).intent).role === 'authoring-root')).toBe(
        true,
      );
      expect(
        EffectArray.some(
          native.operations,
          item => object(item).status === 'verified' && object(object(item).intent).role === 'authoring-root',
        ),
      ).toBe(false);
    }).pipe(run),
  );

  effectIt.effect('blocks a queued replacement when its original authoring target revision changes', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const save = (title: string, expectedRevision: string | null) =>
        f.call({
          ...f.base('authoring'),
          command: 'save',
          document: decodeNativeAuthoringDocument({...document(), title}),
          ready: false,
          expectedRevision,
        });
      const initial = object(object(yield* save('Initial target', null)).authoring);
      const initialRevision = requiredString(object(initial.root).revision);
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: decodeNativeAuthoringDocument({...document(), title: 'Queued replacement'}),
        ready: false,
        expectedRevision: initialRevision,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const competing = object(object(yield* save('Competing replacement', initialRevision)).authoring);
      const competingRevision = object(competing.root).revision;
      const before = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      const blocked = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(blocked.status).toBe('blocked-with-progress');
      expect(blocked.code).toBe('job-target-drift');
      const after = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(after.operations).toEqual(before.operations);
      expect(competingRevision).not.toBe(initialRevision);
    }).pipe(run),
  );

  effectIt.effect('does not acknowledge acceptance before immutable input and receipt both read back', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      const initialized = yield* f.init();
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const jobId = nativeJobId(initialized.bindingId, work);
      const receipt = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json',
      );
      const original = yield* FileSystem.FileSystem;
      const system = yield* SystemInfo;
      const scopedSystem = {...system, currentDirectory: () => f.repo, environment: () => ({})};
      let interrupted = false;
      const destinations: string[] = [];
      const failing = FileSystem.FileSystem.of({
        ...original,
        rename: (from, to) => {
          destinations.push(to);
          return to === receipt && !interrupted
            ? Effect.sync(() => {
                interrupted = true;
                throw new Error('Synthetic receipt commit interruption');
              })
            : original.rename(from, to);
        },
      });
      const failed = yield* runNativeJob(f.config, {...f.base('job'), command: 'submit', work}, f.call).pipe(
        Effect.provideService(SystemInfo, scopedSystem),
        Effect.provideService(FileSystem.FileSystem, failing),
        Effect.exit,
      );
      expect(Exit.isFailure(failed), JSON.stringify({receipt, destinations})).toBe(true);
      expect(interrupted, JSON.stringify({destinations, failed})).toBe(true);
      expect(yield* f.fs.exists(receipt)).toBe(false);
      expect(yield* f.fs.exists(receipt + '.input.json')).toBe(true);
      const accepted = object(yield* submit(f, work));
      expect(accepted.status).toBe('accepted');
      expect(accepted.jobId).toBe(jobId);
      expect(yield* f.fs.exists(receipt)).toBe(true);
    }).pipe(run),
  );

  for (const count of [3, 4]) {
    effectIt.effect(`dispatches complete raw retained source beyond the old combined limit (${count} files)`, () =>
      Effect.gen(function* () {
        const f = yield* nativeFixture();
        const files = [];
        for (let index = 0; index < count; index++) {
          const path = `retained-λ-${index}.txt`;
          const bytes = `${index}` + EffectString.repeat(998_999)('x');
          yield* f.fs.writeFileString(f.path.join(f.repo, path), bytes);
          files.push({path, sha256: sha256HexSync(bytes)});
        }
        const head = yield* commit(f.repo, 'large retained source');
        yield* f.init();
        const draft = document({head, files});
        const work = {
          ...f.base('authoring'),
          command: 'save',
          ready: false,
          expectedRevision: null,
          document: {
            ...draft,
            constraints: Array.from({length: 40}, (_, i) => `${i}:λ\\"` + EffectString.repeat(7990)('c')),
          },
        };
        const accepted = object(yield* submit(f, work));
        const jobId = requiredString(accepted.jobId);
        const receipt = f.path.join(
          yield* f.fs.realPath(f.home),
          'workflow-automations',
          'native-v1',
          'jobs',
          'native-run',
          jobId + '.json',
        );
        const input = yield* readRetainedInput(f, receipt + '.input.json');
        const witnessBytes = Buffer.byteLength(stableJson(input.witness));
        expect(witnessBytes < 4 * 1024 * 1024).toBe(count === 3);
        expect(Buffer.byteLength(stableJson(input))).toBeGreaterThan(4 * 1024 * 1024);
        expect(Number((yield* f.fs.stat(receipt + '.input.json')).size)).toBeLessThan(4 * 1024 * 1024);
        const persisted = object(JSON.parse(yield* f.fs.readFileString(receipt)));
        expect(persisted.intentDigest).toBe(sha256HexSync(stableJson(work)));
        expect(persisted.witnessDigest).toBe(sha256HexSync(stableJson(input.witness)));
        let dispatched = false;
        const completed = object(
          yield* runNativeJobWorker(f.config, 'native-run', jobId, request => {
            dispatched = true;
            expect(object(request).document).toEqual(work.document);
            return f.call(request);
          }),
        );
        expect(dispatched).toBe(true);
        expect(completed.status).toBe('completed');
      }).pipe(run),
    );
  }

  for (const defect of [
    'corrupt',
    'missing',
    'symlink',
    'directory',
    'oversized',
    'object-directory-symlink',
    'size-claim',
    'object-count',
  ]) {
    if (process.platform === 'win32' && (defect === 'symlink' || defect === 'object-directory-symlink')) continue;
    effectIt.effect(`refuses ${defect} retained objects before canonical dispatch`, () =>
      Effect.gen(function* () {
        const f = yield* nativeFixture();
        yield* commit(f.repo, 'small retained source');
        yield* f.init();
        const work = {
          ...f.base('authoring'),
          command: 'save',
          document: document(),
          ready: false,
          expectedRevision: null,
        };
        const jobId = requiredString(object(yield* submit(f, work)).jobId);
        const receipt = f.path.join(
          yield* f.fs.realPath(f.home),
          'workflow-automations',
          'native-v1',
          'jobs',
          'native-run',
          jobId + '.json',
        );
        const manifest = object(JSON.parse(yield* f.fs.readFileString(receipt + '.input.json')));
        const witness = object(manifest.witness);
        const metadata = object(witness.commitObject);
        const directory = receipt + '.objects';
        const file = f.path.join(directory, requiredString(metadata.sha256));
        const originalBytes = yield* f.fs.readFile(file);
        if (defect === 'corrupt') {
          const changed = Uint8Array.from(originalBytes);
          changed[0] ^= 1;
          yield* f.fs.writeFile(file, changed);
        } else if (defect === 'missing') yield* f.fs.remove(file);
        else if (defect === 'symlink') {
          const target = f.path.join(f.home, 'outside-object');
          yield* f.fs.writeFile(target, originalBytes);
          yield* f.fs.remove(file);
          yield* f.fs.symlink(target, file);
        } else if (defect === 'directory') {
          yield* f.fs.remove(file);
          yield* f.fs.makeDirectory(file);
        } else if (defect === 'oversized') yield* f.fs.writeFile(file, new Uint8Array(4 * 1024 * 1024 + 1));
        else if (defect === 'object-directory-symlink') {
          const target = receipt + '.moved-objects';
          yield* f.fs.rename(directory, target);
          yield* f.fs.symlink(target, directory);
        } else if (defect === 'size-claim') {
          yield* f.fs.writeFileString(
            receipt + '.input.json',
            stableJson({...manifest, witness: {...witness, commitObject: {...metadata, size: 4 * 1024 * 1024 + 1}}}),
          );
        } else {
          yield* f.fs.writeFileString(
            receipt + '.input.json',
            stableJson({
              ...manifest,
              witness: {
                ...witness,
                files: Array.from({length: 139}, (_, index) => ({
                  path: `extra-${index}.ts`,
                  object: {...metadata, type: 'blob'},
                })),
              },
            }),
          );
        }
        let dispatched = false;
        let objectReads = 0;
        const fs = yield* FileSystem.FileSystem;
        const counting = FileSystem.FileSystem.of({
          ...fs,
          readFile: path => {
            if (EffectString.startsWith(directory + f.path.sep)(path)) objectReads++;
            return fs.readFile(path);
          },
        });
        const result = object(
          yield* runNativeJobWorker(f.config, 'native-run', jobId, request => {
            dispatched = true;
            return f.call(request);
          }).pipe(Effect.provideService(FileSystem.FileSystem, counting)),
        );
        expect(result).toMatchObject({status: 'failed', code: 'invalid-job-state'});
        expect(dispatched).toBe(false);
        if (defect !== 'corrupt') expect(objectReads).toBe(0);
        expect(object(JSON.parse(yield* f.fs.readFileString(f.statePath()))).operations).toEqual([]);
        expect(Result.isFailure(yield* submit(f, work).pipe(Effect.result))).toBe(true);
      }).pipe(run),
    );
  }

  effectIt.effect('retains verified staged objects after preaccept failure for exact retry without replacement', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'staged source');
      const initialized = object(yield* f.init());
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const jobId = nativeJobId(requiredString(initialized.bindingId), work);
      const receipt = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json',
      );
      const fs = yield* FileSystem.FileSystem;
      const system = yield* SystemInfo;
      let firstObject = '';
      let objectRenames = 0;
      const interrupted = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) => {
          if (EffectString.startsWith(receipt + '.objects' + f.path.sep)(to)) {
            objectRenames++;
            if (objectRenames === 1) firstObject = to;
            if (objectRenames === 2)
              return Effect.sync(() => {
                throw new Error('Synthetic object staging interruption');
              });
          }
          return fs.rename(from, to);
        },
      });
      const failed = yield* runNativeJob(f.config, {...f.base('job'), command: 'submit', work}, f.call).pipe(
        Effect.provideService(SystemInfo, {...system, currentDirectory: () => f.repo, environment: () => ({})}),
        Effect.provideService(FileSystem.FileSystem, interrupted),
        Effect.exit,
      );
      expect(Exit.isFailure(failed)).toBe(true);
      expect(objectRenames).toBe(2);
      expect(yield* fs.exists(receipt)).toBe(false);
      expect(yield* fs.exists(receipt + '.input.json')).toBe(false);
      const originalBytes = yield* fs.readFile(firstObject);
      expect(yield* fs.readDirectory(receipt + '.objects')).toHaveLength(1);
      const noReplacement = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) => {
          expect(to).not.toBe(firstObject);
          return fs.rename(from, to);
        },
      });
      const accepted = object(yield* submit(f, work).pipe(Effect.provideService(FileSystem.FileSystem, noReplacement)));
      expect(accepted).toMatchObject({jobId, status: 'accepted'});
      expect(yield* fs.readFile(firstObject)).toEqual(originalBytes);
      expect(object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call)).status).toBe('completed');
    }).pipe(run),
  );

  effectIt.effect('replays and resumes an explicit legacy inline v1 retained input', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'legacy source');
      yield* f.init();
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const receipt = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json',
      );
      const legacy = yield* readRetainedInput(f, receipt + '.input.json');
      yield* f.fs.writeFileString(receipt + '.input.json', stableJson(legacy) + '\n');
      yield* f.fs.remove(receipt + '.objects', {recursive: true});
      expect(object(yield* submit(f, work)).jobId).toBe(jobId);
      expect(object(yield* f.call({...f.base('job'), command: 'resume', jobId})).jobId).toBe(jobId);
      expect(object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call)).status).toBe('completed');
    }).pipe(run),
  );

  effectIt.effect('rejects a changed immutable input after acceptance before any child effect', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      const inputFile = f.path.join(
        yield* f.fs.realPath(f.home),
        'workflow-automations',
        'native-v1',
        'jobs',
        'native-run',
        jobId + '.json.input.json',
      );
      const original = yield* f.fs.readFileString(inputFile);
      yield* f.fs.writeFileString(
        inputFile,
        Effect2.pipe(original, EffectString.replace('Native job fixture', 'Changed job fixture')),
      );
      const failed = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(failed).toMatchObject({status: 'failed', code: 'invalid-job-state'});
      const native = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(native.operations).toHaveLength(0);
    }).pipe(run),
  );

  effectIt.effect(
    'retains sanitized exact failed-call diagnostics without inferring canonical commit from a prepared receipt',
    () =>
      Effect.gen(function* () {
        for (const mode of ['before', 'after', 'translated'] as const) {
          const f = yield* nativeFixture();
          yield* commit(f.repo, 'source');
          yield* f.init();
          const work = {
            ...f.base('authoring'),
            command: 'save',
            document: document(),
            ready: false,
            expectedRevision: null,
          };
          const jobId = requiredString(object(yield* submit(f, work)).jobId);
          const original = yield* ResourceStore;
          let injected = false;
          const failing = ResourceStore.of({
            ...original,
            writeChecked: (...args) =>
              injected
                ? original.writeChecked(...args)
                : Effect.gen(function* () {
                    injected = true;
                    if (mode === 'after') yield* original.writeChecked(...args);
                    return yield* ResourceIoFailed.make({
                      operation: 'write',
                      uri: '/private/secret',
                      message: 'secret payload',
                      cause: new Error('secret stack'),
                    });
                  }),
          });
          const failed = object(
            yield* runNativeJobWorker(f.config, 'native-run', jobId, request =>
              f.call(request).pipe(
                Effect.catch(error =>
                  mode === 'translated'
                    ? Effect.fail(
                        WorkflowAutomationError.make({
                          code: 'synthetic-dispatch-failure',
                          message: 'secret unrelated error',
                        }),
                      )
                    : Effect.fail(error),
                ),
              ),
            ).pipe(Effect.provideService(ResourceStore, failing)),
          );
          expect(injected).toBe(true);
          if (mode === 'translated')
            expect(failed.failure).toMatchObject({
              domainCause: 'unknown',
              nativeReceipt: 'unavailable',
              canonicalOutcome: 'unknown',
            });
          else
            expect(failed).toMatchObject({
              status: 'failed',
              code: 'workflow-operation-failed',
              failure: {
                stage: 'canonical-work',
                domainCode: 'workflow-operation-failed',
                domainCause: 'resource-io',
                operationAction: 'create',
                nativeReceipt: 'prepared',
                canonicalOutcome: 'unknown',
              },
            });
          const state = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
            JSON.parse(yield* f.fs.readFileString(f.statePath())),
          );
          const pending = Option.getOrUndefined(
            EffectArray.findFirst(state.operations, item => object(item).status === 'prepared'),
          );
          expect(object(failed.failure).operationId).toBe(
            mode !== 'translated' && pending ? object(object(pending).intent).operationId : undefined,
          );
          expect(JSON.stringify(failed)).not.toMatch(/secret|private\//u);
          expect(Buffer.byteLength(JSON.stringify(failed.failure))).toBeLessThan(1024);
          for (const command of ['status', 'result']) {
            expect(object(yield* f.call({...f.base('job'), command, jobId})).failure).toEqual(failed.failure);
          }
          if (mode === 'before') {
            const receipt = f.path.join(
              yield* f.fs.realPath(f.home),
              'workflow-automations',
              'native-v1',
              'jobs',
              'native-run',
              jobId + '.json',
            );
            const {failure: _failure, ...legacy} = object(JSON.parse(yield* f.fs.readFileString(receipt)));
            yield* f.fs.writeFileString(receipt, JSON.stringify(legacy) + '\n');
            expect(object(yield* f.call({...f.base('job'), command: 'result', jobId})).failure).toBeUndefined();
          }
          yield* f.call({...f.base('job'), command: 'resume', jobId});
          const completed = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
          expect(completed.status).toBe('completed');
          expect(completed.failure).toBeUndefined();
        }
      }).pipe(run),
  );

  effectIt.effect('reconciles a verified canonical root after a lost worker acknowledgment and restart', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      let interrupted = false;
      const lostAck = (request: unknown) =>
        f.call(request).pipe(
          Effect.flatMap(result => {
            if (!interrupted && object(request).action === 'authoring') {
              interrupted = true;
              return Effect.fail(
                WorkflowAutomationError.make({
                  code: 'synthetic-ack-loss',
                  message: 'Canonical writes finished before the job result was acknowledged.',
                }),
              );
            }
            return Effect.succeed(result);
          }),
        );
      const failed = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, lostAck));
      expect(failed.status).toBe('failed');
      expect(failed.failure).toMatchObject({
        domainCause: 'unknown',
        nativeReceipt: 'unavailable',
        canonicalOutcome: 'unknown',
      });
      expect(object(failed.failure).operationId).toBeUndefined();
      expect(interrupted).toBe(true);
      const before = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      const ids = EffectArray.map(before.operations, item => object(object(item).intent).operationId);
      const revisions = EffectArray.map(before.operations, item => object(object(item).artifact).revision);
      expect(ids.length).toBeGreaterThan(2);
      yield* f.call({...f.base('job'), command: 'resume', jobId});
      const completed = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(completed.status).toBe('completed');
      const replay = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, f.call));
      expect(replay.status).toBe('completed');
      const after = yield* Schema.decodeUnknownEffect(NativeStateSchema)(
        JSON.parse(yield* f.fs.readFileString(f.statePath())),
      );
      expect(EffectArray.map(after.operations, item => object(object(item).intent).operationId)).toEqual(ids);
      expect(EffectArray.map(after.operations, item => object(object(item).artifact).revision)).toEqual(revisions);
    }).pipe(run),
  );

  effectIt.effect('records a bounded completed summary after an oversized successful canonical response', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const work = {...f.base('authoring'), command: 'save', document: document(), ready: false};
      const jobId = requiredString(object(yield* submit(f, work)).jobId);
      let dispatched = 0;
      const oversized = (request: unknown) =>
        f.call(request).pipe(
          Effect.tap(() => Effect.sync(() => dispatched++)),
          Effect.map(result => ({...object(result), largeField: Effect2.pipe('x', EffectString.repeat(33_000))})),
        );
      const completed = object(yield* runNativeJobWorker(f.config, 'native-run', jobId, oversized));
      expect(completed.status).toBe('completed');
      expect(completed.nextAction).toContain('canonical authoring work completed');
      expect(dispatched).toBe(1);
      const result = object(yield* f.call({...f.base('job'), command: 'result', jobId}));
      expect(result.result).toEqual({status: 'ok', resultOmitted: true});
      expect(object(yield* runNativeJobWorker(f.config, 'native-run', jobId, oversized)).status).toBe('completed');
      expect(dispatched).toBe(1);
    }).pipe(run),
  );

  effectIt.effect('rejects an unsupported native state version without modifying its historical bytes', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* commit(f.repo, 'source');
      yield* f.init();
      const path = f.statePath();
      const state = object(JSON.parse(yield* f.fs.readFileString(path)));
      const unsupported = JSON.stringify({...state, stateVersion: 999}) + '\n';
      yield* f.fs.writeFileString(path, unsupported);
      const work = {
        ...f.base('authoring'),
        command: 'save',
        document: document(),
        ready: false,
        expectedRevision: null,
      };
      const result = yield* submit(f, work).pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      expect(yield* f.fs.readFileString(path)).toBe(unsupported);
      expect(yield* f.fs.exists(f.path.join(f.home, 'workflow-automations', 'native-v1', 'jobs'))).toBe(false);
    }).pipe(run),
  );

  effectIt.effect(
    'reuses the exact closeout reservation after a stop before its journal commit',
    () =>
      Effect.gen(function* () {
        const f = yield* nativeCloseoutFixture(false);
        const proposal = yield* closeoutProposal(f);
        const work = {...f.base('closeout', f.controllerRunId), command: 'prepare', proposal};
        const jobId = requiredString(
          object(yield* f.call({...f.base('job', f.controllerRunId), command: 'submit', work})).jobId,
        );
        const original = yield* FileSystem.FileSystem;
        const journalFile = f.path.join(
          yield* f.fs.realPath(f.home),
          'workflow-automations',
          'native-v1',
          f.controllerRunId + '.json.closeout.json',
        );
        let interrupted = false;
        const failing = FileSystem.FileSystem.of({
          ...original,
          rename: (from, to) =>
            to === journalFile && !interrupted
              ? Effect.sync(() => {
                  interrupted = true;
                  throw new Error('Synthetic closeout journal interruption after capacity reserve');
                })
              : original.rename(from, to),
        });
        const first = object(
          yield* runNativeJobWorker(f.config, f.controllerRunId, jobId, f.call).pipe(
            Effect.provideService(FileSystem.FileSystem, failing),
          ),
        );
        expect(interrupted, JSON.stringify(first)).toBe(true);
        expect(first.status).toBe('failed');
        const reserved = yield* Schema.decodeUnknownEffect(ReservedCloseoutSchema)(
          JSON.parse(yield* f.fs.readFileString(f.statePath(f.controllerRunId))),
        );
        expect(reserved.closeoutSave).toBeDefined();
        expect(yield* f.fs.exists(journalFile)).toBe(false);
        yield* f.call({...f.base('job', f.controllerRunId), command: 'resume', jobId});
        const second = object(yield* runNativeJobWorker(f.config, f.controllerRunId, jobId, f.call));
        expect(second.status).toBe('completed');
        const prepared = yield* Schema.decodeUnknownEffect(PreparedJournalSchema)(
          JSON.parse(yield* f.fs.readFileString(journalFile)),
        );
        expect(prepared.transactionId).toBe(reserved.closeoutSave?.transactionId);
        expect(prepared.status).toBe('prepared');
        expect(EffectRecord.keys(prepared.archives)).toHaveLength(0);
        expect(EffectRecord.keys(prepared.outputs)).toHaveLength(0);
        const inspectedPrepared = object(yield* f.closeout('inspect'));
        const expectedRevision = requiredString(object(inspectedPrepared.closeout).revision);
        const staleFinishWork = {
          ...f.base('closeout', f.controllerRunId),
          command: 'finish',
          expectedRevision: Effect2.pipe('0', EffectString.repeat(64)),
        };
        const staleFinishJobId = requiredString(
          object(yield* f.call({...f.base('job', f.controllerRunId), command: 'submit', work: staleFinishWork})).jobId,
        );
        const beforeStaleFinish = yield* f.fs.readFileString(journalFile);
        expect(object(yield* runNativeJobWorker(f.config, f.controllerRunId, staleFinishJobId, f.call)).status).toBe(
          'blocked-with-progress',
        );
        expect(
          object(yield* f.call({...f.base('job', f.controllerRunId), command: 'result', jobId: staleFinishJobId})),
        ).toMatchObject({code: 'closeout-conflict'});
        expect(yield* f.fs.readFileString(journalFile)).toBe(beforeStaleFinish);
        const finishWork = {
          ...f.base('closeout', f.controllerRunId),
          command: 'finish',
          expectedRevision,
        };
        const finishJobId = requiredString(
          object(yield* f.call({...f.base('job', f.controllerRunId), command: 'submit', work: finishWork})).jobId,
        );
        expect(finishJobId).not.toBe(jobId);
        expect(finishJobId).not.toBe(staleFinishJobId);
        expect(object(yield* runNativeJobWorker(f.config, f.controllerRunId, finishJobId, f.call)).status).toBe(
          'completed',
        );
        const final = yield* Schema.decodeUnknownEffect(FinalJournalSchema)(
          JSON.parse(yield* f.fs.readFileString(journalFile)),
        );
        expect(final.transactionId).toBe(prepared.transactionId);
        expect(final.status).toBe('complete');
        expect(new Set(reserved.closeoutSave?.operationIds).size).toBe(reserved.closeoutSave?.operationIds.length);
      }).pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false), runCloseout),
    // This private fixture executes a failed reservation, full prepare replay, and a separate finish.
    process.platform === 'win32' ? {timeout: 120_000} : {timeout: 60_000},
  );
});

describe('native closeout preparation source drift', () => {
  effectIt.effect(
    'admits a new preparation job for the current source when the same proposal is submitted after drift',
    () =>
      Effect.gen(function* () {
        const f = yield* nativeCloseoutFixture(false);
        const work = {
          ...f.base('closeout', f.controllerRunId),
          command: 'prepare',
          proposal: yield* closeoutProposal(f),
        };
        const submitPrepare = () => f.call({...f.base('job', f.controllerRunId), command: 'submit', work});
        const first = requiredString(object(yield* submitPrepare()).jobId);
        // The checkout moves on after admission.
        yield* runCommandEffect('git', [
          '-C',
          f.repo,
          '-c',
          'user.name=Native Jobs',
          '-c',
          'user.email=native@example.invalid',
          'commit',
          '--allow-empty',
          '-m',
          'Later work',
        ]);
        const moved = EffectString.trim((yield* runCommandEffect('git', ['-C', f.repo, 'rev-parse', 'HEAD'])).stdout);
        yield* (yield* CodeGraphIndexer).index({cwd: f.repo, threadnoteHome: f.home});
        const blocked = object(yield* runNativeJobWorker(f.config, f.controllerRunId, first, f.call));
        expect(blocked).toMatchObject({status: 'blocked-with-progress', code: 'job-source-drift'});
        expect(requiredString(blocked.nextAction)).toContain('submit the same proposal again');
        // The same proposal again admits a successor for the current source instead of the same blocked job.
        const successor = object(yield* submitPrepare());
        expect(successor.jobId).not.toBe(first);
        expect(successor.status).toBe('accepted');
        const second = requiredString(successor.jobId);
        expect(object(yield* submitPrepare()).jobId).toBe(second);
        const receipt = f.path.join(
          yield* f.fs.realPath(f.home),
          'workflow-automations',
          'native-v1',
          'jobs',
          f.controllerRunId,
          second + '.json',
        );
        expect(object((yield* readRetainedInput(f, receipt + '.input.json')).witness).head).toBe(moved);
        expect(object(yield* runNativeJobWorker(f.config, f.controllerRunId, second, f.call)).status).toBe('completed');
      }).pipe(Effect.provideService(CurrentNativeJobAutoLaunch, false), runCloseout),
    process.platform === 'win32' ? {timeout: 120_000} : {timeout: 60_000},
  );
});

describe('native private job CLI process', () => {
  it(
    'runs an admitted job in a separate same-executable process with bounded status',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'threadnote-native-job-cli-'));
      const repo = join(root, 'repo');
      const home = join(root, 'threadnote-home');
      const userHome = join(root, 'user-home');
      const manifest = join(home, 'custom-manifest.yaml');
      const entrypoint = join(process.cwd(), 'apps', 'threadnote', 'src', 'standalone.ts');
      const environment = {...process.env};
      for (const key of EffectRecord.keys(environment))
        if (/^(?:THREADNOTE_|CODEX_|CURSOR_|BUN_)/u.test(key) || /^(?:https?|all)_proxy$/iu.test(key))
          delete environment[key];
      Object.assign(environment, {
        HOME: userHome,
        USERPROFILE: userHome,
        THREADNOTE_HOME: home,
        THREADNOTE_ACCOUNT: 'local',
        THREADNOTE_USER: 'cli-job-test',
        THREADNOTE_AGENT_ID: 'test',
        XDG_CONFIG_HOME: join(userHome, '.config'),
        XDG_DATA_HOME: join(userHome, '.local', 'share'),
        XDG_STATE_HOME: join(userHome, '.local', 'state'),
        LOCALAPPDATA: join(userHome, 'AppData', 'Local'),
        APPDATA: join(userHome, 'AppData', 'Roaming'),
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
        NO_COLOR: '1',
      });
      const git = (args: string[]) => {
        const result = Bun.spawnSync(['git', '-C', repo, ...args], {cwd: repo, stdout: 'pipe', stderr: 'pipe'});
        if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
      };
      const ownedChildren = new Set<ReturnType<typeof Bun.spawn>>();
      const cli = async (request: unknown) => {
        const child = Bun.spawn(
          [process.execPath, entrypoint, 'workflow-automation', '--home', home, '--manifest', manifest],
          {
            cwd: repo,
            env: environment,
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        ownedChildren.add(child);
        try {
          return await Promise.race([
            (async () => {
              await child.stdin.write(JSON.stringify(request) + '\n');
              await child.stdin.end();
              const [code, output, error] = await Promise.all([
                child.exited,
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
              ]);
              if (code !== 0) {
                throw new Error(
                  `Native CLI failed with exit code ${code}. stdout: ${Effect2.pipe(output, EffectString.slice(0, 1024))}; stderr: ${Effect2.pipe(error, EffectString.slice(0, 1024))}`,
                );
              }
              expect(error).toBe('');
              expect(Effect2.pipe(output, EffectString.endsWith('\n'))).toBe(true);
              const lines = Effect2.pipe(output, EffectString.trim, EffectString.split(/\r?\n/u));
              expect(lines).toHaveLength(1);
              expect(lines[0].length).toBeLessThan(32_768);
              return object(JSON.parse(lines[0]));
            })(),
            Bun.sleep(15_000).then(() => {
              throw new Error('Private native CLI child exceeded 15 seconds.');
            }),
          ]);
        } finally {
          try {
            if (child.exitCode === null) child.kill();
            await Promise.race([child.exited, Bun.sleep(2_000)]);
          } catch {
            // The CLI assertion or timeout remains the primary failure.
          }
          if (child.exitCode !== null) ownedChildren.delete(child);
        }
      };
      let workerLock: string | undefined;
      let jobId: string | undefined;
      let cleanupError: unknown;
      try {
        await Promise.all([
          mkdir(repo, {recursive: true}),
          mkdir(home, {recursive: true}),
          mkdir(userHome, {recursive: true}),
        ]);
        await writeFile(manifest, 'version: 1\nprojects: []\n');
        await writeFile(join(repo, 'source.ts'), 'export const fixture = true;\n');
        git(['init', '--initial-branch=main']);
        git(['config', 'user.name', 'Native Job CLI']);
        git(['config', 'user.email', 'native-cli@example.invalid']);
        git(['add', 'source.ts']);
        git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'Committed source']);
        const base = {protocolVersion: 1, executorVersion: 1, runId: 'cli-run', generation: 'cli-generation'};
        const initialized = await cli({
          ...base,
          action: 'init',
          project: 'fixture',
          featureId: 'feature',
          profile: 'desktop',
        });
        expect(initialized.status).toBe('ok');
        const work = {
          ...base,
          action: 'authoring',
          command: 'save',
          document: document(),
          ready: false,
          expectedRevision: null,
        };
        const accepted = await cli({...base, action: 'job', command: 'submit', work});
        expect(accepted.status).toBe('accepted');
        jobId = requiredString(accepted.jobId);
        workerLock = join(home, 'workflow-automations', 'native-v1', 'jobs', 'cli-run', jobId + '.json.worker.lock');
        let status = accepted;
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline && status.status !== 'completed') {
          await Bun.sleep(250);
          status = await cli({...base, action: 'job', command: 'status', jobId});
          expect(status.jobId).toBe(jobId);
          if (status.status === 'failed' || status.status === 'blocked-with-progress')
            throw new Error(`Native worker stopped: ${JSON.stringify(status)}`);
        }
        expect(status.status).toBe('completed');
        expect(JSON.stringify(status).length).toBeLessThan(1024);
        const result = await cli({...base, action: 'job', command: 'result', jobId});
        expect(result.jobId).toBe(jobId);
        expect(object(result.result).status).toBe('ok');
        const rootRef = object(object(object(result.result).authoring).root);
        const loaded = await cli({...base, action: 'authoring', command: 'load', uri: rootRef.uri, detail: 'document'});
        expect(object(object(loaded.authoring).root)).toEqual(rootRef);
        expect(object(loaded.authoring).document).toEqual(work.document);
        for (let attempt = 0; attempt < 40 && existsSync(workerLock); attempt++) await Bun.sleep(100);
        expect(existsSync(workerLock)).toBe(false);
        expect(ownedChildren.size).toBe(0);
      } finally {
        for (const child of ownedChildren) {
          try {
            if (child.exitCode === null) child.kill();
            await Promise.race([child.exited, Bun.sleep(2_000)]);
          } catch {
            // Preserve the assertion or timeout that led here.
          }
          if (child.exitCode !== null) ownedChildren.delete(child);
        }
        if (workerLock && existsSync(workerLock)) {
          if (jobId) {
            try {
              await cli({
                protocolVersion: 1,
                executorVersion: 1,
                action: 'job',
                command: 'cancel',
                runId: 'cli-run',
                generation: 'cli-generation',
                jobId,
              });
            } catch {
              // The original assertion or child failure remains the primary evidence.
            }
          }
          for (let attempt = 0; attempt < 40 && existsSync(workerLock); attempt++) await Bun.sleep(100);
        }
        if (ownedChildren.size === 0 && (!workerLock || !existsSync(workerLock))) {
          try {
            await rm(root, {recursive: true, force: true});
          } catch (error) {
            cleanupError = error;
          }
        }
      }
      if (cleanupError) throw cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError));
    },
    process.platform === 'win32' ? 150_000 : 120_000,
  );
});
