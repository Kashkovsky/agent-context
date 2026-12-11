import {Array as EffectArray, Console, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {activeInstalledRelease, executingInstalledRelease} from '../installations.js';

/** The flags of a `graph index` run that a rerun must repeat. */
export interface CodeGraphIndexRerunOptions {
  readonly cwd?: string;
  readonly full?: boolean;
  readonly json?: boolean;
  readonly noVectors?: boolean;
  readonly backgroundVectors?: boolean;
  readonly project?: string;
}

const shellArgument = (value: string) =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${EffectString.replaceAll("'", "'\\''")(value)}'`;

export function codeGraphIndexRerunCommand(options: CodeGraphIndexRerunOptions): string {
  return EffectArray.join(
    [
      'threadnote graph index',
      ...(options.cwd === undefined ? [] : [`--cwd ${shellArgument(options.cwd)}`]),
      ...(options.project === undefined ? [] : [`--project ${shellArgument(options.project)}`]),
      ...(options.full === true ? ['--full'] : []),
      ...(options.noVectors === true ? ['--no-vectors'] : []),
      ...(options.backgroundVectors === true ? ['--background-vectors'] : []),
      ...(options.json === true ? ['--json'] : []),
    ],
    ' ',
  );
}

export function codeGraphIndexInterruptionMessage(
  options: CodeGraphIndexRerunOptions,
  runtimeReplaced: boolean,
): string {
  const reason = runtimeReplaced ? ' (stopped by runtime replacement)' : '';
  return `Code graph index interrupted${reason}. Rerun: ${codeGraphIndexRerunCommand(options)}`;
}

/** True only when the release running this process is no longer the active installed release. */
export const codeGraphRuntimeReplaced = Effect.gen(function* () {
  const executing = yield* executingInstalledRelease();
  const active = yield* activeInstalledRelease();
  return executing !== undefined && active !== undefined && executing.version !== active.version;
}).pipe(Effect.orElseSucceed(() => false));

/**
 * Writes one stderr line when the index is interrupted, then lets the interruption propagate so the process still
 * exits non-zero.
 */
export const withCodeGraphIndexInterruptionReport =
  <R2>(options: CodeGraphIndexRerunOptions, runtimeReplaced: Effect.Effect<boolean, never, R2>) =>
  <A, E, R>(index: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | R2> =>
    index.pipe(
      Effect.onInterrupt(() =>
        runtimeReplaced.pipe(
          Effect.flatMap(replaced => Console.error(codeGraphIndexInterruptionMessage(options, replaced))),
          Effect.ignore,
        ),
      ),
    );
