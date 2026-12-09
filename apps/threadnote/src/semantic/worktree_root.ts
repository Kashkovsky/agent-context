import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import {Effect, FileSystem, Path} from 'effect';

/**
 * The canonical Git worktree root that contains a directory, or the canonical directory itself outside Git or inside
 * a `.git` directory. Semantic profiles key on this root, so every semantic tool resolves callerCwd through it.
 * Like `git rev-parse --show-toplevel`, the nearest ancestor with a `.git` directory or file is the top level; no
 * process runs, so disabled or missing semantics still start nothing.
 */
export const resolveWorktreeRoot = Effect.fn('semantic.resolveWorktreeRoot')(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonical = yield* fs.realPath(directory);
  if (EffectArray.some(EffectString.split(path.sep)(canonical), segment => segment === '.git')) return canonical;
  for (let current = canonical; ; current = path.dirname(current)) {
    if (yield* fs.exists(path.join(current, '.git')).pipe(Effect.orElseSucceed(() => false))) return current;
    if (path.dirname(current) === current) return canonical;
  }
});

/** The requested project: the worktree root by default, else resolved from the caller directory. */
export const resolveProjectPath = Effect.fn('semantic.resolveProjectPath')(function* (
  root: string,
  cwd: string,
  project: string | undefined,
) {
  const path = yield* Path.Path;
  return project === undefined ? root : path.resolve(cwd, project);
});

/** A relative source file resolves against the requested project, or against the caller directory without one. */
export const relativeFileBase = (cwd: string, project: string, requested: string | undefined) =>
  requested === undefined ? cwd : project;
