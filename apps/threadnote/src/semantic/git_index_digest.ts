import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import {Effect, FileSystem, Option, Path, Predicate, Schema, Semaphore} from 'effect';
import {
  runtimeLstat,
  runtimeReadBoundedStableRegularFile,
  runtimeSha256BoundedStableRegularFile,
  type RuntimeBigIntStats,
} from '@threadnote/platform/system';
import {fromPromiseInterruptibleAwaiting} from '@threadnote/platform/errors';
import {runCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {LspFault, PreparationCause, PreparationRelativePath, ProjectPreparationDiagnostic} from './lsp_transport.js';

const mebibyte = 1024 * 1024;
/** Fixed digest bounds. Repository requests cannot choose or widen them. */
export const digestLimits = {
  /** Files the bounded walk hashes; also the untracked files of a Git index digest. */
  walkFiles: 20_000,
  /** One project file, and all project files, of the walk; also untracked files of a Git index digest. */
  fileBytes: 32 * mebibyte,
  totalBytes: 256 * mebibyte,
  /** One host SDK file, and all of them. */
  sdkFileBytes: 256 * mebibyte,
  sdkTotalBytes: 1024 * mebibyte,
  /** Larger files are read one at a time. */
  sharedReadBytes: mebibyte,
  /** Git output buffers: `rev-parse`/`config` text, `ls-files -s --debug`, `ls-files --others`, and `check-attr`. */
  smallGitOutputBytes: 64 * 1024,
  indexListingBytes: 512 * mebibyte,
  untrackedListingBytes: 16 * mebibyte,
  ignoredListingBytes: 64 * mebibyte,
  attributeOutputBytes: 128 * mebibyte,
  /** Git child time limit and the number of concurrent stat or read workers. */
  gitTimeoutMs: 10_000,
  concurrentWorkers: 32,
} as const;
/** Shared byte budget of one digest. */
export interface DigestBudget {
  totalBytes: number;
}
/** Phase and failing-call code of a project-basis refusal. */
interface BasisDetail {
  readonly step?: ProjectPreparationDiagnostic['step'];
  readonly cause?: string;
}
/** A project-basis refusal. The path is repository-relative; one that does not fit the schema is flagged, not sent. */
export const basisFault = (
  code: LspFault['code'],
  reason: ProjectPreparationDiagnostic['reason'],
  relativePath?: string,
  detail: BasisDetail = {},
) => {
  const fits = Schema.is(PreparationRelativePath)(relativePath);
  return LspFault.make({
    code,
    preparationDiagnostic: {
      reason,
      relativePath: fits ? relativePath : undefined,
      pathOmitted: relativePath !== undefined && !fits ? true : undefined,
      step: detail.step,
      cause: Schema.is(PreparationCause)(detail.cause) ? detail.cause : undefined,
    },
  });
};
const systemCode = (value: unknown) =>
  Predicate.hasProperty(value, 'code') && typeof value.code === 'string' && /^E[A-Z0-9]{1,15}$/u.test(value.code)
    ? value.code
    : undefined;
const errorTag = (value: unknown) =>
  Predicate.hasProperty(value, '_tag') && Schema.is(PreparationCause)(value._tag) ? value._tag : undefined;
const nested = (value: unknown, key: string) => (Predicate.hasProperty(value, key) ? value[key] : undefined);
/** Error code (`EACCES`) or tag (`NotFound`) of a failed call, read from the error and its nested platform causes. */
export const errorCause = (error: unknown): string => {
  const reason = nested(error, 'reason');
  return (
    systemCode(error) ??
    systemCode(nested(error, 'cause')) ??
    systemCode(nested(reason, 'cause')) ??
    errorTag(reason) ??
    errorTag(error) ??
    'Unknown'
  );
};
/**
 * A refusal for a failed call, from the error's own code: a permission error is `permission-denied`, a target that
 * changed during a stable read is `file-changed`, and a missing entry is `file-changed` when the caller had no more
 * specific reason. The path is the repository-relative entry; the error's message and absolute paths are never kept.
 */
export const ioFault = (
  step: NonNullable<ProjectPreparationDiagnostic['step']>,
  reason: ProjectPreparationDiagnostic['reason'],
  relativePath: string | undefined,
  error: unknown,
  code: LspFault['code'] = 'rejected',
) => {
  const cause = errorCause(error);
  const classified: ProjectPreparationDiagnostic['reason'] =
    cause === 'EACCES' || cause === 'EPERM' || cause === 'PermissionDenied'
      ? 'permission-denied'
      : cause === 'SystemOperationError'
        ? 'file-changed'
        : reason === 'unreadable' && (cause === 'ENOENT' || cause === 'ENOTDIR' || cause === 'NotFound')
          ? 'file-changed'
          : reason;
  return basisFault(code, classified, relativePath, {step, cause});
};
/** Adds one file to the budget; capacity, naming the file that passed it, when the budget is spent. */
export const chargeBudget = (budget: DigestBudget, size: number, maximumBytes: number, relative: string) =>
  Effect.suspend(() => {
    budget.totalBytes += size;
    return budget.totalBytes > maximumBytes
      ? Effect.fail(basisFault('capacity', 'byte-total-over-limit', relative))
      : Effect.void;
  });

/**
 * Git output, or none outside a Git worktree or without Git. Filesystem monitor hooks never run and no optional lock
 * is taken. Git and index environment overrides are removed from every Git child by the command executor.
 */
export const gitOutput = (root: string, args: readonly string[], maxOutputBytes: number, input?: Uint8Array) =>
  runCommandEffect('git', ['-C', root, '-c', 'core.fsmonitor=false', '--no-optional-locks', ...args], {
    allowFailure: true,
    maxOutputBytes,
    timeoutMs: digestLimits.gitTimeoutMs,
    ...(input === undefined ? {} : {input}),
  }).pipe(
    Effect.map(result => (result.exitCode === 0 ? Option.some(result.stdout) : Option.none<string>())),
    Effect.catchTags({
      CommandSpawnFailed: () => Effect.succeedNone,
      CommandTimedOut: () => basisFault('timeout', 'git-timeout'),
      CommandOutputLimitExceeded: () => basisFault('capacity', 'git-output-over-limit'),
      CommandFailed: () => basisFault('rejected', 'git-failed'),
      CommandCleanupUnconfirmed: () => basisFault('rejected', 'git-failed'),
    }),
  );

/** One stage entry of `git ls-files -s --debug -z`. Index stat fields are 32-bit truncated, as Git stores them. */
interface GitIndexEntry {
  readonly mode: string;
  readonly oid: string;
  readonly ctimeSeconds: bigint;
  readonly ctimeNanoseconds: bigint;
  readonly mtimeSeconds: bigint;
  readonly mtimeNanoseconds: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly flags: number;
}
/** CE_VALID (assume-unchanged), CE_INTENT_TO_ADD and CE_SKIP_WORKTREE: Git does not keep stat data current for these. */
const untrustedIndexFlags = 0x8000 | 0x2000_0000 | 0x4000_0000;
const maximumIndexEntries = 1_500_000;
const gitlinkMode = '160000';
/** Submodule or nested repository levels below the root, and all repositories of one digest. */
export const maximumRepositoryDepth = 4;
const maximumRepositories = 128;
/** Repositories listed at once; each runs a few Git children. */
const concurrentRepositories = 4;
/** One tracked file read directly; a larger file has no reviewed TypeScript use. */
const maximumTrackedFileBytes = digestLimits.sdkFileBytes;
/** Above this a tracked file streams one at a time and always takes the content form. */
const streamedFileBytes = digestLimits.fileBytes;
/**
 * Files read directly in one digest: tracked files whose stat no longer matches the index, plus untracked files. The
 * digest runs before and after every query in a child with an 8 second limit. In a 100 thousand file repository the
 * whole digest took about 5 seconds with 25 thousand files read and 14 seconds with all of them; 512 MB of large files
 * took about 1 second. Above either bound the digest fails with `capacity`; `git status` or
 * `git update-index --refresh` in the worktree refreshes Git's stat data. The digest never refreshes the index
 * itself, because a refresh can run clean filters.
 */
const maximumDirectFiles = 25_000;
const maximumDirectBytes = 512 * mebibyte;
/** Code-unit path order with no ties, so workers finishing in any order give one digest. */
export const sortGitIndexEntries = (entries: [string, string][]) =>
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const truncated = (value: bigint) => value & 0xffff_ffffn;
/** Git output that is not valid UTF-8 cannot name paths exactly; the walk decides instead. */
const replacementCharacter = String.fromCodePoint(0xfffd);
/** A path that could leave the root or name Git storage; the walk decides instead. */
const unsafeRelative = (relative: string) =>
  EffectString.startsWith('/')(relative) ||
  EffectArray.some(
    EffectString.split('/')(relative),
    segment => segment === '' || segment === '.' || segment === '..' || EffectString.toLowerCase(segment) === '.git',
  );
/** Header `<mode> <oid> <stage>\t<path>\0` (the path may hold tabs and newlines), then the fixed debug block. */
const parseGitIndex = (text: string): Option.Option<ReadonlyMap<string, GitIndexEntry>> => {
  const pattern =
    /(\d{6}) ([0-9a-f]{40}) (\d)\t([^\0]+)\0 {2}ctime: (\d+):(\d+)\n {2}mtime: (\d+):(\d+)\n {2}dev: \d+\tino: (\d+)\n {2}uid: \d+\tgid: \d+\n {2}size: (\d+)\tflags: ([0-9a-f]+)\n/uy;
  const entries = new Map<string, GitIndexEntry>();
  while (pattern.lastIndex < text.length) {
    const match = pattern.exec(text);
    // Unmerged stages, sparse directories, unsafe paths and unknown output use the walk.
    if (
      !match ||
      match[3] !== '0' ||
      !['100644', '100755', '120000', gitlinkMode].includes(match[1]) ||
      unsafeRelative(match[4])
    )
      return Option.none();
    entries.set(match[4], {
      mode: match[1],
      oid: match[2],
      ctimeSeconds: BigInt(match[5]),
      ctimeNanoseconds: BigInt(match[6]),
      mtimeSeconds: BigInt(match[7]),
      mtimeNanoseconds: BigInt(match[8]),
      ino: BigInt(match[9]),
      size: BigInt(match[10]),
      flags: Number.parseInt(match[11], 16),
    });
  }
  return Option.some(entries);
};
const sameIndexTime = (nanoseconds: bigint, seconds: bigint, fraction: bigint) =>
  truncated(nanoseconds / 1_000_000_000n) === seconds && nanoseconds % 1_000_000_000n === fraction;
/**
 * Git's own stat comparison, without a refresh: the index object ID stands for the file only when ctime, mtime,
 * inode and size match and the entry is not racy (its mtime is strictly older than the index file's).
 */
const trustedIndexEntry = (entry: GitIndexEntry, info: RuntimeBigIntStats, mode: string, indexMtimeNs: bigint) =>
  (entry.mode === '120000') === (mode === '120000') &&
  (entry.flags & untrustedIndexFlags) === 0 &&
  sameIndexTime(info.ctimeNs, entry.ctimeSeconds, entry.ctimeNanoseconds) &&
  sameIndexTime(info.mtimeNs, entry.mtimeSeconds, entry.mtimeNanoseconds) &&
  truncated(info.ino) === entry.ino &&
  truncated(info.size) === entry.size &&
  entry.mtimeSeconds * 1_000_000_000n + entry.mtimeNanoseconds < indexMtimeNs;
/** A path whose index stat data cannot stand for it, or an untracked path: it is read directly. */
interface DirectPath {
  readonly relative: string;
  /** The path below the root. */
  readonly key: string;
  readonly file: string;
  readonly entry: GitIndexEntry | undefined;
  readonly mode: string;
  readonly info: RuntimeBigIntStats;
}
const worktreeMode = (info: RuntimeBigIntStats) =>
  info.isSymbolicLink() ? '120000' : info.isFile() ? ((info.mode & 0o100n) === 0n ? '100644' : '100755') : undefined;
/** Git treats a path it cannot reach as deleted: a missing entry or parent, a name too long, or a symlink loop. */
const absentCodes = ['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP'];
const optionalLstat = (file: string, relative: string) =>
  fromPromiseInterruptibleAwaiting(
    () =>
      runtimeLstat(file).then(Option.some, (cause: unknown) => {
        if (Predicate.hasProperty(cause, 'code') && absentCodes.includes(String(cause.code)))
          return Option.none<RuntimeBigIntStats>();
        throw cause;
      }),
    cause => ioFault('git-index', 'unreadable', relative, cause),
  );
const sameIndexFile = (left: Option.Option<RuntimeBigIntStats>, right: Option.Option<RuntimeBigIntStats>) =>
  Option.isNone(left) || Option.isNone(right)
    ? Option.isNone(left) && Option.isNone(right)
    : left.value.ino === right.value.ino &&
      left.value.size === right.value.size &&
      left.value.mtimeNs === right.value.mtimeNs &&
      left.value.ctimeNs === right.value.ctimeNs;
/** A Git failure in a child repository has no entry of its own; it names the repository's directory. */
export const nameRepository = (prefix: string) => (error: unknown) => {
  if (prefix === '' || !Schema.is(LspFault)(error)) return error;
  const diagnostic = error.preparationDiagnostic;
  if (!Schema.is(ProjectPreparationDiagnostic)(diagnostic) || diagnostic.relativePath !== undefined) return error;
  return basisFault(error.code, diagnostic.reason, EffectString.slice(0, -1)(prefix), {
    step: diagnostic.step,
    cause: diagnostic.cause,
  });
};
/** Git's blob object ID, hashed incrementally so a large file is not copied behind its header. */
const gitBlobId = (bytes: Uint8Array) =>
  new Bun.CryptoHasher('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const conversionAttributes = ['text', 'eol', 'filter', 'ident', 'working-tree-encoding'];
/**
 * Paths whose worktree bytes Git may convert before hashing. `core.autocrlf` true or input makes every path a
 * candidate; otherwise any set conversion attribute does. Unreadable output counts every path as converted.
 */
const convertedPaths = Effect.fn('semantic.gitIndexDigest.convertedPaths')(function* (
  canonical: string,
  paths: readonly string[],
) {
  const all = new Set(paths);
  if (paths.length === 0) return all;
  const autocrlf = yield* gitOutput(canonical, ['config', '--get', 'core.autocrlf'], digestLimits.smallGitOutputBytes);
  if (
    Option.isSome(autocrlf) &&
    !['false', 'no', 'off', '0'].includes(EffectString.toLowerCase(EffectString.trim(autocrlf.value)))
  )
    return all;
  const input = new TextEncoder().encode(EffectArray.join(paths, '\0') + '\0');
  const output = yield* gitOutput(
    canonical,
    ['check-attr', '-z', '--stdin', ...conversionAttributes],
    digestLimits.attributeOutputBytes,
    input,
  );
  if (Option.isNone(output)) return all;
  const fields = EffectString.split('\0')(output.value);
  if (fields.length !== paths.length * conversionAttributes.length * 3 + 1) return all;
  const converted = new Set<string>();
  for (let index = 0; index + 2 < fields.length; index += 3)
    if (fields[index + 2] !== 'unspecified' && fields[index + 2] !== 'unset') converted.add(fields[index]);
  return converted;
});

/** A repository of the digest: the root has the empty prefix; a submodule or nested repository has `<path>/`. */
export interface GitRepository {
  readonly directory: string;
  readonly prefix: string;
}
/** Identity entries keyed by root-relative path, and every repository they came from, the root first. */
export interface GitIndexSnapshot {
  readonly entries: [string, string][];
  readonly repositories: GitRepository[];
}
/** One repository's paths that are read directly, kept until the limits of every repository have been checked. */
interface RepositoryPlan {
  readonly repository: GitRepository;
  readonly indexFile: string;
  readonly indexBefore: Option.Option<RuntimeBigIntStats>;
  readonly direct: DirectPath[];
}
/** Counters and results shared by every repository of one digest. */
interface Recursion {
  readonly entries: [string, string][];
  readonly plans: RepositoryPlan[];
  readonly gitDirectories: Set<string>;
  trackedEntries: number;
  untrackedFiles: number;
}

/**
 * TypeScript project identity entries from the Git index; no Git refresh, filter or hook runs. Each present path maps
 * to `<worktree mode> <identity> <worktree size>`. The identity is the index object ID for a trusted entry (stat match,
 * not racy). A directly hashed path gets its raw blob ID only when Git cannot convert it (no conversion attribute and
 * no core.autocrlf) and, if tracked, that ID equals the index ID; otherwise, and for files over 32 MB, it gets
 * `content:<sha256>` of the raw bytes. So a blob ID never stands for bytes other than its own, except a trusted entry
 * of a converted path after `git add` of other bytes with the same clean blob and size, which Git also treats as
 * unchanged. `git add` of a modified or converted path changes the basis once: a safe spurious stale rejection.
 * An initialized submodule and a nested repository are digested the same way under their path, with the same shared
 * limits; a submodule's own entry is `gitlink <oid>`, and that is all an uninitialized one (an empty directory)
 * contributes. A repository path must be a real directory below its parent with its own Git directory, so no path or
 * link leaves the root and no repository repeats; more than `maximumRepositoryDepth` levels or `maximumRepositories`
 * repositories fail with `capacity`, a repeated Git directory with `rejected`. Returns none where the walk must
 * decide: outside Git, below the top level, a SHA-256 repository, an unmerged or sparse-directory entry, an unsafe
 * path, or a repository directory that is not a repository. Fails with `capacity` before any read when more files
 * must be read directly than `maximumDirectFiles` or `maximumDirectBytes` allow, in all repositories together.
 */
export const gitIndexEntries = Effect.fn('semantic.gitIndexEntries')(function* (
  canonical: string,
  untrackedBudget: DigestBudget,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const state: Recursion = {entries: [], plans: [], gitDirectories: new Set(), trackedEntries: 0, untrackedFiles: 0};

  /** Phase one of a repository: list it and classify its paths. Its child repositories, or none where the walk decides. */
  const collect = ({directory, prefix}: GitRepository) =>
    Effect.gen(function* () {
      const where = EffectString.slice(0, -1)(prefix);
      const revision = yield* gitOutput(
        directory,
        ['rev-parse', '--show-toplevel', '--show-object-format', '--git-path', 'index', '--absolute-git-dir'],
        digestLimits.smallGitOutputBytes,
      );
      if (Option.isNone(revision)) return undefined;
      const lines = EffectString.split('\n')(revision.value);
      if (lines.length !== 5 || lines[4] !== '' || lines[1] !== 'sha1') return undefined;
      if ((yield* fs.realPath(lines[0]).pipe(Effect.orElseSucceed(() => ''))) !== directory) return undefined;
      // Two repositories never share a Git directory; a repeat is a cycle through a crafted `.git` file.
      const gitDirectory = yield* fs.realPath(lines[3]).pipe(Effect.orElseSucceed(() => lines[3]));
      if (state.gitDirectories.has(gitDirectory)) return yield* basisFault('rejected', 'repository-repeated', where);
      state.gitDirectories.add(gitDirectory);
      const indexFile = path.resolve(directory, lines[2]);
      const indexBefore = yield* optionalLstat(indexFile, `${prefix}.git/index`);
      const listed = yield* gitOutput(directory, ['ls-files', '-s', '--debug', '-z'], digestLimits.indexListingBytes);
      if (Option.isNone(listed) || EffectString.includes(replacementCharacter)(listed.value)) return undefined;
      const tracked = parseGitIndex(listed.value);
      if (Option.isNone(tracked)) return undefined;
      state.trackedEntries += tracked.value.size;
      if (state.trackedEntries > maximumIndexEntries)
        return yield* basisFault('capacity', 'file-count-over-limit', where);
      const others = yield* gitOutput(
        directory,
        ['ls-files', '-z', '--others', '--exclude-standard'],
        digestLimits.untrackedListingBytes,
      );
      if (Option.isNone(others) || EffectString.includes(replacementCharacter)(others.value)) return undefined;
      const listedOthers = EffectArray.filter(EffectString.split('\0')(others.value), Boolean);
      // A nested repository is listed as a directory; it is digested under its own path.
      if (EffectArray.some(listedOthers, relative => unsafeRelative(EffectString.replace(/\/$/u, '')(relative))))
        return undefined;
      const nested = EffectArray.map(EffectArray.filter(listedOthers, EffectString.endsWith('/')), relative =>
        EffectString.slice(0, -1)(relative),
      );
      const untracked = EffectArray.filter(listedOthers, relative => !EffectString.endsWith('/')(relative));
      state.untrackedFiles += untracked.length;
      if (state.untrackedFiles > digestLimits.walkFiles)
        return yield* basisFault('capacity', 'file-count-over-limit', where);
      const indexMtimeNs = Option.isSome(indexBefore) ? indexBefore.value.mtimeNs : 0n;
      const plan: RepositoryPlan = {repository: {directory, prefix}, indexFile, indexBefore, direct: []};
      state.plans.push(plan);
      const classify = (relative: string, entry: GitIndexEntry | undefined) =>
        Effect.gen(function* () {
          const key = prefix + relative;
          const file = path.join(directory, relative);
          const info = yield* optionalLstat(file, key);
          // An untracked path that vanished after listing was not part of the tree at digest time.
          if (Option.isNone(info)) {
            if (entry !== undefined) state.entries.push([key, 'missing']);
            return;
          }
          const mode = worktreeMode(info.value);
          if (mode === undefined) {
            // A tracked path that is now a directory or special file; its new files are listed as untracked.
            if (entry === undefined) return yield* basisFault('rejected', 'unsupported-file-type', key);
            state.entries.push([key, 'missing']);
            return;
          }
          if (entry !== undefined && trustedIndexEntry(entry, info.value, mode, indexMtimeNs))
            state.entries.push([key, `${mode} ${entry.oid} ${truncated(info.value.size)}`]);
          else plan.direct.push({relative, key, file, entry, mode, info: info.value});
        });
      const children: {readonly relative: string; readonly submodule: boolean}[] = EffectArray.map(
        nested,
        relative => ({
          relative,
          submodule: false,
        }),
      );
      const files: [string, GitIndexEntry][] = [];
      for (const [relative, entry] of tracked.value) {
        if (entry.mode === gitlinkMode) {
          state.entries.push([prefix + relative, `gitlink ${entry.oid}`]);
          children.push({relative, submodule: true});
        } else files.push([relative, entry]);
      }
      yield* Effect.forEach(files, ([relative, entry]) => classify(relative, entry), {
        concurrency: digestLimits.concurrentWorkers,
        discard: true,
      });
      yield* Effect.forEach(untracked, relative => classify(relative, undefined), {
        concurrency: digestLimits.concurrentWorkers,
        discard: true,
      });
      // Refuse before any read: a mass touch or copy leaves the index stat data stale for every file.
      for (const item of plan.direct) {
        if (item.mode === '120000') continue;
        const size = Number(item.info.size);
        if (item.entry === undefined) {
          if (size > digestLimits.fileBytes) return yield* basisFault('capacity', 'file-too-large', item.key);
          yield* chargeBudget(untrackedBudget, size, digestLimits.totalBytes, item.key);
        } else if (size > maximumTrackedFileBytes) return yield* basisFault('capacity', 'file-too-large', item.key);
      }
      const repositories: GitRepository[] = [];
      for (const {relative, submodule} of children) {
        const key = prefix + relative;
        const child = path.join(directory, relative);
        const info = yield* optionalLstat(child, key);
        if (Option.isNone(info)) {
          if (submodule) continue;
          return undefined;
        }
        // A link or file in place of a repository could lead out of the root.
        if (!info.value.isDirectory() || (yield* fs.realPath(child).pipe(Effect.orElseSucceed(() => ''))) !== child)
          return yield* basisFault('prerequisite', 'symlink-not-allowed', key);
        const dotGit = yield* optionalLstat(path.join(child, '.git'), `${key}/.git`);
        if (Option.isSome(dotGit)) {
          if (!dotGit.value.isFile() && !dotGit.value.isDirectory())
            return yield* basisFault('prerequisite', 'symlink-not-allowed', `${key}/.git`);
          repositories.push({directory: child, prefix: `${key}/`});
          continue;
        }
        // An uninitialized submodule is an empty directory: its commit is the whole identity.
        const names = yield* fs
          .readDirectory(child)
          .pipe(Effect.mapError(cause => ioFault('git-index', 'unreadable', key, cause)));
        if (!submodule || names.length > 0) return undefined;
      }
      return repositories;
    }).pipe(Effect.mapError(nameRepository(prefix)));
  // Level by level, so the depth and the count are checked before a repository is listed.
  let level: GitRepository[] = [{directory: canonical, prefix: ''}];
  let discovered = 1;
  for (let depth = 0; level.length > 0; depth++) {
    const found = yield* Effect.forEach(level, collect, {concurrency: concurrentRepositories});
    if (EffectArray.some(found, children => children === undefined)) return Option.none<GitIndexSnapshot>();
    level = EffectArray.flatMap(found, children => children ?? []).sort((a, b) => (a.prefix < b.prefix ? -1 : 1));
    discovered += level.length;
    if (level.length > 0 && depth + 1 > maximumRepositoryDepth)
      return yield* basisFault('capacity', 'repository-nesting-over-limit', EffectString.slice(0, -1)(level[0].prefix));
    if (discovered > maximumRepositories)
      return yield* basisFault('capacity', 'repository-count-over-limit', EffectString.slice(0, -1)(level[0].prefix));
  }

  const direct = EffectArray.flatMap(state.plans, plan => plan.direct);
  const directBytes = EffectArray.reduce(
    direct,
    0,
    (sum, item) => sum + (item.mode === '120000' ? 0 : Number(item.info.size)),
  );
  if (direct.length > maximumDirectFiles || directBytes > maximumDirectBytes)
    return yield* basisFault('capacity', 'direct-read-over-limit');
  for (const plan of state.plans)
    yield* digestDirect(plan, state.entries).pipe(Effect.mapError(nameRepository(plan.repository.prefix)));
  return Option.some<GitIndexSnapshot>({
    entries: state.entries,
    repositories: EffectArray.map(state.plans, plan => plan.repository),
  });
});

/** Phase two of a repository: read and hash its direct paths. Entries are keyed under the repository prefix. */
const digestDirect = Effect.fn('semantic.gitIndexDigest.digestDirect')(function* (
  plan: RepositoryPlan,
  entries: [string, string][],
) {
  const fs = yield* FileSystem.FileSystem;
  const {direct, indexBefore, indexFile} = plan;
  const {directory, prefix} = plan.repository;
  /** Directly hashed paths whose raw blob ID may stand for them, once Git conversion is excluded. */
  const candidates = new Map<string, {readonly identity: string; readonly content: string}>();
  const largeReads = yield* Semaphore.make(1);
  const digestSymlink = (item: DirectPath, size: bigint) =>
    Effect.gen(function* () {
      const text = yield* fs
        .readLink(item.file)
        .pipe(Effect.mapError(cause => ioFault('git-index', 'unreadable', item.key, cause)));
      const oid = gitBlobId(new TextEncoder().encode(text));
      // Git never converts symlink text.
      entries.push([
        item.key,
        item.entry === undefined || oid === item.entry.oid
          ? `${item.mode} ${oid} ${size}`
          : `${item.mode} content:${sha256HexSync(text)} ${size}`,
      ]);
    });
  const digestFile = (item: DirectPath, size: bigint) =>
    Effect.gen(function* () {
      const bytesSize = Number(item.info.size);
      if (bytesSize > streamedFileBytes) {
        const hash = yield* largeReads.withPermit(
          fromPromiseInterruptibleAwaiting(
            signal => runtimeSha256BoundedStableRegularFile(item.file, bytesSize, signal),
            cause => ioFault('git-index', 'unreadable', item.key, cause),
          ),
        );
        entries.push([item.key, `${item.mode} content:${hash} ${size}`]);
        return;
      }
      // The stable read rejects a file whose stat changed since it was classified.
      const read = fromPromiseInterruptibleAwaiting(
        () => runtimeReadBoundedStableRegularFile(item.file, bytesSize, item.info),
        cause => ioFault('git-index', 'unreadable', item.key, cause),
      ).pipe(Effect.map(bytes => ({oid: gitBlobId(bytes), sha256: sha256HexSync(bytes)})));
      // Files over 1 MB are read and hashed one at a time, so concurrent reads stay small.
      const {oid, sha256} = yield* bytesSize > digestLimits.sharedReadBytes ? largeReads.withPermit(read) : read;
      const content = `${item.mode} content:${sha256} ${size}`;
      if (item.entry !== undefined && oid !== item.entry.oid) entries.push([item.key, content]);
      else candidates.set(item.relative, {identity: `${item.mode} ${oid} ${size}`, content});
    });
  yield* Effect.forEach(
    direct,
    item => {
      const size = truncated(item.info.size);
      return item.mode === '120000' ? digestSymlink(item, size) : digestFile(item, size);
    },
    {concurrency: digestLimits.concurrentWorkers, discard: true},
  );
  const converted = yield* convertedPaths(directory, [...candidates.keys()].sort());
  for (const [relative, candidate] of candidates)
    entries.push([prefix + relative, converted.has(relative) ? candidate.content : candidate.identity]);
  if (!sameIndexFile(indexBefore, yield* optionalLstat(indexFile, `${prefix}.git/index`)))
    return yield* basisFault('rejected', 'file-changed', `${prefix}.git/index`);
});
