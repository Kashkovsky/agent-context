import * as EffectString from 'effect/String';
import {Effect, FileSystem, Option, Path} from 'effect';
import {canonicalFileUri} from '@threadnote/semantic/contracts';
import {readBoundedText} from './fingerprint.js';

const maxPointerBytes = 4096;

/**
 * The canonical common Git directory of a canonical worktree root, as a file URI, or none. A repository-scoped semantic
 * profile is keyed by this directory, so every linked worktree of one repository shares one setup.
 *
 * Like `git rev-parse --git-common-dir`, but it starts no process and it fails closed: a symlinked `.git`, a linked
 * worktree whose administrative directory does not point back to this root (a moved or copied worktree), a submodule,
 * or a common directory that is not a real Git directory resolves to none. A separate clone has its own common
 * directory and therefore never shares a profile with another clone.
 */
export const resolveSemanticRepository = Effect.fn('semantic.resolveRepository')(function* (worktree: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = Effect.gen(function* () {
    const root = yield* path.fromFileUrl(new URL(worktree));
    const dotGit = path.join(root, '.git');
    if (Option.isSome(yield* fs.readLink(dotGit).pipe(Effect.option))) return Option.none<string>();
    if ((yield* fs.realPath(dotGit)) !== dotGit) return Option.none<string>();
    const kind = (yield* fs.stat(dotGit)).type;
    let common: string;
    if (kind === 'Directory') {
      // A `.git` directory with its own `commondir` is not a plain main worktree; do not guess its owner.
      if (yield* fs.exists(path.join(dotGit, 'commondir'))) return Option.none<string>();
      common = dotGit;
    } else if (kind === 'File') {
      const target = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(yield* readBoundedText(dotGit, maxPointerBytes))?.[1];
      if (target === undefined) return Option.none<string>();
      const gitDir = yield* fs.realPath(path.resolve(root, target));
      // The administrative directory must name this exact `.git` file, so a moved or copied worktree does not inherit.
      const backlink = EffectString.trim(yield* readBoundedText(path.join(gitDir, 'gitdir'), maxPointerBytes));
      if ((yield* fs.realPath(path.resolve(gitDir, backlink))) !== dotGit) return Option.none<string>();
      const commonDir = EffectString.trim(yield* readBoundedText(path.join(gitDir, 'commondir'), maxPointerBytes));
      common = yield* fs.realPath(path.resolve(gitDir, commonDir));
      if (path.dirname(gitDir) !== path.join(common, 'worktrees')) return Option.none<string>();
    } else return Option.none<string>();
    if ((yield* fs.stat(common)).type !== 'Directory') return Option.none<string>();
    if ((yield* fs.stat(path.join(common, 'HEAD'))).type !== 'File') return Option.none<string>();
    for (const directory of ['objects', 'refs'])
      if ((yield* fs.stat(path.join(common, directory))).type !== 'Directory') return Option.none<string>();
    return Option.some(canonicalFileUri((yield* path.toFileUrl(common)).href));
  });
  return yield* resolved.pipe(Effect.orElseSucceed(() => Option.none<string>()));
});
