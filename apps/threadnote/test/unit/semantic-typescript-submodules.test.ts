import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import {Effect, FileSystem, Layer, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {semanticTreeDigest, semanticTypeScriptProjectDigest} from '../../src/semantic/fingerprint.js';
import {maximumRepositoryDepth} from '../../src/semantic/git_index_digest.js';

const gitIo = CommandExecutor.layer.pipe(
  Layer.provideMerge(
    SystemInfo.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          BunServices.layer,
          cryptoLayer,
          Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'semantic-typescript-submodules-test.ts'}),
          Layer.succeed(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
        ),
      ),
    ),
  ),
);
const run = Effect.fn('test.submodules.run')(function* (directory: string, ...args: string[]) {
  const result = yield* runCommandEffect(
    'git',
    [
      '-C',
      directory,
      '-c',
      'protocol.file.allow=always',
      '-c',
      'core.autocrlf=false',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.test',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {timeoutMs: 60_000},
  );
  return EffectString.trim(result.stdout);
});
/** A repository with one commit, so it can be a submodule source. */
const repository = Effect.fn('test.submodules.repository')(function* (directory: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(directory, {recursive: true});
  yield* run(directory, 'init', '-q');
  yield* fs.writeFileString(path.join(directory, `${name}.ts`), `export const ${name} = 1;\n`);
  yield* run(directory, 'add', '-A');
  yield* run(directory, 'commit', '-q', '-m', name);
});
/** A superproject with one initialized submodule `lib` and one nested repository `nested`. */
const superproject = Effect.fn('test.submodules.superproject')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-submodules-'}));
  const root = path.join(base, 'root');
  yield* repository(path.join(base, 'source'), 'lib');
  yield* repository(root, 'main');
  yield* fs.writeFileString(path.join(root, 'tsconfig.json'), '{"compilerOptions":{}}');
  yield* run(root, 'submodule', 'add', '-q', path.join(base, 'source'), 'lib');
  yield* run(root, 'add', '-A');
  yield* run(root, 'commit', '-q', '-m', 'add submodule');
  yield* repository(path.join(root, 'nested'), 'inner');
  return {base, root, file: (name: string) => path.join(root, name), git: (...args: string[]) => run(root, ...args)};
});
describe('TypeScript project basis of a repository with submodules', () => {
  effectIt.effect(
    'uses the index basis, and a submodule commit or dirty file and a nested edit change it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {root, file} = yield* superproject();
        let current = yield* semanticTypeScriptProjectDigest(root);
        // The walk would hash every file; the index basis is its own format.
        expect(current).not.toBe(yield* semanticTreeDigest(root, true));
        const expectDigest = (changed: boolean) =>
          Effect.gen(function* () {
            const next = yield* semanticTypeScriptProjectDigest(root);
            if (changed) expect(next).not.toBe(current);
            else expect(next).toBe(current);
            current = next;
          });
        yield* expectDigest(false);
        yield* fs.writeFileString(file('lib/lib.ts'), 'export const lib = 2;\n');
        yield* expectDigest(true);
        yield* run(file('lib'), 'commit', '-q', '-am', 'edit');
        yield* expectDigest(true);
        // Another commit with the same tree moves only the checked-out HEAD.
        yield* run(file('lib'), 'commit', '-q', '--allow-empty', '-m', 'empty');
        yield* expectDigest(true);
        yield* fs.writeFileString(file('lib/extra.ts'), 'export const extra = 1;\n');
        yield* expectDigest(true);
        yield* fs.writeFileString(file('nested/inner.ts'), 'export const inner = 2;\n');
        yield* expectDigest(true);
        yield* fs.writeFileString(file('nested/more.ts'), 'export const more = 1;\n');
        yield* expectDigest(true);
        yield* expectDigest(false);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    120000,
  );
  effectIt.effect(
    'records only the commit of an uninitialized submodule',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const {base, root} = yield* superproject();
        const clone = path.join(base, 'clone');
        yield* run(base, 'clone', '-q', root, clone);
        expect(yield* fs.readDirectory(path.join(clone, 'lib'))).toEqual([]);
        const digest = yield* semanticTypeScriptProjectDigest(clone);
        expect(digest).not.toBe(yield* semanticTreeDigest(clone, true));
        const moved = EffectString.repeat(40)('1');
        yield* run(clone, 'update-index', '--cacheinfo', `160000,${moved},lib`);
        expect(yield* semanticTypeScriptProjectDigest(clone)).not.toBe(digest);
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    120000,
  );
  effectIt.effect(
    'refuses a repository nested deeper than the bound and names it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const {root} = yield* superproject();
        const names = Array.from({length: maximumRepositoryDepth + 2}, (_, index) => `n${index}`);
        let directory = root;
        for (const name of names) {
          directory = path.join(directory, name);
          yield* fs.makeDirectory(directory);
          yield* run(directory, 'init', '-q');
        }
        expect(yield* semanticTypeScriptProjectDigest(root).pipe(Effect.flip)).toMatchObject({
          code: 'capacity',
          preparationDiagnostic: {
            reason: 'repository-nesting-over-limit',
            relativePath: EffectArray.join(names.slice(0, maximumRepositoryDepth + 1), '/'),
          },
        });
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    120000,
  );
  effectIt.effect(
    'refuses a submodule path that is a link, and a repository that reuses another Git directory',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const {base, root, file} = yield* superproject();
        // A repository outside the root, linked in place of the submodule.
        yield* repository(path.join(base, 'outside'), 'outside');
        yield* fs.remove(file('lib'), {recursive: true});
        yield* fs.symlink(path.join(base, 'outside'), file('lib'));
        expect(yield* semanticTypeScriptProjectDigest(root).pipe(Effect.flip)).toMatchObject({
          code: 'prerequisite',
          preparationDiagnostic: {reason: 'symlink-not-allowed', relativePath: 'lib'},
        });
        yield* fs.remove(file('lib'));
        yield* run(root, 'submodule', 'update', '-q', '--init', '--', 'lib');
        // A nested directory whose `.git` file names the root's own Git directory is a cycle.
        yield* fs.remove(file('nested/.git'), {recursive: true});
        yield* fs.writeFileString(file('nested/.git'), `gitdir: ${file('.git')}\n`);
        expect(yield* semanticTypeScriptProjectDigest(root).pipe(Effect.flip)).toMatchObject({
          code: 'rejected',
          preparationDiagnostic: {reason: 'repository-repeated', relativePath: 'nested'},
        });
      }).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
        Effect.provide(gitIo),
        TestClock.withLive,
      ),
    120000,
  );
});
