import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Clock, Effect, FileSystem, Layer, Option, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import {
  captureTypeScriptBasisProof,
  makeProvenTypeScriptBasis,
  typeScriptBasisProofHolds,
} from '../../src/semantic/typescript_basis_proof.js';

const gitIo = CommandExecutor.layer.pipe(
  Layer.provideMerge(
    SystemInfo.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          BunServices.layer,
          BunFileSystem.layer,
          BunPath.layer,
          cryptoLayer,
          Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'semantic-typescript-basis-proof-test.ts'}),
          Layer.succeed(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
        ),
      ),
    ),
  ),
);
const live = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
    Effect.provide(gitIo),
    TestClock.withLive,
  );

/** A Git repository whose files are old enough that a snapshot of it is not racy. */
const repository = Effect.fn('test.proofRepository')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-proof-'}));
  const git = (...args: string[]) => runCommandEffect('git', ['-C', root, ...args], {timeoutMs: 60_000});
  const file = (name: string) => path.join(root, name);
  yield* git('init', '-q', '-b', 'main');
  yield* git('config', 'user.email', 'test@example.com');
  yield* git('config', 'user.name', 'Test');
  yield* fs.writeFileString(file('.gitignore'), 'ignored/\n');
  yield* fs.writeFileString(file('tsconfig.json'), '{"compilerOptions":{}}');
  yield* fs.makeDirectory(file('src'));
  yield* fs.writeFileString(file('src/a.ts'), 'export const a = 1;\n');
  yield* git('add', '-A');
  yield* git('commit', '-q', '-m', 'one');
  /** Moves every worktree timestamp into the past, so a snapshot made now is not racy. */
  const age = Effect.fn('test.age')(function* (
    directory: string,
  ): Effect.fn.Return<void, unknown, FileSystem.FileSystem> {
    const past = Number(yield* Clock.currentTimeMillis) / 1000 - 60;
    for (const name of yield* fs.readDirectory(directory)) {
      if (name === '.git') continue;
      const entry = path.join(directory, name);
      if ((yield* fs.stat(entry)).type === 'Directory') yield* age(entry);
      yield* fs.utimes(entry, past, past);
    }
    yield* fs.utimes(directory, past, past);
  });
  yield* age(root);
  return {root, git, file, fs, age};
});

effectIt.effect(
  'holds for an untouched tree and fails for every change the project basis reads',
  () =>
    live(
      Effect.gen(function* () {
        const {root, git, file, fs, age} = yield* repository();
        const capture = Effect.gen(function* () {
          yield* age(root);
          const proof = yield* captureTypeScriptBasisProof(root);
          if (Option.isNone(proof)) throw new Error('expected a proof');
          expect(yield* typeScriptBasisProofHolds(proof.value)).toBe(true);
          return proof.value;
        });
        // Ignored paths are not part of the basis and may change freely.
        yield* fs.makeDirectory(file('ignored'));
        const baseline = yield* capture;
        yield* fs.writeFileString(file('ignored/out.js'), 'x');
        expect(yield* typeScriptBasisProofHolds(baseline)).toBe(true);
        const changes: readonly (readonly [string, Effect.Effect<unknown, unknown, FileSystem.FileSystem>])[] = [
          // The same size with new content: only the timestamps tell.
          ['edit a tracked file', fs.writeFileString(file('src/a.ts'), 'export const a = 2;\n')],
          [
            'edit the project configuration',
            fs.writeFileString(file('tsconfig.json'), '{"compilerOptions":{"strict":1}}'),
          ],
          ['add an untracked file', fs.writeFileString(file('src/b.ts'), 'export const b = 1;\n')],
          [
            'add a file to a new directory',
            fs.makeDirectory(file('lib')).pipe(Effect.andThen(fs.writeFileString(file('lib/c.ts'), 'x'))),
          ],
          ['remove a tracked file', fs.remove(file('src/a.ts'))],
          ['edit an ignore file', fs.writeFileString(file('.gitignore'), 'ignored/\nout/\n')],
        ];
        for (const [name, change] of changes) {
          const proof = yield* capture;
          yield* change;
          expect(yield* typeScriptBasisProofHolds(proof), name).toBe(false);
          yield* git('checkout', '-q', '--', '.');
          yield* git('clean', '-fdq', '-e', 'ignored');
        }
        // A branch switch and a new commit move HEAD and its ref.
        const onMain = yield* capture;
        yield* git('checkout', '-q', '-b', 'other');
        expect(yield* typeScriptBasisProofHolds(onMain)).toBe(false);
        const onOther = yield* capture;
        yield* git('commit', '-q', '--allow-empty', '-m', 'two');
        expect(yield* typeScriptBasisProofHolds(onOther)).toBe(false);
      }),
    ),
  60000,
);

effectIt.effect(
  'fails when a symlink target changes or the index is rewritten',
  () =>
    live(
      Effect.gen(function* () {
        const {root, git, file, fs, age} = yield* repository();
        const outside = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-proof-target-'}));
        yield* fs.writeFileString(`${outside}/target.ts`, 'export const t = 1;\n');
        yield* fs.symlink(`${outside}/target.ts`, file('link.ts'));
        yield* age(root);
        // `utimes` follows a link; the link's own timestamp is moved with `touch -h`.
        yield* runCommandEffect('touch', ['-h', '-t', '200001010000', file('link.ts')], {timeoutMs: 60_000});
        const linked = yield* captureTypeScriptBasisProof(root);
        if (Option.isNone(linked)) throw new Error('expected a proof');
        expect(yield* typeScriptBasisProofHolds(linked.value)).toBe(true);
        yield* fs.writeFileString(`${outside}/target.ts`, 'export const t = 2;\n');
        expect(yield* typeScriptBasisProofHolds(linked.value)).toBe(false);
        yield* fs.remove(file('link.ts'));
        yield* age(root);
        const plain = yield* captureTypeScriptBasisProof(root);
        if (Option.isNone(plain)) throw new Error('expected a proof');
        yield* git('add', '-A');
        yield* git('update-index', '--chmod=+x', 'src/a.ts');
        expect(yield* typeScriptBasisProofHolds(plain.value)).toBe(false);
      }),
    ),
  60000,
);

effectIt.effect(
  'gives no proof for a tree changed in the last seconds or one that holds another repository',
  () =>
    live(
      Effect.gen(function* () {
        const {root, file, fs, age} = yield* repository();
        yield* fs.writeFileString(file('src/new.ts'), 'export const n = 1;\n');
        expect(Option.isNone(yield* captureTypeScriptBasisProof(root))).toBe(true);
        yield* age(root);
        expect(Option.isSome(yield* captureTypeScriptBasisProof(root))).toBe(true);
        const nested = file('vendor/lib');
        yield* fs.makeDirectory(nested, {recursive: true});
        yield* runCommandEffect('git', ['-C', nested, 'init', '-q'], {timeoutMs: 60_000});
        yield* age(root);
        expect(Option.isNone(yield* captureTypeScriptBasisProof(root))).toBe(true);
        expect(Option.isNone(yield* captureTypeScriptBasisProof(file('src')))).toBe(true);
      }),
    ),
  60000,
);

effectIt.effect(
  'computes the basis once while the proof holds and again after a change or for another worktree',
  () =>
    live(
      Effect.gen(function* () {
        const {root, file, fs, age} = yield* repository();
        const other = yield* repository();
        const proven = yield* makeProvenTypeScriptBasis(yield* CommandExecutor);
        let computed = 0;
        const compute = Effect.sync(() => `digest-${++computed}`);
        expect(yield* proven(root, compute)).toBe('digest-1');
        expect(yield* proven(root, compute)).toBe('digest-1');
        // Another worktree never receives the held basis.
        expect(yield* proven(other.root, compute)).toBe('digest-2');
        expect(yield* proven(root, compute)).toBe('digest-3');
        yield* fs.writeFileString(file('src/a.ts'), 'export const a = 2;\n');
        yield* age(root);
        expect(yield* proven(root, compute)).toBe('digest-4');
        expect(yield* proven(root, compute)).toBe('digest-4');
      }),
    ),
  60000,
);
