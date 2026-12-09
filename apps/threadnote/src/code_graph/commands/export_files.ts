import {Effect, FileSystem, Option} from 'effect';
import {
  runtimeFileDescriptorStatSync,
  runtimePathStatSync,
  runtimePlatform,
  type RuntimeNativeFileStat,
} from '@threadnote/platform/system';
import {CodeGraphCommandError} from './error.js';

export interface CodeGraphExportTemporaryIdentity {
  readonly birthtimeMilliseconds: number;
  readonly dev: string;
  readonly ino: string;
  readonly mode: number;
  readonly modifiedAtMilliseconds: number;
  readonly size: bigint;
}

export function verifyOwnedExportTemporary(
  fs: FileSystem.FileSystem,
  temporary: string,
  expected: CodeGraphExportTemporaryIdentity,
) {
  return Effect.gen(function* () {
    if (Option.isSome(yield* fs.readLink(temporary).pipe(Effect.option))) {
      return yield* CodeGraphCommandError.make({message: 'Export temporary path was replaced by a symbolic link.'});
    }
    const current = yield* exportTemporaryIdentityAtPath(fs, temporary);
    if (Option.isNone(current) || !sameExportFile(expected, current.value)) {
      return yield* CodeGraphCommandError.make({
        message: 'Export temporary path no longer identifies the private output file.',
      });
    }
  });
}

export function verifyPublishedExportOutput(
  fs: FileSystem.FileSystem,
  output: string,
  expected: CodeGraphExportTemporaryIdentity,
) {
  return Effect.gen(function* () {
    if (Option.isSome(yield* fs.readLink(output).pipe(Effect.option))) {
      yield* fs.remove(output, {force: true});
      return yield* CodeGraphCommandError.make({message: 'Export publication did not link the private output file.'});
    }
    const identity = yield* exportTemporaryIdentityAtPath(fs, output);
    if (
      Option.isSome(identity) &&
      sameExportFile(expected, identity.value) &&
      Option.isNone(yield* fs.readLink(output).pipe(Effect.option))
    ) {
      return;
    }
    if (Option.isSome(yield* fs.readLink(output).pipe(Effect.option))) {
      yield* fs.remove(output, {force: true});
      return yield* CodeGraphCommandError.make({message: 'Export publication did not link the private output file.'});
    }
    if (Option.isSome(identity)) yield* removeOwnedExportTemporary(fs, output, identity.value);
    return yield* CodeGraphCommandError.make({message: 'Export publication did not link the private output file.'});
  });
}

export function removeOwnedExportTemporary(
  fs: FileSystem.FileSystem,
  temporary: string,
  expected: CodeGraphExportTemporaryIdentity,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (Option.isSome(yield* fs.readLink(temporary).pipe(Effect.option))) return;
    const currentIdentity = yield* exportTemporaryIdentityAtPath(fs, temporary);
    if (Option.isSome(currentIdentity) && sameExportFile(expected, currentIdentity.value)) {
      yield* fs.remove(temporary, {force: true});
    }
  }).pipe(Effect.ignore);
}

export function removeOpenedExportTemporary(
  fs: FileSystem.FileSystem,
  temporary: string,
  file: FileSystem.File,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const identity = yield* exportTemporaryIdentityFromFile(file);
    if (Option.isSome(identity)) yield* removeOwnedExportTemporary(fs, temporary, identity.value);
  }).pipe(Effect.ignore);
}

export function requireExportTemporaryIdentity(file: FileSystem.File) {
  return Effect.flatMap(exportTemporaryIdentityFromFile(file), identity =>
    Effect.fromOption(identity, () =>
      CodeGraphCommandError.make({
        message: 'Export temporary file has insufficient identity metadata for safe publication.',
      }),
    ),
  );
}

function exportTemporaryIdentity(info: FileSystem.File.Info): Option.Option<CodeGraphExportTemporaryIdentity> {
  const birthtime = Option.getOrUndefined(info.birthtime);
  const ino = Option.getOrUndefined(info.ino);
  const modifiedAt = Option.getOrUndefined(info.mtime);
  return info.type !== 'File' || birthtime === undefined || ino === undefined || modifiedAt === undefined
    ? Option.none()
    : Option.some({
        birthtimeMilliseconds: birthtime.getTime(),
        dev: String(info.dev),
        ino: String(ino),
        mode: info.mode,
        modifiedAtMilliseconds: modifiedAt.getTime(),
        size: info.size,
      });
}

function nativeExportTemporaryIdentity(stat: RuntimeNativeFileStat): Option.Option<CodeGraphExportTemporaryIdentity> {
  if (!stat.isFile() || stat.ino <= 0n) return Option.none();
  const birthtimeMilliseconds = stat.birthtime.getTime();
  const modifiedAtMilliseconds = stat.mtime.getTime();
  const mode = Number(stat.mode);
  if (
    !Number.isFinite(birthtimeMilliseconds) ||
    !Number.isFinite(modifiedAtMilliseconds) ||
    !Number.isSafeInteger(mode)
  ) {
    return Option.none();
  }
  return Option.some({
    birthtimeMilliseconds,
    dev: String(stat.dev),
    ino: String(stat.ino),
    mode,
    modifiedAtMilliseconds,
    size: stat.size,
  });
}

function exportTemporaryIdentityFromFile(file: FileSystem.File) {
  return Effect.gen(function* () {
    if (runtimePlatform !== 'win32') return exportTemporaryIdentity(yield* file.stat);
    // Effect's File.Info stores inode numbers as safe JS numbers. Windows file
    // IDs can exceed that range, so compare the open descriptor's native ID.
    const fd = 'fd' in file ? file.fd : undefined;
    if (typeof fd !== 'number' || !Number.isSafeInteger(fd)) return Option.none();
    return yield* Effect.sync(() => {
      try {
        return nativeExportTemporaryIdentity(runtimeFileDescriptorStatSync(fd));
      } catch {
        return Option.none();
      }
    });
  });
}

function exportTemporaryIdentityAtPath(fs: FileSystem.FileSystem, path: string) {
  return Effect.gen(function* () {
    if (runtimePlatform !== 'win32') {
      const info = yield* fs.stat(path).pipe(Effect.option);
      return Option.flatMap(info, exportTemporaryIdentity);
    }
    return yield* Effect.sync(() => {
      try {
        return nativeExportTemporaryIdentity(runtimePathStatSync(path));
      } catch {
        return Option.none();
      }
    });
  });
}

function sameExportFile(
  expected: CodeGraphExportTemporaryIdentity,
  current: CodeGraphExportTemporaryIdentity,
): boolean {
  return (
    expected.dev === current.dev &&
    expected.ino === current.ino &&
    expected.size === current.size &&
    expected.mode === current.mode &&
    expected.modifiedAtMilliseconds === current.modifiedAtMilliseconds &&
    expected.birthtimeMilliseconds === current.birthtimeMilliseconds
  );
}

export function syncExportDirectory(fs: FileSystem.FileSystem, directory: string): Effect.Effect<void, never> {
  return Effect.scoped(
    fs.open(directory, {flag: 'r'}).pipe(
      Effect.flatMap(file => file.sync),
      Effect.ignore,
    ),
  );
}
