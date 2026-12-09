import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, Record as EffectRecord, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {runCommandEffect} from '@threadnote/platform/command';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {StandaloneBrokerLayer} from '../../src/effect/runtime-bootstrap.js';
import {verifyNativeMergeTreeOnAdvancedBase} from '../../src/workflow_automation/cycle_delivery.js';

type Files = Readonly<Record<string, string | Uint8Array>>;
const run = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(provideTestLayer(StandaloneBrokerLayer), TestClock.withLive);
const lines = (count: number, edits: Readonly<Record<number, string>> = {}) =>
  EffectArray.join(
    EffectArray.makeBy(count, index => edits[index] ?? `export const line${index} = ${index};`),
    '\n',
  ) + '\n';
const added = 'export const added = true;';
// The PR inserts one line after line 2; the target changes line 15 of the same file.
const pr = {2: `export const line2 = 2;\n${added}`};
const main = {15: 'export const line15 = "main";'};

/** Build base, PR head and an advanced target in a new repository; squash() commits a merge on the target. */
const scenario = (baseFiles: Files, prFiles: Files, targetFiles: Files, earlyMainFiles?: Files) =>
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
    const commit = (files: Files, message: string) =>
      Effect.gen(function* () {
        for (const [name, body] of EffectRecord.toEntries(files))
          yield* typeof body === 'string'
            ? fs.writeFileString(path.join(repo, name), body)
            : fs.writeFile(path.join(repo, name), body);
        yield* git(['add', '--all']);
        yield* git(['commit', '--allow-empty', '-m', message]);
        return yield* git(['rev-parse', 'HEAD']);
      });
    yield* git(['init', '--initial-branch=main']);
    yield* commit(baseFiles, 'Base');
    yield* git(['checkout', '-b', 'feature']);
    let head = yield* commit(prFiles, 'PR change');
    yield* git(['checkout', 'main']);
    if (earlyMainFiles) {
      // The PR head later merges main into the branch, then main moves again before the squash.
      yield* commit(earlyMainFiles, 'Early main change');
      yield* git(['checkout', 'feature']);
      yield* git(['merge', '--no-ff', '-m', 'Merge main', 'main']);
      head = yield* git(['rev-parse', 'HEAD']);
      yield* git(['checkout', 'main']);
    }
    const target = yield* commit(targetFiles, 'Target change');
    const verifySquash = (files: Files) =>
      Effect.gen(function* () {
        yield* git(['checkout', '--detach', target]);
        const merge = yield* commit(files, 'Squash');
        return yield* verifyNativeMergeTreeOnAdvancedBase(repo, head, merge).pipe(Effect.result);
      });
    return verifySquash;
  });

describe('native merge tree verification', () => {
  effectIt.effect('accepts a squash merge whose target also changed a PR file and refuses altered PR changes', () =>
    Effect.gen(function* () {
      const verifySquash = yield* scenario(
        {'shared.ts': lines(20), 'other.ts': lines(3)},
        {'shared.ts': lines(20, pr)},
        // The target also changes one file outside the PR.
        {'shared.ts': lines(20, main), 'other.ts': lines(4)},
      );
      expect((yield* verifySquash({'shared.ts': lines(20, {...pr, ...main})}))._tag).toBe('Success');
      for (const [files, reason] of [
        [{'shared.ts': lines(20, {2: 'export const line2 = 2;\nexport const added = false;', ...main})}, 'altered'],
        [{'shared.ts': lines(20, {10: `export const line10 = 10;\n${added}`, ...main})}, 'moved PR line'],
        [{'shared.ts': lines(20, {...pr, 7: 'export const line7 = "extra";', ...main})}, 'extra PR-file change'],
        [{'shared.ts': lines(20, {2: `export const line2 = 2;\n${added} `, ...main})}, 'whitespace change'],
        [{'shared.ts': lines(20, {...pr, ...main}), 'other.ts': lines(5)}, 'non-PR path'],
      ] as const)
        expect(yield* verifySquash(files), reason).toMatchObject({
          _tag: 'Failure',
          failure: {code: 'pr-source-mismatch'},
        });
    }).pipe(run),
  );

  effectIt.effect('accepts a squash of a PR head that merged main when main moved again before the squash', () =>
    Effect.gen(function* () {
      const verifySquash = yield* scenario(
        {'shared.ts': lines(20), 'other.ts': lines(3), 'early.ts': lines(3)},
        {'shared.ts': lines(20, pr)},
        {'shared.ts': lines(20, main)},
        {'early.ts': lines(4)},
      );
      expect((yield* verifySquash({'shared.ts': lines(20, {...pr, ...main}), 'early.ts': lines(4)}))._tag).toBe(
        'Success',
      );
      expect(yield* verifySquash({'shared.ts': lines(20, main), 'early.ts': lines(4)})).toMatchObject({
        _tag: 'Failure',
        failure: {code: 'pr-source-mismatch'},
      });
    }).pipe(run),
  );

  effectIt.effect('refuses a changed non-UTF-8 byte that text decoding would hide', () =>
    Effect.gen(function* () {
      const latin = (first: number, last: string) =>
        new Uint8Array([0x63, 0x61, 0x66, first, 0x0a, 0x78, 0x0a, 0x78, 0x0a, ...new TextEncoder().encode(last)]);
      const verifySquash = yield* scenario(
        {'latin.txt': latin(0x65, 'x\n')},
        {'latin.txt': latin(0xe9, 'x\n')},
        {'latin.txt': latin(0x65, 'main\n')},
      );
      expect(yield* verifySquash({'latin.txt': latin(0xe8, 'main\n')})).toMatchObject({
        _tag: 'Failure',
        failure: {code: 'pr-source-mismatch'},
      });
    }).pipe(run),
  );
});
