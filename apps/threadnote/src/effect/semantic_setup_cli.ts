import {Console, Effect, Option, Path, String as EffectString} from 'effect';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {runSemanticDoctor} from '../semantic/doctor.js';
import type {NativeTypeScriptHostCandidate} from '../semantic/host_catalog.js';
import {command, failure, heading, muted, promptForConfirmation, success, warning} from '../cli_ui.js';

/** The Git worktree root that contains the directory, or the directory itself outside Git. */
const projectRoot = (directory: string) =>
  runCommandEffect('git', ['-C', directory, 'rev-parse', '--show-toplevel'], {
    allowFailure: true,
    maxOutputBytes: 64 * 1024,
    timeoutMs: 10_000,
  }).pipe(
    Effect.map(result => {
      const root = EffectString.trim(result.stdout);
      return result.exitCode === 0 && root !== '' ? root : directory;
    }),
    Effect.orElseSucceed(() => directory),
  );

const reasons: Readonly<Record<string, string>> = {
  missing:
    'This Threadnote build has no bundled TypeScript compiler. Install a Threadnote release build and run setup again.',
  unavailable: 'The bundled TypeScript compiler did not pass its checks.',
  untrusted: 'Threadnote cannot keep the semantic profile private in this data home.',
  incompatible: 'The saved semantic profile was written by an incompatible Threadnote version.',
  invalid: 'The saved semantic profile is not valid.',
  'unsupported-platform': 'Semantic analysis is not available on this platform.',
  indeterminate: 'An earlier setup did not finish. Its result is not known.',
};

/**
 * Guided setup: turns on TypeScript analysis for the current repository (every worktree of it) or, outside Git, the
 * current project, with the compiler bundled with this release.
 * It shows what changes and asks before it saves anything. `yes` confirms without a prompt.
 */
export const runSemanticGuidedSetup = Effect.fn('semantic.guidedSetup')(function* <R = never>(
  config: RuntimeConfig,
  options: {
    readonly yes: boolean;
    readonly bundledTypeScript?: Effect.Effect<Option.Option<NativeTypeScriptHostCandidate>, never, R>;
  },
) {
  const system = yield* SystemInfo;
  const path = yield* Path.Path;
  const root = path.resolve(yield* projectRoot(system.currentDirectory()));
  const request = {version: 1, callerCwd: root, language: 'typescript'};
  const fail = (lines: readonly string[]) =>
    Effect.gen(function* () {
      for (const line of lines) yield* Console.log(line);
      system.setExitCode(1);
    });

  yield* Console.log(heading('Threadnote semantic setup'));
  yield* Console.log(`Project: ${root}`);
  yield* Console.log(
    muted(
      'This sets up TypeScript and JavaScript. Java and Kotlin semantic analysis are not available in this release.',
    ),
  );
  const preview = yield* runSemanticDoctor(config, request, 'setup', options.bundledTypeScript);
  if (preview.state !== 'preview')
    return yield* fail([
      failure(reasons[preview.state] ?? `Setup cannot continue (${preview.state}).`),
      muted(preview.nextAction),
    ]);
  const change = 'profileChange' in preview ? preview.profileChange : undefined;
  const digest = 'profileDigest' in preview ? preview.profileDigest : undefined;
  // One setup covers every worktree of a Git repository; a directory outside Git gets its own setup.
  const target =
    'profileScope' in preview && preview.profileScope === 'repository'
      ? 'this repository and all its worktrees'
      : 'this project';
  if (change === 'none') {
    yield* Console.log(success('TypeScript analysis is already on for this project. Nothing to change.'));
    return;
  }
  yield* Console.log(
    change === 'create'
      ? `This turns on TypeScript analysis for ${target} with the TypeScript compiler bundled with Threadnote.`
      : `This updates the TypeScript analysis of ${target} to the TypeScript compiler bundled with this Threadnote release.`,
  );
  yield* Console.log(
    muted(
      'Nothing is downloaded and no project build runs. The compiler starts only when an agent asks for semantic information.',
    ),
  );
  if (!options.yes) {
    if (!system.stdinIsTTY)
      return yield* fail([
        warning('Setup needs your confirmation.'),
        `Run ${command('threadnote semantic setup --yes')} to confirm without a prompt.`,
      ]);
    if (!(yield* promptForConfirmation('Turn on TypeScript analysis? [y/N] '))) {
      yield* Console.log('No change made.');
      return;
    }
  }
  const applied = yield* runSemanticDoctor(
    config,
    {...request, apply: true, ...(digest === undefined ? {} : {expectedDigest: digest})},
    'setup',
    options.bundledTypeScript,
  );
  if (applied.state !== 'configured')
    return yield* fail([
      failure(reasons[applied.state] ?? `Setup did not save the profile (${applied.state}).`),
      muted(applied.nextAction),
    ]);
  yield* Console.log(success(`TypeScript analysis is on for ${target}.`));
  yield* Console.log('Agents can now ask for TypeScript definitions, references and types.');
  yield* Console.log(
    muted(`After a Threadnote update, run ${command('threadnote semantic setup')} again to use the new compiler.`),
  );
});
