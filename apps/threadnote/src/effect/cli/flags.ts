import {Array as EffectArray, Effect, Option, Path} from 'effect';
import {Argument, Flag} from 'effect/cli';
import * as EffectString from 'effect/String';
import {expandPath} from '@threadnote/platform/paths';
import {SystemInfo} from '@threadnote/platform/system';
import {applicationError, type ApplicationError} from '@threadnote/platform/errors';
import {AGENT_INSTALL_MCP_TOOLSETS} from '../../mcp/toolset.js';
import {decodeCliStringFlagValue, registerCliBooleanFlag, registerCliValueFlag} from './invocation.js';

export const describeFlag = <A>(flag: Flag.Flag<A>, description: string): Flag.Flag<A> =>
  flag.pipe(Flag.withDescription(description));

const valueFlag = <A>(name: string, flag: Flag.Flag<A>, kind: 'other' | 'string'): Flag.Flag<A> => {
  registerCliValueFlag(`--${name}`, kind);
  return flag;
};

const stringFlag = (name: string): Flag.Flag<string> =>
  valueFlag(name, Flag.String(name), 'string').pipe(Flag.map(decodeCliStringFlagValue));

export const integerFlag = (name: string): Flag.Flag<number> => valueFlag(name, Flag.Int(name), 'other');

export const withValueAlias = <A>(flag: Flag.Flag<A>, alias: string, kind: 'other' | 'string'): Flag.Flag<A> => {
  registerCliValueFlag(alias.length === 1 ? `-${alias}` : `--${alias}`, kind);
  return flag.pipe(Flag.withAlias(alias));
};

export const optional = <A>(flag: Flag.Flag<A>): Flag.Flag<A | undefined> =>
  flag.pipe(Flag.optional, Flag.map(Option.getOrUndefined));

export const optionalString = (name: string, description: string): Flag.Flag<string | undefined> =>
  optional(describeFlag(stringFlag(name), description));

export const optionalPositional = (name: string, description: string): Argument.Argument<string | undefined> =>
  Argument.String(name).pipe(
    Argument.withDescription(description),
    Argument.optional,
    Argument.map(Option.getOrUndefined),
  );

/** Resolves a positional that duplicates a flag; supplying both fails with a usage error naming both forms. */
export const resolvePositionalOrFlag = (options: {
  readonly conflicts: boolean;
  readonly flagNames: readonly string[];
  readonly flagValue: string | undefined;
  readonly operation: string;
  readonly positional: string | undefined;
  readonly positionalName: string;
}): Effect.Effect<string | undefined, ApplicationError> =>
  options.positional !== undefined && options.conflicts
    ? Effect.fail(
        applicationError(
          options.operation,
          new Error(
            `Give the ${options.positionalName} either as an argument or with ${EffectArray.join(options.flagNames, ' or ')}, not both.`,
          ),
        ),
      )
    : Effect.succeed(options.positional ?? options.flagValue);

export const callerCwdFlag = (description: string): Flag.Flag<string | undefined> =>
  withValueAlias(optionalPath('caller-cwd', description), 'cwd', 'string');

export const requiredString = (name: string, description: string): Flag.Flag<string> =>
  describeFlag(stringFlag(name), description);

// A relative or `~` path resolves like the rest of the CLI: against the caller directory that the launcher exports, or
// the process directory. A blank value stays blank so that the command can apply its own default.
const resolvedPath = (flag: Flag.Flag<string>): Flag.Flag<string> =>
  flag.pipe(
    Flag.mapEffect(value =>
      Effect.gen(function* () {
        const trimmed = EffectString.trim(value);
        if (EffectString.isEmpty(trimmed)) return value;
        const system = yield* Effect.serviceOption(SystemInfo);
        return Option.isSome(system)
          ? yield* expandPath(trimmed).pipe(Effect.provideService(SystemInfo, system.value))
          : (yield* Path.Path).resolve(trimmed);
      }),
    ),
  );

export const optionalPath = (name: string, description: string): Flag.Flag<string | undefined> =>
  optional(describeFlag(resolvedPath(stringFlag(name)), description));

export const requiredPath = (name: string, description: string): Flag.Flag<string> =>
  describeFlag(resolvedPath(stringFlag(name)), description);

export const defaultString = (name: string, description: string, value: string): Flag.Flag<string> =>
  describeFlag(stringFlag(name), description).pipe(Flag.withDefault(value));

export const boolean = (name: string, description: string): Flag.Flag<boolean> => {
  registerCliBooleanFlag(`--${name}`);
  return describeFlag(Flag.Boolean(name), description).pipe(Flag.withDefault(false));
};

export const negatedBoolean = (name: string, description: string): Flag.Flag<boolean> => {
  registerCliBooleanFlag(`--no-${name}`);
  return describeFlag(Flag.Boolean(`no-${name}`), description).pipe(
    Flag.withDefault(false),
    Flag.map(value => !value),
  );
};

export const optionalChoice = <const Choices extends readonly string[]>(
  name: string,
  choices: Choices,
  description: string,
): Flag.Flag<Choices[number] | undefined> =>
  optional(describeFlag(valueFlag(name, Flag.Literals(name, choices), 'other'), description));

export const requiredChoice = <const Choices extends readonly string[]>(
  name: string,
  choices: Choices,
  description: string,
): Flag.Flag<Choices[number]> => describeFlag(valueFlag(name, Flag.Literals(name, choices), 'other'), description);

export const defaultChoice = <const Choices extends readonly string[], const Value extends Choices[number]>(
  name: string,
  choices: Choices,
  description: string,
  value: Value,
): Flag.Flag<Choices[number]> =>
  describeFlag(valueFlag(name, Flag.Literals(name, choices), 'other'), description).pipe(Flag.withDefault(value));

export const repeatedString = (name: string, description: string, maximum = 1000): Flag.Flag<ReadonlyArray<string>> =>
  describeFlag(stringFlag(name), description).pipe(Flag.atMost(maximum));

export const argument = (name: string, description: string): Argument.Argument<string> =>
  Argument.String(name).pipe(Argument.withDescription(description));

export const optionalArgument = (name: string, description: string, fallback: string): Argument.Argument<string> =>
  argument(name, description).pipe(Argument.withDefault(fallback));

/** Opt-in for the development workflow skills during agent installation. */
export const devSkillsFlag = () =>
  boolean('dev-skills', 'Install the development workflow skills (dev-spec, dev-plan, dev-cycle, watch-pr)');

/** MCP toolset choice for agent installation. */
export const agentToolsetFlag = () =>
  optionalChoice(
    'toolset',
    AGENT_INSTALL_MCP_TOOLSETS,
    'MCP toolset: coding (default), core (adds workflow, health and sharing tools), or full (adds Obsidian and maintenance tools)',
  );
