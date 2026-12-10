import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, Path, Stdio, Terminal} from 'effect';
import {ChildProcessSpawner} from 'effect/process';
import {expect} from 'vitest';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import {optionalPath, requiredPath} from '../../src/effect/cli/flags.js';

const cliTestLayer = Layer.mergeAll(
  FileSystem.layerNoop({}),
  Path.layer,
  Stdio.layerTest({}),
  Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(80),
      rows: Effect.succeed(24),
      size: Effect.die('unused'),
      readInput: Effect.die('unused'),
      readLine: Effect.die('unused'),
      display: () => Effect.void,
    }),
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die('unused')),
  ),
);

effectIt.layer(cliTestLayer)(it => {
  it.effect(
    'path flags resolve a relative value against the process directory and keep absolute and blank values',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const parse = (value: string) =>
          optionalPath('cwd', 'Checkout')
            .parse({arguments: [], flags: {cwd: [value]}})
            .pipe(Effect.map(([, parsed]) => parsed));
        expect(yield* parse('.')).toBe(path.resolve('.'));
        expect(yield* parse('sub/dir')).toBe(path.resolve('sub', 'dir'));
        expect(yield* parse('/abs/checkout')).toBe('/abs/checkout');
        expect(yield* parse('')).toBe('');
        const [, omitted] = yield* optionalPath('cwd', 'Checkout').parse({arguments: [], flags: {}});
        expect(omitted).toBeUndefined();
        const [, required] = yield* requiredPath('caller-cwd', 'Checkout').parse({
          arguments: [],
          flags: {'caller-cwd': ['..']},
        });
        expect(required).toBe(path.resolve('..'));
      }),
  );
});

const systemTestLayer = SystemInfo.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'cli-path-flags.test.ts'}),
      Layer.succeed(ChildEnvironmentPolicy, {preserveIntendedChild: e => ({...e}), sanitizeExternal: e => ({...e})}),
    ),
  ),
);

effectIt.layer(Layer.merge(cliTestLayer, systemTestLayer))(it => {
  it.effect('path flags trim the value and resolve against the caller directory that the launcher exports', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const system = yield* SystemInfo;
      const callerDirectory = path.resolve('/caller/checkout');
      const caller = SystemInfo.of({
        ...system,
        environment: () => ({...system.environment(), THREADNOTE_CALLER_CWD: callerDirectory}),
      });
      const parse = (value: string) =>
        optionalPath('cwd', 'Checkout')
          .parse({arguments: [], flags: {cwd: [value]}})
          .pipe(
            Effect.map(([, parsed]) => parsed),
            Effect.provideService(SystemInfo, caller),
          );
      expect(yield* parse('.')).toBe(callerDirectory);
      expect(yield* parse(' sub ')).toBe(path.join(callerDirectory, 'sub'));
      expect(yield* parse(' /abs/checkout ')).toBe('/abs/checkout');
      expect(yield* parse('~')).toBe(system.homeDirectory);
    }),
  );
});
