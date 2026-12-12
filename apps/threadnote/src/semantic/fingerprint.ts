import {Digest as EffectDigest} from 'effect/crypto';
import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import {Effect, FileSystem, Option, Path, Schema, Semaphore, Stream} from 'effect';
import {
  runtimeNativePlatformTarget,
  runtimeReadBoundedStableRegularFile,
  runtimeSha256BoundedStableRegularFile,
} from '@threadnote/platform/system';
import {fromPromiseInterruptibleAwaiting} from '@threadnote/platform/errors';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {parse as parseJsonc, type ParseError} from 'jsonc-parser';
import {
  LspFault,
  PreparationRelativePath,
  ProjectPreparationDiagnostic,
  SemanticUntrackedContent,
  type UntrackedContentNote,
} from './lsp_transport.js';
import {
  basisFault,
  chargeBudget,
  digestLimits,
  gitIndexEntries,
  errorCause,
  gitOutput,
  ioFault,
  nameRepository,
  sortGitIndexEntries,
  type DigestBudget,
} from './git_index_digest.js';
const unexplained = () => LspFault.make({code: 'rejected'});
/** `onError` lets a caller that knows the entry keep the system error code of a failed read. */
export const readBounded = (file: string, maximumBytes: number, onError: (cause: unknown) => LspFault = unexplained) =>
  fromPromiseInterruptibleAwaiting(() => runtimeReadBoundedStableRegularFile(file, maximumBytes), onError);
export const readBoundedText = (file: string, maximumBytes: number, onError?: (cause: unknown) => LspFault) =>
  readBounded(file, maximumBytes, onError).pipe(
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
  onError?: (cause: unknown) => LspFault,
) {
  const digest = yield* EffectDigest.Digest;
  const hash = yield* digest.digest(EffectDigest.sha256, yield* readBounded(file, maximumBytes, onError));
  return EffectArray.join(
    Array.from(hash, byte => EffectString.padStart(2, '0')(byte.toString(16))),
    '',
  );
});
/** A `prerequisite` refusal with a bounded reason; the path is the refused entry's, relative to the root. */
const refusal = (path: Path.Path, canonical: string, file: string, reason: ProjectPreparationDiagnostic['reason']) =>
  basisFault('prerequisite', reason, portableRelative(path, canonical, file));
type DigestStep = NonNullable<ProjectPreparationDiagnostic['step']>;
/**
 * An error without a diagnostic would be a silent refusal; it gets the phase that failed, the entry it was reading, and
 * the error's code or tag. An existing project diagnostic keeps its reason and gains the phase and entry it lacks.
 */
const diagnosed =
  (step: DigestStep, relative?: string, reason: ProjectPreparationDiagnostic['reason'] = 'unreadable') =>
  (error: unknown): unknown => {
    if (!Schema.is(LspFault)(error)) return ioFault(step, reason, relative, error);
    const existing = error.preparationDiagnostic;
    if (existing === undefined) return ioFault(step, reason, relative, error, error.code);
    if (!Schema.is(ProjectPreparationDiagnostic)(existing)) return error;
    const needsPath =
      existing.relativePath === undefined && existing.pathOmitted === undefined && relative !== undefined;
    if (existing.step !== undefined && !needsPath) return error;
    const fits = Schema.is(PreparationRelativePath)(relative);
    return LspFault.make({
      code: error.code,
      preparationDiagnostic: {
        ...existing,
        step: existing.step ?? step,
        ...(needsPath ? (fits ? {relativePath: relative} : {pathOmitted: true as const}) : {}),
      },
    });
  };
/**
 * Configuration problems that tsc itself reports as configuration errors. The digest covers the whole repository, so
 * one such file outside the requested project must not block every project. Every configuration is still hashed as
 * content, so a change to one still changes the basis; the project's own closure is refused with a name by
 * `typeScriptConfigurationHasExtendsCycle`. Unsafe shapes (not canonical, over a limit) keep refusing the digest.
 */
const brokenConfigurationReasons: ReadonlySet<string> = new Set([
  'configuration-invalid',
  'configuration-unresolved-extends',
  'configuration-unresolved-reference',
  'config-unreadable',
]);
const tolerateBrokenConfiguration = <A, E, R>(validation: Effect.Effect<A, E, R>) =>
  validation.pipe(
    Effect.catchIf(
      error =>
        Schema.is(LspFault)(error) &&
        error.preparationDiagnostic !== undefined &&
        brokenConfigurationReasons.has(error.preparationDiagnostic.reason),
      () => Effect.void,
    ),
  );
/** Real monorepos have one configuration or more for each package, and generated `files` lists. */
const maximumConfigurations = 20_000;
const maximumConfigurationBytes = 16 * 1024 * 1024;
/** All configurations of one digest, also those reached only through `extends` or `references`. */
const maximumConfigurationTotalBytes = 256 * 1024 * 1024;
/** A ref line is an object ID and a ref name; a longer line is not a `packed-refs` file and is not buffered. */
const maximumPackedRefsLine = 16 * 1024;
/** `packed-refs` grows with the ref count. It is scanned line by line, never held or hashed as one. */
const maximumPackedRefsBytes = 512 * 1024 * 1024;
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
  const budget: DigestBudget = {totalBytes: 0};
  const extensionsByFile = new Map<string, string[]>();
  // A file reached through `extends` or `references` may be outside the root; its refusal then names the referrer.
  const refuse = (file: string, reason: ProjectPreparationDiagnostic['reason'], from = file) =>
    refusal(path, canonical, EffectString.startsWith(canonical + path.sep)(file) ? file : from, reason);
  const validateConfiguration = (file: string, from = file): Effect.Effect<void, unknown> =>
    Effect.gen(function* () {
      if (configurations.has(file)) return;
      if (configurations.size >= maximumConfigurations)
        return yield* refuse(file, 'configuration-count-over-limit', from);
      if (!EffectString.startsWith(canonical + path.sep)(file) || (yield* fs.realPath(file)) !== file)
        return yield* refuse(file, 'configuration-not-canonical', from);
      configurations.add(file);
      const resolvedExtensions: string[] = [];
      extensionsByFile.set(file, resolvedExtensions);
      const size = Number((yield* fs.stat(file)).size);
      const relative = portableRelative(path, canonical, file);
      if (size > maximumConfigurationBytes) return yield* basisFault('capacity', 'file-too-large', relative);
      yield* chargeBudget(budget, size, maximumConfigurationTotalBytes, relative);
      const errors: ParseError[] = [];
      const text = yield* readBoundedText(file, maximumConfigurationBytes, cause =>
        ioFault('configuration', 'config-unreadable', relative, cause),
      ).pipe(Effect.mapError(error => (error.preparationDiagnostic ? error : refuse(file, 'configuration-invalid'))));
      const raw: unknown = parseJsonc(text, errors, {allowTrailingComma: true});
      if (errors.length) return yield* refuse(file, 'configuration-invalid');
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
      )(raw).pipe(Effect.mapError(() => refuse(file, 'configuration-invalid')));
      if (refusePlugins && (configuration.compilerOptions?.plugins?.length ?? 0) > 0)
        return yield* refuse(file, 'configuration-plugins');
      const extensions =
        typeof configuration.extends === 'string' ? [configuration.extends] : (configuration.extends ?? []);
      for (const base of extensions) {
        let resolved: string;
        if (EffectString.startsWith('.')(base))
          resolved = path.resolve(path.dirname(file), EffectString.endsWith('.json')(base) ? base : base + '.json');
        else
          resolved = yield* Effect.try({
            try: () => Bun.resolveSync(base, path.dirname(file)),
            catch: () => refuse(file, 'configuration-unresolved-extends'),
          });
        if (!EffectString.endsWith('.json')(resolved)) return yield* refuse(file, 'configuration-unresolved-extends');
        // A relative `extends` may name a file that does not exist; the refusal names the config that holds it.
        if (!(yield* fs.exists(resolved))) return yield* refuse(file, 'configuration-unresolved-extends');
        resolvedExtensions.push(resolved);
        yield* validateConfiguration(resolved, file);
      }
      for (const reference of configuration.references ?? []) {
        const resolved = path.resolve(path.dirname(file), reference.path);
        if (!EffectString.startsWith(canonical + path.sep)(resolved))
          return yield* refuse(file, 'configuration-reference-outside');
        if (!(yield* fs.exists(resolved))) return yield* refuse(file, 'configuration-unresolved-reference');
        if ((yield* fs.realPath(resolved)) !== resolved) return yield* refuse(file, 'configuration-reference-outside');
        const target =
          (yield* fs.stat(resolved)).type === 'Directory' ? path.join(resolved, 'tsconfig.json') : resolved;
        if (!(yield* fs.exists(target))) return yield* refuse(file, 'configuration-unresolved-reference');
        yield* validateConfiguration(target, file);
      }
    }).pipe(
      // A missing or unreadable configuration is named by its own path, or by the referrer when it is outside the root.
      Effect.mapError(
        diagnosed(
          'configuration',
          portableRelative(path, canonical, EffectString.startsWith(canonical + path.sep)(file) ? file : from),
          'config-unreadable',
        ),
      ),
    );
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
  /**
   * `refusePlugins` is for a host whose compiler could load a language-service plugin. The native provider cannot, so
   * its host passes false and the selected project is judged as the project basis is.
   */
  function* (root: string, selected: string, refusePlugins = true) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const canonical = yield* fs.realPath(root).pipe(Effect.mapError(diagnosed('resolve-root')));
    if (canonical !== path.resolve(root)) return yield* basisFault('prerequisite', 'root-not-canonical');
    if (!EffectString.startsWith(canonical + path.sep)(selected) || !EffectString.endsWith('.json')(selected))
      return false;
    const validator = yield* configurationValidator(canonical, refusePlugins);
    yield* validator.validateConfiguration(selected);
    return validator.hasExtendsCycle(selected);
  },
);

/** The selected-configuration check of the native provider, which cannot load a plugin; see the plugin parameter above. */
export const nativeTypeScriptConfigurationHasExtendsCycle = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  selected: string,
) =>
  typeScriptConfigurationHasExtendsCycle(root, selected, false).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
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
 * Target state of one project-basis symlink; the link itself is hashed on its text. The TypeScript provider checks
 * containment by path text only, so it can read through any link:
 * - a target inside the root, outside `.git` and not Git-ignored is hashed on its own path: `covered:<path>`;
 * - a missing target is `missing`, so a later target changes this entry;
 * - a regular file outside the root or Git-ignored is hashed here on its content;
 * - a Git-ignored directory inside the root, or a directory outside it, is recorded by path but not hashed, as every
 *   Git-ignored path; the link of an outside directory is added to `untracked` so readiness can say so.
 * The resolved path is part of the entry, so a change of an unhashed link along the way changes it too.
 * Other targets are refused with a bounded reason and the link's repository-relative path: the root or one of its
 * ancestors (a cycle), Git metadata anywhere, another file type, or an unreadable target.
 */
const symlinkTargetEntry = Effect.fn('semantic.symlinkTargetEntry')(function* (
  canonical: string,
  file: string,
  ignored: ReadonlySet<string> | undefined,
  budget: DigestBudget,
  untracked: string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const refuse = (reason: ProjectPreparationDiagnostic['reason']) =>
    basisFault('prerequisite', reason, portableRelative(path, canonical, file), {
      step: 'symlink-target',
    });
  const relative = portableRelative(path, canonical, file);
  const unreadable = (cause: unknown) =>
    ioFault('symlink-target', 'symlink-target-unreadable', relative, cause, 'prerequisite');
  // A NUL cannot occur in a path, so this key never names a file entry.
  const entry = (state: string): [string, string] => [`\0symlink-target\0${relative}`, state];
  const target = yield* fs.realPath(file).pipe(
    Effect.asSome,
    Effect.catchIf(
      // A looping link has no target either, as Git sees a path it cannot reach.
      error => error.reason._tag === 'NotFound' || errorCause(error) === 'ELOOP',
      () => Effect.succeedNone,
    ),
    Effect.mapError(unreadable),
  );
  if (Option.isNone(target)) return entry('missing');
  // Git metadata outside the root, such as the main worktree's, is refused as well.
  if (EffectString.split(path.sep)(target.value).includes('.git')) return yield* refuse('symlink-into-git-metadata');
  // The root or an ancestor would put the whole worktree, and the link, under the link: a cycle.
  const up = path.relative(target.value, canonical);
  if (up === '' || (!path.isAbsolute(up) && EffectString.split(path.sep)(up)[0] !== '..'))
    return yield* refuse('symlink-to-worktree-or-ancestor');
  const inside = EffectString.startsWith(canonical + path.sep)(target.value);
  const targetRelative = portableRelative(path, canonical, target.value);
  if (inside && !ignoredPath(ignored, targetRelative)) return entry(`covered:${targetRelative}`);
  const info = yield* fs.stat(target.value).pipe(Effect.mapError(unreadable));
  if (info.type === 'Directory') {
    if (inside) return entry(`ignored-directory:${targetRelative}`);
    untracked.push(relative);
    return entry(`outside-directory:${target.value}`);
  }
  if (info.type !== 'File') return yield* refuse('symlink-to-unsupported-file-type');
  const size = Number(info.size);
  if (size > digestLimits.fileBytes) return yield* basisFault('capacity', 'file-too-large', relative);
  yield* chargeBudget(budget, size, digestLimits.totalBytes, relative);
  // The target may be on a slow mount: the streamed hash stops when the readiness deadline interrupts it.
  const hash = yield* fromPromiseInterruptibleAwaiting(
    signal => runtimeSha256BoundedStableRegularFile(target.value, size, signal),
    unreadable,
  );
  return entry(`file:${hash}`);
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
      return yield* basisFault('prerequisite', 'symlink-not-allowed', `${relative}/${record}`);
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info)) continue;
    const size = Number(info.value.size);
    if (info.value.type !== 'File')
      return yield* basisFault('prerequisite', 'unsupported-file-type', `${relative}/${record}`);
    if (size > digestLimits.fileBytes) return yield* basisFault('capacity', 'file-too-large', `${relative}/${record}`);
    yield* chargeBudget(budget, size, digestLimits.totalBytes, `${relative}/${record}`);
    entries.push([
      `${relative}/${record}`,
      yield* boundedFileDigest(file, size, cause =>
        ioFault('package-install-records', 'unreadable', `${relative}/${record}`, cause),
      ),
    ]);
  }
  return entries;
});
/** One small Git metadata file; the diagnostic names it by its place under `.git`, also for a linked worktree. */
const gitMetadataText = (file: string, name: string) =>
  readBoundedText(file, 8192, cause =>
    ioFault('git-metadata', 'git-metadata-invalid', name, cause, 'prerequisite'),
  ).pipe(
    Effect.mapError(error =>
      error.preparationDiagnostic
        ? error
        : basisFault('prerequisite', 'git-metadata-invalid', name, {step: 'git-metadata'}),
    ),
  );
/** The `<oid>\n` form of a loose ref, so `git pack-refs` alone does not change the basis. */
const packedRef = Effect.fn('semantic.packedRef')(function* (file: string, ref: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(file);
  if (info.type !== 'File') return yield* basisFault('prerequisite', 'unsupported-file-type', '.git/packed-refs');
  if (Number(info.size) > maximumPackedRefsBytes)
    return yield* basisFault('capacity', 'file-too-large', '.git/packed-refs');
  let open = 0;
  const line = yield* fs.stream(file).pipe(
    Stream.decodeText(),
    Stream.mapEffect(chunk => {
      const newline = Option.getOrElse(EffectString.lastIndexOf('\n')(chunk), () => -1);
      open = newline < 0 ? open + chunk.length : chunk.length - newline - 1;
      return open > maximumPackedRefsLine
        ? Effect.fail(basisFault('prerequisite', 'git-metadata-invalid', '.git/packed-refs'))
        : Effect.succeed(chunk);
    }),
    Stream.splitLines,
    Stream.filter(EffectString.endsWith(` ${ref}`)),
    Stream.runHead,
  );
  return Option.map(line, value => `${EffectString.slice(0, -ref.length - 1)(value)}\n`);
});
/** Worktree and common branch metadata, read without traversing Git object storage. */
const readGitMetadata = Effect.fn('semantic.gitMetadataEntries')(function* (canonical: string, prefix = '') {
  /** The root keeps its plain keys; a repository below it is keyed under its path, with a NUL no file path holds. */
  const label = (name: string) => (prefix === '' ? name : `\0${prefix}${name}`);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries: [string, string][] = [];
  const invalid = (name: string) => basisFault('prerequisite', 'git-metadata-invalid', prefix + name);
  const git = path.join(canonical, '.git');
  if (yield* fs.exists(git)) {
    const info = yield* fs.stat(git);
    let directory = git;
    if (info.type === 'File') {
      const text = EffectString.trim(yield* gitMetadataText(git, `${prefix}.git`));
      if (!EffectString.startsWith('gitdir: ')(text)) return yield* invalid('.git');
      directory = yield* fs
        .realPath(path.resolve(canonical, EffectString.slice(8)(text)))
        .pipe(Effect.mapError(() => invalid('.git')));
    }
    const head = yield* gitMetadataText(path.join(directory, 'HEAD'), `${prefix}.git/HEAD`);
    entries.push([label('git:HEAD'), head]);
    const commonFile = path.join(directory, 'commondir');
    const common = (yield* fs.exists(commonFile))
      ? path.resolve(directory, EffectString.trim(yield* gitMetadataText(commonFile, `${prefix}.git/commondir`)))
      : directory;
    if (EffectString.startsWith('ref: ')(head)) {
      const ref = EffectString.trim(EffectString.slice(5)(head));
      if (
        !EffectString.startsWith('refs/')(ref) ||
        EffectString.includes('..')(ref) ||
        EffectString.includes('\\')(ref)
      )
        return yield* invalid('.git/HEAD');
      const file = path.join(common, ref);
      const packed = path.join(common, 'packed-refs');
      // Reftable keeps refs/heads as a plain file, so a loose ref below it is absent, not unreadable.
      const loose = yield* fs.exists(file).pipe(
        Effect.catchIf(
          error => errorCause(error) === 'ENOTDIR',
          () => Effect.succeed(false),
        ),
      );
      if (loose) entries.push([label('git:ref'), yield* gitMetadataText(file, `${prefix}.git/${ref}`)]);
      else if (yield* fs.exists(packed)) {
        const value = yield* packedRef(packed, ref).pipe(
          Effect.mapError(diagnosed('git-metadata', `${prefix}.git/packed-refs`, 'git-metadata-invalid')),
        );
        if (Option.isSome(value)) entries.push([label('git:ref'), value.value]);
      }
    }
  }
  return entries;
});
export const gitMetadataEntries = (canonical: string, prefix = '') =>
  readGitMetadata(canonical, prefix).pipe(
    Effect.mapError(diagnosed('git-metadata', `${prefix}.git`, 'git-metadata-invalid')),
  );
/**
 * Current branch and commit of a reftable repository, which keeps `HEAD` as a fixed `.invalid` stub and its refs in binary
 * tables, so the metadata files say nothing about either. Git reads them. None for any other repository, including a
 * Git too old to know reftable (it cannot have created one).
 */
export const reftableHead = Effect.fn('semantic.reftableHead')(function* (canonical: string) {
  const format = yield* gitOutput(canonical, ['rev-parse', '--show-ref-format'], 64);
  if (Option.isNone(format) || EffectString.trim(format.value) !== 'reftable') return Option.none<string>();
  const branch = yield* gitOutput(canonical, ['symbolic-ref', '-q', 'HEAD'], 4096);
  const commit = yield* gitOutput(canonical, ['rev-parse', '-q', '--verify', 'HEAD'], 4096);
  // A detached HEAD has no branch and an unborn branch has no commit; neither at once means Git could not answer.
  if (Option.isNone(branch) && Option.isNone(commit)) return yield* basisFault('rejected', 'git-failed', '.git/HEAD');
  return Option.some(`${Option.getOrElse(branch, () => '')}\n${Option.getOrElse(commit, () => '')}`);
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
  /** Only the TypeScript project basis passes it: it collects links to outside directories. Without it every symlink is refused. */
  untracked?: string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonical = yield* fs.realPath(root);
  if (canonical !== path.resolve(root)) return yield* basisFault('prerequisite', 'root-not-canonical');
  const pending = [canonical];
  const entries: [string, string][] = [];
  let files = 0;
  const budget: DigestBudget = {totalBytes: 0};
  const {validateConfiguration} = yield* configurationValidator(canonical, false);
  const largeReads = sdk ? yield* Semaphore.make(1) : undefined;
  while (pending.length) {
    const directory = pending.pop()!;
    const directoryRelative = portableRelative(path, canonical, directory);
    const names = (yield* fs
      .readDirectory(directory)
      .pipe(Effect.mapError(diagnosed('tree-walk', directoryRelative)))).sort();
    if (names.length + files > digestLimits.walkFiles)
      return yield* basisFault('capacity', 'file-count-over-limit', directoryRelative);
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
          if (++files > digestLimits.walkFiles) return yield* basisFault('capacity', 'file-count-over-limit', relative);
          // Symlinked or external project roots need explicit provider qualification; never silently omit them.
          const link = yield* fs.readLink(file).pipe(Effect.option);
          if (Option.isSome(link)) {
            if (untracked === undefined) return yield* basisFault('prerequisite', 'symlink-not-allowed', relative);
            entries.push(yield* symlinkTargetEntry(canonical, file, ignored, budget, untracked));
            // A symlinked project configuration keeps its refusal: validation requires a canonical path.
            if (projectConfiguration && projectConfigurationName(name))
              yield* tolerateBrokenConfiguration(validateConfiguration(file));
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
          if (before.type !== 'File') return yield* basisFault('capacity', 'unsupported-file-type', relative);
          if (!rustDriver && size > (sdk ? digestLimits.sdkFileBytes : digestLimits.fileBytes))
            return yield* basisFault('capacity', 'file-too-large', relative);
          yield* chargeBudget(budget, size, sdk ? digestLimits.sdkTotalBytes : digestLimits.totalBytes, relative);
          const read = rustDriver
            ? fromPromiseInterruptibleAwaiting(
                signal => runtimeSha256BoundedStableRegularFile(file, size, signal),
                cause => ioFault('tree-walk', 'unreadable', relative, cause),
              )
            : boundedFileDigest(file, size, cause => ioFault('tree-walk', 'unreadable', relative, cause));
          const hash = yield* largeReads && size > digestLimits.sharedReadBytes ? largeReads.withPermit(read) : read;
          if (rustDriver?.sha256 !== undefined && hash !== rustDriver.sha256)
            return yield* basisFault('rejected', 'file-changed', relative);
          if (projectConfiguration && projectConfigurationName(name))
            yield* tolerateBrokenConfiguration(validateConfiguration(file));
          const after = yield* fs.stat(file);
          if (
            after.size !== before.size ||
            Option.getOrUndefined(after.mtime)?.getTime() !== Option.getOrUndefined(before.mtime)?.getTime()
          )
            return yield* basisFault('rejected', 'file-changed', relative);
          entries.push([relative, hash]);
        }).pipe(
          Effect.mapError(
            diagnosed(
              'tree-walk',
              portableRelative(path, canonical, path.join(directory, name)),
              // The listing decoded a name that is not valid UTF-8 with replacement characters, so it names no real entry.
              EffectString.includes('\uFFFD')(name) ? 'path-not-utf8' : 'unreadable',
            ),
          ),
        ),
      {concurrency: sdk ? 8 : 1, discard: true},
    );
  }
  entries.push(...(yield* gitMetadataEntries(canonical)));
  return sha256HexSync(JSON.stringify(sortEntries(entries)));
});
export const semanticTreeDigest = (root: string, projectConfiguration = false) =>
  treeDigest(root, projectConfiguration, false).pipe(Effect.mapError(diagnosed('digest')));
/** npm, pnpm, Yarn Berry and Yarn Classic write these records in node_modules on each install. */
export const packageInstallRecords = ['.package-lock.json', '.modules.yaml', '.yarn-state.yml', '.yarn-integrity'];
/**
 * Git-ignored paths below `root`, relative with `/` separators; ignored directories end with `/`. A root outside a Git
 * worktree, or a host without Git, has no ignored paths.
 */
export const gitIgnoredPaths = (root: string) =>
  gitOutput(
    root,
    ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'],
    digestLimits.ignoredListingBytes,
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
  untracked: string[],
) {
  const path = yield* Path.Path;
  const budget: DigestBudget = {totalBytes: 0};
  const indexed = yield* gitIndexEntries(canonical, budget).pipe(
    Effect.mapError(diagnosed('git-index', undefined, 'git-index-unreadable')),
  );
  if (Option.isNone(indexed)) return Option.none<string>();
  const {entries, repositories} = indexed.value;
  // Paths below a submodule or nested repository are ignored by its own rules; they are root-relative here.
  const below = repositories.slice(1);
  const belowIgnored = yield* Effect.forEach(
    below,
    ({directory, prefix}) => gitIgnoredPaths(directory).pipe(Effect.mapError(nameRepository(prefix))),
    {concurrency: 4},
  );
  const allIgnored: ReadonlySet<string> =
    below.length === 0
      ? ignored
      : new Set([
          ...ignored,
          ...EffectArray.flatMap(belowIgnored, (paths, index) =>
            EffectArray.map([...paths], p => below[index].prefix + p),
          ),
        ]);
  const configurations: string[] = [];
  const targets: [string, string][] = [];
  for (const [relative, identity] of entries) {
    if (identity === 'missing') continue;
    const file = path.join(canonical, relative);
    if (EffectString.startsWith('120000 ')(identity))
      targets.push(
        yield* symlinkTargetEntry(canonical, file, allIgnored, budget, untracked).pipe(
          Effect.mapError(diagnosed('symlink-target', relative)),
        ),
      );
    if (projectConfigurationName(path.basename(file))) configurations.push(file);
  }
  // Validation shares traversal state, so it runs in one deterministic order.
  const {validateConfiguration} = yield* configurationValidator(canonical, false);
  for (const file of configurations.sort()) yield* tolerateBrokenConfiguration(validateConfiguration(file));
  entries.push(...targets);
  for (const relative of [...allIgnored].sort()) {
    const name = EffectString.endsWith('/')(relative) ? EffectString.slice(0, -1)(relative) : relative;
    if (name === 'node_modules' || EffectString.endsWith('/node_modules')(name))
      entries.push(
        ...(yield* packageInstallRecordEntries(path.join(canonical, name), name, budget).pipe(
          Effect.mapError(diagnosed('package-install-records', name)),
        )),
      );
  }
  entries.push(...(yield* gitMetadataEntries(canonical)));
  // The commit a submodule has checked out, from its own metadata, is part of the basis.
  for (const {directory, prefix} of below) {
    entries.push(...(yield* gitMetadataEntries(directory, prefix)));
    const head = yield* reftableHead(directory).pipe(Effect.mapError(nameRepository(prefix)));
    if (Option.isSome(head)) entries.push([`\0${prefix}git:reftable`, head.value]);
  }
  return Option.some(sha256HexSync(`typescript-git-v1\0${JSON.stringify(sortGitIndexEntries(entries))}`));
});
/**
 * TypeScript project basis. Git-ignored paths such as node_modules and build output are not hashed, so the basis
 * stays bounded; the provider still reads them. Tracked package manifests and lockfiles are hashed as usual.
 * In a Git worktree, tracked identity comes from the Git index; elsewhere the bounded walk hashes every file.
 * Symlinks are hashed on their link text plus the target state of symlinkTargetEntry. Links to outside directories
 * are reported once per digest to SemanticUntrackedContent.
 */
const typeScriptProjectDigest = Effect.fn('semantic.typeScriptProjectDigest')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonical = yield* fs.realPath(root).pipe(Effect.mapError(diagnosed('resolve-root')));
  if (canonical !== path.resolve(root)) return yield* basisFault('prerequisite', 'root-not-canonical');
  const ignored = yield* gitIgnoredPaths(root).pipe(
    Effect.mapError(diagnosed('git-ignored', undefined, 'git-ignored-failed')),
  );
  const untracked: string[] = [];
  const indexed = yield* gitIndexDigest(canonical, ignored, untracked).pipe(
    Effect.mapError(diagnosed('git-index', undefined, 'git-index-unreadable')),
  );
  const digest = Option.isSome(indexed)
    ? indexed.value
    : yield* treeDigest(root, true, false, undefined, ignored, untracked).pipe(Effect.mapError(diagnosed('tree-walk')));
  if (untracked.length > 0) (yield* SemanticUntrackedContent)(untrackedContentNote(untracked));
  const head = yield* reftableHead(canonical).pipe(
    Effect.mapError(diagnosed('git-reftable', '.git/HEAD', 'git-failed')),
  );
  return Option.isSome(head) ? sha256HexSync(`${digest}\0reftable\0${head.value}`) : digest;
});
export const semanticTypeScriptProjectDigest = (root: string) =>
  typeScriptProjectDigest(root).pipe(Effect.mapError(diagnosed('digest')));
/** At most two link paths that fit the note schema, in path order, and the full count. */
const untrackedContentNote = (links: ReadonlyArray<string>): UntrackedContentNote => ({
  count: links.length,
  paths: EffectArray.filter([...links].sort(), link => Schema.is(PreparationRelativePath)(link)).slice(0, 2),
});
/** Fixed host SDK bound; repository requests cannot choose or widen source limits. */
export const semanticSdkDigest = (root: string, provider?: 'gopls' | 'rust-analyzer') =>
  treeDigest(
    root,
    false,
    true,
    provider === 'rust-analyzer' ? rustSdkDrivers[runtimeNativePlatformTarget() ?? ''] : undefined,
  );
