import {Array as EffectArray, Console, Effect, FileSystem, Option, Path} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import {threadnoteStorageLayout} from '@threadnote/store/layout';
import {uriSegment} from '@threadnote/workspace/manifest';
import type {RuntimeConfig} from '@threadnote/workspace/config';

/** The data home and its layout roots. Semantic private storage refuses a home that another account can open. */
export const privateHomeDirectories = (
  path: Path.Path,
  config: Pick<RuntimeConfig, 'agentContextHome' | 'account' | 'user'>,
) => {
  const layout = threadnoteStorageLayout(path, config.agentContextHome, config.account, uriSegment(config.user));
  return [
    layout.home,
    layout.canonicalRoot,
    layout.cacheRoot,
    layout.indexesRoot,
    layout.locksRoot,
    layout.logsRoot,
    layout.migrationRoot,
    layout.modelsRoot,
    layout.resourcesRoot,
    layout.sharesRoot,
    layout.temporaryRoot,
    layout.userMemoriesRoot,
  ];
};

/**
 * Creates missing directories with mode 0700 (unless `create` is false) and removes group and other mode bits from existing directories that the
 * current account owns. Earlier releases could leave the home at the umask default. ACLs and directories of another
 * owner are never changed. Windows uses ACLs only, so this is a no-op there. Returns the directories it restricted.
 */
export const ensurePrivateHome = Effect.fn('home.ensurePrivate')(function* (
  config: Pick<RuntimeConfig, 'agentContextHome' | 'account' | 'user'>,
  options: {readonly dryRun: boolean; readonly create?: boolean},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const directories = privateHomeDirectories(path, config);
  const restricted: string[] = [];
  for (const directory of directories) {
    if (!options.dryRun && options.create !== false)
      yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
    if (system.platform === 'win32' || system.userId === undefined) continue;
    const info = yield* fs.stat(directory).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== 'Directory') continue;
    if (Option.getOrUndefined(info.value.uid) !== system.userId || (info.value.mode & 0o077) === 0) continue;
    if (!options.dryRun) yield* fs.chmod(directory, info.value.mode & 0o700);
    restricted.push(directory);
  }
  return restricted;
});

export const reportPrivateHome = (restricted: readonly string[], dryRun: boolean) =>
  restricted.length === 0
    ? Effect.void
    : Console.log(
        `${dryRun ? 'Would restrict' : 'Restricted'} ${restricted.length} Threadnote data director${restricted.length === 1 ? 'y' : 'ies'} to the owner (mode 700): ${EffectArray.join(restricted, ', ')}`,
      );
