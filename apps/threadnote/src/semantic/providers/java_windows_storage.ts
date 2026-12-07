import * as EffectArray from 'effect/Array';
import {Effect, FileSystem, Option, String as EffectString} from 'effect';
import {SecureRandom} from 'effect/crypto';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  platformPathFor,
  runtimeAssertPrivateWriterDirectoryCurrent,
  runtimeClosePrivateWriterDirectory,
  runtimeCreateWindowsPrivateScratch,
  runtimeOpenPrivateWriterChild,
  runtimeOpenPrivateWriterDirectory,
  runtimeProvisionPrivateWriterDirectory,
  runtimePublishPrivateWriterFile,
  runtimeRetainWindowsPrivateWriterFiles,
  type RuntimePrivateWriterDirectory,
} from '@threadnote/platform/system';
import {LspFault} from '../lsp_transport.js';

const fail = () => LspFault.make({code: 'prerequisite'});

export const verifyWindowsJavaDirectory = (directory: string, create = false) =>
  Effect.try({
    try: () => {
      const owner = create
        ? runtimeProvisionPrivateWriterDirectory(directory)
        : runtimeOpenPrivateWriterDirectory(directory);
      try {
        runtimeAssertPrivateWriterDirectoryCurrent(owner);
      } finally {
        runtimeClosePrivateWriterDirectory(owner);
      }
    },
    catch: fail,
  });

/** Stores generated analysis inputs under the original Windows workspace and file handles. */
export const makeWindowsJavaStorage = Effect.fn('semantic.makeWindowsJavaStorage')(function* (
  parent: string,
  canDisposeUnstarted: () => boolean,
) {
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  const fs = yield* FileSystem.FileSystem;
  if (Option.isNone(random)) return yield* fail();
  const name = 'java-' + EffectString.slice(0, 32)(sha256HexSync(yield* random.value.randomBytes(16)));
  const path = platformPathFor('win32');
  const allocate = () => {
    const owner = runtimeOpenPrivateWriterDirectory(parent);
    try {
      const scratch = runtimeCreateWindowsPrivateScratch(owner, name, ['workspace'], true);
      try {
        const workspace = runtimeOpenPrivateWriterDirectory(path.join(scratch.path, 'workspace'));
        return {owner, scratch, workspace, directories: new Map([[workspace.path, workspace]]), closed: false};
      } catch (error) {
        scratch.close(true);
        throw error;
      }
    } catch (error) {
      runtimeClosePrivateWriterDirectory(owner);
      throw error;
    }
  };
  type Storage = ReturnType<typeof allocate> & {model?: RuntimePrivateWriterDirectory};
  const release = (storage: Storage) =>
    Effect.try({
      try: () => {
        if (storage.closed) return;
        storage.closed = true;
        let closeFailed = false;
        const owners = Array.from(storage.directories.values());
        if (storage.model) owners.push(storage.model);
        for (const handle of EffectArray.reverse(owners)) {
          try {
            runtimeClosePrivateWriterDirectory(handle);
          } catch {
            closeFailed = true;
          }
        }
        if (closeFailed) throw fail();
        try {
          storage.scratch.close(true);
        } finally {
          runtimeClosePrivateWriterDirectory(storage.owner);
        }
      },
      catch: fail,
    });
  const storage: Storage = yield* Effect.acquireRelease(Effect.try({try: allocate, catch: fail}), owner =>
    canDisposeUnstarted() ? release(owner).pipe(Effect.orDie) : Effect.void,
  );
  const {directories, workspace} = storage;
  const scopedDirectory = (directory: string): RuntimePrivateWriterDirectory => {
    const handle = directories.get(directory);
    if (!handle) throw fail();
    runtimeAssertPrivateWriterDirectoryCurrent(handle);
    return handle;
  };
  const verify = Effect.try({
    try: () => {
      for (const directory of directories.keys()) scopedDirectory(directory);
    },
    catch: fail,
  });
  return {
    directory: workspace.path,
    verify,
    create: (directory: string) =>
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => {
            if (directories.has(directory)) throw fail();
            const parent = scopedDirectory(path.dirname(directory));
            const child = runtimeOpenPrivateWriterChild(parent, path.basename(directory), 'exclusive');
            if (child.path !== directory) {
              runtimeClosePrivateWriterDirectory(child);
              throw fail();
            }
            directories.set(directory, child);
          },
          catch: fail,
        });
        if ((yield* fs.readDirectory(directory)).length !== 0) return yield* fail();
        yield* verify;
      }),
    publish: (directory: string, files: readonly {name: string; bytes: Uint8Array; maximumBytes: number}[]) =>
      Effect.try({
        try: () => {
          const target = scopedDirectory(directory);
          const published = EffectArray.map(files, ({name, bytes, maximumBytes}) => {
            if (bytes.length > maximumBytes) throw fail();
            const result = runtimePublishPrivateWriterFile(target, name, bytes, {
              mode: 'exclusive',
              nonce: sha256HexSync(target.path + '\0' + name),
              assertCurrentSync: () => runtimeAssertPrivateWriterDirectoryCurrent(target),
            });
            if (result.status !== 'published') throw fail();
            return {name, maximumBytes, identity: result.identity, allowWrite: false};
          });
          const read = runtimeRetainWindowsPrivateWriterFiles(target, published);
          return (name: string) => Effect.try({try: () => read(name), catch: fail});
        },
        catch: fail,
      }),
    openModel: (directory: string) =>
      Effect.try({
        try: () => {
          if (storage.closed || storage.model) throw fail();
          const handle = runtimeOpenPrivateWriterDirectory(directory);
          storage.model = handle;
          return handle;
        },
        catch: fail,
      }),
    close: release(storage),
  };
});

export type WindowsJavaStorage = Effect.Success<ReturnType<typeof makeWindowsJavaStorage>>;
