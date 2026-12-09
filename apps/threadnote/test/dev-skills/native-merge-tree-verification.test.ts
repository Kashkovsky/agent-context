import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, Record as EffectRecord, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {runCommandEffect} from '@threadnote/platform/command';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {StandaloneBrokerLayer} from '../../src/effect/runtime-bootstrap.js';
import {verifyNativeMergeTreeOnAdvancedBase} from '../../src/workflow_automation/cycle_delivery.js';

const run = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(provideTestLayer(StandaloneBrokerLayer), TestClock.withLive);
const lines = (count: number, edits: Readonly<Record<number, string>> = {}) =>
  EffectArray.join(
    EffectArray.makeBy(count, index => edits[index] ?? `export const line${index} = ${index};`),
    '\n',
  ) + '\n';
const pr = 'export const line2 = "pr";';
const main = 'export const line15 = "main";';

describe('native merge tree verification', () => {
  effectIt.effect('accepts a squash merge whose target also changed a PR file and refuses altered PR changes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-merge-tree-'});
      const git = (args: readonly string[]) =>
        runCommandEffect('git', [
          '--no-optional-locks',
          '-C',
          repo,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          ...args,
        ]).pipe(Effect.map(result => EffectString.trim(result.stdout)));
      const commit = (files: Readonly<Record<string, string>>, message: string) =>
        Effect.gen(function* () {
          for (const [name, body] of EffectRecord.toEntries(files))
            yield* fs.writeFileString(path.join(repo, name), body);
          yield* git(['add', '--all']);
          yield* git(['commit', '--allow-empty', '-m', message]);
          return yield* git(['rev-parse', 'HEAD']);
        });
      yield* git(['init', '--initial-branch=main']);
      yield* commit({'shared.ts': lines(20), 'other.ts': lines(3)}, 'Base');
      yield* git(['checkout', '-b', 'feature']);
      const head = yield* commit({'shared.ts': lines(20, {2: pr})}, 'PR change');
      yield* git(['checkout', 'main']);
      // The target changes the PR file away from the PR hunk, and one file outside the PR.
      const target = yield* commit({'shared.ts': lines(20, {15: main}), 'other.ts': lines(4)}, 'Target change');
      const squash = (files: Readonly<Record<string, string>>, message: string) =>
        Effect.gen(function* () {
          yield* git(['checkout', '--detach', target]);
          return yield* commit(files, message);
        });
      const verify = (mergeCommit: string) =>
        verifyNativeMergeTreeOnAdvancedBase(repo, head, mergeCommit).pipe(Effect.result);
      expect((yield* verify(yield* squash({'shared.ts': lines(20, {2: pr, 15: main})}, 'Exact squash')))._tag).toBe(
        'Success',
      );
      for (const [files, reason] of [
        [{'shared.ts': lines(20, {2: 'export const line2 = "other";', 15: main})}, 'altered PR line'],
        [{'shared.ts': lines(20, {2: pr, 7: 'export const line7 = "extra";', 15: main})}, 'extra PR-file change'],
        [{'shared.ts': lines(20, {2: 'export const line2 =  "pr";', 15: main})}, 'whitespace change'],
        [{'shared.ts': lines(20, {2: pr, 15: main}), 'other.ts': lines(5)}, 'non-PR path'],
      ] as const)
        expect(yield* verify(yield* squash(files, reason)), reason).toMatchObject({
          _tag: 'Failure',
          failure: {code: 'pr-source-mismatch'},
        });
    }).pipe(run),
  );
});
