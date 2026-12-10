import {Array as EffectArray, Effect, FileSystem, Option, Path, Schema, String as EffectString} from 'effect';
import {cursorCloudMemoryRoot, type CursorCloudMemoryScope, type CursorCloudShareScope} from '../cursor/cloud.js';

/** Share IDs use the team-name rules of the share registry in the data home. */
const ShareId = Schema.String.check(Schema.isPattern(/^(?!\.+$)[a-z0-9][a-z0-9._-]*$/u));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const TeamMemoryShareConfig = Schema.Struct({
  id: ShareId,
  remote: Schema.String,
});

const TeamMemoryLimitsConfig = Schema.Struct({
  recallConcurrency: Schema.optionalKey(PositiveInt),
  recallQueue: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  sessionCap: Schema.optionalKey(PositiveInt),
  sessionIdleSeconds: Schema.optionalKey(PositiveInt),
  toolDeadlineSeconds: Schema.optionalKey(PositiveInt.check(Schema.isLessThan(60))),
});

const TeamMemoryServerConfigFile = Schema.Struct({
  version: Schema.Literal(1),
  bearerTokenFile: Schema.String.check(Schema.isMinLength(1)),
  shares: Schema.Array(TeamMemoryShareConfig).check(Schema.isMinLength(1)),
  limits: Schema.optionalKey(TeamMemoryLimitsConfig),
});

const decodeConfigFile = Schema.decodeUnknownEffect(Schema.fromJsonString(TeamMemoryServerConfigFile));

export interface TeamMemoryLimits {
  readonly recallConcurrency: number;
  readonly recallQueue: number;
  readonly sessionCap: number;
  readonly sessionIdleSeconds: number;
  /** Below the 60-second gateway limit, so a slow call answers before the gateway gives up. */
  readonly toolDeadlineSeconds: number;
}

export const DEFAULT_TEAM_MEMORY_LIMITS: TeamMemoryLimits = Object.freeze({
  recallConcurrency: 16,
  recallQueue: 16,
  sessionCap: 256,
  sessionIdleSeconds: 24 * 60 * 60,
  toolDeadlineSeconds: 50,
});

export interface TeamMemoryShare {
  readonly id: string;
  readonly remote: string;
}

export interface TeamMemoryServerConfig {
  readonly bearerTokenFile: string;
  readonly limits: TeamMemoryLimits;
  readonly shares: readonly TeamMemoryShare[];
}

export class TeamMemoryConfigError extends Schema.TaggedError<TeamMemoryConfigError, {readonly brand: unique symbol}>()(
  'TeamMemoryConfigError',
  {message: Schema.String},
) {}

export interface TeamMemoryConfigSource {
  /** The current config. A changed file is read again; an invalid change keeps the last valid config. */
  readonly current: Effect.Effect<TeamMemoryServerConfig>;
  /** The current bearer token from the token file, read again when the file changes. */
  readonly bearerToken: Effect.Effect<string | undefined>;
}

interface FileVersion {
  readonly mtime: number;
  readonly size: string;
  readonly ino: string;
}

const fileVersion = (info: FileSystem.File.Info): FileVersion => ({
  ino: String(Option.getOrUndefined(info.ino) ?? ''),
  mtime: Option.getOrUndefined(Option.map(info.mtime, date => date.getTime())) ?? 0,
  size: String(info.size),
});

const sameVersion = (left: FileVersion | undefined, right: FileVersion) =>
  left !== undefined && left.mtime === right.mtime && left.size === right.size && left.ino === right.ino;

/**
 * Keeps the parsed content of one file and reads it again only when its stat changes. A failed read or parse keeps
 * the last good value.
 */
const makeReloadingFile = Effect.fnUntraced(function* <A>(
  path: string,
  parse: (text: string) => Effect.Effect<A, TeamMemoryConfigError>,
) {
  const fs = yield* FileSystem.FileSystem;
  const load = Effect.gen(function* () {
    const info = yield* fs.stat(path);
    const text = yield* fs.readFileString(path);
    return {value: yield* parse(text), version: fileVersion(info)};
  }).pipe(
    Effect.mapError(error =>
      Schema.is(TeamMemoryConfigError)(error)
        ? error
        : TeamMemoryConfigError.make({message: `${path}: ${error.message}`}),
    ),
  );
  let state = yield* load;
  const current = Effect.gen(function* () {
    const info = yield* Effect.option(fs.stat(path));
    if (Option.isNone(info) || sameVersion(state.version, fileVersion(info.value))) return state.value;
    const reloaded = yield* Effect.result(load);
    if (reloaded._tag === 'Success') state = reloaded.success;
    else yield* Effect.logWarning(`Kept the last valid ${path}: ${reloaded.failure.message}`);
    return state.value;
  });
  return {read: current};
});

export const parseTeamMemoryServerConfig = (text: string, configDirectory: string, path: Path.Path) =>
  decodeConfigFile(text).pipe(
    Effect.mapError(error => TeamMemoryConfigError.make({message: `Invalid team memory config: ${error.message}`})),
    Effect.flatMap(file => {
      const ids = EffectArray.map(file.shares, share => share.id);
      if (new Set(ids).size !== ids.length)
        return Effect.fail(TeamMemoryConfigError.make({message: 'Invalid team memory config: duplicate share id.'}));
      return Effect.succeed<TeamMemoryServerConfig>({
        bearerTokenFile: path.resolve(configDirectory, file.bearerTokenFile),
        limits: {...DEFAULT_TEAM_MEMORY_LIMITS, ...file.limits},
        shares: EffectArray.map(file.shares, share => ({id: share.id, remote: share.remote})),
      });
    }),
  );

/** Reads the server config at start, and again whenever the file changes, without a restart. */
export const makeTeamMemoryConfigSource = Effect.fnUntraced(function* (configPath: string) {
  const path = yield* Path.Path;
  const absolute = path.resolve(configPath);
  const {read: current} = yield* makeReloadingFile(absolute, text =>
    parseTeamMemoryServerConfig(text, path.dirname(absolute), path),
  );
  const fs = yield* FileSystem.FileSystem;
  const tokens = new Map<string, Effect.Effect<string>>();
  const bearerToken = Effect.gen(function* () {
    const tokenFile = (yield* current).bearerTokenFile;
    let token = tokens.get(tokenFile);
    if (token === undefined) {
      const loaded = yield* Effect.option(
        makeReloadingFile(tokenFile, text => {
          const trimmed = EffectString.trim(text);
          return trimmed.length === 0
            ? Effect.fail(TeamMemoryConfigError.make({message: 'The bearer token file is empty.'}))
            : Effect.succeed(trimmed);
        }),
      );
      if (Option.isNone(loaded)) return undefined;
      token = loaded.value.read;
      tokens.clear();
      tokens.set(tokenFile, token);
    }
    return yield* token;
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  return {current, bearerToken} satisfies TeamMemoryConfigSource;
});

/** Phase 1 identity: one shared gateway principal that may use every configured share. */
export interface TeamMemoryRequestIdentity {
  readonly allowedShares: readonly string[];
  readonly client: {readonly name: string | undefined; readonly verified: false};
  readonly principal: 'gateway';
}

const CLIENT_NAME_MAX_CHARACTERS = 128;

export function teamMemoryRequestIdentity(
  config: TeamMemoryServerConfig,
  headers: Readonly<Record<string, string | undefined>>,
): TeamMemoryRequestIdentity {
  const header = headers['x-forwarded-user-agent'];
  const forwarded = header === undefined ? undefined : EffectString.trim(header);
  return {
    allowedShares: EffectArray.map(config.shares, share => share.id),
    client: {
      name: forwarded ? EffectString.slice(0, CLIENT_NAME_MAX_CHARACTERS)(forwarded) : undefined,
      verified: false,
    },
    principal: 'gateway',
  };
}

export function teamMemoryScope(
  config: TeamMemoryServerConfig,
  user: string,
): CursorCloudMemoryScope & {readonly shares: CursorCloudShareScope[]} {
  return {
    label: 'Team memory',
    mode: 'shared-read-write',
    shares: EffectArray.map(config.shares, share => ({root: cursorCloudMemoryRoot(user, share.id), team: share.id})),
  };
}
