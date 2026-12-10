import {spawnSync} from 'node:child_process';
import {createServer} from 'node:net';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, Path, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import {expect, vi} from 'vitest';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import * as PlatformSystem from '@threadnote/platform/system';
import {SystemInfo} from '@threadnote/platform/system';
import {
  semanticTypeScriptProjectDigest,
  typeScriptConfigurationHasExtendsCycle,
} from '../../src/semantic/fingerprint.js';
import {LspFault, ProjectPreparationDiagnostic} from '../../src/semantic/lsp_transport.js';

const gitIo = CommandExecutor.layer.pipe(
  Layer.provideMerge(
    SystemInfo.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          BunServices.layer,
          BunFileSystem.layer,
          BunPath.layer,
          cryptoLayer,
          Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'semantic-typescript-digest-diagnostics-test.ts'}),
          Layer.succeed(ChildEnvironmentPolicy, {sanitizeExternal: env => env, preserveIntendedChild: env => env}),
        ),
      ),
    ),
  ),
);
/** A temporary Git repository with one TypeScript configuration and one tracked source file. */
const repository = Effect.fn('test.repository')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'semantic-diagnostics-'}));
  const git = (...args: string[]) => runCommandEffect('git', ['-C', root, ...args], {timeoutMs: 60_000});
  const file = (name: string) => path.join(root, name);
  yield* git('init', '-q');
  yield* git('config', 'core.autocrlf', 'false');
  yield* fs.writeFileString(file('tsconfig.json'), '{"compilerOptions":{}}');
  yield* fs.writeFileString(file('a.ts'), 'export const a = 1;\n');
  yield* git('add', '-A');
  return {root, git, file, fs};
});
/** The project-basis diagnostic of a refused digest. It must never carry an absolute path. */
const refusal = (root: string) =>
  semanticTypeScriptProjectDigest(root).pipe(
    Effect.flip,
    Effect.map(error => {
      if (!Schema.is(LspFault)(error)) throw new Error('expected an LspFault');
      const diagnostic = error.preparationDiagnostic;
      if (!Schema.is(ProjectPreparationDiagnostic)(diagnostic)) throw new Error('expected a project diagnostic');
      expect(JSON.stringify(diagnostic)).not.toContain(root);
      return diagnostic;
    }),
  );
const live = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.scoped,
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Real Git and filesystem test entrypoint.
    Effect.provide(gitIo),
    TestClock.withLive,
  );

effectIt.effect('stays ready for entries Git itself treats as absent or never lists', () =>
  live(
    Effect.gen(function* () {
      const {root, git, file, fs} = yield* repository();
      yield* fs.writeFileString(file('b.ts'), 'export const b = 1;\n');
      yield* fs.writeFileString(file('c.ts'), 'export const c = 1;\n');
      yield* git('add', '-A');
      expect(yield* semanticTypeScriptProjectDigest(root)).toMatch(/^[0-9a-f]{64}$/u);
      // A tracked file deleted in the worktree.
      yield* fs.remove(file('a.ts'));
      expect(yield* semanticTypeScriptProjectDigest(root)).toMatch(/^[0-9a-f]{64}$/u);
      // A skip-worktree entry that sparse checkout removed from the worktree.
      yield* git('update-index', '--skip-worktree', 'b.ts');
      yield* fs.remove(file('b.ts'));
      expect(yield* semanticTypeScriptProjectDigest(root)).toMatch(/^[0-9a-f]{64}$/u);
      // A named pipe and a socket are never listed as untracked files.
      expect(spawnSync('mkfifo', [file('queue')]).status).toBe(0);
      const server = createServer();
      yield* Effect.promise(() => new Promise<void>(resolve => server.listen(file('s.sock'), resolve))).pipe(
        Effect.ensuring(Effect.sync(() => server.close())),
      );
      expect(yield* semanticTypeScriptProjectDigest(root)).toMatch(/^[0-9a-f]{64}$/u);
    }),
  ),
);

effectIt.effect('stays ready when a sparse checkout removed tracked files', () =>
  live(
    Effect.gen(function* () {
      const {root, git, file, fs} = yield* repository();
      yield* fs.makeDirectory(file('packages/a'), {recursive: true});
      yield* fs.makeDirectory(file('packages/b'), {recursive: true});
      yield* fs.writeFileString(file('packages/a/index.ts'), 'export {};\n');
      yield* fs.writeFileString(file('packages/b/index.ts'), 'export {};\n');
      yield* git('add', '-A');
      yield* git('sparse-checkout', 'set', '--no-cone', '/*', '!/packages/b/');
      expect(yield* fs.exists(file('packages/b/index.ts'))).toBe(false);
      expect(yield* semanticTypeScriptProjectDigest(root)).toMatch(/^[0-9a-f]{64}$/u);
    }),
  ),
);

effectIt.effect('treats a tracked path Git cannot reach as absent, not as a refusal', () =>
  live(
    Effect.gen(function* () {
      const {root} = yield* repository();
      const realLstat = PlatformSystem.runtimeLstat;
      for (const code of ['ENAMETOOLONG', 'ELOOP']) {
        const spy = vi
          .spyOn(PlatformSystem, 'runtimeLstat')
          .mockImplementation(async target =>
            target === `${root}/a.ts` ? Promise.reject(Object.assign(new Error('x'), {code})) : realLstat(target),
          );
        const digest = yield* semanticTypeScriptProjectDigest(root).pipe(
          Effect.ensuring(Effect.sync(() => spy.mockRestore())),
        );
        expect(digest).toMatch(/^[0-9a-f]{64}$/u);
      }
    }),
  ),
);

effectIt.effect('names the entry, step and error code when a file cannot be read', () =>
  live(
    Effect.gen(function* () {
      const {root, file, fs} = yield* repository();
      yield* fs.writeFileString(file('secret.ts'), 'export {};\n');
      yield* fs.chmod(file('secret.ts'), 0o000);
      expect(yield* refusal(root)).toMatchObject({
        reason: 'permission-denied',
        relativePath: 'secret.ts',
        step: 'git-index',
        cause: 'EACCES',
      });
      // A name that does not fit the wire path schema is flagged instead of silently dropped.
      yield* fs.remove(file('secret.ts'), {force: true});
      yield* fs.writeFileString(file('odd:name.ts'), 'export {};\n');
      yield* fs.chmod(file('odd:name.ts'), 0o000);
      const odd = yield* refusal(root);
      expect(odd).toMatchObject({reason: 'permission-denied', pathOmitted: true, step: 'git-index'});
      expect(odd.relativePath).toBeUndefined();
    }),
  ),
);

effectIt.effect('keeps the error code of a failed lstat that is not an absent path', () =>
  live(
    Effect.gen(function* () {
      const {root} = yield* repository();
      const realLstat = PlatformSystem.runtimeLstat;
      const spy = vi
        .spyOn(PlatformSystem, 'runtimeLstat')
        .mockImplementation(async target =>
          target === `${root}/a.ts`
            ? Promise.reject(Object.assign(new Error('x'), {code: 'EMFILE'}))
            : realLstat(target),
        );
      const diagnostic = yield* refusal(root).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())));
      expect(diagnostic).toMatchObject({
        reason: 'unreadable',
        relativePath: 'a.ts',
        step: 'git-index',
        cause: 'EMFILE',
      });
    }),
  ),
);

effectIt.effect('a broken configuration outside the project does not block it, and one inside is named', () =>
  live(
    Effect.gen(function* () {
      const {root, git, file, fs} = yield* repository();
      yield* fs.makeDirectory(file('pkg-a'));
      yield* fs.makeDirectory(file('pkg-b/sub'), {recursive: true});
      yield* fs.writeFileString(file('pkg-a/tsconfig.json'), '{"compilerOptions":{}}');
      yield* fs.writeFileString(file('pkg-a/index.ts'), 'export {};\n');
      // pkg-b/tsconfig.json does not exist.
      yield* fs.writeFileString(file('pkg-b/sub/tsconfig.json'), '{"extends":"../tsconfig.json"}');
      yield* git('add', '-A');
      const closure = (selected: string) =>
        typeScriptConfigurationHasExtendsCycle(root, file(selected)).pipe(Effect.flip);
      const before = yield* semanticTypeScriptProjectDigest(root);
      expect(before).toMatch(/^[0-9a-f]{64}$/u);
      expect(yield* typeScriptConfigurationHasExtendsCycle(root, file('pkg-a/tsconfig.json'))).toBe(false);
      expect(yield* closure('pkg-b/sub/tsconfig.json')).toMatchObject({
        preparationDiagnostic: {
          reason: 'configuration-unresolved-extends',
          relativePath: 'pkg-b/sub/tsconfig.json',
          step: 'configuration',
        },
      });
      // A change to a configuration still changes the basis.
      yield* fs.writeFileString(file('pkg-b/sub/tsconfig.json'), '{"compilerOptions":{"strict":true}}');
      expect(yield* semanticTypeScriptProjectDigest(root)).not.toBe(before);
      // Inside the project's own closure the missing target is named.
      yield* fs.writeFileString(file('pkg-a/tsconfig.json'), '{"extends":"./base.json"}');
      expect(yield* closure('pkg-a/tsconfig.json')).toMatchObject({
        preparationDiagnostic: {reason: 'configuration-unresolved-extends', relativePath: 'pkg-a/tsconfig.json'},
      });
      yield* fs.writeFileString(file('pkg-a/tsconfig.json'), '{"references":[{"path":"./gone"}]}');
      expect(yield* closure('pkg-a/tsconfig.json')).toMatchObject({
        preparationDiagnostic: {reason: 'configuration-unresolved-reference', relativePath: 'pkg-a/tsconfig.json'},
      });
      yield* fs.writeFileString(file('pkg-a/tsconfig.json'), '{ not json');
      expect(yield* semanticTypeScriptProjectDigest(root)).toMatch(/^[0-9a-f]{64}$/u);
    }),
  ),
);

effectIt.effect('treats a tracked symlink loop as a missing target and names a missing root by step', () =>
  live(
    Effect.gen(function* () {
      const {root, git, file, fs} = yield* repository();
      yield* fs.symlink('loop', file('loop'));
      yield* git('add', '-A');
      expect(yield* semanticTypeScriptProjectDigest(root)).toMatch(/^[0-9a-f]{64}$/u);
      expect(yield* refusal(`${root}/does-not-exist`)).toMatchObject({
        reason: 'file-changed',
        step: 'resolve-root',
        cause: 'ENOENT',
      });
    }),
  ),
);
