import {
  Array as EffectArray,
  Clock,
  Console,
  Effect,
  FileSystem,
  Option,
  Path,
  Record as EffectRecord,
  Schema,
  String as EffectString,
} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {cursorCloudMemoryRoot, type CursorCloudMemoryScope, type CursorCloudShareScope} from '../cursor/cloud.js';
import {readTeamsFile, shareTeamAccess} from '../share/index.js';

/** Share IDs use the team-name rules of the share registry in the data home. */
const ShareId = Schema.String.check(Schema.isPattern(/^(?!\.+$)[a-z0-9][a-z0-9._-]*$/u));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const TeamMemoryShareConfig = Schema.Struct({
  id: ShareId,
  /** Not read in phase 1: the share registry holds the clone. Config onboarding (P4) clones from it. */
  remote: Schema.optionalKey(Schema.String),
});

const TeamMemoryLimitsConfig = Schema.Struct({
  recallConcurrency: Schema.optionalKey(PositiveInt),
  recallQueue: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  sessionCap: Schema.optionalKey(PositiveInt),
  sessionIdleSeconds: Schema.optionalKey(PositiveInt),
  toolDeadlineSeconds: Schema.optionalKey(PositiveInt.check(Schema.isLessThan(60))),
  maxRequestBodyBytes: Schema.optionalKey(PositiveInt),
});

const TeamMemoryServerConfigFile = Schema.Struct({
  version: Schema.Literal(1),
  bearerTokenFile: Schema.String.check(Schema.isMinLength(1)),
  shares: Schema.Array(TeamMemoryShareConfig).check(Schema.isMinLength(1)),
  limits: Schema.optionalKey(TeamMemoryLimitsConfig),
});

const decodeConfigFile = Schema.decodeUnknownEffect(Schema.fromJsonString(TeamMemoryServerConfigFile));

export interface TeamMemoryLimits {
  /** The largest `/mcp` POST body; a larger one gets `413` before it is parsed. */
  readonly maxRequestBodyBytes: number;
  readonly recallConcurrency: number;
  readonly recallQueue: number;
  readonly sessionCap: number;
  readonly sessionIdleSeconds: number;
  /** Below the 60-second gateway limit, so a slow call answers before the gateway gives up. */
  readonly toolDeadlineSeconds: number;
}

export const DEFAULT_TEAM_MEMORY_LIMITS: TeamMemoryLimits = Object.freeze({
  maxRequestBodyBytes: 1024 * 1024,
  recallConcurrency: 16,
  recallQueue: 16,
  sessionCap: 256,
  sessionIdleSeconds: 24 * 60 * 60,
  toolDeadlineSeconds: 50,
});

export interface TeamMemoryShare {
  readonly id: string;
  readonly remote?: string;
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
  /**
   * The SHA-256 digest of the current bearer token, read again when the token file changes. `undefined` when the file
   * is missing, empty or unreadable: the server then fails closed and refuses every authenticated request.
   */
  readonly bearerTokenDigest: Effect.Effect<string | undefined>;
}

/** Files are checked at most this often, so a request does not pay for a `stat` each time. */
export const TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS = 1000;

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
 * Keeps the parsed content of one file and reads it again only when its stat changes, at most once per check
 * interval. A failed read or parse keeps the last good value.
 */
const makeReloadingFile = Effect.fnUntraced(function* <A>(
  path: string,
  parse: (text: string) => Effect.Effect<A, TeamMemoryConfigError>,
  onReload: (previous: A, next: A) => Effect.Effect<void> = () => Effect.void,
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
  let checkedAt = yield* Clock.currentTimeMillis;
  const current = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - checkedAt < TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS) return state.value;
    checkedAt = now;
    const info = yield* Effect.option(fs.stat(path));
    if (Option.isNone(info) || sameVersion(state.version, fileVersion(info.value))) return state.value;
    const reloaded = yield* Effect.result(load);
    if (reloaded._tag === 'Success') {
      const previous = state.value;
      state = reloaded.success;
      yield* onReload(previous, state.value);
    } else yield* Console.error(`Kept the last valid ${path}: ${reloaded.failure.message}`);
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
        shares: EffectArray.map(file.shares, share => ({
          id: share.id,
          ...(share.remote === undefined ? {} : {remote: share.remote}),
        })),
      });
    }),
  );

const sameLimits = (left: TeamMemoryLimits, right: TeamMemoryLimits) =>
  EffectArray.every(EffectRecord.keys(DEFAULT_TEAM_MEMORY_LIMITS), key => left[key] === right[key]);

interface TokenState {
  readonly checkedAt: number;
  readonly digest: string | undefined;
  readonly file: string;
  readonly version: FileVersion | undefined;
}

/** Reads the server config at start, and again whenever the file changes, without a restart. */
export const makeTeamMemoryConfigSource = Effect.fnUntraced(function* (configPath: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const absolute = path.resolve(configPath);
  const {read: current} = yield* makeReloadingFile(
    absolute,
    text => parseTeamMemoryServerConfig(text, path.dirname(absolute), path),
    // Limits size the recall gate, the session table and the deadline when the server starts; they are not resized
    // while requests hold permits or sessions, so a change takes effect only after a restart.
    (previous, next) =>
      sameLimits(previous.limits, next.limits)
        ? Effect.void
        : Console.error(
            `${absolute}: the limits changed, but limits apply only at start. Restart the server to use them.`,
          ),
  );

  // Fail closed: a missing, empty or unreadable token file means no request is authorized, and the server reads
  // the file again (rate limited) until a valid token appears. Only the digest of the token is kept.
  let token: TokenState | undefined;
  const readToken = (file: string, now: number) =>
    Effect.gen(function* () {
      const info = yield* Effect.option(fs.stat(file));
      if (Option.isNone(info)) return {checkedAt: now, digest: undefined, file, version: undefined};
      const version = fileVersion(info.value);
      if (
        token !== undefined &&
        token.file === file &&
        token.digest !== undefined &&
        sameVersion(token.version, version)
      )
        return {...token, checkedAt: now};
      const text = yield* Effect.option(fs.readFileString(file));
      const trimmed = Option.isSome(text) ? EffectString.trim(text.value) : '';
      return {checkedAt: now, digest: trimmed.length === 0 ? undefined : sha256HexSync(trimmed), file, version};
    });
  const bearerTokenDigest = Effect.gen(function* () {
    const file = (yield* current).bearerTokenFile;
    const now = yield* Clock.currentTimeMillis;
    if (
      token !== undefined &&
      token.file === file &&
      now - token.checkedAt < TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS
    )
      return token.digest;
    const previous = token;
    token = yield* readToken(file, now);
    if (previous?.digest !== undefined && token.digest === undefined)
      yield* Console.error(
        `Team memory bearer token file ${file} is missing, empty or unreadable; every MCP and metrics request gets 401 until a valid token appears.`,
      );
    return token.digest;
  });
  return {current, bearerTokenDigest} satisfies TeamMemoryConfigSource;
});

export type TeamMemoryNotReadyReason =
  'readiness-check-failed' | 'share-not-registered' | 'share-not-writable' | 'share-root-missing' | 'token-unavailable';

/** Why the server is not ready. `reason` is a bounded code for `/readyz`; `detail` names paths and goes to stderr only. */
export interface TeamMemoryNotReady {
  readonly detail: string;
  readonly reason: TeamMemoryNotReadyReason;
}

/** Checks that every configured share is registered, writable, and has its local root on disk. */
export const teamMemoryShareReadiness = Effect.fnUntraced(function* (
  runtime: RuntimeConfig,
  config: TeamMemoryServerConfig,
) {
  const fs = yield* FileSystem.FileSystem;
  const teams = (yield* readTeamsFile(runtime)).teams;
  for (const share of config.shares) {
    const team = teams[share.id];
    if (team === undefined)
      return {detail: `share ${share.id} is not in the share registry`, reason: 'share-not-registered'} as const;
    if (shareTeamAccess(team) !== 'read-write')
      return {detail: `share ${share.id} is registered read-only`, reason: 'share-not-writable'} as const;
    if (!(yield* fs.exists(team.worktree).pipe(Effect.orElseSucceed(() => false))))
      return {
        detail: `share ${share.id} local root ${team.worktree} is missing`,
        reason: 'share-root-missing',
      } as const;
  }
  return undefined;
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
