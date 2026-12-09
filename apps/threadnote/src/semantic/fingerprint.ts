import {Digest as EffectDigest} from 'effect/crypto';
import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import {Effect, FileSystem, Option, Path, Schema, Semaphore} from 'effect';
import {
  runtimeNativePlatformTarget,
  runtimeReadBoundedStableRegularFile,
  runtimeSha256BoundedStableRegularFile,
} from '@threadnote/platform/system';
import {fromPromiseInterruptibleAwaiting} from '@threadnote/platform/errors';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {parse as parseJsonc, type ParseError} from 'jsonc-parser';
import {LspFault} from './lsp_transport.js';
import {
  chargeBudget,
  digestLimits,
  gitIndexEntries,
  gitOutput,
  sortGitIndexEntries,
  type DigestBudget,
} from './git_index_digest.js';
export const readBounded = (file: string, maximumBytes: number) =>
  fromPromiseInterruptibleAwaiting(
    () => runtimeReadBoundedStableRegularFile(file, maximumBytes),
    () => LspFault.make({code: 'rejected'}),
  );
export const readBoundedText = (file: string, maximumBytes: number) =>
  readBounded(file, maximumBytes).pipe(
    Effect.flatMap(bytes =>
      Effect.try({
        try: () => new TextDecoder('utf-8', {fatal: true}).decode(bytes),
        catch: () => LspFault.make({code: 'protocol'}),
      }),
    ),
  );
export const boundedFileDigest = Effect.fn('semantic.boundedFileDigest')(function* (
  file: string,
  maximumBytes: number,
) {
  const digest = yield* EffectDigest.Digest;
  const hash = yield* digest.digest(EffectDigest.sha256, yield* readBounded(file, maximumBytes));
  return EffectArray.join(
    Array.from(hash, byte => EffectString.padStart(2, '0')(byte.toString(16))),
    '',
  );
});
/**
 * Shared bounded validation; only extends backedges classify configuration resolution.
 * Plugins are refused only when `refusePlugins` is set, for the selected project's closure.
 */
const configurationValidator = Effect.fn('semantic.configurationValidator')(function* (
  canonical: string,
  refusePlugins: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const configurations = new Set<string>();
  const extensionsByFile = new Map<string, string[]>();
  const validateConfiguration = (file: string): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      if (configurations.has(file)) return;
      if (
        configurations.size >= 256 ||
        !EffectString.startsWith(canonical + path.sep)(file) ||
        (yield* fs.realPath(file)) !== file
      )
        return yield* LspFault.make({code: 'prerequisite'});
      configurations.add(file);
      const resolvedExtensions: string[] = [];
      extensionsByFile.set(file, resolvedExtensions);
      if (Number((yield* fs.stat(file)).size) > 1024 * 1024) return yield* LspFault.make({code: 'capacity'});
      const errors: ParseError[] = [];
      const raw: unknown = parseJsonc(yield* readBoundedText(file, 1024 * 1024), errors, {allowTrailingComma: true});
      if (errors.length) return yield* LspFault.make({code: 'prerequisite'});
      const configuration = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          compilerOptions: Schema.optional(
            Schema.Struct({
              plugins: Schema.optional(Schema.Array(Schema.Json)),
            }),
          ),
          extends: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
          references: Schema.optional(Schema.Array(Schema.Struct({path: Schema.String}))),
        }),
      )(raw).pipe(Effect.mapError(() => LspFault.make({code: 'prerequisite'})));
      if (refusePlugins && (configuration.compilerOptions?.plugins?.length ?? 0) > 0)
        return yield* LspFault.make({code: 'prerequisite'});
      const extensions =
        typeof configuration.extends === 'string' ? [configuration.extends] : (configuration.extends ?? []);
      for (const base of extensions) {
        let resolved: string;
        if (EffectString.startsWith('.')(base))
          resolved = path.resolve(path.dirname(file), EffectString.endsWith('.json')(base) ? base : base + '.json');
        else
          resolved = yield* Effect.try({
            try: () => Bun.resolveSync(base, path.dirname(file)),
            catch: () => LspFault.make({code: 'prerequisite'}),
          });
        if (!EffectString.endsWith('.json')(resolved)) return yield* LspFault.make({code: 'prerequisite'});
        resolvedExtensions.push(resolved);
        yield* validateConfiguration(resolved);
      }
      for (const reference of configuration.references ?? []) {
        const resolved = path.resolve(path.dirname(file), reference.path);
        if (!EffectString.startsWith(canonical + path.sep)(resolved) || (yield* fs.realPath(resolved)) !== resolved)
          return yield* LspFault.make({code: 'prerequisite'});
        yield* validateConfiguration(
          (yield* fs.stat(resolved)).type === 'Directory' ? path.join(resolved, 'tsconfig.json') : resolved,
        );
      }
    });
  // Validation may visit a file through references before its extends ancestors
  // finish. Analyze only the completed extends graph, with separate traversal state.
  const hasExtendsCycle = (selected: string) => {
    const active = new Set<string>();
    const completed = new Map<string, boolean>();
    const visit = (file: string): boolean => {
      if (active.has(file)) return true;
      if (completed.has(file)) return completed.get(file) === true;
      active.add(file);
      const cyclic = EffectArray.some(extensionsByFile.get(file) ?? [], visit);
      active.delete(file);
      completed.set(file, cyclic);
      return cyclic;
    };
    return visit(selected);
  };
  return {validateConfiguration, hasExtendsCycle};
});

/** Unknown/inferred or foreign configuration is never a positive classification. */
export const typeScriptConfigurationHasExtendsCycle = Effect.fn('semantic.typeScriptConfigurationHasExtendsCycle')(
  function* (root: string, selected: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const canonical = yield* fs.realPath(root);
    if (canonical !== path.resolve(root)) return yield* LspFault.make({code: 'prerequisite'});
    if (!EffectString.startsWith(canonical + path.sep)(selected) || !EffectString.endsWith('.json')(selected))
      return false;
    const validator = yield* configurationValidator(canonical, true);
    yield* validator.validateConfiguration(selected);
    return validator.hasExtendsCycle(selected);
  },
);

interface RustSdkDriver {
  readonly path: string;
  readonly bytes: number;
  readonly sha256?: string;
}
const rustSdkDrivers: Readonly<Record<string, RustSdkDriver | undefined>> = {
  'linux-arm64-musl': {path: 'lib/librustc_driver-1681c94ed593ebbc.so', bytes: 297_151_936},
  'linux-x64-baseline-musl': {
    path: 'lib/librustc_driver-a656f903fc971be6.so',
    bytes: 303_334_856,
    sha256: '7790586c70c36444abd0c607c172e877890ff5fb4d665cef52bb6189daa8ca77',
  },
};

/** Portable `/` names: identical on POSIX, and Windows digests match the native asset builder's. */
const portableRelative = (path: Path.Path, canonical: string, file: string) =>
  EffectString.replaceAll(path.sep, '/')(path.relative(canonical, file));
/** True when the path or one of its parent directories is in the Git-ignored set. */
const ignoredPath = (ignored: ReadonlySet<string> | undefined, relative: string) => {
  if (!ignored) return false;
  const segments = EffectString.split('/')(relative);
  for (let index = 1; index <= segments.length; index++) {
    const prefix = EffectArray.join(segments.slice(0, index), '/');
    if (ignored.has(prefix) || ignored.has(`${prefix}/`)) return true;
  }
  return false;
};
const projectConfigurationName = (name: string) => /^(?:tsconfig|jsconfig)(?:\..+)?\.json$/u.test(name);
/**
 * A project-basis symlink is hashed on its link text, so its target must be hashed on its own path: the target must
 * resolve inside the root, not onto the root, outside `.git` and outside Git-ignored paths. The TypeScript provider
 * checks containment by path text only, so an outside target would let it read unhashed content. A dangling link
 * has only its text, so that text must stay relative and inside the root lexically: a later target then gets hashed.
 */
const verifyContainedSymlink = Effect.fn('semantic.verifyContainedSymlink')(function* (
  canonical: string,
  file: string,
  ignored: ReadonlySet<string> | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = yield* fs.realPath(file).pipe(
    Effect.asSome,
    Effect.catchIf(
      error => error.reason._tag === 'NotFound',
      () => Effect.succeedNone,
    ),
    Effect.mapError(() => LspFault.make({code: 'prerequisite'})),
  );
  if (Option.isNone(target)) {
    const text = yield* fs.readLink(file).pipe(Effect.mapError(() => LspFault.make({code: 'prerequisite'})));
    if (path.isAbsolute(text) || !EffectString.startsWith(canonical + path.sep)(path.resolve(path.dirname(file), text)))
      return yield* LspFault.make({code: 'prerequisite'});
    return;
  }
  const relative = portableRelative(path, canonical, target.value);
  if (
    !EffectString.startsWith(canonical + path.sep)(target.value) ||
    EffectString.split('/')(relative).includes('.git') ||
    ignoredPath(ignored, relative)
  )
    return yield* LspFault.make({code: 'prerequisite'});
});
/** An ignored dependency directory is not hashed. Its package-manager install record changes when installed dependencies change. */
const packageInstallRecordEntries = Effect.fn('semantic.packageInstallRecordEntries')(function* (
  directory: string,
  relative: string,
  budget: DigestBudget,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: [string, string][] = [];
  if (Option.isSome(yield* fs.readLink(directory).pipe(Effect.option))) return entries;
  for (const record of packageInstallRecords) {
    const file = path.join(directory, record);
    if (Option.isSome(yield* fs.readLink(file).pipe(Effect.option)))
      return yield* LspFault.make({code: 'prerequisite'});
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info)) continue;
    const size = Number(info.value.size);
    if (info.value.type !== 'File' || size > digestLimits.fileBytes) return yield* LspFault.make({code: 'capacity'});
    yield* chargeBudget(budget, size, digestLimits.totalBytes);
    entries.push([`${relative}/${record}`, yield* boundedFileDigest(file, size)]);
  }
  return entries;
});
/** Worktree and common branch metadata, read without traversing Git object storage. */
const gitMetadataEntries = Effect.fn('semantic.gitMetadataEntries')(function* (canonical: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: [string, string][] = [];
  const git = path.join(canonical, '.git');
  if (yield* fs.exists(git)) {
    const info = yield* fs.stat(git);
    let directory = git;
    if (info.type === 'File') {
      if (Number(info.size) > 8192) return yield* LspFault.make({code: 'prerequisite'});
      const text = EffectString.trim(yield* readBoundedText(git, 8192));
      if (!EffectString.startsWith('gitdir: ')(text)) return yield* LspFault.make({code: 'prerequisite'});
      directory = yield* fs.realPath(path.resolve(canonical, EffectString.slice(8)(text)));
    }
    const head = yield* readBoundedText(path.join(directory, 'HEAD'), 8192);
    entries.push(['git:HEAD', head]);
    const commonFile = path.join(directory, 'commondir');
    const common = (yield* fs.exists(commonFile))
      ? path.resolve(directory, EffectString.trim(yield* readBoundedText(commonFile, 8192)))
      : directory;
    if (EffectString.startsWith('ref: ')(head)) {
      const ref = EffectString.trim(EffectString.slice(5)(head));
      if (
        !EffectString.startsWith('refs/')(ref) ||
        EffectString.includes('..')(ref) ||
        EffectString.includes('\\')(ref)
      )
        return yield* LspFault.make({code: 'prerequisite'});
      const file = path.join(common, ref);
      if (yield* fs.exists(file)) entries.push(['git:ref', yield* readBoundedText(file, 8192)]);
      const packed = path.join(common, 'packed-refs');
      if (yield* fs.exists(packed)) {
        if (Number((yield* fs.stat(packed)).size) > 4 * 1024 * 1024) return yield* LspFault.make({code: 'capacity'});
        entries.push(['git:packed', yield* boundedFileDigest(packed, 4 * 1024 * 1024)]);
      }
    }
  }
  return entries;
});
// localeCompare ordering is part of every existing digest and the native asset pins; code-unit order would change them.
const sortEntries = (entries: [string, string][]) => entries.sort(([a], [b]) => EffectString.localeCompare(b)(a));

/** Bounded conservative pilot invalidation. No build/config code is evaluated to compute this basis. */
const treeDigest = Effect.fn('semantic.treeDigest')(function* (
  root: string,
  projectConfiguration: boolean,
  sdk: boolean,
  rustSdkDriver?: RustSdkDriver,
  ignored?: ReadonlySet<string>,
  /** Only the TypeScript project basis accepts contained symlinks; every other digest refuses all symlinks. */
  options: {readonly symlinks: 'refuse' | 'contained'} = {symlinks: 'refuse'},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonical = yield* fs.realPath(root);
  if (canonical !== path.resolve(root)) return yield* LspFault.make({code: 'prerequisite'});
  const pending = [canonical];
  const entries: [string, string][] = [];
  let files = 0;
  const budget: DigestBudget = {totalBytes: 0};
  const {validateConfiguration} = yield* configurationValidator(canonical, false);
  const largeReads = sdk ? yield* Semaphore.make(1) : undefined;
  while (pending.length) {
    const directory = pending.pop()!;
    const names = (yield* fs.readDirectory(directory)).sort();
    if (names.length + files > digestLimits.walkFiles) return yield* LspFault.make({code: 'capacity'});
    yield* Effect.forEach(
      names,
      name =>
        Effect.gen(function* () {
          const file = path.join(directory, name);
          const relative = portableRelative(path, canonical, file);
          if (relative === '.git' || EffectString.startsWith('.git/')(relative)) return;
          if (ignored && (ignored.has(relative) || ignored.has(`${relative}/`))) {
            if (name === 'node_modules') entries.push(...(yield* packageInstallRecordEntries(file, relative, budget)));
            return;
          }
          if (++files > digestLimits.walkFiles) return yield* LspFault.make({code: 'capacity'});
          // Symlinked or external project roots need explicit provider qualification; never silently omit them.
          const link = yield* fs.readLink(file).pipe(Effect.option);
          if (Option.isSome(link)) {
            if (options.symlinks === 'refuse') return yield* LspFault.make({code: 'prerequisite'});
            yield* verifyContainedSymlink(canonical, file, ignored);
            // A symlinked project configuration keeps its refusal: validation requires a canonical path.
            if (projectConfiguration && projectConfigurationName(name)) yield* validateConfiguration(file);
            entries.push([relative, `symlink:${link.value}`]);
            return;
          }
          const before = yield* fs.stat(file);
          if (before.type === 'Directory') {
            pending.push(file);
            entries.push([relative, 'directory']);
            return;
          }
          const size = Number(before.size);
          const rustDriver =
            rustSdkDriver?.path === relative && rustSdkDriver.bytes === size ? rustSdkDriver : undefined;
          if (
            before.type !== 'File' ||
            (!rustDriver && size > (sdk ? digestLimits.sdkFileBytes : digestLimits.fileBytes))
          )
            return yield* LspFault.make({code: 'capacity'});
          yield* chargeBudget(budget, size, sdk ? digestLimits.sdkTotalBytes : digestLimits.totalBytes);
          const read = rustDriver
            ? fromPromiseInterruptibleAwaiting(
                signal => runtimeSha256BoundedStableRegularFile(file, size, signal),
                () => LspFault.make({code: 'rejected'}),
              )
            : boundedFileDigest(file, size);
          const hash = yield* largeReads && size > digestLimits.sharedReadBytes ? largeReads.withPermit(read) : read;
          if (rustDriver?.sha256 !== undefined && hash !== rustDriver.sha256)
            return yield* LspFault.make({code: 'rejected'});
          if (projectConfiguration && projectConfigurationName(name)) yield* validateConfiguration(file);
          const after = yield* fs.stat(file);
          if (
            after.size !== before.size ||
            Option.getOrUndefined(after.mtime)?.getTime() !== Option.getOrUndefined(before.mtime)?.getTime()
          )
            return yield* LspFault.make({code: 'rejected'});
          entries.push([relative, hash]);
        }),
      {concurrency: sdk ? 8 : 1, discard: true},
    );
  }
  entries.push(...(yield* gitMetadataEntries(canonical)));
  return sha256HexSync(JSON.stringify(sortEntries(entries)));
});
export const semanticTreeDigest = (root: string, projectConfiguration = false) =>
  treeDigest(root, projectConfiguration, false);
/** npm, pnpm, Yarn Berry and Yarn Classic write these records in node_modules on each install. */
const packageInstallRecords = ['.package-lock.json', '.modules.yaml', '.yarn-state.yml', '.yarn-integrity'];
/**
 * Git-ignored paths below `root`, relative with `/` separators; ignored directories end with `/`. A root outside a Git
 * worktree, or a host without Git, has no ignored paths.
 */
const gitIgnoredPaths = (root: string) =>
  gitOutput(
    root,
    ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
    4 * 1024 * 1024,
  ).pipe(
    Effect.map(
      output =>
        new Set(Option.isSome(output) ? EffectArray.filter(EffectString.split('\0')(output.value), Boolean) : []),
    ),
  );
/** TypeScript project basis from Git index identity; the entry shapes and their safety rule are in gitIndexEntries. */
const gitIndexDigest = Effect.fn('semantic.gitIndexDigest')(function* (
  canonical: string,
  ignored: ReadonlySet<string>,
) {
  const path = yield* Path.Path;
  const budget: DigestBudget = {totalBytes: 0};
  const indexed = yield* gitIndexEntries(canonical, budget);
  if (Option.isNone(indexed)) return Option.none<string>();
  const entries = indexed.value;
  const configurations: string[] = [];
  for (const [relative, identity] of entries) {
    if (identity === 'missing') continue;
    const file = path.join(canonical, relative);
    if (EffectString.startsWith('120000 ')(identity)) yield* verifyContainedSymlink(canonical, file, ignored);
    if (projectConfigurationName(path.basename(file))) configurations.push(file);
  }
  // Validation shares traversal state, so it runs in one deterministic order.
  const {validateConfiguration} = yield* configurationValidator(canonical, false);
  for (const file of configurations.sort()) yield* validateConfiguration(file);
  for (const relative of [...ignored].sort()) {
    const name = EffectString.endsWith('/')(relative) ? EffectString.slice(0, -1)(relative) : relative;
    if (name === 'node_modules' || EffectString.endsWith('/node_modules')(name))
      entries.push(...(yield* packageInstallRecordEntries(path.join(canonical, name), name, budget)));
  }
  entries.push(...(yield* gitMetadataEntries(canonical)));
  return Option.some(sha256HexSync(`typescript-git-v1\0${JSON.stringify(sortGitIndexEntries(entries))}`));
});
/**
 * TypeScript project basis. Git-ignored paths such as node_modules and build output are not hashed, so the basis
 * stays bounded; the provider still reads them. Tracked package manifests and lockfiles are hashed as usual.
 * In a Git worktree, tracked identity comes from the Git index; elsewhere the bounded walk hashes every file.
 * Contained symlinks are accepted on their link text.
 */
export const semanticTypeScriptProjectDigest = Effect.fn('semantic.typeScriptProjectDigest')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonical = yield* fs.realPath(root);
  if (canonical !== path.resolve(root)) return yield* LspFault.make({code: 'prerequisite'});
  const ignored = yield* gitIgnoredPaths(root);
  const indexed = yield* gitIndexDigest(canonical, ignored);
  if (Option.isSome(indexed)) return indexed.value;
  return yield* treeDigest(root, true, false, undefined, ignored, {symlinks: 'contained'});
});
/** Fixed host SDK bound; repository requests cannot choose or widen source limits. */
export const semanticSdkDigest = (root: string, provider?: 'gopls' | 'rust-analyzer') =>
  treeDigest(
    root,
    false,
    true,
    provider === 'rust-analyzer' ? rustSdkDrivers[runtimeNativePlatformTarget() ?? ''] : undefined,
  );
