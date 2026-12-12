import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import {it as effectIt} from '@effect/vitest';
import {Effect, pipe, Result} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {CommandExecutor, CommandTimedOut, runCommandEffect} from '@threadnote/platform/command';
import {captureNativeCycleSource} from '../../src/workflow_automation/cycle_git.js';
import {verifyNativeCloseoutSource} from '../../src/workflow_automation/closeout.js';
import {captureNativeCloseoutSource} from '../../src/workflow_automation/closeout_source.js';
import {assertNativeJobLiveSource} from '../../src/workflow_automation/native_jobs.js';
import {nativeFixture, provideNative} from './native-automation-fixture.js';
const run = <A, E, R>(program: Effect.Effect<A, E, R>) => program.pipe(TestClock.withLive, provideNative);
const git = (repo: string, ...args: string[]) =>
  runCommandEffect('git', ['--no-optional-locks', '-C', repo, ...args]).pipe(Effect.map(result => result.stdout));
const fixtureGitIdentity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
const commit = (repo: string, ...args: string[]) =>
  git(repo, ...fixtureGitIdentity, 'commit', '-m', 'Fixture', ...args);
const initialObjects = (args: readonly string[]) => args.includes('HEAD^{commit}') && !args.includes('--verify');
const refused = <A, E>(result: Result.Result<A, E>, code: string) => {
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure).toMatchObject({code});
};
describe('native Git observations', () => {
  effectIt.effect('captures both Git object formats with one initial frame and an independent closing HEAD', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const commands = yield* CommandExecutor;
      const binary = commands.executeBytes;
      if (!binary) throw new Error('Expected binary command support.');
      for (const format of ['sha1', 'sha256']) {
        const repo = f.path.join(f.root, format);
        yield* f.fs.makeDirectory(repo);
        yield* git(repo, 'init', '--initial-branch=main', `--object-format=${format}`);
        yield* f.fs.writeFileString(f.path.join(repo, 'source.ts'), 'source\n');
        yield* git(repo, 'add', '.');
        yield* commit(repo);
        yield* git(repo, 'checkout', '--detach');
        const head = EffectString.trim(yield* git(repo, 'rev-parse', 'HEAD'));
        const tree = EffectString.trim(yield* git(repo, 'rev-parse', 'HEAD^{tree}'));
        const before = yield* f.fs.readFile(f.path.join(repo, '.git', 'index'));
        const observed: (readonly string[])[] = [];
        const snapshot = yield* captureNativeCycleSource(repo, 'HEAD').pipe(
          Effect.provideService(CommandExecutor, {
            ...commands,
            executeBytes: (executable, args, options) => {
              observed.push(args);
              return binary(executable, args, options).pipe(
                Effect.map(result =>
                  initialObjects(args)
                    ? {
                        ...result,
                        stdout: new TextEncoder().encode(
                          EffectString.replace(/\n/gu, '\r\n')(new TextDecoder().decode(result.stdout)),
                        ),
                      }
                    : result,
                ),
              );
            },
          }),
        );
        expect(snapshot).toMatchObject({head, tree, baseTree: tree, files: {}});
        expect(head).toHaveLength(format === 'sha1' ? 40 : 64);
        expect(EffectArray.filter(observed, initialObjects)).toHaveLength(1);
        expect(EffectArray.filter(observed, args => args.includes('rev-parse'))).toHaveLength(4);
        expect(observed.at(-1)).toContain('HEAD^{commit}');
        expect(observed.at(-1)).toContain('--verify');
        expect(yield* f.fs.readFile(f.path.join(repo, '.git', 'index'))).toEqual(before);
        yield* verifyNativeCloseoutSource(repo, head);
      }
    }).pipe(run),
  );
  effectIt.effect('rejects partial or malformed initial objects before touching the private index', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* git(f.repo, 'add', '.');
      yield* commit(f.repo);
      const commands = yield* CommandExecutor;
      const binary = commands.executeBytes;
      if (!binary) throw new Error('Expected binary command support.');
      const hash = EffectString.repeat(40)('a');
      const index = f.path.join(f.repo, '.git', 'index');
      const before = yield* f.fs.readFile(index);
      for (const stdout of [
        '',
        `${hash}\n`,
        `${hash}\n${hash}`,
        `${hash}\n${hash}\nextra\n`,
        `${EffectString.toUpperCase(hash)}\n${hash}\n`,
        `${hash}\n${EffectString.repeat(64)('a')}\n`,
        ` ${hash}\n${hash}\n`,
        `${hash}\r\r\n${hash}\n`,
        `${hash}\nHEAD^{tree}\n`,
      ]) {
        let indexWrites = 0;
        const result = yield* captureNativeCycleSource(f.repo, 'HEAD').pipe(
          Effect.provideService(CommandExecutor, {
            ...commands,
            executeBytes: (executable, args, options) => {
              if (args.includes('add')) indexWrites++;
              return initialObjects(args)
                ? Effect.succeed({exitCode: 0, stderr: '', stdout: new TextEncoder().encode(stdout)})
                : binary(executable, args, options);
            },
          }),
          Effect.result,
        );
        refused(result, 'invalid-snapshot');
        expect(indexWrites).toBe(0);
        expect(yield* f.fs.readFile(index)).toEqual(before);
      }
    }).pipe(run),
  );
  effectIt.effect(
    'rejects unborn, missing and injected revisions and retains external HEAD and index drift checks',
    () =>
      Effect.gen(function* () {
        const f = yield* nativeFixture();
        expect(Result.isFailure(yield* captureNativeCycleSource(f.repo, 'HEAD').pipe(Effect.result))).toBe(true);
        refused(
          yield* verifyNativeCloseoutSource(f.repo, EffectString.repeat(40)('a')).pipe(Effect.result),
          'closeout-source-drift',
        );
        yield* git(f.repo, 'add', '.');
        yield* commit(f.repo);
        for (const base of ['HEAD\nHEAD', '', EffectString.repeat(2)(' '), EffectString.repeat(513)('a')])
          refused(yield* captureNativeCycleSource(f.repo, base).pipe(Effect.result), 'invalid-snapshot');
        for (const base of ['missing-ref', '--show-toplevel'])
          expect(Result.isFailure(yield* captureNativeCycleSource(f.repo, base).pipe(Effect.result))).toBe(true);
        const commands = yield* CommandExecutor;
        const binary = commands.executeBytes;
        if (!binary) throw new Error('Expected binary command support.');
        for (const mutation of [
          commit(f.repo, '--allow-empty'),
          git(f.repo, 'update-index', '--assume-unchanged', 'source.ts'),
        ]) {
          let moved = false;
          const result = yield* captureNativeCycleSource(f.repo, 'HEAD').pipe(
            Effect.provideService(CommandExecutor, {
              ...commands,
              executeBytes: (executable, args, options) =>
                binary(executable, args, options).pipe(
                  Effect.tap(() => {
                    if (!args.includes('diff') || moved) return Effect.void;
                    moved = true;
                    return mutation.pipe(Effect.provideService(CommandExecutor, commands));
                  }),
                ),
            }),
            Effect.result,
          );
          expect(moved).toBe(true);
          refused(result, 'source-drift');
        }
      }).pipe(run),
  );
  effectIt.effect('reobserves real clean, dirty, detached and moved HEAD states without sharing freshness', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* git(f.repo, 'add', '.');
      yield* commit(f.repo);
      yield* git(f.repo, 'branch', 'upstream');
      yield* git(f.repo, 'branch', '--set-upstream-to=upstream', 'main');
      yield* commit(f.repo, '--allow-empty', '-m', 'main divergence');
      yield* git(f.repo, 'checkout', 'upstream');
      yield* commit(f.repo, '--allow-empty', '-m', 'upstream divergence');
      yield* git(f.repo, 'checkout', 'main');
      expect(EffectString.trim(yield* git(f.repo, 'rev-list', '--left-right', '--count', 'HEAD...upstream'))).toBe(
        '1\t1',
      );
      const head = EffectString.trim(yield* git(f.repo, 'rev-parse', 'HEAD'));
      const commands = yield* CommandExecutor;
      const observed: (readonly string[])[] = [];
      const frames: string[] = [];
      const verify = verifyNativeCloseoutSource(f.repo, head).pipe(
        Effect.provideService(CommandExecutor, {
          ...commands,
          execute: (executable, args, options) => {
            observed.push(args);
            return commands
              .execute(executable, args, options)
              .pipe(Effect.tap(result => Effect.sync(() => frames.push(result.stdout))));
          },
        }),
      );
      yield* verify;
      expect(frames[0]).toContain(`# branch.oid ${head}\0`);
      expect(frames[0]).toContain('# branch.upstream upstream\0');
      expect(frames[0]).toContain('# branch.ab +? -?\0');
      yield* f.fs.writeFileString(f.path.join(f.repo, 'untracked'), 'untracked\n');
      refused(yield* verify.pipe(Effect.result), 'closeout-source-drift');
      yield* f.fs.remove(f.path.join(f.repo, 'untracked'));
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'changed\n');
      refused(yield* verify.pipe(Effect.result), 'closeout-source-drift');
      yield* git(f.repo, 'checkout', '--', 'source.ts');
      yield* git(f.repo, 'checkout', '--detach');
      yield* verify;
      yield* commit(f.repo, '--allow-empty');
      refused(yield* verify.pipe(Effect.result), 'closeout-source-drift');
      expect(observed).toHaveLength(5);
      expect(
        EffectArray.every(
          observed,
          args => args.includes('status') && args.includes('--branch') && args.includes('--no-ahead-behind'),
        ),
      ).toBe(true);
    }).pipe(run),
  );
  effectIt.effect('accepts only complete clean status frames and fails closed on unknown or duplicate metadata', () =>
    Effect.gen(function* () {
      const commands = yield* CommandExecutor;
      for (const length of [40, 64]) {
        const hash = EffectString.repeat(length)('a');
        const clean = `# branch.oid ${hash}\0# branch.head main\0`;
        const verify = (stdout: string) =>
          verifyNativeCloseoutSource('/unused', hash).pipe(
            Effect.provideService(CommandExecutor, {
              ...commands,
              execute: () => Effect.succeed({exitCode: 0, stderr: '', stdout}),
            }),
            Effect.result,
          );
        for (const stdout of [
          clean,
          EffectString.replace('main', '(detached)')(clean),
          `${clean}# branch.upstream origin/main\0# branch.ab +1 -0\0`,
          `${clean}# branch.upstream origin/main\0# branch.ab +? -?\0`,
        ])
          expect(Result.isSuccess(yield* verify(stdout))).toBe(true);
        for (const stdout of [
          '',
          EffectString.slice(0, -1)(clean),
          EffectString.replace(hash, '(initial)')(clean),
          EffectString.replace(hash, EffectString.slice(1)(hash))(clean),
          EffectString.replace(hash, EffectString.toUpperCase(hash))(clean),
          EffectString.replace(hash, `${hash}\r\n`)(clean),
          `# branch.oid ${hash}\0`,
          `${clean}# branch.oid ${hash}\0`,
          `${clean}# branch.head other\0`,
          `${clean}# branch.future unknown\0`,
          EffectString.replace('main', 'main\tinvalid')(clean),
          `${clean}# branch.ab invalid\0`,
          `${clean}# branch.ab +? -1\0`,
          `${clean}# branch.ab +1 -?\0`,
          `${clean}# branch.ab +?? -?\0`,
          `${clean}# branch.ab +? -?\0# branch.ab +? -?\0`,
          `${clean}\0`,
          `${clean}? untracked\0`,
          `${clean}1 .M N... changed\0`,
          `${clean}2 R. N... renamed\0# branch.oid ${hash}\0`,
        ])
          refused(yield* verify(stdout), 'closeout-source-drift');
      }
    }).pipe(run),
  );
  effectIt.effect('propagates command timeouts from both observations without retry or partial authority', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const commands = yield* CommandExecutor;
      const binary = commands.executeBytes;
      if (!binary) throw new Error('Expected binary command support.');
      const timeout = CommandTimedOut.make({
        executable: 'git',
        args: [],
        timeoutMs: 30000,
        message: 'fixture timeout',
      });
      const result = yield* captureNativeCycleSource(f.repo, 'HEAD').pipe(
        Effect.provideService(CommandExecutor, {
          ...commands,
          executeBytes: (executable, args, options) =>
            initialObjects(args) ? Effect.fail(timeout) : binary(executable, args, options),
        }),
        Effect.result,
      );
      expect(Result.isFailure(result) && result.failure).toBe(timeout);
      const closed = yield* verifyNativeCloseoutSource(f.repo, EffectString.repeat(40)('a')).pipe(
        Effect.provideService(CommandExecutor, {...commands, execute: () => Effect.fail(timeout)}),
        Effect.result,
      );
      expect(Result.isFailure(closed) && closed.failure).toBe(timeout);
    }).pipe(run),
  );
  effectIt.effect('rejects a real unmerged index from status before any private-index write', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* git(f.repo, 'add', '.');
      yield* commit(f.repo);
      yield* git(f.repo, 'branch', 'conflict-side');
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'main content\n');
      yield* git(f.repo, 'add', '.');
      yield* commit(f.repo);
      yield* git(f.repo, 'checkout', 'conflict-side');
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'side content\n');
      yield* git(f.repo, 'add', '.');
      yield* commit(f.repo);
      const merge = yield* runCommandEffect('git', ['-C', f.repo, ...fixtureGitIdentity, 'merge', 'main'], {
        allowFailure: true,
      });
      expect(merge.exitCode).toBe(1);
      expect(yield* git(f.repo, 'status', '--porcelain=v2', '-z')).toMatch(/^u /u);
      const index = f.path.join(f.repo, '.git', 'index');
      const before = yield* f.fs.readFile(index);
      const source = yield* f.fs.readFileString(f.path.join(f.repo, 'source.ts'));
      const commands = yield* CommandExecutor;
      const binary = commands.executeBytes;
      if (!binary) throw new Error('Expected binary command support.');
      const observed: (readonly string[])[] = [];
      const result = yield* captureNativeCycleSource(f.repo, 'HEAD').pipe(
        Effect.provideService(CommandExecutor, {
          ...commands,
          executeBytes: (executable, args, options) => {
            observed.push(args);
            return binary(executable, args, options);
          },
        }),
        Effect.result,
      );
      refused(result, 'unmerged-index');
      expect(EffectArray.filter(observed, args => args.includes('status'))).toHaveLength(1);
      expect(EffectArray.some(observed, args => args.includes('ls-files') || args.includes('add'))).toBe(false);
      expect(yield* f.fs.readFile(index)).toEqual(before);
      expect(yield* f.fs.readFileString(f.path.join(f.repo, 'source.ts'))).toBe(source);
    }).pipe(run),
  );
  effectIt.effect('does not mistake a rename original path beginning with u for an unmerged status record', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const original = 'u conflict-looking name';
      yield* f.fs.writeFileString(f.path.join(f.repo, original), 'rename content\n');
      yield* git(f.repo, 'add', '.');
      yield* commit(f.repo);
      yield* git(f.repo, 'mv', original, 'renamed.txt');
      const status = yield* git(f.repo, 'status', '--porcelain=v2', '-z');
      expect(status).toContain(`renamed.txt\0${original}\0`);
      const index = f.path.join(f.repo, '.git', 'index');
      const before = yield* f.fs.readFile(index);
      const snapshot = yield* captureNativeCycleSource(f.repo, 'HEAD');
      expect(snapshot.files).toHaveProperty(original);
      expect(snapshot.files).toHaveProperty('renamed.txt');
      expect(yield* f.fs.readFile(index)).toEqual(before);
    }).pipe(run),
  );
  effectIt.effect('anchors a merged closeout on the admitted or delivered commit before an accepted checkout', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const repo = yield* f.fs.realPath(f.repo);
      yield* git(repo, 'add', '.');
      yield* commit(repo, '--allow-empty');
      const delivered = EffectString.trim(yield* git(repo, 'rev-parse', 'HEAD'));
      const tree = EffectString.trim(yield* git(repo, 'rev-parse', 'HEAD^{tree}'));
      // The agent starts the next task on another branch.
      yield* git(repo, 'checkout', '-b', 'next-task');
      yield* f.fs.writeFileString(f.path.join(repo, 'next.ts'), 'next\n');
      yield* git(repo, 'add', '.');
      yield* commit(repo);
      const next = EffectString.trim(yield* git(repo, 'rev-parse', 'HEAD'));
      const accept = (value: boolean) => () => Effect.succeed(value);
      const anchored = {repo, head: delivered, tree, clean: true};
      // The accepted delivered commit wins over an accepted checkout, so moving the checkout keeps the source.
      expect(yield* captureNativeCloseoutSource(repo, delivered, accept(true))).toEqual(anchored);
      const onlyCheckout = (source: {readonly head: string}) => Effect.succeed(source.head === next);
      expect(yield* captureNativeCloseoutSource(repo, delivered, onlyCheckout)).toMatchObject({head: next});
      expect(yield* captureNativeCloseoutSource(repo, delivered, accept(false))).toEqual(anchored);
      // An admitted job keeps its own commit whatever the checkout or the delivered commit is.
      expect(yield* captureNativeCloseoutSource(repo, delivered, accept(true), next)).toMatchObject({
        head: next,
        clean: true,
      });
      yield* f.fs.writeFileString(f.path.join(repo, 'next.ts'), 'next, uncommitted\n');
      expect(yield* captureNativeCloseoutSource(repo, delivered, onlyCheckout)).toEqual(anchored);
      const missing = pipe('0', EffectString.repeat(delivered.length));
      refused(yield* Effect.result(captureNativeCloseoutSource(repo, missing, accept(true))), 'closeout-source-drift');
    }).pipe(run),
  );
  effectIt.effect('checks an anchored job source by commit and a live job source by checkout', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      const repo = yield* f.fs.realPath(f.repo);
      yield* git(repo, 'add', '.');
      yield* commit(repo, '--allow-empty');
      const head = EffectString.trim(yield* git(repo, 'rev-parse', 'HEAD'));
      const tree = EffectString.trim(yield* git(repo, 'rev-parse', 'HEAD^{tree}'));
      const gitDir = EffectString.trim(yield* git(repo, 'rev-parse', '--absolute-git-dir'));
      yield* f.fs.writeFileString(f.path.join(repo, 'next.ts'), 'uncommitted\n');
      const object = {id: head, type: 'commit' as const, sha256: '', bytes: ''};
      const view = {
        bindingId: 'binding',
        repo,
        gitDir,
        head,
        tree,
        objectFormat: head.length === 64 ? ('sha256' as const) : ('sha1' as const),
        commitObject: object,
        treeObject: object,
        files: [],
        citations: [],
        citationRefs: [],
      };
      yield* assertNativeJobLiveSource({...view, anchored: true});
      const live = yield* Effect.result(assertNativeJobLiveSource(view));
      refused(live, 'job-source-drift');
      if (Result.isFailure(live)) expect(live.failure.message).toContain('uncommitted changes');
      const missing = pipe('0', EffectString.repeat(head.length));
      const gone = yield* Effect.result(assertNativeJobLiveSource({...view, head: missing, anchored: true}));
      refused(gone, 'job-source-drift');
    }).pipe(run),
  );
});
