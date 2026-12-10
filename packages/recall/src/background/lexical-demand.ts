import {SecureRandom} from 'effect/crypto';
import {Array as EffectArray, Clock, Effect, FileSystem, Option, Path, Schema} from 'effect';
import {runtimeReadBoundedRegularFileAttempt} from '@threadnote/platform/system';
import {fromPromiseInterruptibleAwaiting} from '@threadnote/platform/errors';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {readCanonicalMutationGeneration} from '@threadnote/store/resource/mutation_generation';
import {RecallEmbeddingWakePort} from './demand.js';

const maintenanceWorkSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literals(['synchronize']),
    sources: Schema.Boolean,
    teams: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(16))),
  }),
  Schema.Struct({
    kind: Schema.Literals(['anchors']),
    callerCwd: Schema.String.check(Schema.isMaxLength(4096)),
    repositoryId: Schema.String.check(Schema.isMaxLength(256)),
    worktreeId: Schema.String.check(Schema.isMaxLength(256)),
    codeRefs: Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(Schema.isMaxLength(8)),
  }),
]);
export type RecallReadMaintenanceWork = typeof maintenanceWorkSchema.Type;

export interface RecallLexicalScope {
  readonly account: string;
  readonly agentContextHome: string;
  readonly user: string;
  readonly manifestPath?: string;
  readonly includeInactive: boolean;
  readonly work?: RecallReadMaintenanceWork;
}
const demandSchema = Schema.Struct({
  // Older workers must reject new reconciliation intent rather than drop it.
  version: Schema.Literals([1, 2, 3]),
  account: Schema.String.check(Schema.isMaxLength(256)),
  user: Schema.String.check(Schema.isMaxLength(256)),
  includeInactive: Schema.Boolean,
  reconcile: Schema.optionalKey(Schema.Boolean),
  // Documents a read found stale. Only they need a targeted refresh; `reconcile` stays for an unknown change set.
  staleUris: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(512)))),
  work: Schema.optionalKey(maintenanceWorkSchema),
  manifestPath: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
  revision: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/u))),
  completedAt: Schema.optionalKey(Schema.Finite),
  notBefore: Schema.optionalKey(Schema.Finite),
  sourceGeneration: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  failures: Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 8})),
});
export type RecallLexicalDemand = typeof demandSchema.Type;
/** More stale documents than this, or more encoded bytes than this, no longer fit one demand file: reconcile instead. */
const MAX_STALE_URIS = 32;
const MAX_STALE_URI_BYTES = 3072;
const MAX_STALE_URI_LENGTH = 512;
export const recallLexicalDemandKey = (scope: Omit<RecallLexicalScope, 'agentContextHome'>) =>
  sha256HexSync(
    JSON.stringify([
      scope.account,
      scope.user,
      scope.includeInactive,
      scope.manifestPath ?? null,
      ...(scope.work
        ? [
            scope.work.kind === 'anchors'
              ? [scope.work.kind, scope.work.repositoryId, scope.work.worktreeId]
              : [
                  scope.work.kind,
                  scope.work.sources,
                  scope.work.teams === undefined ? null : [...scope.work.teams].sort(),
                ],
          ]
        : []),
    ]),
  );
export const RECALL_LEXICAL_DEMAND_DIRECTORY = 'lexical-demand-v1';
export class RecallLexicalDemandUnavailable extends Schema.TaggedError<
  RecallLexicalDemandUnavailable,
  {readonly brand: unique symbol}
>()('RecallLexicalDemandUnavailable', {message: Schema.String}) {}
const unavailable = () =>
  RecallLexicalDemandUnavailable.make({message: 'Lexical maintenance demand could not be persisted.'});
const location = (path: Path.Path, scope: RecallLexicalScope) => {
  const directory = path.join(scope.agentContextHome, 'recall', RECALL_LEXICAL_DEMAND_DIRECTORY);
  const key = recallLexicalDemandKey(scope);
  return {directory, state: path.join(directory, key + '.json'), lock: path.join(directory, key + '.lock')};
};
const readFile = (filename: string, replacement: 'classify' | 'reject' = 'classify') =>
  Effect.gen(function* () {
    let initial = true;
    for (;;) {
      const attempt = yield* fromPromiseInterruptibleAwaiting(
        signal => runtimeReadBoundedRegularFileAttempt(filename, 8192, {signal, replacement}),
        unavailable,
      );
      if (attempt.status === 'missing') {
        if (initial) return undefined;
        return yield* unavailable();
      }
      initial = false;
      if (attempt.status === 'replaced') {
        yield* Effect.yieldNow;
        continue;
      }
      const text = yield* Effect.try({
        try: () => new TextDecoder('utf-8', {fatal: true}).decode(attempt.bytes),
        catch: unavailable,
      });
      return yield* Schema.decodeEffect(Schema.fromJsonString(demandSchema))(text).pipe(Effect.mapError(unavailable));
    }
  });
export const recallLexicalScopeIsValid = (path: Path.Path, scope: Omit<RecallLexicalScope, 'agentContextHome'>) =>
  EffectArray.every(
    [scope.account, scope.user],
    value => value.length > 0 && value !== '.' && value !== '..' && !/[\\/\0]/u.test(value),
  ) &&
  (scope.manifestPath === undefined || path.isAbsolute(scope.manifestPath)) &&
  (scope.work?.kind !== 'anchors' || path.isAbsolute(scope.work.callerCwd));

const readScopedDemand = Effect.fn('recall.readLexicalDemand')(function* (
  scope: RecallLexicalScope,
  replacement: 'classify' | 'reject',
) {
  const path = yield* Path.Path;
  if (!recallLexicalScopeIsValid(path, scope)) return yield* unavailable();
  const file = location(path, scope).state;
  const state = yield* readFile(file, replacement);
  if (state === undefined) return undefined;
  if (recallLexicalDemandKey(state) !== recallLexicalDemandKey(scope)) return yield* unavailable();
  return state;
});
export const readRecallLexicalDemand = (scope: RecallLexicalScope) => readScopedDemand(scope, 'classify');
export const readRecallLexicalScope = Effect.fn('recall.readLexicalScope')(function* (home: string, filename: string) {
  if (!/^[a-f0-9]{64}\.json$/u.test(filename)) return undefined;
  const path = yield* Path.Path;
  const state = yield* readFile(path.join(home, 'recall', RECALL_LEXICAL_DEMAND_DIRECTORY, filename));
  if (
    state === undefined ||
    !recallLexicalScopeIsValid(path, state) ||
    filename !== recallLexicalDemandKey(state) + '.json'
  )
    return yield* unavailable();
  return state.revision && state.failures < 8 ? {...state, agentContextHome: home} : undefined;
});
const update = <A>(
  scope: RecallLexicalScope,
  f: (state: RecallLexicalDemand) => {state: RecallLexicalDemand; value: A},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* SecureRandom.SecureRandom;
    if (!recallLexicalScopeIsValid(path, scope) || (yield* fs.stat(scope.agentContextHome)).type !== 'Directory')
      return yield* unavailable();
    const files = location(path, scope);
    // Never recreate a deleted/uninstalled home.
    for (const directory of [path.join(scope.agentContextHome, 'recall'), files.directory]) {
      yield* fs
        .makeDirectory(directory, {mode: 0o700})
        .pipe(
          Effect.catchTag('PlatformError', error =>
            error.reason._tag === 'AlreadyExists' ? Effect.void : Effect.fail(error),
          ),
        );
      if (
        (yield* fs.stat(directory)).type !== 'Directory' ||
        Option.isSome(yield* fs.readLink(directory).pipe(Effect.option))
      )
        return yield* unavailable();
    }
    return yield* withExclusiveFileLock(
      fs,
      files.lock,
      {
        createParentDirectory: false,
        retryIntervalMilliseconds: 5,
        staleAfterMilliseconds: 5000,
        // Each holder writes and syncs one small file. Many concurrent writers and the worker
        // can queue behind it; read paths still bound this wait with their own budgets.
        waitTimeoutMilliseconds: 1000,
        useCanonicalProcessStartIdentity: true,
      },
      Effect.gen(function* () {
        const previous = yield* readScopedDemand(scope, 'reject');
        const result = f(
          previous ?? {
            version: 2,
            account: scope.account,
            user: scope.user,
            includeInactive: scope.includeInactive,
            ...(scope.work ? {work: scope.work} : {}),
            ...(scope.manifestPath === undefined ? {} : {manifestPath: scope.manifestPath}),
            failures: 0,
          },
        );
        if (result.state === previous) return result.value;
        // An older worker would drop `staleUris` and call the demand done, so it must reject this version.
        const encoded = JSON.stringify({...result.state, version: result.state.staleUris?.length ? 3 : 2}) + '\n';
        yield* Schema.decodeEffect(Schema.fromJsonString(demandSchema))(encoded);
        if (new TextEncoder().encode(encoded).byteLength > 8192) return yield* unavailable();
        const temporary = path.join(files.directory, (yield* crypto.uuidV4()) + '.tmp');
        yield* Effect.acquireUseRelease(
          fs.writeFileString(temporary, encoded, {mode: 0o600, flag: 'wx'}).pipe(Effect.as(temporary)),
          file => syncWritableFile(fs, file).pipe(Effect.andThen(fs.rename(file, files.state))),
          file => fs.remove(file, {force: true}).pipe(Effect.ignore),
        );
        yield* syncDirectoryBestEffort(fs, files.directory);
        return result.value;
      }),
    );
  }).pipe(Effect.mapError(unavailable));

/** Coalesce configuration, but fence completion against every later enqueue event. */
export const requestRecallLexicalRefresh = Effect.fn('recall.requestLexicalRefresh')(function* (
  scope: RecallLexicalScope,
  options: {
    readonly reconcile?: boolean;
    readonly coalesce?: boolean;
    /** Stale documents the caller observed; a targeted refresh covers them, a forced reconcile is not needed. */
    readonly staleUris?: readonly string[];
  } = {},
) {
  const revision = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const sourceGeneration = yield* readCanonicalMutationGeneration(
    yield* FileSystem.FileSystem,
    yield* Path.Path,
    scope.agentContextHome,
    scope.account,
  );
  const now = yield* Clock.currentTimeMillis;
  const selected = yield* update(scope, state => {
    const pendingStale = state.revision !== undefined ? (state.staleUris ?? []) : [];
    const staleUris = [...new Set([...pendingStale, ...(options.staleUris ?? [])])];
    const overflow =
      staleUris.length > MAX_STALE_URIS ||
      EffectArray.some(staleUris, uri => uri.length > MAX_STALE_URI_LENGTH) ||
      new TextEncoder().encode(JSON.stringify(staleUris)).byteLength > MAX_STALE_URI_BYTES;
    const reconcile =
      (state.revision !== undefined && state.reconcile === true) || options.reconcile === true || overflow;
    const escalated = reconcile && state.reconcile !== true;
    const {staleUris: _staleUris, ...stateWithoutStale} = state;
    // A read repeats its stale observation until the index catches up, so a pending revision of this canonical
    // generation already covers it. Rotating the revision would fence the worker's running pass out of
    // completion, and each read during a long pass restarted it. A writer's one-shot request never coalesces.
    if (
      options.coalesce === true &&
      state.revision !== undefined &&
      state.failures < 8 &&
      state.sourceGeneration === sourceGeneration &&
      !escalated &&
      staleUris.length === pendingStale.length &&
      scope.work === undefined
    )
      return {state, value: state.revision};
    return scope.work?.kind === 'synchronize' &&
      !reconcile &&
      !state.revision &&
      state.completedAt !== undefined &&
      state.completedAt <= now &&
      now - state.completedAt < 60_000
      ? {state, value: 'current'}
      : state.failures >= 8 &&
          state.sourceGeneration === sourceGeneration &&
          state.notBefore !== undefined &&
          state.notBefore > now
        ? {
            state: escalated ? {...state, revision, reconcile: true} : state,
            value: undefined,
          }
        : {
            state: {
              ...stateWithoutStale,
              ...(scope.work ? {work: scope.work} : {}),
              ...(reconcile || staleUris.length === 0 ? {} : {staleUris}),
              revision,
              reconcile,
              sourceGeneration,
              failures: state.sourceGeneration === sourceGeneration && state.failures < 8 ? state.failures : 0,
              notBefore:
                state.sourceGeneration === sourceGeneration && state.failures < 8 ? state.notBefore : undefined,
            },
            value: revision,
          };
  });
  if (selected === undefined) return yield* unavailable();
  if (selected === 'current') return selected;
  const wake = yield* RecallEmbeddingWakePort;
  // Accepted demand always gets its complete wake. A caller timeout that interrupted the wake
  // after it published launch authority, but before the spawn, would strand the demand.
  if (wake) yield* wake(scope.agentContextHome).pipe(Effect.ignore, Effect.uninterruptible);
  return selected;
});
export const completeRecallLexicalRefresh = Effect.fn('recall.completeLexicalRefresh')(function* (
  scope: RecallLexicalScope,
  revision: string,
) {
  const completedAt = yield* Clock.currentTimeMillis;
  return yield* update(scope, state => {
    if (state.revision !== revision) return {state, value: false};
    const {revision: _revision, notBefore: _notBefore, reconcile: _reconcile, staleUris: _staleUris, ...rest} = state;
    return {
      state: {...rest, failures: 0, completedAt},
      value: true,
    };
  });
});
export const failRecallLexicalRefresh = Effect.fn('recall.failLexicalRefresh')(function* (
  scope: RecallLexicalScope,
  revision: string,
  terminal = false,
) {
  const now = yield* Clock.currentTimeMillis;
  return yield* update(scope, state => {
    if (state.revision !== revision) return {state, value: false};
    const failures = terminal ? 8 : Math.min(8, state.failures + 1);
    return {
      state: {...state, failures, notBefore: now + (failures >= 8 ? 60_000 : Math.min(30_000, 1000 * 2 ** failures))},
      value: true,
    };
  });
});
export const deferRecallLexicalRefresh = Effect.fn('recall.deferLexicalRefresh')(function* (
  scope: RecallLexicalScope,
  revision: string,
  delay: number,
) {
  const now = yield* Clock.currentTimeMillis;
  return yield* update(scope, state =>
    state.revision !== revision ? {state, value: false} : {state: {...state, notBefore: now + delay}, value: true},
  );
});
