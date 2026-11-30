import {it as effectIt} from '@effect/vitest';

import {
  Effect,
  Array as EffectArray,
  Option as EffectOption,
  String as EffectString,
  FileSystem,
  PlatformError,
  Result,
} from 'effect';

import {describe, expect} from 'vitest';

import {ResourceIoFailed, ResourceStore} from '@threadnote/store/resource-store';

import {
  readNativeWorkflowState,
  withNativeWorkflowLock,
  writeNativeWorkflowState,
} from '../../src/workflow_automation/store.js';
import {decodeJournal} from '../../src/workflow_automation/closeout_journal.js';
import {
  readNativeCloseoutJournal,
  withNativeCloseoutLock,
  writeNativeCloseoutJournal,
} from '../../src/workflow_automation/closeout_store.js';

import {decodeBoundedWorkflowJson} from '../../src/workflow_memory/journal_codec.js';
import {sha256HexSync} from '../../src/workflow_memory/native_digest.js';
import {stableJson} from '../../src/workflow_memory/protocol.js';

import {nativeCloseoutFixture} from './native-closeout-fixture.js';

import {runCloseout} from './native-closeout-diagnostics.js';
import {closeoutSpanDiagnostics} from './native-closeout-span-diagnostics.js';

import * as EffectRecord from 'effect/Record';

import * as Effect2 from 'effect';
import {
  assertOwnedState,
  commandResult,
  journalImage,
  object,
  prepare,
  readArtifact,
  relationTargets,
  stringField,
  windowsCloseoutTimeout,
} from './native-closeout-lifecycle-fixture.js';

describe('native closeout lifecycle', () => {
  // prettier-ignore
  effectIt.effect('recovers the original archive intent after its first response is lost', () =>
    Effect.gen(function* () {
      const f = yield* nativeCloseoutFixture(false);
      const loaded = yield* f.load();
      yield* prepare(f);
      const target = loaded.owned[0];
      const store = f.store;
      let lost = false;
      const interruptedStore = {
        ...store,
        mutateChecked: <E, R>(
          location: Parameters<typeof store.mutateChecked>[0],
          mutations: Parameters<typeof store.mutateChecked>[1],
          check: Effect.Effect<void, E, R>,
        ) =>
          store.mutateChecked(location, mutations, check).pipe(
            Effect.andThen(() => {
              if (!lost && EffectArray.some(mutations, mutation => mutation.type === 'remove' && mutation.uri === target.uri)) {
                lost = true;
                return Effect.fail(
                  ResourceIoFailed.make({
                    uri: target.uri,
                    operation: 'write',
                    message: 'Synthetic lost archive response after commit.',
                    cause: new Error('Synthetic lost archive response after commit.'),
                  }),
                );
              }
              return Effect.void;
            }),
          ),
      };
      const first = yield* commandResult(
        f.closeout('finish').pipe(Effect.provideService(ResourceStore, interruptedStore)),
      );
      expect(Result.isFailure(first)).toBe(true);
      expect(lost).toBe(true);
      const interruptedImage = yield* journalImage(f);
      expect(interruptedImage.status).toBe('archiving');

      const resumed = object(yield* f.closeout('finish'));
      expect(resumed.closeout).toMatchObject({state: 'complete', archived: loaded.owned.length});
      const complete = yield* journalImage(f);
      expect(EffectRecord.keys(complete.archives)).toHaveLength(loaded.owned.length);
      for (const item of loaded.owned) {
        const archive = complete.archives[item.uri];
        expect(archive).toBeDefined();
        const observed = yield* readArtifact(f, archive.uri, item.runId);
        expect(observed).toMatchObject({uri: archive.uri, state: 'archived', memoryId: item.memoryId});
      }
    }).pipe(runCloseout),
    windowsCloseoutTimeout,
  );

  // prettier-ignore
  effectIt.effect('recovers an interrupted older closeout and retains its active specification', () =>
    Effect.gen(function* () {
      const f = yield* nativeCloseoutFixture(true, 'desktop', 'plan-run');
      const loaded = yield* f.load();
      expect(loaded.spec?.kind).toBe('spec');
      const planState = yield* readNativeWorkflowState(f.config, 'plan-run');
      expect(planState).toBeDefined();
      expect(f.controllerRunId).toBe('plan-run');
      if (f.plan.kind !== 'plan' || f.plan.spec === undefined) return yield* Effect.die('Expected a linked spec.');
      const {root: originalSpec, binding: specBinding} = f.plan.spec;

      const {proposal} = yield* prepare(f);
      const refreshes = closeoutSpanDiagnostics();
      let outputRefreshesBeforeArchive: number | undefined;
      const target = loaded.owned[0];
      const store = f.store;
      let lost = false;
      const interruptedStore = {
        ...store,
        mutateChecked: <E, R>(
          location: Parameters<typeof store.mutateChecked>[0],
          mutations: Parameters<typeof store.mutateChecked>[1],
          check: Effect.Effect<void, E, R>,
        ) =>
          store.mutateChecked(location, mutations, check).pipe(
            Effect.andThen(() => {
              if (!lost && EffectArray.some(mutations, mutation => mutation.type === 'remove' && mutation.uri === target.uri)) {
                lost = true;
                outputRefreshesBeforeArchive =
                  refreshes.snapshot().totals['recall.refreshDerivedLexicalIndex']?.started ?? 0;
                return Effect.fail(
                  ResourceIoFailed.make({
                    uri: target.uri,
                    operation: 'write',
                    message: 'Synthetic lost archive response after commit.',
                    cause: new Error('Synthetic lost archive response after commit.'),
                  }),
                );
              }
              return Effect.void;
            }),
          ),
      };
      const first = yield* commandResult(
        f.closeout('finish').pipe(
          Effect.provideService(ResourceStore, interruptedStore),
          Effect.withTracer(refreshes.tracer),
        ),
      );
      expect(Result.isFailure(first)).toBe(true);
      expect(lost).toBe(true);
      // Output lexical freshness completes once before any owned draft is retired.
      expect(outputRefreshesBeforeArchive).toBe(1);
      // The interrupted archive batch still makes its one bounded cleanup attempt.
      expect(refreshes.snapshot().totals['recall.refreshDerivedLexicalIndex']?.started).toBe(2);
      const interruptedImage = yield* journalImage(f);
      expect(interruptedImage.status).toBe('archiving');

      // Keep the interrupted transaction and model an old admission that included the active spec root.
      const oldDestination = EffectString.replace('/projects/', '/archived/')(originalSpec.uri);
      const legacy = yield* withNativeCloseoutLock(f.config, f.controllerRunId, Effect.gen(function* () {
        const saved = yield* readNativeCloseoutJournal(f.config, f.controllerRunId, decodeJournal);
        if (!saved) return yield* Effect.die('Expected an interrupted closeout.');
        return yield* writeNativeCloseoutJournal(f.config, f.controllerRunId, {
          ...saved.state,
          owned: [...saved.state.owned, {
            ...originalSpec,
            runId: specBinding.runId,
            generation: specBinding.generation,
            bindingId: specBinding.bindingId,
            artifactKey: 'author-root-spec',
            role: 'authoring-root',
            sourceRunId: specBinding.runId,
            operationId: 'legacy-spec-archive',
            destination: oldDestination,
          }],
        }, saved.revision, decodeJournal);
      }));
      yield* withNativeWorkflowLock(f.config, f.controllerRunId, false, Effect.gen(function* () {
        const saved = yield* readNativeWorkflowState(f.config, f.controllerRunId);
        if (!saved?.state.closeoutSave) return yield* Effect.die('Expected an active closeout reservation.');
        const {transactionId, documents, proposal, owned} = legacy.state;
        const intentDigest = sha256HexSync(stableJson({transactionId, plannedDocuments: documents, codeRefs: proposal.architecture.codeRefs, owned}));
        yield* writeNativeWorkflowState(f.config, {
          ...saved.state,
          closeoutSave: {...saved.state.closeoutSave, intentDigest},
        }, saved.revision);
      }));

      const resumed = object(yield* f.closeout('finish'));
      expect(resumed.closeout).toMatchObject({state: 'complete', archived: loaded.owned.length, retainedSpecifications: 1});
      expect(yield* readArtifact(f, originalSpec.uri, specBinding.runId)).toMatchObject({...originalSpec, state: 'active'});
      const complete = yield* journalImage(f);
      expect(complete.status).toBe('complete');
      expect(EffectRecord.keys(complete.archives)).toHaveLength(loaded.owned.length);
      for (const item of loaded.owned) {
        const archive = complete.archives[item.uri];
        expect(archive).toBeDefined();
        const observed = yield* readArtifact(f, archive.uri, item.runId);
        expect(observed).toMatchObject({uri: archive.uri, state: 'archived', memoryId: item.memoryId});
      }

      const behavior = complete.outputs.behavior;
      expect(behavior).toBeDefined();
      const observedBehavior = yield* readArtifact(f, behavior.uri);
      expect(observedBehavior).toMatchObject({uri: behavior.uri, state: 'active', storageKind: 'durable'});
      expect(observedBehavior.body).toContain('Verified behavior');
      expect(yield* relationTargets(f, behavior.uri, stringField(observedBehavior, 'revision'))).toContain(
        complete.outputs.architecture.uri,
      );
      const receiptFile = f.statePath(f.controllerRunId) + '.closeout.json';
      const bytes = yield* f.fs.readFileString(receiptFile);
      const replay = object(yield* f.closeout('finish'));
      expect(replay.closeout).toMatchObject({state: 'complete', archived: loaded.owned.length});
      expect(yield* f.fs.readFileString(receiptFile)).toBe(bytes);
      expect(proposal.phaseEvidence).toHaveLength(1);
    }).pipe(runCloseout),
    windowsCloseoutTimeout,
  );

  // prettier-ignore
  effectIt.effect('recovers a committed final behavior write whose response is lost before receipt save', () =>
    Effect.gen(function* () {
      const f = yield* nativeCloseoutFixture(true);
      const loaded = yield* f.load();
      expect(loaded.spec?.kind).toBe('spec');
      yield* prepare(f);
      const refreshes = closeoutSpanDiagnostics();

      let lost = false;
      let observedReceiptRename = 0;
      let observedRename = 0;
      let closeoutPathMatched = false;
      let observedReceiptPath = '';
      let finalWriteVerified = false;
      let behaviorRevisionChanged = false;
      let observedOperationSuffixes = '';
      const receiptFile = yield* f.fs.realPath(f.statePath(f.controllerRunId) + '.closeout.json');
      const filesystem = f.fs;
      const interceptedFilesystem = {
        ...filesystem,
        rename: (from: string, to: string) =>
          Effect.gen(function* () {
            observedRename++;
            if (EffectString.endsWith('.closeout.json')(to)) observedReceiptPath = to;
            closeoutPathMatched ||= to === receiptFile;
            if (to === receiptFile && !lost) {
              observedReceiptRename++;
              const decodeReceipt = (bytes: Uint8Array) =>
                Effect.promise(async () => {
                  const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
                  const value: unknown = JSON.parse(
                    Effect2.pipe(text, EffectString.includes('threadnote-native-closeout-state-gzip-v1'))
                      ? await decodeBoundedWorkflowJson(text, 'threadnote-native-closeout-state-gzip-v1')
                      : text,
                  );
                  return object(value);
                });
              const previous = yield* decodeReceipt(yield* filesystem.readFile(receiptFile));
              const proposed = yield* decodeReceipt(yield* filesystem.readFile(from));
              const workflow = yield* readNativeWorkflowState(f.config, f.controllerRunId);
              finalWriteVerified =
                 EffectOption.getOrUndefined(EffectOption.map(EffectOption.fromNullishOr(workflow?.state.operations), __effectArrayReceiver => EffectArray.some(__effectArrayReceiver, (__effectArrayValue) => !!((operation =>
                    Effect2.pipe(operation.intent.operationId, EffectString.endsWith('-behavior-final')) && operation.status === 'verified')(__effectArrayValue)))))  ?? false;
              observedOperationSuffixes =
                 EffectOption.getOrUndefined(EffectOption.map(EffectOption.fromNullishOr(EffectOption.getOrUndefined(EffectOption.map(EffectOption.fromNullishOr(workflow?.state.operations), __effectArrayReceiver => EffectArray.map(__effectArrayReceiver, operation => `${EffectArray.join(Effect2.pipe(operation.intent.operationId, EffectString.split('-')).slice(-2), '-')}:${operation.status}`)))), __effectArrayJoinReceiver => EffectArray.join(__effectArrayJoinReceiver, ','))) ?? '';
              const proposedOutputs = proposed.outputs === undefined ? undefined : object(proposed.outputs);
              const previousOutputs = previous.outputs === undefined ? undefined : object(previous.outputs);
              const proposedBehavior = proposedOutputs?.behavior === undefined ? undefined : object(proposedOutputs.behavior);
              const previousBehavior = previousOutputs?.behavior === undefined ? undefined : object(previousOutputs.behavior);
              const changedBehaviorRevision =
                typeof proposedBehavior?.revision === 'string' && proposedBehavior.revision !== previousBehavior?.revision;
              behaviorRevisionChanged = changedBehaviorRevision;
              if (finalWriteVerified && changedBehaviorRevision) {
                lost = true;
                return yield* PlatformError.systemError({
                  _tag: 'Unknown',
                  module: 'FileSystem',
                  method: 'rename',
                  pathOrDescriptor: to,
                  description: 'Synthetic interrupted receipt commit after verified final behavior write.',
                });
              }
            }
            return yield* filesystem.rename(from, to);
          }),
      };
      const first = yield* commandResult(
        f.closeout('finish').pipe(
          Effect.provideService(FileSystem.FileSystem, interceptedFilesystem),
          Effect.withTracer(refreshes.tracer),
        ),
      );
      if (!lost)
        throw new Error(
          `Receipt fault not reached: expected=${receiptFile}, observed=${observedReceiptPath}, renames=${observedRename}, matched=${observedReceiptRename}, path=${closeoutPathMatched}, verified=${finalWriteVerified}, behaviorChanged=${behaviorRevisionChanged}, operations=${observedOperationSuffixes}.`,
        );
      expect(Result.isFailure(first)).toBe(true);
      expect(lost).toBe(true);
      // A lost output receipt flushes committed output invalidations once during cleanup.
      expect(refreshes.snapshot().totals['recall.refreshDerivedLexicalIndex']?.started).toBe(1);
      yield* assertOwnedState(f, loaded.owned, 'active');
      const interrupted = yield* journalImage(f);
      expect(interrupted.status).toBe('prepared');

      const retry = yield* commandResult(f.closeout('finish'));
      if (Result.isFailure(retry)) {
        const failure = object(retry.failure);
        throw new Error(`Same-intent retry failed with ${String(failure.code ?? failure._tag ?? 'unknown')}.`);
      }
      const resumed = object(retry.success);
      expect(resumed.closeout).toMatchObject({state: 'complete', archived: loaded.owned.length});
      const complete = yield* journalImage(f);
      expect(EffectRecord.keys(complete.archives)).toHaveLength(loaded.owned.length);
      for (const item of loaded.owned) {
        const archive = complete.archives[item.uri];
        expect(archive).toBeDefined();
        expect(yield* readArtifact(f, archive.uri, item.runId)).toMatchObject({
          uri: archive.uri,
          state: 'archived',
          memoryId: item.memoryId,
        });
      }
      const behavior = complete.outputs.behavior;
      expect(behavior).toBeDefined();
      const observedBehavior = yield* readArtifact(f, behavior.uri);
      expect(observedBehavior).toMatchObject({uri: behavior.uri, state: 'active', storageKind: 'durable'});
      expect(observedBehavior.body).toContain('Verified behavior');
      expect(yield* relationTargets(f, behavior.uri, stringField(observedBehavior, 'revision'))).toContain(
        complete.outputs.architecture.uri,
      );
      const bytes = yield* f.fs.readFileString(receiptFile);
      const replay = object(yield* f.closeout('finish'));
      expect(replay.closeout).toMatchObject({state: 'complete', archived: loaded.owned.length});
      expect(yield* f.fs.readFileString(receiptFile)).toBe(bytes);
    }).pipe(runCloseout),
    {timeout: 120_000},
  );
});
