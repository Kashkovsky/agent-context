import {homedir} from 'node:os';
import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import {Cause, Clock, Config, Effect, FileSystem, Option, Path, Predicate} from 'effect';
import {runtimeLstat, runtimeStat, type RuntimeBigIntStats} from '@threadnote/platform/system';
import {fromPromiseInterruptibleAwaiting} from '@threadnote/platform/errors';
import {CommandExecutor} from '@threadnote/platform/command';
import {digestLimits, gitOutput} from './git_index_digest.js';
import {SemanticUntrackedContent, type UntrackedContentNote} from './lsp_transport.js';
import {gitIgnoredPaths, gitMetadataEntries, packageInstallRecords, reftableHead} from './fingerprint.js';

/**
 * A proof that nothing the TypeScript project basis reads has changed since the basis was computed. The basis hashes
 * the whole worktree, so every query would pay for the repository size. The proof is a stat snapshot of the same
 * inputs, taken in this process: it holds while every non-ignored file and directory (a new, removed or renamed entry
 * changes its directory), every `node_modules` install record, the Git index and exclude files, the Git settings that
 * change how files are read, and the HEAD and ref metadata still carry the stamps they had. Any difference, or any
 * failure to look, makes the proof fail, and the caller computes the full basis again.
 *
 * No proof exists, so the full basis is always used, for a root outside a Git top level, a reftable repository, a
 * submodule or nested repository, a tree over the entry limit, and a tree with an entry changed in the last
 * `racyMilliseconds` (its stamp could still be reused by a later write).
 */
export interface TypeScriptBasisProof {
  readonly canonical: string;
  /** The Git index, exclude, attributes and config files, which the stamps of `head` cover. */
  readonly gitFiles: ReadonlyArray<string>;
  /** Stamps of the cheap parts: Git metadata, Git settings and the Git files. */
  readonly head: string;
  /** Path and stamp of every non-ignored entry. */
  readonly entries: ReadonlyArray<readonly [string, string]>;
}

/** A write inside this window of the snapshot may share its timestamp with a later write. */
const racyMilliseconds = 2000;
const unprovableMilliseconds = 5000;
const maximumProofEntries = 500_000;
const concurrentStats = 32;
const settingsPattern = '^core\\.(autocrlf|eol|safecrlf|excludesfile|attributesfile|ignorecase|symlinks)$';

/** Any failure to look, a thrown defect included, is an answer of no proof; only an interruption passes. */
const failedToLook =
  <B>(answer: () => B) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    effect.pipe(Effect.catchCause(cause => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.sync(answer))));
const stamp = (info: RuntimeBigIntStats) =>
  `${info.dev}:${info.ino}:${info.size}:${info.mode}:${info.mtimeNs}:${info.ctimeNs}`;
const absentCodes = ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP'];
/** The stamp of a path, or `missing` for one that is not there. A follow stat reads through a symlink. */
const stampOf = (file: string, follow: boolean) =>
  fromPromiseInterruptibleAwaiting(
    () =>
      (follow ? runtimeStat(file) : runtimeLstat(file)).then(stamp, (cause: unknown) => {
        if (Predicate.hasProperty(cause, 'code') && absentCodes.includes(String(cause.code))) return 'missing';
        throw cause;
      }),
    cause => cause,
  );
/** Stamps of the part of the proof that is not a worktree entry; the settings output is part of the text. */
const headStamp = Effect.fn('semantic.typeScriptBasisProofHead')(function* (
  canonical: string,
  gitFiles: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const metadata = yield* gitMetadataEntries(canonical);
  const settings = Option.getOrElse(
    yield* gitOutput(canonical, ['config', '-z', '--path', '--get-regexp', settingsPattern], 64 * 1024),
    () => '',
  );
  // A global exclude or attribute file changes what is ignored or converted without touching the worktree.
  const configured = EffectArray.flatMap(EffectString.split('\0')(settings), line => {
    const [key, value] = EffectString.split('\n')(line);
    return (key === 'core.excludesfile' || key === 'core.attributesfile') && value !== undefined
      ? [path.resolve(canonical, value)]
      : [];
  });
  // Git reads these defaults when the settings above do not name a file.
  const configuration = Option.getOrElse(
    yield* Config.option(Config.String('XDG_CONFIG_HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>())),
    () => path.join(homedir(), '.config'),
  );
  const defaults = [path.join(configuration, 'git', 'ignore'), path.join(configuration, 'git', 'attributes')];
  const stamps = yield* Effect.forEach([...gitFiles, ...defaults, ...configured], file => stampOf(file, true), {
    concurrency: concurrentStats,
  });
  return JSON.stringify([metadata, settings, gitFiles, configured, stamps]);
});

/** Stats the worktree below `root`, or none where no proof is possible. Failures are never raised. */
export const captureTypeScriptBasisProof = Effect.fn('semantic.captureTypeScriptBasisProof')(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const canonical = yield* fs.realPath(root);
    if (canonical !== path.resolve(root)) return Option.none<TypeScriptBasisProof>();
    const started = Number(yield* Clock.currentTimeMillis);
    const racy = BigInt(started - racyMilliseconds) * 1_000_000n;
    // The reftable HEAD is a fixed stub, so its metadata files prove nothing.
    if (Option.isSome(yield* reftableHead(canonical))) return Option.none<TypeScriptBasisProof>();
    const layout = yield* gitOutput(
      canonical,
      [
        'rev-parse',
        '--show-toplevel',
        '--git-path',
        'index',
        '--git-path',
        'info/exclude',
        '--git-path',
        'info/attributes',
        '--git-path',
        'config',
      ],
      digestLimits.smallGitOutputBytes,
    );
    if (Option.isNone(layout)) return Option.none<TypeScriptBasisProof>();
    const lines = EffectString.split('\n')(layout.value);
    if (lines.length !== 6 || (yield* fs.realPath(lines[0])) !== canonical) return Option.none<TypeScriptBasisProof>();
    const gitFiles = EffectArray.map(lines.slice(1, 5), line => path.resolve(canonical, line));
    const ignored = yield* gitIgnoredPaths(canonical);
    const entries: [string, string][] = [];
    let refused = false;
    const record = (file: string, value: string, info?: RuntimeBigIntStats) => {
      entries.push([file, value]);
      if (info !== undefined && info.mtimeNs >= racy) refused = true;
      if (entries.length > maximumProofEntries) refused = true;
    };
    const rootInfo = yield* fromPromiseInterruptibleAwaiting(
      () => runtimeLstat(canonical),
      cause => cause,
    );
    record(canonical, stamp(rootInfo), rootInfo);
    const pending = [canonical];
    while (pending.length > 0 && !refused) {
      const directory = pending.pop()!;
      const names = yield* fs.readDirectory(directory);
      yield* Effect.forEach(
        names,
        name =>
          Effect.gen(function* () {
            if (refused) return;
            const file = path.join(directory, name);
            const relative = EffectString.replaceAll(path.sep, '/')(path.relative(canonical, file));
            if (name === '.git') {
              // The root's `.git` is the Git metadata; any other is a nested repository the basis digests on its own.
              if (directory !== canonical) refused = true;
              return;
            }
            if (ignored.has(relative) || ignored.has(`${relative}/`)) {
              if (name === 'node_modules')
                yield* Effect.forEach(
                  packageInstallRecords,
                  installRecord =>
                    Effect.gen(function* () {
                      const recordFile = path.join(file, installRecord);
                      record(recordFile, yield* stampOf(recordFile, false));
                    }),
                  {concurrency: concurrentStats, discard: true},
                );
              return;
            }
            const info = yield* fromPromiseInterruptibleAwaiting(
              () => runtimeLstat(file),
              cause => cause,
            );
            record(file, stamp(info), info);
            if (info.isDirectory()) pending.push(file);
            // A link is read through, so its target's state is part of the basis too.
            else if (info.isSymbolicLink()) {
              entries.push([`${file}\0target`, yield* stampOf(file, true)]);
              entries.push([`${file}\0resolved`, yield* fs.realPath(file).pipe(Effect.orElseSucceed(() => 'missing'))]);
            }
          }),
        {concurrency: concurrentStats, discard: true},
      );
    }
    if (refused) return Option.none<TypeScriptBasisProof>();
    return Option.some<TypeScriptBasisProof>({
      canonical,
      gitFiles,
      head: yield* headStamp(canonical, gitFiles),
      entries,
    });
  },
  failedToLook(() => Option.none<TypeScriptBasisProof>()),
);

/** True while every stamp of the proof is unchanged. A failure to look is a change. */
export const typeScriptBasisProofHolds = Effect.fn('semantic.typeScriptBasisProofHolds')(
  function* (proof: TypeScriptBasisProof) {
    const fs = yield* FileSystem.FileSystem;
    // The cheap parts first.
    if ((yield* headStamp(proof.canonical, proof.gitFiles)) !== proof.head) return false;
    const current = (key: string) => {
      const marker = EffectString.indexOf('\0')(key);
      if (Option.isNone(marker)) return stampOf(key, false);
      const file = EffectString.slice(0, marker.value)(key);
      return EffectString.slice(marker.value + 1)(key) === 'target'
        ? stampOf(file, true)
        : fs.realPath(file).pipe(Effect.orElseSucceed(() => 'missing'));
    };
    for (const batch of EffectArray.chunksOf(proof.entries, 1024)) {
      const stamps = yield* Effect.forEach(batch, ([key]) => current(key), {concurrency: concurrentStats});
      if (EffectArray.some(stamps, (value, index) => value !== batch[index][1])) return false;
    }
    return true;
  },
  failedToLook(() => false),
);

/**
 * The last project basis with its proof, for one worktree. While the proof holds, the stored basis is the one a full
 * digest would compute, so a query does not hash the repository again. A basis without a proof is computed every time.
 */
export const makeProvenTypeScriptBasis = Effect.fn('semantic.makeProvenTypeScriptBasis')(function* (
  command: CommandExecutor['Service'],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let held: {worktree: string; digest: string; proof: TypeScriptBasisProof; note?: UntrackedContentNote} | undefined;
  /** After a refused snapshot the full basis is computed alone for a while, so a tree that never has a proof pays no walk. */
  let unprovableUntil = 0;
  return <E, R>(worktree: string, compute: Effect.Effect<string, E, R>) =>
    Effect.gen(function* () {
      const notify = yield* SemanticUntrackedContent;
      const stored = held;
      if (stored?.worktree === worktree && (yield* typeScriptBasisProofHolds(stored.proof))) {
        if (stored.note) notify(stored.note);
        return stored.digest;
      }
      held = undefined;
      const now = Number(yield* Clock.currentTimeMillis);
      // The snapshot comes first: the proof then covers the digest, which reads the tree after it.
      const proof =
        now < unprovableUntil ? Option.none<TypeScriptBasisProof>() : yield* captureTypeScriptBasisProof(worktree);
      if (Option.isNone(proof) && now >= unprovableUntil) unprovableUntil = now + unprovableMilliseconds;
      let note: UntrackedContentNote | undefined;
      const digest = yield* compute.pipe(
        Effect.provideService(SemanticUntrackedContent, found => {
          note = found;
          notify(found);
        }),
      );
      if (Option.isSome(proof) && (yield* typeScriptBasisProofHolds(proof.value)))
        held = {worktree, digest, proof: proof.value, note};
      return digest;
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(CommandExecutor, command),
    );
});
