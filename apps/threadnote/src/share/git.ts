import {Array as EffectArray} from 'effect';
import {Console, Context, Effect, FileSystem, Option, Path, Schema} from 'effect';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';

import {CommandExecutor} from '@threadnote/platform/command';

import {SystemInfo} from '@threadnote/platform/system';

import {canonicalMemoryDocumentContent} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';

import {exists, formatShellCommand, isDirectory, isFile, maybeRun, requiredExecutable, runCommand} from '../utils.js';

import type {ChangedFile} from './core.js';

import {
  DEFAULT_GIT_REMOTE_NAME,
  PACK_INDEX_SUFFIX,
  PACK_MANIFEST_SUFFIX,
  SHAREABLE_ARTIFACT_DIR,
  SHAREABLE_ROOT_FILES,
  SHAREABLE_TOP_LEVEL_DIRS,
  ShareOperationError,
  assertSafeShareRelativePath,
  pathIsAbsolute,
  pathJoin,
  pathRelative,
  pathSeparator,
  readdir,
  rm,
} from './core.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const stageShareableChanges = Effect.fn('share.stageShareableChanges')(function* (
  dryRun: boolean,
  git: string,
  worktree: string,
) {
  // Stage repo guidance/metadata plus every shareable top-level dir.
  // native canonical store-generated summaries (.abstract.md, .overview.md) are excluded
  // via the repo's .gitignore (ensureSharedGitignore self-heals it on every
  // sync), so they never get staged even by an unscoped `git add`.
  // First drop any incomplete pack orphaned by a killed publish, so the blanket
  // `git add -A` below never commits a pack index without its manifest.
  yield* removeOrphanPackIndexes(dryRun, git, worktree);
  const pathspecs = yield* existingShareablePathspecs(git, worktree);
  if (pathspecs.length === 0) {
    return;
  }
  yield* maybeRun(dryRun, git, ['-C', worktree, 'add', '-A', '--', ...pathspecs], {allowFailure: true});
});

// A pack whose <name>.pack.md index exists but whose <name>.pack.json manifest
// is missing is an incomplete publish (e.g. interrupted by SIGKILL). Discovery
// already skips such packs; this removes the UNTRACKED leftover before staging so
// `git add -A` cannot commit/push it. Tracked trees are never touched.
const removeOrphanPackIndexes = Effect.fn('share.removeOrphanPackIndexes')(function* (
  dryRun: boolean,
  git: string,
  worktree: string,
) {
  const packsRoot = yield* pathJoin(worktree, SHAREABLE_ARTIFACT_DIR, 'packs');
  if (!(yield* isDirectory(packsRoot))) {
    return;
  }
  for (const agentEntry of yield* readdir(packsRoot, {withFileTypes: true})) {
    if (!agentEntry.isDirectory()) {
      continue;
    }
    const agentDir = yield* pathJoin(packsRoot, agentEntry.name);
    for (const nameEntry of yield* readdir(agentDir, {withFileTypes: true})) {
      if (!nameEntry.isDirectory()) {
        continue;
      }
      const packDir = yield* pathJoin(agentDir, nameEntry.name);
      const indexPath = yield* pathJoin(packDir, `${nameEntry.name}${PACK_INDEX_SUFFIX}`);
      const manifestPath = yield* pathJoin(packDir, `${nameEntry.name}${PACK_MANIFEST_SUFFIX}`);
      if (!(yield* isFile(indexPath)) || (yield* isFile(manifestPath))) {
        continue;
      }
      const indexRelative = EffectArray.join(
        // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This separator is not proven nonempty; native split returns [] for an empty receiver with an empty separator while Effect String split returns a nonempty array.
        (yield* pathRelative(worktree, indexPath)).split(yield* pathSeparator),
        '/',
      );
      const tracked = yield* runCommand(git, ['-C', worktree, 'ls-files', '--', indexRelative], {allowFailure: true});
      if (tracked.exitCode === 0 && Effect2.pipe(tracked.stdout, EffectString.trim).length > 0) {
        continue;
      }
      yield* Console.warn(
        `${dryRun ? 'Would remove' : 'Removing'} incomplete shared pack (missing ${nameEntry.name}${PACK_MANIFEST_SUFFIX}): ${indexRelative}`,
      );
      if (!dryRun) {
        yield* rm(packDir, {force: true, recursive: true});
      }
    }
  }
});

const existingShareablePathspecs = Effect.fn('share.existingShareablePathspecs')(function* (
  git: string,
  worktree: string,
) {
  const rootFiles = yield* Effect.forEach(
    SHAREABLE_ROOT_FILES,
    Effect.fn('share.callback')(function* (file) {
      return (yield* hasWorktreeOrTrackedPath(git, worktree, file)) ? `:(top)${file}` : undefined;
    }),
  );
  const topLevelDirs = yield* Effect.forEach(
    SHAREABLE_TOP_LEVEL_DIRS,
    Effect.fn('share.callback')(function* (dir) {
      return (yield* hasWorktreeOrTrackedPath(git, worktree, dir)) ? `:(top)${dir}` : undefined;
    }),
  );
  return EffectArray.filter([...rootFiles, ...topLevelDirs], (pathspec): pathspec is string => pathspec !== undefined);
});

const hasWorktreeOrTrackedPath = Effect.fn('share.hasWorktreeOrTrackedPath')(function* (
  git: string,
  worktree: string,
  relativePath: string,
) {
  if (yield* exists(yield* pathJoin(worktree, relativePath))) {
    return true;
  }
  const result = yield* runCommand(git, ['-C', worktree, 'ls-files', '--', relativePath], {allowFailure: true});
  return result.exitCode === 0 && Effect2.pipe(result.stdout, EffectString.trim).length > 0;
});

/**
 * Git config of server-mode share commands: Git fsyncs its objects, references and index before a command returns,
 * so a write receipt never depends on the image Git configuration.
 */
export const SHARE_GIT_FSYNC_CONFIG = ['-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync'] as const;

export const publishShareGitChange = Effect.fn('share.publishShareGitChange')(function* (
  worktree: string,
  relativePath: string | readonly string[],
  commitMessage: string,
  options: {
    readonly dryRun?: boolean;
    /** Server mode: the environment of every Git call, for example with the C locale. */
    readonly env?: NodeJS.ProcessEnv;
    /** Server mode: fsync the Git objects and references of the stage and the commit. */
    readonly fsync?: boolean;
    readonly ignoreMissingRemovePaths?: boolean;
    readonly push?: boolean;
    readonly verb?: 'add' | 'rm';
  } = {},
) {
  const dryRun = options.dryRun === true;
  const gitConfig: readonly string[] = options.fsync === true ? SHARE_GIT_FSYNC_CONFIG : [];
  const push = options.push !== false;
  const verb = options.verb ?? 'add';
  const git = yield* requiredExecutable('git');
  const messages: string[] = [];
  const paths = typeof relativePath === 'string' ? [relativePath] : [...relativePath];
  const stageArgs =
    verb === 'rm'
      ? [
          ...gitConfig,
          '-C',
          worktree,
          'rm',
          ...(options.ignoreMissingRemovePaths === true ? ['--ignore-unmatch'] : []),
          '--',
          ...paths,
        ]
      : [...gitConfig, '-C', worktree, 'add', '--', ...paths];
  const commandOptions = options.env === undefined ? {} : {env: options.env};
  const stageResult = yield* runGitCommand(dryRun, git, stageArgs, `git ${verb} failed`, commandOptions);
  if (stageResult) {
    messages.push(`git ${verb}: ${Effect2.pipe(stageResult.stdout, EffectString.trim) || 'ok'}`);
  }

  if (dryRun) {
    yield* Console.log(`Would inspect requested paths staged by the planned git ${verb}.`);
    yield* Console.log(
      `Would commit only concrete staged requested paths with message: ${commitMessage}; would skip the commit when none remain.`,
    );
  } else {
    const staged = yield* runCommand(
      git,
      ['-C', worktree, 'diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD', '--', ...paths],
      {allowFailure: true, ...commandOptions},
    );
    if (staged.exitCode !== 0) {
      return yield* ShareOperationError.make({
        message: `Could not inspect staged shared changes: ${Effect2.pipe(staged.stderr, EffectString.trim) || Effect2.pipe(staged.stdout, EffectString.trim) || 'git diff failed'}`,
      });
    }
    const commitPaths = EffectArray.filter(Effect2.pipe(staged.stdout, EffectString.split('\0')), Boolean);
    if (commitPaths.length === 0) {
      messages.push('git commit: nothing to commit (requested paths already absent)');
    } else {
      const commitResult = yield* runCommand(
        git,
        [...gitConfig, '-C', worktree, 'commit', '-m', commitMessage, '--only', '--', ...commitPaths],
        {allowFailure: true, ...commandOptions},
      );
      if (commitResult.exitCode !== 0) {
        const detail =
          Effect2.pipe(commitResult.stdout, EffectString.trim) || Effect2.pipe(commitResult.stderr, EffectString.trim);
        if (/nothing to commit|no changes added/i.test(detail)) {
          messages.push('git commit: nothing to commit (file already in tree)');
        } else {
          return yield* ShareOperationError.make({message: `git commit failed: ${detail || 'unknown error'}`});
        }
      } else {
        messages.push(
          `git commit: ${EffectArray.join(Effect2.pipe(commitResult.stdout, EffectString.trim, EffectString.split('\n')).slice(0, 2), ' ')}`,
        );
      }
    }
  }

  if (!push) {
    messages.push('git push skipped (push=false)');
    return messages;
  }
  const pushResult = yield* runGitCommand(
    dryRun,
    git,
    ['-C', worktree, 'push', DEFAULT_GIT_REMOTE_NAME],
    'git push failed',
    commandOptions,
  );
  if (pushResult) {
    messages.push(
      `git push: ${Effect2.pipe(pushResult.stdout, EffectString.trim) || Effect2.pipe(pushResult.stderr, EffectString.trim) || 'ok'}`,
    );
  }
  return messages;
});

export interface ShareGitCommitReceipt {
  readonly version: 1;
  readonly commit: string;
  readonly remote: string;
  readonly branch: string;
  readonly path: string;
  readonly contentHash: string;
}

export interface ShareGitPublicationReceipt extends ShareGitCommitReceipt {
  readonly remoteCommit: string;
  readonly verified: true;
}

export interface VerifiedShareGitPublication {
  readonly content: string;
  readonly expectedContent?: string;
  readonly expectedRemote: string;
  readonly expectedBranch: string;
  readonly committed?: ShareGitCommitReceipt;
  /** Persist before push; failure leaves the exact commit safely retryable. */
  readonly onCommitted?: (receipt: ShareGitCommitReceipt) => Effect.Effect<void, unknown>;
}

export const assertShareGitPublicationTarget = Effect.fn('share.assertGitPublicationTarget')(function* (
  worktree: string,
  expectedRemote: string,
  expectedBranch: string,
) {
  const git = yield* requiredExecutable('git');
  const checked = (args: readonly string[]) =>
    runGitCommand(false, git, ['-C', worktree, ...args], 'Shared publication verification failed').pipe(
      Effect.map(result => Effect2.pipe(result!.stdout, EffectString.trim)),
    );
  yield* checked(['check-ref-format', `refs/heads/${expectedBranch}`]);
  if ((yield* checked(['symbolic-ref', '--quiet', '--short', 'HEAD'])) !== expectedBranch)
    return yield* ShareOperationError.make({message: 'Shared publication branch changed.'});
  for (const direction of [[], ['--push']]) {
    const urls = yield* checked(['remote', 'get-url', ...direction, '--all', DEFAULT_GIT_REMOTE_NAME]);
    if (!expectedRemote || urls !== expectedRemote)
      return yield* ShareOperationError.make({message: 'Shared publication remote changed.'});
  }
  if (yield* isShareGitOperationInProgress(git, worktree))
    return yield* ShareOperationError.make({message: 'Shared publication has an unfinished Git operation.'});
});

/** Validate exact before/after images before changing either native or Git state. */
export const assertShareGitPublicationImages = Effect.fn('share.assertGitPublicationImages')(function* (
  worktree: string,
  relativePath: string,
  expectedContent: string | undefined,
  desiredContent: string,
  resume: boolean,
) {
  const safePath = assertSafeShareRelativePath(relativePath);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filename = path.join(worktree, ...Effect2.pipe(safePath, EffectString.split('/')));
  if (!(yield* fs.exists(filename))) {
    if (expectedContent !== undefined)
      return yield* ShareOperationError.make({message: 'Shared publication worktree preimage is missing.'});
  } else {
    if (
      (yield* fs.realPath(filename)) !==
      path.join(yield* fs.realPath(worktree), ...Effect2.pipe(safePath, EffectString.split('/')))
    )
      return yield* ShareOperationError.make({message: 'Shared publication path is an alias or symbolic link.'});
  }
  yield* assertSharedWorktreeFileReady(
    worktree,
    safePath,
    expectedContent,
    false,
    (left, right) => left === right,
    resume ? {exactRetryContent: desiredContent} : {},
  );
  const git = yield* requiredExecutable('git');
  for (const revision of ['HEAD', '']) {
    const entry = yield* runGitCommand(
      false,
      git,
      [
        '-C',
        worktree,
        ...(revision === 'HEAD'
          ? ['ls-tree', '-z', 'HEAD', '--', safePath]
          : ['ls-files', '--stage', '-z', '--', safePath]),
      ],
      'Shared publication index inspection failed',
    );
    if (entry!.stdout) {
      const current = yield* runGitCommand(
        false,
        git,
        ['-C', worktree, 'show', `${revision}:${safePath}`, '--'],
        'Shared publication preimage read failed',
      );
      if (current!.stdout !== expectedContent && !(resume && current!.stdout === desiredContent))
        return yield* ShareOperationError.make({message: 'Shared publication committed or staged content changed.'});
    } else if (expectedContent !== undefined) {
      return yield* ShareOperationError.make({message: 'Shared publication preimage is missing.'});
    }
  }
});

/** Caller holds the shared-repository lock. Never takes another shared lock. */
export const publishShareGitChangeVerified = Effect.fn('share.publishShareGitChangeVerified')(function* (
  worktree: string,
  relativePath: string,
  commitMessage: string,
  options: VerifiedShareGitPublication,
) {
  const path = assertSafeShareRelativePath(relativePath);
  const git = yield* requiredExecutable('git');
  const checked = (args: readonly string[]) =>
    runGitCommand(false, git, ['-C', worktree, ...args], 'Shared publication verification failed').pipe(
      Effect.map(result => Effect2.pipe(result!.stdout, EffectString.trim)),
    );
  const validateBinding = assertShareGitPublicationTarget(worktree, options.expectedRemote, options.expectedBranch);
  yield* validateBinding;
  const fs = yield* FileSystem.FileSystem;
  const filename = yield* pathJoin(worktree, ...Effect2.pipe(path, EffectString.split('/')));
  yield* assertShareGitPublicationImages(
    worktree,
    path,
    options.committed ? options.content : options.expectedContent,
    options.content,
    true,
  );
  yield* assertSharedWorktreeFileReady(worktree, path, options.content, false, (left, right) => left === right);
  if ((yield* fs.readFileString(filename)) !== options.content)
    return yield* ShareOperationError.make({message: 'Shared publication worktree content changed.'});
  const contentHash = sha256HexSync(options.content);
  // Mark the object expression as a revision so Git never stats it as a filename.
  const readCommitPath = (commit: string) =>
    runGitCommand(
      false,
      git,
      ['-C', worktree, 'show', `${commit}:${path}`, '--'],
      'Shared commit readback failed',
    ).pipe(Effect.map(result => result!.stdout));
  let receipt = options.committed;
  if (receipt !== undefined) {
    if (
      receipt.version !== 1 ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(receipt.commit) ||
      receipt.path !== path ||
      receipt.remote !== options.expectedRemote ||
      receipt.branch !== options.expectedBranch ||
      receipt.contentHash !== contentHash ||
      (yield* readCommitPath(receipt.commit)) !== options.content
    )
      return yield* ShareOperationError.make({message: 'Shared publication commit receipt does not match intent.'});
    yield* checked(['merge-base', '--is-ancestor', receipt.commit, 'HEAD']);
  } else {
    // A previous invocation may have committed before its journal callback returned.
    yield* publishShareGitChange(worktree, path, commitMessage, {push: false});
    const commit = yield* checked(['rev-parse', '--verify', 'HEAD']);
    if ((yield* readCommitPath(commit)) !== options.content)
      return yield* ShareOperationError.make({message: 'Shared publication commit content changed.'});
    receipt = {version: 1, commit, remote: options.expectedRemote, branch: options.expectedBranch, path, contentHash};
  }
  yield* options.onCommitted?.(receipt) ?? Effect.void;
  yield* validateBinding;
  yield* assertShareGitPublicationImages(worktree, path, options.content, options.content, true);
  const committed = receipt;
  const readRemote = Effect.gen(function* () {
    yield* validateBinding;
    yield* checked(['fetch', '--no-tags', DEFAULT_GIT_REMOTE_NAME, `refs/heads/${committed.branch}`]);
    const remoteCommit = yield* checked(['rev-parse', '--verify', 'FETCH_HEAD']);
    const ancestry = yield* runCommand(
      git,
      ['-C', worktree, 'merge-base', '--is-ancestor', committed.commit, remoteCommit],
      {allowFailure: true},
    );
    if (ancestry.exitCode !== 0 && ancestry.exitCode !== 1)
      return yield* ShareOperationError.make({message: 'Shared publication remote ancestry cannot be verified.'});
    if (ancestry.exitCode === 0 && (yield* readCommitPath(remoteCommit)) !== options.content)
      return yield* ShareOperationError.make({
        message: 'Shared publication remote head no longer has the approved content.',
      });
    return {remoteCommit, containsCommit: ancestry.exitCode === 0};
  });
  const previous = yield* readRemote;
  if (previous.containsCommit)
    return {...receipt, remoteCommit: previous.remoteCommit, verified: true} satisfies ShareGitPublicationReceipt;
  // A push sends the receipt's entire ancestry. Each approved workflow stage
  // is pushed before the next starts, so only this one exact document commit
  // may be unpublished. Preserve other pending commits for their own owner.
  const parents = Effect2.pipe(
    yield* checked(['rev-list', '--parents', '--max-count=1', receipt.commit]),
    EffectString.split(' '),
  );
  if (parents.length !== 2 || parents[0] !== receipt.commit || parents[1] !== previous.remoteCommit)
    return yield* ShareOperationError.make({
      message:
        'Shared publication has other unpublished or divergent commits. Resolve their approval and publication before retrying this exact document.',
    });
  const changes = yield* runGitCommand(
    false,
    git,
    [
      '-C',
      worktree,
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '--no-renames',
      '-r',
      '-z',
      previous.remoteCommit,
      receipt.commit,
    ],
    'Shared publication commit scope verification failed',
  );
  const changedPaths = EffectArray.filter(Effect2.pipe(changes!.stdout, EffectString.split('\0')), Boolean);
  if (changedPaths.length !== 1 || changedPaths[0] !== path)
    return yield* ShareOperationError.make({
      message: 'Shared publication commit includes changes outside the exact approved document.',
    });
  // Push this exact commit, never whichever branch HEAD happened to become.
  // A lost push acknowledgement is resolved by the same authenticated readback.
  yield* runCommand(
    git,
    ['-C', worktree, 'push', DEFAULT_GIT_REMOTE_NAME, `${receipt.commit}:refs/heads/${receipt.branch}`],
    {allowFailure: true},
  );
  const published = yield* readRemote;
  if (!published.containsCommit)
    return yield* ShareOperationError.make({
      message: 'Shared publication commit is not present on the configured remote.',
    });
  // A rejected/redundant push is successful only when the readback above proves
  // both our commit and the exact current remote document.
  return {...receipt, remoteCommit: published.remoteCommit, verified: true} satisfies ShareGitPublicationReceipt;
});

/** True for the failure of a shared write that refused to replace a worktree file that differs from the store. */
export const isSharedWorktreeDiverged = (error: unknown) =>
  Schema.is(ShareOperationError)(error) && error.reason === 'worktree-diverged';

/**
 * True in the team memory writer: a shared worktree file is fsynced before its rename, and its directory after, so
 * the file that Git commits after a crash is never empty or torn. Laptop writes keep the default.
 */
export const ShareWorktreeFileFsync = Context.Reference<boolean>('threadnote/ShareWorktreeFileFsync', {
  defaultValue: () => false,
});

/**
 * True in the team memory writer: the write readiness check refuses a missing worktree file that HEAD tracks, as a
 * worktree that diverged from Git. Laptop writes keep the default and recreate the file.
 */
export const ShareWorktreeRefuseMissingTracked = Context.Reference<boolean>(
  'threadnote/ShareWorktreeRefuseMissingTracked',
  {defaultValue: () => false},
);

export const writeSharedWorktreeFile = Effect.fn('share.writeSharedWorktreeFile')(function* (
  worktree: string,
  relativePath: string,
  content: string,
  dryRun = false,
) {
  const safeRelativePath = assertSafeShareRelativePath(relativePath);
  const targetPath = yield* pathJoin(worktree, ...Effect2.pipe(safeRelativePath, EffectString.split('/')));
  if (dryRun) {
    yield* Console.log(`Would write shared worktree file: ${targetPath}`);
    return targetPath;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const realWorktree = yield* fs.realPath(worktree);
  let current = path.resolve(worktree);
  for (const segment of Effect2.pipe(safeRelativePath, EffectString.split('/')).slice(0, -1)) {
    current = path.join(current, segment);
    if (Option.isSome(yield* fs.readLink(current).pipe(Effect.option))) {
      return yield* ShareOperationError.make({
        message: `Refusing to write through a shared worktree symbolic link: ${current}`,
      });
    }
    if (yield* fs.exists(current)) {
      const info = yield* fs.stat(current);
      if (info.type !== 'Directory') {
        return yield* ShareOperationError.make({message: `Shared worktree parent is not a directory: ${current}`});
      }
    } else {
      yield* fs.makeDirectory(current, {mode: 0o700});
    }
    const expected = path.resolve(realWorktree, path.relative(path.resolve(worktree), current));
    if ((yield* fs.realPath(current)) !== expected) {
      return yield* ShareOperationError.make({
        message: `Refusing to write through a shared worktree path alias: ${current}`,
      });
    }
  }
  if (Option.isSome(yield* fs.readLink(targetPath).pipe(Effect.option))) {
    return yield* ShareOperationError.make({
      message: `Refusing to replace a shared worktree symbolic link: ${targetPath}`,
    });
  }
  const temporaryPath = `${targetPath}.${system.processId}.tmp`;
  const fsync = yield* ShareWorktreeFileFsync;
  yield* fs.writeFileString(temporaryPath, content, {mode: 0o600});
  yield* (fsync ? syncWritableFile(fs, temporaryPath) : Effect.void).pipe(
    Effect.andThen(fs.rename(temporaryPath, targetPath)),
    Effect.ensuring(fs.remove(temporaryPath, {force: true}).pipe(Effect.ignore)),
  );
  if (fsync) yield* syncDirectoryBestEffort(fs, path.dirname(targetPath));
  return targetPath;
});

export function assertSharedWorktreeFileReady(
  worktree: string,
  relativePath: string,
  expectedContent: string | undefined,
  dryRun = false,
  contentEquivalent: (currentContent: string, expectedContent: string) => boolean = (currentContent, expected) =>
    canonicalMemoryDocumentContent(currentContent) === canonicalMemoryDocumentContent(expected),
  options: {
    readonly allowCleanTrackedReplacement?: boolean;
    readonly exactRetryContent?: string;
  } = {},
): Effect.Effect<string | undefined, unknown, CommandExecutor | FileSystem.FileSystem | Path.Path | SystemInfo> {
  return Effect.gen(function* () {
    if (dryRun) return;
    const safeRelativePath = assertSafeShareRelativePath(relativePath);
    const git = yield* requiredExecutable('git');
    const unmerged = yield* runCommand(git, ['-C', worktree, 'ls-files', '-u', '--', safeRelativePath], {
      allowFailure: true,
    });
    if (unmerged.exitCode !== 0) {
      return yield* ShareOperationError.make({
        message: `Could not verify shared worktree state for ${safeRelativePath}: ${Effect2.pipe(unmerged.stderr, EffectString.trim) || Effect2.pipe(unmerged.stdout, EffectString.trim) || 'git ls-files failed'}.`,
      });
    }
    if (Effect2.pipe(unmerged.stdout, EffectString.trim).length > 0) {
      return yield* ShareOperationError.make({
        message: `Refusing to overwrite unmerged shared worktree file: ${safeRelativePath}. Resolve the conflict first.`,
      });
    }
    const fs = yield* FileSystem.FileSystem;
    let tracked = false;
    let dirty = false;
    if (options.allowCleanTrackedReplacement === true) {
      if (yield* isShareGitOperationInProgress(git, worktree)) {
        return yield* ShareOperationError.make({
          message: `Refusing to overwrite shared worktree file during an in-progress Git operation: ${safeRelativePath}. Resolve the operation first.`,
        });
      }
      const trackedResult = yield* runCommand(
        git,
        ['-C', worktree, 'ls-files', '--error-unmatch', '--', safeRelativePath],
        {allowFailure: true},
      );
      tracked = trackedResult.exitCode === 0 && Effect2.pipe(trackedResult.stdout, EffectString.trim).length > 0;
      const status = yield* runCommand(
        git,
        ['-C', worktree, 'status', '--porcelain=v1', '--untracked-files=all', '--', safeRelativePath],
        {allowFailure: true},
      );
      if (status.exitCode !== 0) {
        return yield* ShareOperationError.make({
          message: `Could not verify shared worktree state for ${safeRelativePath}: ${Effect2.pipe(status.stderr, EffectString.trim) || Effect2.pipe(status.stdout, EffectString.trim) || 'git status failed'}.`,
        });
      }
      dirty = Effect2.pipe(status.stdout, EffectString.trim).length > 0;
    }
    const targetPath = yield* pathJoin(worktree, ...Effect2.pipe(safeRelativePath, EffectString.split('/')));
    if (!(yield* fs.exists(targetPath))) {
      if (yield* ShareWorktreeRefuseMissingTracked) {
        const head = yield* runCommand(git, ['-C', worktree, 'cat-file', '-e', `HEAD:${safeRelativePath}`], {
          allowFailure: true,
        });
        if (head.exitCode === 0)
          return yield* ShareOperationError.make({
            message: `Refusing to recreate shared worktree file ${safeRelativePath}: Git tracks it, but the worktree file is missing.`,
            reason: 'worktree-diverged',
          });
      }
      if (options.allowCleanTrackedReplacement !== true || (!tracked && !dirty)) return;
      return yield* ShareOperationError.make({
        message: `Refusing to overwrite changed shared worktree file: ${safeRelativePath}. Sync or resolve the worktree conflict first.`,
        reason: 'worktree-diverged',
      });
    }
    if (Option.isSome(yield* fs.readLink(targetPath).pipe(Effect.option))) {
      return yield* ShareOperationError.make({
        message: `Refusing to replace a shared worktree symbolic link: ${targetPath}`,
      });
    }
    const info = yield* fs.stat(targetPath);
    if (info.type !== 'File') {
      return yield* ShareOperationError.make({message: `Shared worktree target is not a regular file: ${targetPath}`});
    }
    const currentContent = yield* fs.readFileString(targetPath);
    if (
      options.allowCleanTrackedReplacement !== true &&
      options.exactRetryContent !== undefined &&
      currentContent === options.exactRetryContent
    )
      return;
    if (options.exactRetryContent !== undefined && options.allowCleanTrackedReplacement === true) {
      if (tracked && !dirty) return;
      if (tracked && dirty) {
        const index = yield* runCommand(git, ['-C', worktree, 'show', `:${safeRelativePath}`, '--'], {
          allowFailure: true,
        });
        const allowed = (content: string) =>
          (expectedContent !== undefined && contentEquivalent(content, expectedContent)) ||
          contentEquivalent(content, options.exactRetryContent!);
        if (index.exitCode === 0 && allowed(currentContent) && allowed(index.stdout)) return;
      }
      return yield* ShareOperationError.make({
        message: `Refusing to overwrite changed shared worktree file: ${safeRelativePath}. Sync or resolve the worktree conflict first.`,
        reason: 'worktree-diverged',
      });
    }
    if (expectedContent !== undefined && contentEquivalent(currentContent, expectedContent)) return;
    if (expectedContent === undefined && options.allowCleanTrackedReplacement === true && tracked && !dirty) {
      return currentContent;
    }
    return yield* ShareOperationError.make({
      message: `Refusing to overwrite changed shared worktree file: ${safeRelativePath}. Sync or resolve the worktree conflict first.`,
      reason: 'worktree-diverged',
    });
  });
}

const runGitCommand = Effect.fn('share.runGitCommand')(function* (
  dryRun: boolean,
  git: string,
  args: readonly string[],
  failureLabel: string,
  options: {readonly env?: NodeJS.ProcessEnv} = {},
) {
  if (dryRun) {
    yield* Console.log(`Would run: ${formatShellCommand(git, args)}`);
    return undefined;
  }
  const result = yield* runCommand(git, args, {allowFailure: true, ...options});
  if (result.exitCode !== 0) {
    return yield* ShareOperationError.make({
      message: `${failureLabel}: ${Effect2.pipe(result.stderr, EffectString.trim) || Effect2.pipe(result.stdout, EffectString.trim) || 'unknown error'}`,
    });
  }
  return result;
});

const hasUncommittedChanges = Effect.fn('share.hasUncommittedChanges')(function* (worktree: string) {
  // Read-only check; always run, even in dry-run, so the preamble reflects
  // what a non-dry-run sync would actually have to commit.
  const result = yield* runCommand('git', ['-C', worktree, 'status', '--porcelain'], {allowFailure: true});
  return Effect2.pipe(result.stdout, EffectString.trim).length > 0;
});

const restoreTrackedSharedChanges = Effect.fn('share.restoreTrackedSharedChanges')(function* (
  git: string,
  worktree: string,
) {
  const pathspecs = yield* existingShareablePathspecs(git, worktree);
  if (pathspecs.length === 0) {
    return [];
  }
  const changed = yield* runCommand(
    git,
    ['-C', worktree, 'diff', '--name-only', '--no-renames', '-z', 'HEAD', '--', ...pathspecs],
    {allowFailure: true},
  );
  if (changed.exitCode !== 0) {
    throw ShareOperationError.make({
      message: `Could not inspect tracked shared changes in ${worktree}: ${Effect2.pipe(changed.stderr, EffectString.trim) || Effect2.pipe(changed.stdout, EffectString.trim) || 'unknown git diff error'}`,
    });
  }
  const relativePaths = [
    ...new Set(EffectArray.filter(Effect2.pipe(changed.stdout, EffectString.split('\0')), Boolean)),
  ];
  if (relativePaths.length === 0) {
    return [];
  }
  const restored = yield* runCommand(
    git,
    ['-C', worktree, 'restore', '--source=HEAD', '--staged', '--worktree', '--', ...pathspecs],
    {allowFailure: true},
  );
  if (restored.exitCode !== 0) {
    throw ShareOperationError.make({
      message: `Could not restore tracked shared changes in ${worktree}: ${Effect2.pipe(restored.stderr, EffectString.trim) || Effect2.pipe(restored.stdout, EffectString.trim) || 'unknown git restore error'}`,
    });
  }
  return relativePaths;
});

const SHARE_GIT_OPERATION_MARKERS = [
  'rebase-merge',
  'rebase-apply',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'sequencer',
] as const;

const isShareGitOperationInProgress = Effect.fn('share.isShareGitOperationInProgress')(function* (
  git: string,
  worktree: string,
) {
  const args = [
    '-C',
    worktree,
    'rev-parse',
    ...EffectArray.flatMap(SHARE_GIT_OPERATION_MARKERS, marker => ['--git-path', marker]),
  ];
  const result = yield* runCommand(git, args, {allowFailure: true});
  if (result.exitCode !== 0) {
    return yield* ShareOperationError.make({
      message: `Could not inspect Git operation state in ${worktree}: ${Effect2.pipe(result.stderr, EffectString.trim) || Effect2.pipe(result.stdout, EffectString.trim) || 'unknown git rev-parse error'}`,
    });
  }
  const markerPaths = EffectArray.filter(Effect2.pipe(result.stdout, EffectString.split(/\r?\n/)), Boolean);
  if (markerPaths.length !== SHARE_GIT_OPERATION_MARKERS.length) {
    return yield* ShareOperationError.make({
      message: `Could not inspect Git operation state in ${worktree}: git returned incomplete marker paths.`,
    });
  }
  for (const markerPath of markerPaths) {
    const absolutePath = (yield* pathIsAbsolute(markerPath)) ? markerPath : yield* pathJoin(worktree, markerPath);
    if (yield* exists(absolutePath)) {
      return true;
    }
  }
  return false;
});

/** Returns the trimmed stdout of `git -C <worktree> <args>` on success, or `undefined` on dry-run / non-zero exit. */
const gitOutput = Effect.fn('share.gitOutput')(function* (
  worktree: string,
  args: readonly string[],
  dryRun: boolean,
  timeoutMs?: number,
) {
  if (dryRun) {
    return undefined;
  }
  const result = yield* runCommand('git', ['-C', worktree, ...args], {
    allowFailure: true,
    ...(timeoutMs === undefined ? {} : {timeoutMs}),
  });
  if (result.exitCode !== 0) {
    return undefined;
  }
  return Effect2.pipe(result.stdout, EffectString.trim);
});

const GIT_MODE_ABSENT = '000000';

// Git records symbolic links as mode 120000.
const GIT_MODE_SYMLINK = '120000';

export const listChangedFiles = Effect.fn('share.listChangedFiles')(function* (
  worktree: string,
  beforeRev: string,
  afterRev: string,
) {
  const result = yield* runCommand('git', ['-C', worktree, 'diff', '--raw', '-z', `${beforeRev}..${afterRev}`], {
    allowFailure: true,
  });
  if (result.exitCode !== 0) {
    return [];
  }
  const entries = EffectArray.filter(Effect2.pipe(result.stdout, EffectString.split('\0')), part => part.length > 0);
  const changes: ChangedFile[] = [];
  for (let index = 0; index < entries.length;) {
    const raw = entries[index++];
    const match = Effect2.pipe(
      raw,
      EffectString.match(/^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*/),
      Effect2.Option.getOrElse(() => null),
    );
    if (!match) {
      continue;
    }
    const [, oldMode, newMode, head] = match;
    if (head === 'R' || head === 'C') {
      const oldRel = entries[index];
      const newRel = entries[index + 1];
      if (oldRel) {
        changes.push({
          path: yield* pathJoin(worktree, oldRel),
          previousRevision: oldMode === GIT_MODE_SYMLINK ? undefined : beforeRev,
          relativePath: oldRel,
          status: 'removed',
        });
      }
      if (newRel && newMode !== GIT_MODE_SYMLINK) {
        changes.push({path: yield* pathJoin(worktree, newRel), relativePath: newRel, status: 'added'});
      }
      index += 2;
      continue;
    }
    const rel = entries[index];
    if (rel) {
      if (head === 'D') {
        changes.push({
          path: yield* pathJoin(worktree, rel),
          previousRevision: oldMode === GIT_MODE_SYMLINK ? undefined : beforeRev,
          relativePath: rel,
          status: 'removed',
        });
      } else if (newMode === GIT_MODE_SYMLINK) {
        if (oldMode !== GIT_MODE_ABSENT) {
          changes.push({
            path: yield* pathJoin(worktree, rel),
            previousRevision: oldMode === GIT_MODE_SYMLINK ? undefined : beforeRev,
            relativePath: rel,
            status: 'removed',
          });
        }
      } else {
        const status = head === 'A' ? 'added' : 'modified';
        changes.push({
          path: yield* pathJoin(worktree, rel),
          previousRevision: oldMode === GIT_MODE_ABSENT || oldMode === GIT_MODE_SYMLINK ? undefined : beforeRev,
          relativePath: rel,
          status,
        });
      }
    }
    index += 1;
  }
  return changes;
});

const gitFileContent = Effect.fn('share.gitFileContent')(function* (
  worktree: string,
  rev: string,
  relativePath: string,
) {
  const result = yield* runCommand('git', ['-C', worktree, 'show', `${rev}:${relativePath}`, '--'], {
    allowFailure: true,
  });
  return result.exitCode === 0 ? result.stdout : undefined;
});

export function mergeChanges(...lists: ReadonlyArray<readonly ChangedFile[]>): readonly ChangedFile[] {
  const map = new Map<string, ChangedFile>();
  for (const list of lists) {
    for (const change of list) {
      map.set(change.relativePath, change);
    }
  }
  return [...map.values()];
}

export {
  gitFileContent,
  gitOutput,
  hasUncommittedChanges,
  isShareGitOperationInProgress,
  restoreTrackedSharedChanges,
  stageShareableChanges,
};
