import {Array as EffectArray} from 'effect';
import {nativeVectorReaderHostProfile} from '@threadnote/recall/vector/native-reader-payload';
import {
  parseNativeRequirements,
  parseDevSkillsManifest,
  parseDevSkillsInventory,
} from '@threadnote/threadnote/dev_skills/manifest';
import {integrationStaticFiles} from '@threadnote/threadnote/manager/static-files';
import {provideScriptLayer, ScriptError} from './effect/errors.js';
import {NATIVE_TYPESCRIPT_STAGING_DEFERRED_ENV} from './native-typescript-staging.js';
import {runBunBuild} from './effect/bun-build.js';
import {assertRuntimeSourceIdentity, runtimeSourceIdentity} from './runtime-source-identity.js';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import * as BunServices from '@effect/platform-bun/BunServices';
import {Console, Effect, FileSystem, Path, Schema} from 'effect';
import {javascriptStringLiteral, optionalNativePackageFallbackModule} from './effect/javascript.js';
import {isDevelopmentBuildVersion} from './development-runtime.js';
import {sha256Hex} from '@threadnote/platform/digest';
import {nativeTypeScriptHostKey} from '@threadnote/graph/typescript_native_asset_pins';
import {CPU_TYPE_ARM64, CPU_TYPE_X86_64, machoCodeSignature} from '../tools/ci/macho-code-identity.js';
import {
  assertNativeTypeScriptAssetOutsideReleaseOutput,
  stageReviewedNativeTypeScriptRuntimeAsset,
} from '../tools/semantic/build-typescript-native.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const PackageManifestSchema = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  packageManager: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
});

/** The verifier record (tools/ci/signed-native-typescript.ts) that the relink compiles into the outer executable. */
const SignedNativeTypeScriptRecordSchema = Schema.Struct({
  kind: Schema.Literal('threadnote-signed-native-typescript-v1'),
  host: Schema.Literals(['darwin-arm64', 'darwin-x64']),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  cdhash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
});
const ReleaseIdentitySchema = Schema.Struct({
  executable: Schema.String,
  target: Schema.String,
  version: Schema.String,
  sourceIdentity: Schema.Unknown,
});
const RELINK_SIGNED_NATIVE_TYPESCRIPT = '--relink-signed-native-typescript';

const ROOT_URL = new URL('..', import.meta.url);
const RELEASE_DIRECTORIES = ['assets', 'config', 'cursor-plugin'] as const;
const REMOTE_MEMORY_MIGRATION_DIRECTORY = 'remote-memory/migrations';
const FORBIDDEN_RELEASE_DIRECTORIES = ['docs', 'training', 'apps', 'packages', 'site-dist'] as const;
const RELEASE_FILES = ['.threadnoteignore', 'LICENSE', 'THIRD_PARTY.md'] as const;
const NATIVE_RUNTIME_PACKAGE = 'node-llama-cpp';
const OPTIONAL_NATIVE_PACKAGE = /^@node-llama-cpp\//;
const EXACT_PACKAGE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const build = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(ROOT_URL);
  const outputRoot = path.join(root, 'dist');
  yield* Effect.tryPromise({
    try: () => assertNativeTypeScriptAssetOutsideReleaseOutput(Bun.env.THREADNOTE_TYPESCRIPT_NATIVE_ASSET_DIR, root),
    catch: cause => ScriptError.make({message: 'Native TypeScript release input preflight failed.', cause}),
  });
  const manifest = yield* readPackageManifest(fs, path.join(root, 'package.json'));
  if (manifest.packageManager !== `bun@${Bun.version}`) {
    return yield* ScriptError.make({
      message: `Standalone builds require ${manifest.packageManager ?? 'an exact Bun packageManager pin'}; running bun@${Bun.version}.`,
    });
  }
  const version = yield* buildVersion(manifest);
  const nativeRuntimeVersion = manifest.dependencies?.[NATIVE_RUNTIME_PACKAGE];
  if (!version || !nativeRuntimeVersion || !EXACT_PACKAGE_VERSION.test(nativeRuntimeVersion)) {
    return yield* ScriptError.make({
      message: 'package.json must declare version and an exact node-llama-cpp dependency.',
    });
  }

  const target = buildTarget();
  assertNativeTargetMatchesHost(target);
  const executableName = Effect2.pipe(target, EffectString.includes('windows')) ? 'threadnote.exe' : 'threadnote';
  const executablePath = path.join(outputRoot, executableName);
  const devSkills = yield* buildDevSkillsManifest(root, version);

  yield* fs.makeDirectory(outputRoot, {recursive: true});
  for (const directory of FORBIDDEN_RELEASE_DIRECTORIES) {
    const releasePath = path.join(outputRoot, directory);
    if (yield* fs.exists(releasePath)) {
      yield* fs.remove(releasePath, {recursive: true});
    }
  }
  for (const directory of RELEASE_DIRECTORIES) {
    if (directory === 'config' && (yield* fs.exists(path.join(outputRoot, directory)))) {
      yield* fs.remove(path.join(outputRoot, directory), {recursive: true});
    }
    yield* fs.copy(path.join(root, directory), path.join(outputRoot, directory), {overwrite: true});
  }
  const stagedDevSkills = yield* buildDevSkillsManifest(outputRoot, version);
  if (stagedDevSkills.digest !== devSkills.digest) {
    return yield* ScriptError.make({message: 'Development workflows changed while the release was staged.'});
  }
  yield* fs.writeFileString(
    path.join(outputRoot, 'config', 'dev-skills.json'),
    `${JSON.stringify(devSkills, null, 2)}\n`,
  );
  yield* fs.copy(path.join(root, 'packages', 'manager', 'static'), path.join(outputRoot, 'manager'), {
    overwrite: true,
  });
  for (const file of EffectRecord.values(integrationStaticFiles)) {
    const destination = path.join(outputRoot, 'manager', file.path);
    yield* fs.makeDirectory(path.dirname(destination), {recursive: true});
    yield* fs.copyFile(path.join(root, file.sourceDirectory, file.path), destination);
  }
  yield* fs.copy(
    path.join(root, 'packages', 'remote-memory', 'src', 'migrations'),
    path.join(outputRoot, REMOTE_MEMORY_MIGRATION_DIRECTORY),
    {overwrite: true},
  );
  yield* stageCodeGraphPackageAssets(fs, path, root, outputRoot);
  for (const file of RELEASE_FILES) {
    yield* fs.copyFile(path.join(root, file), path.join(outputRoot, file));
  }

  const sourceIdentity = yield* runtimeSourceIdentity(root, target);
  const nativeProviderLauncherSha256 = yield* compileLinuxProviderLauncher(root, outputRoot, target);
  yield* compileStandaloneExecutable({
    root,
    executablePath,
    target,
    version,
    sourceIdentity,
    nativeProviderLauncherSha256,
  });

  yield* runBunBuild({
    entrypoints: [path.join(root, 'apps', 'threadnote', 'src', 'manager', 'browser.tsx')],
    format: 'iife',
    minify: true,
    naming: 'app.[ext]',
    outdir: path.join(outputRoot, 'manager'),
    target: 'browser',
  });

  yield* runBunBuild({
    entrypoints: [path.join(root, 'packages', 'manager', 'src', 'mermaid_frame.ts')],
    format: 'iife',
    minify: true,
    naming: 'mermaid.[ext]',
    outdir: path.join(outputRoot, 'manager'),
    target: 'browser',
  });

  yield* fs.rename(path.join(outputRoot, 'manager', 'app.css'), path.join(outputRoot, 'manager', 'style.css'));
  yield* fs.copyFile(
    path.join(root, 'packages', 'manager', 'static', 'app.css'),
    path.join(outputRoot, 'manager', 'app.css'),
  );

  const nativeRuntimeRoot = path.join(outputRoot, 'runtime');
  // A glibc 2.17 build container cannot start the staging subprocess; it defers staging to its host (see below).
  const typescriptNativeAssetPending = Bun.env[NATIVE_TYPESCRIPT_STAGING_DEFERRED_ENV] === '1';
  if (typescriptNativeAssetPending && Bun.env.THREADNOTE_TYPESCRIPT_NATIVE_ASSET_DIR)
    return yield* ScriptError.make({
      message: `${NATIVE_TYPESCRIPT_STAGING_DEFERRED_ENV} defers native TypeScript staging; do not also name its payload.`,
    });
  const typescriptNativeAsset = yield* stageTypeScriptNativeAsset(fs, path, root, outputRoot);
  if (Effect2.pipe(target, EffectString.includes('darwin'))) {
    yield* fs.makeDirectory(nativeRuntimeRoot, {recursive: true});
    const keychainLibrary = path.join(nativeRuntimeRoot, 'graph-keychain.dylib');
    const compilation = yield* Effect.sync(() =>
      Bun.spawnSync({
        cmd: [
          '/usr/bin/xcrun',
          'clang',
          '-fobjc-arc',
          '-O2',
          '-dynamiclib',
          '-fvisibility=hidden',
          '-framework',
          'Foundation',
          '-framework',
          'LocalAuthentication',
          '-framework',
          'Security',
          path.join(root, 'scripts', 'native', 'graph-keychain.m'),
          '-o',
          keychainLibrary,
        ],
        stderr: 'pipe',
        stdout: 'pipe',
      }),
    );
    if (compilation.exitCode !== 0)
      return yield* ScriptError.make({message: 'Could not compile the macOS graph Keychain library.'});
    yield* fs.chmod(keychainLibrary, 0o755);
  }
  const nativePackage = nativePackageForTarget(target);
  const nativePackageRoot = nativePackage
    ? path.join(root, 'node_modules', ...Effect2.pipe(nativePackage, EffectString.split('/')))
    : undefined;
  if (nativePackageRoot && !(yield* fs.exists(nativePackageRoot))) {
    return yield* ScriptError.make({
      message: `${nativePackage} is not installed on this target build host. Run bun install before building.`,
    });
  }
  yield* fs.makeDirectory(nativeRuntimeRoot, {recursive: true});
  yield* bundleNativeRuntime(
    path.join(root, 'node_modules', NATIVE_RUNTIME_PACKAGE, 'dist', 'index.js'),
    path.join(nativeRuntimeRoot, 'node-llama-cpp.js'),
    nativePackage,
    nativeRuntimeVersion,
  );
  yield* fs.remove(path.join(nativeRuntimeRoot, 'native'), {recursive: true, force: true});
  yield* fs.remove(path.join(outputRoot, 'llama', 'localBuilds'), {recursive: true, force: true});
  yield* fs.remove(path.join(nativeRuntimeRoot, 'LLAMA-CPP-LICENSE'), {force: true});
  if (nativePackageRoot) {
    yield* fs.copy(path.join(nativePackageRoot, 'bins'), path.join(nativeRuntimeRoot, 'native'), {overwrite: true});
    yield* fs.copyFile(path.join(nativePackageRoot, 'LICENSE'), path.join(nativeRuntimeRoot, 'NATIVE-LICENSE'));
  } else {
    yield* fs.copyFile(
      path.join(root, 'node_modules', NATIVE_RUNTIME_PACKAGE, 'LICENSE'),
      path.join(nativeRuntimeRoot, 'NATIVE-LICENSE'),
    );
  }
  yield* fs.makeDirectory(path.join(outputRoot, 'llama'), {recursive: true});
  yield* fs.copyFile(
    path.join(root, 'node_modules', NATIVE_RUNTIME_PACKAGE, 'llama', 'binariesGithubRelease.json'),
    path.join(outputRoot, 'llama', 'binariesGithubRelease.json'),
  );
  yield* fs.writeFileString(
    path.join(outputRoot, 'release.json'),
    releaseMetadataText({
      codeGraphAssets: {
        manifest: 'assets/code-graph/manifest.json',
        version: 1,
      },
      codeSignature: Effect2.pipe(target, EffectString.includes('windows'))
        ? 'unsigned'
        : Effect2.pipe(target, EffectString.includes('darwin'))
          ? 'developer-id'
          : 'none',
      executable: executableName,
      devSkills: {digest: devSkills.digest, manifest: 'config/dev-skills.json', protocol: devSkills.workflowProtocol},
      nativeRuntime: `runtime/${NATIVE_RUNTIME_PACKAGE}.js`,
      ...(nativeProviderLauncherSha256 ? {nativeProviderLauncherSha256} : {}),
      ...(typescriptNativeAsset ? {typescriptNativeAsset} : {}),
      ...(typescriptNativeAssetPending ? {typescriptNativeAssetPending: true} : {}),
      nativeRuntimePackage: nativePackage ?? 'portable-local-build',
      runtime: `bun-${Bun.version}`,
      target,
      sourceIdentity: sourceIdentity ?? null,
      version,
    }),
  );
  yield* Console.log(`Built standalone Threadnote ${version} for ${target}: ${executablePath}`);
});

const buildVersion = Effect.fn('build.version')(function* (manifest: typeof PackageManifestSchema.Type) {
  const configuredDevelopmentVersion = Effect2.pipe(
    Bun.env.THREADNOTE_DEVELOPMENT_BUILD_VERSION,
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
  );
  if (configuredDevelopmentVersion && !isDevelopmentBuildVersion(configuredDevelopmentVersion)) {
    return yield* ScriptError.make({
      message: 'THREADNOTE_DEVELOPMENT_BUILD_VERSION must be a SHA-bound local development version.',
    });
  }
  return configuredDevelopmentVersion ?? manifest.version;
});

/** Use the compiler selected by the existing pinned GNU release container. */
const compileLinuxProviderLauncher = Effect.fn('build.compileLinuxProviderLauncher')(function* (
  root: string,
  outputRoot: string,
  target: Bun.Build.CompileTarget,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtime = path.join(outputRoot, 'runtime');
  const executable = path.join(runtime, 'linux-provider-launch');
  if (Bun.env.THREADNOTE_NATIVE_SYSROOT_IDENTITY !== 'manylinux2014-glibc2.17') {
    yield* fs.remove(executable, {force: true});
    return undefined;
  }
  if (target !== 'bun-linux-x64-baseline' && target !== 'bun-linux-arm64')
    return yield* ScriptError.make({message: 'GNU provider launcher target differs from the GNU release target.'});
  const compiler = Bun.env.THREADNOTE_NATIVE_INFERENCE_CC;
  if (compiler !== '/opt/clang/bin/clang')
    return yield* ScriptError.make({message: 'The GNU provider launcher requires the pinned release compiler.'});
  yield* fs.makeDirectory(runtime, {recursive: true});
  const result = yield* Effect.sync(() =>
    Bun.spawnSync({
      cmd: [
        compiler,
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-ffreestanding',
        '-nostdlib',
        '-static',
        '-fno-pie',
        '-fno-stack-protector',
        '-Wl,--build-id=none,-z,noexecstack',
        path.join(root, 'packages', 'platform', 'native', 'linux-provider-launch.c'),
        '-o',
        executable,
      ],
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  );
  if (result.exitCode !== 0) return yield* ScriptError.make({message: 'Could not compile the GNU provider launcher.'});
  yield* fs.chmod(executable, 0o700);
  return yield* sha256Hex(yield* fs.readFile(executable));
});

/** The one standalone compile, shared by the build and the signed-release relink. */
const compileStandaloneExecutable = Effect.fn('build.compileStandaloneExecutable')(function* (input: {
  readonly root: string;
  readonly executablePath: string;
  readonly target: Bun.Build.CompileTarget;
  readonly version: string;
  readonly sourceIdentity: Effect.Success<ReturnType<typeof runtimeSourceIdentity>>;
  readonly nativeProviderLauncherSha256?: string;
  readonly signedNativeTypeScript?: {readonly host: string; readonly sha256: string; readonly cdhash: string};
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {root, executablePath, target, version, sourceIdentity, signedNativeTypeScript} = input;
  yield* runBunBuild({
    compile: {
      autoloadBunfig: false,
      autoloadDotenv: false,
      autoloadPackageJson: false,
      autoloadTsconfig: false,
      outfile: executablePath,
      target,
    },
    define: {
      'process.env.MSGPACKR_NATIVE_ACCELERATION_DISABLED': JSON.stringify('true'),
      THREADNOTE_STANDALONE: 'true',
      THREADNOTE_VERSION: JSON.stringify(version),
      THREADNOTE_RUNTIME_SOURCE_IDENTITY: JSON.stringify(sourceIdentity ?? null),
      THREADNOTE_LINUX_PROVIDER_LAUNCHER_SHA256: JSON.stringify(input.nativeProviderLauncherSha256 ?? null),
      // Always defined, so a compiled build never reads a runtime global of that name: null outside a signed release.
      THREADNOTE_SIGNED_NATIVE_TYPESCRIPT: JSON.stringify(
        signedNativeTypeScript
          ? {
              host: signedNativeTypeScript.host,
              sha256: signedNativeTypeScript.sha256,
              cdhash: signedNativeTypeScript.cdhash,
            }
          : null,
      ),
    },
    bytecode: true,
    entrypoints: [path.join(root, 'apps', 'threadnote', 'src', 'standalone.ts')],
    format: 'esm',
    minify: true,
    sourcemap: 'linked',
    target: 'bun',
  });
  yield* assertRuntimeSourceIdentity(root, target, sourceIdentity).pipe(
    Effect.onError(() => fs.remove(executablePath, {force: true}).pipe(Effect.ignore)),
  );
  if (!Effect2.pipe(target, EffectString.includes('windows'))) {
    yield* fs.chmod(executablePath, 0o755);
  }
});

/**
 * Publish (macOS only): after `runtime/typescript/tsc` is signed and verified, recompile only the outer executable
 * with the verified signed digest and cdhash, before the outer executable is signed. Everything else in `dist` stays.
 * The record must describe the bytes now in `dist`, and the source, version and target must equal the staged release.
 * The compiled-in SHA-256 and cdhash are recomputed from the staged compiler, never taken from the record alone.
 */
const relinkSignedNativeTypeScript = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(ROOT_URL);
  const outputRoot = path.join(root, 'dist');
  const recordPath = process.argv[process.argv.indexOf(RELINK_SIGNED_NATIVE_TYPESCRIPT) + 1];
  if (!recordPath)
    return yield* ScriptError.make({message: `${RELINK_SIGNED_NATIVE_TYPESCRIPT} needs the verifier record path.`});
  const decodeJson = <S extends Schema.Top>(schema: S, file: string) =>
    fs.readFileString(file).pipe(
      Effect.flatMap(content =>
        Effect.try({
          try: (): unknown => JSON.parse(content),
          catch: cause => ScriptError.make({message: `Could not parse ${file}.`, cause}),
        }),
      ),
      Effect.flatMap(value =>
        Schema.decodeUnknownEffect(schema)(value).pipe(
          Effect.mapError(cause => ScriptError.make({message: `Unexpected content in ${file}.`, cause})),
        ),
      ),
    );
  const record = yield* decodeJson(SignedNativeTypeScriptRecordSchema, recordPath);
  const target = buildTarget();
  assertNativeTargetMatchesHost(target);
  if (
    !Effect2.pipe(target, EffectString.includes('darwin')) ||
    record.host !== nativeTypeScriptHostKey(process.platform, process.arch)
  )
    return yield* ScriptError.make({message: `The signed native TypeScript record does not match ${target}.`});
  const manifest = yield* readPackageManifest(fs, path.join(root, 'package.json'));
  if (manifest.packageManager !== `bun@${Bun.version}`)
    return yield* ScriptError.make({message: `The relink requires ${manifest.packageManager ?? 'an exact Bun pin'}.`});
  const version = yield* buildVersion(manifest);
  const release = yield* decodeJson(ReleaseIdentitySchema, path.join(outputRoot, 'release.json'));
  const sourceIdentity = yield* runtimeSourceIdentity(root, target);
  if (
    release.executable !== 'threadnote' ||
    release.target !== target ||
    release.version !== version ||
    JSON.stringify(release.sourceIdentity) !== JSON.stringify(sourceIdentity ?? null)
  )
    return yield* ScriptError.make({message: 'The staged release differs from this source, version or target.'});
  const compiler = yield* fs.readFile(path.join(outputRoot, 'runtime', 'typescript', 'tsc'));
  const signature = yield* Effect.try({
    try: () => machoCodeSignature(compiler, record.host === 'darwin-arm64' ? CPU_TYPE_ARM64 : CPU_TYPE_X86_64),
    catch: cause => ScriptError.make({message: 'Could not read the staged native TypeScript signature.', cause}),
  });
  const staged = {host: record.host, sha256: yield* sha256Hex(compiler), cdhash: signature.cdhash};
  if (staged.sha256 !== record.sha256 || staged.cdhash !== record.cdhash || signature.violations.length > 0)
    return yield* ScriptError.make({message: 'The staged native TypeScript compiler is not the verified signed one.'});
  const executablePath = path.join(outputRoot, release.executable);
  yield* compileStandaloneExecutable({
    root,
    executablePath,
    target,
    version,
    sourceIdentity,
    signedNativeTypeScript: staged,
  });
  yield* Console.log(`Relinked ${executablePath} with signed native TypeScript ${staged.sha256} (${staged.cdhash}).`);
});

// release.json key order. Host staging rewrites the file through this order, so it is byte-identical to a host build.
const RELEASE_METADATA_KEYS = [
  'codeGraphAssets',
  'codeSignature',
  'executable',
  'devSkills',
  'nativeRuntime',
  'nativeProviderLauncherSha256',
  'typescriptNativeAsset',
  'typescriptNativeAssetPending',
  'nativeRuntimePackage',
  'runtime',
  'target',
  'sourceIdentity',
  'version',
] as const;

/** The exact release.json bytes for these fields; an unknown field is refused instead of being reordered. */
export function releaseMetadataText(metadata: Readonly<Record<string, unknown>>): string {
  const known = new Set<string>(RELEASE_METADATA_KEYS);
  for (const key of EffectRecord.keys(metadata))
    if (!known.has(key)) throw new Error(`release.json field ${key} has no declared position.`);
  const ordered = EffectRecord.fromEntries(
    EffectArray.flatMap(RELEASE_METADATA_KEYS, key => (key in metadata ? [[key, metadata[key]] as const] : [])),
  );
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** A release input is a verified derivative payload, never the old npm native binary. */
export const stageTypeScriptNativeAsset = Effect.fn('build.stageTypeScriptNativeAsset')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  outputRoot: string,
) {
  const staged = path.join(outputRoot, 'runtime', 'typescript');
  const assetRoot = Bun.env.THREADNOTE_TYPESCRIPT_NATIVE_ASSET_DIR;
  if (!assetRoot) {
    if (yield* fs.exists(staged)) yield* fs.remove(staged, {recursive: true});
    return undefined;
  }
  // The release-output preflight owns source/output separation, including aliased staged paths; assembly owns
  // canonical paths and output freshness. Both receive the real paths resolved here.
  yield* Effect.tryPromise({
    try: () => assertNativeTypeScriptAssetOutsideReleaseOutput(assetRoot, root),
    catch: cause => ScriptError.make({message: 'Native TypeScript release input preflight failed.', cause}),
  });
  const sourceReal = yield* fs.realPath(path.resolve(assetRoot));
  const rootReal = yield* fs.realPath(root);
  if (yield* fs.exists(staged)) yield* fs.remove(staged, {recursive: true});
  yield* fs.makeDirectory(path.dirname(staged), {recursive: true});
  const stagedReal = path.join(yield* fs.realPath(path.dirname(staged)), path.basename(staged));
  const manifest = yield* Effect.tryPromise({
    try: () => stageReviewedNativeTypeScriptRuntimeAsset(sourceReal, stagedReal, rootReal),
    catch: cause => ScriptError.make({message: 'Could not stage the reviewed native TypeScript asset.', cause}),
  });
  return {
    manifest: 'runtime/typescript/manifest.json',
    sdk: 'runtime/typescript/sdk',
    frontend: 'runtime/typescript/frontend',
    sdkTreeDigest: manifest.frontend.derivedSdkTreeSha256,
    version: manifest.version,
    provenance: manifest.provenance.kind,
  };
});

function readPackageManifest(fs: FileSystem.FileSystem, path: string) {
  return fs.readFileString(path).pipe(
    Effect.flatMap(content =>
      Effect.try({
        try: (): unknown => JSON.parse(content),
        catch: cause => ScriptError.make({message: 'Could not parse package.json.', cause}),
      }).pipe(
        Effect.flatMap(value =>
          Schema.decodeUnknownEffect(PackageManifestSchema)(value).pipe(
            Effect.mapError(cause => ScriptError.make({message: 'Could not parse package.json.', cause})),
          ),
        ),
      ),
    ),
  );
}

const stageCodeGraphPackageAssets = Effect.fn('build.stageCodeGraphPackageAssets')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  outputRoot: string,
) {
  const manifestPath = path.join(root, 'assets', 'code-graph', 'manifest.json');
  const manifest = yield* fs.readFileString(manifestPath).pipe(
    Effect.flatMap(content =>
      Effect.try({
        try: () => JSON.parse(content) as unknown,
        catch: cause => ScriptError.make({message: 'Could not parse the code graph asset manifest.', cause}),
      }),
    ),
  );
  if (!isRecord(manifest) || !isRecord(manifest.grammars)) {
    return yield* ScriptError.make({message: 'Code graph asset manifest does not declare grammars.'});
  }
  for (const [id, value] of EffectRecord.toEntries(manifest.grammars).sort(([left], [right]) =>
    Effect2.pipe(left, EffectString.localeCompare(right)),
  )) {
    if (!isRecord(value) || typeof value.path !== 'string') {
      return yield* ScriptError.make({message: `Code graph grammar metadata is invalid for ${id}.`});
    }
    const target = path.join(outputRoot, 'assets', 'code-graph', ...Effect2.pipe(value.path, EffectString.split('/')));
    if (!(yield* fs.exists(target))) {
      if (typeof value.packagePath !== 'string') {
        return yield* ScriptError.make({
          message: `Code graph grammar ${id} is not vendored and has no package source.`,
        });
      }
      const source = path.join(root, ...Effect2.pipe(value.packagePath, EffectString.split('/')));
      if (!(yield* fs.exists(source))) {
        return yield* ScriptError.make({
          message: `Code graph grammar package source is missing for ${id}: ${value.packagePath}`,
        });
      }
      yield* fs.makeDirectory(path.dirname(target), {recursive: true});
      yield* fs.copyFile(source, target);
    }
    if (typeof value.license === 'string') {
      const licenseTarget = path.join(
        outputRoot,
        'assets',
        'code-graph',
        ...Effect2.pipe(value.license, EffectString.split('/')),
      );
      if (!(yield* fs.exists(licenseTarget)) && typeof value.licensePackagePath === 'string') {
        const licenseSource = path.join(root, ...Effect2.pipe(value.licensePackagePath, EffectString.split('/')));
        if (!(yield* fs.exists(licenseSource))) {
          return yield* ScriptError.make({
            message: `Code graph grammar license package source is missing for ${id}: ${value.licensePackagePath}`,
          });
        }
        yield* fs.makeDirectory(path.dirname(licenseTarget), {recursive: true});
        yield* fs.copyFile(licenseSource, licenseTarget);
      }
    }
  }
  const bundledCompiler = path.join(root, 'node_modules', 'typescript-compiler');
  const bundledNotices = path.join(outputRoot, 'assets', 'code-graph', 'licenses', 'typescript-compiler');
  yield* fs.makeDirectory(bundledNotices, {recursive: true});
  for (const name of ['LICENSE.txt', 'ThirdPartyNoticeText.txt'])
    yield* fs.copyFile(path.join(bundledCompiler, name), path.join(bundledNotices, name));
});

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !EffectArray.isArray(value);
}

function bundleNativeRuntime(
  entrypoint: string,
  outfile: string,
  nativePackage: string | undefined,
  nativeRuntimeVersion: string,
) {
  return runBunBuild({
    entrypoints: [entrypoint],
    minify: true,
    naming: Effect2.pipe(outfile, EffectString.replaceAll('\\', '/'), EffectString.split('/')).at(-1),
    outdir: Effect2.pipe(outfile, EffectString.replace(/[\\/][^\\/]+$/, '')),
    plugins: [
      {
        name: 'threadnote-native-runtime',
        setup(builder) {
          builder.onResolve({filter: /getModuleVersion\.js$/}, () => ({
            namespace: 'threadnote-native-runtime-version',
            path: 'getModuleVersion',
          }));
          builder.onLoad({filter: /.*/, namespace: 'threadnote-native-runtime-version'}, () => ({
            contents: `export const getModuleVersion = async () => ${javascriptStringLiteral(nativeRuntimeVersion)};`,
            loader: 'js',
          }));
          builder.onResolve({filter: OPTIONAL_NATIVE_PACKAGE}, args => ({
            namespace: 'threadnote-native-runtime',
            path: args.path,
          }));
          builder.onLoad({filter: /.*/, namespace: 'threadnote-native-runtime'}, args => ({
            contents:
              args.path === nativePackage
                ? EffectArray.join(
                    [
                      `const binsDir = Bun.fileURLToPath(new URL('./native', import.meta.url));`,
                      `export const getBinsDir = () => ({binsDir, packageVersion: ${javascriptStringLiteral(nativeRuntimeVersion)}});`,
                    ],
                    '\n',
                  )
                : optionalNativePackageFallbackModule(),
            loader: 'js',
          }));
        },
      },
    ],
    target: 'bun',
  });
}

function isCompileTarget(value: string): value is Bun.Build.CompileTarget {
  return /^bun-(?:darwin-(?:x64|arm64|aarch64)(?:-(?:baseline|modern))?|linux-(?:x64|arm64|aarch64)(?:-(?:glibc|musl)|-(?:baseline|modern)(?:-(?:glibc|musl))?)?|windows-(?:x64(?:-(?:baseline|modern))?|arm64|aarch64))$/u.test(
    value,
  );
}

function buildTarget(): Bun.Build.CompileTarget {
  const configured = Effect2.pipe(Bun.env.THREADNOTE_BUILD_TARGET, effectOptionalString =>
    effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
  );
  if (configured !== undefined) {
    if (!isCompileTarget(configured)) {
      throw ScriptError.make({message: `Unsupported Bun compile target: ${configured}.`});
    }
    return configured;
  }
  const inferred = nativeVectorReaderHostProfile({platform: process.platform, architecture: process.arch});
  if (!isCompileTarget(inferred)) {
    throw ScriptError.make({message: `Unsupported Bun compile target for this host: ${inferred}.`});
  }
  return inferred;
}

function assertNativeTargetMatchesHost(target: Bun.Build.CompileTarget): void {
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const architecture = process.arch === 'arm64' ? '(?:arm64|aarch64)' : process.arch;
  const matchesHost = new RegExp(`^bun-${platform}-${architecture}(?:-|$)`).test(target);
  if (!matchesHost) {
    throw ScriptError.make({
      message:
        `Target ${target} does not match this ${platform}-${process.arch} build host. ` +
        'Native local-AI payloads must be assembled on their target OS and architecture.',
    });
  }
}

function nativePackageForTarget(target: Bun.Build.CompileTarget): string | undefined {
  if (EffectString.endsWith('-musl')(target)) return undefined;
  if (
    Effect2.pipe(target, EffectString.startsWith('bun-darwin-arm64')) ||
    Effect2.pipe(target, EffectString.startsWith('bun-darwin-aarch64'))
  ) {
    return '@node-llama-cpp/mac-arm64-metal';
  }
  if (Effect2.pipe(target, EffectString.startsWith('bun-darwin-x64'))) {
    return '@node-llama-cpp/mac-x64';
  }
  if (
    Effect2.pipe(target, EffectString.startsWith('bun-linux-arm64')) ||
    Effect2.pipe(target, EffectString.startsWith('bun-linux-aarch64'))
  ) {
    return '@node-llama-cpp/linux-arm64';
  }
  if (Effect2.pipe(target, EffectString.startsWith('bun-linux-x64'))) {
    return '@node-llama-cpp/linux-x64';
  }
  if (
    Effect2.pipe(target, EffectString.startsWith('bun-windows-arm64')) ||
    Effect2.pipe(target, EffectString.startsWith('bun-windows-aarch64'))
  ) {
    return '@node-llama-cpp/win-arm64';
  }
  if (Effect2.pipe(target, EffectString.startsWith('bun-windows-x64'))) {
    return '@node-llama-cpp/win-x64';
  }
  throw ScriptError.make({message: `No prebuilt native local-AI package is mapped for ${target}.`});
}

interface DevSkillMember {
  readonly id: string;
  readonly role: 'primary' | 'support';
  readonly files: readonly string[];
}

/** A single portable relative payload path, never a destination supplied by a caller. */
export function validDevSkillPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9_./-]+$/u.test(value) &&
    EffectArray.every(
      Effect2.pipe(value, EffectString.split('/')),
      part =>
        part !== '' &&
        !Effect2.pipe(part, EffectString.endsWith('.')) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part),
    ) &&
    !EffectArray.some(Effect2.pipe(value, EffectString.split('/')), part =>
      ['__pycache__', '.DS_Store', '.context', '.git'].includes(part),
    ) &&
    !Effect2.pipe(value, EffectString.endsWith('.pyc'))
  );
}

/** Local destinations of `](file)` and `](<file>)` Markdown links, without their fragments. */
export const localMarkdownLinks = (markdown: string): ReadonlyArray<string> =>
  EffectArray.flatMap(
    EffectArray.fromIterable(Effect2.pipe(markdown, EffectString.matchAll(/\]\((?:<([^<>\n]+)>|([^)\s]+))/gu))),
    ([, angle, plain]) => {
      const target = angle ?? plain ?? '';
      return /^(?:[a-z][a-z0-9+.-]*:|#)/u.test(target)
        ? []
        : [EffectArray.headNonEmpty(Effect2.pipe(target, EffectString.split('#')))];
    },
  );

/** Validate the exact release closure and bind its content to this runtime release. */
export const buildDevSkillsManifest = Effect.fn('build.devSkillsManifest')(function* (root: string, version: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonicalRoot = yield* fs.realPath(root);
  const manifestPath = path.join(canonicalRoot, 'config', 'dev-skills.json');
  if ((yield* fs.realPath(manifestPath)) !== manifestPath) {
    return yield* ScriptError.make({message: 'Development bundle manifest symlinks are forbidden.'});
  }
  const value: unknown = yield* fs.readFileString(manifestPath).pipe(
    Effect.flatMap(content =>
      Effect.try({
        try: () => {
          const parsed: unknown = JSON.parse(content);
          parseDevSkillsInventory(parsed);
          return parsed;
        },
        catch: cause => ScriptError.make({message: 'Invalid development workflow manifest.', cause}),
      }),
    ),
  );
  if (
    !isRecord(value) ||
    value.schemaVersion !== 2 ||
    value.workflowProtocol !== 1 ||
    value.stateSchema !== 1 ||
    typeof value.minimumRuntime !== 'string' ||
    !EXACT_PACKAGE_VERSION.test(value.minimumRuntime) ||
    !EffectArray.isArray(value.skills)
  ) {
    return yield* ScriptError.make({message: 'Unsupported development workflow manifest contract.'});
  }
  const members: DevSkillMember[] = [];
  for (const skill of value.skills) {
    if (
      !isRecord(skill) ||
      typeof skill.id !== 'string' ||
      !/^[a-z][a-z-]+$/u.test(skill.id) ||
      (skill.role !== 'primary' && skill.role !== 'support') ||
      !EffectArray.isArray(skill.files) ||
      !EffectArray.every(skill.files, validDevSkillPath) ||
      new Set(EffectArray.map(skill.files, file => Effect2.pipe(file, EffectString.toLowerCase))).size !==
        skill.files.length ||
      !skill.files.includes('SKILL.md')
    ) {
      return yield* ScriptError.make({message: 'Invalid development skill member or escaping payload path.'});
    }
    members.push({id: skill.id, role: skill.role, files: [...skill.files].sort()});
  }
  members.sort((left, right) => Effect2.pipe(left.id, EffectString.localeCompare(right.id)));
  if (
    EffectArray.join(
      EffectArray.map(members, member => member.id),
      ',',
    ) !== 'dev-cycle,dev-plan,dev-spec,watch-pr' ||
    EffectArray.some(members, member => member.role !== (member.id === 'watch-pr' ? 'support' : 'primary'))
  ) {
    return yield* ScriptError.make({
      message: 'The development bundle must contain all three workflows and watch-pr exactly once.',
    });
  }
  const files: Record<string, string> = {};
  for (const member of members) {
    const directory = path.join(canonicalRoot, 'config', 'agent-skills', member.id);
    const pending = [''];
    const discovered: string[] = [];
    while (pending.length > 0) {
      const relative = pending.pop()!;
      const absolute = path.join(directory, relative);
      if ((yield* fs.realPath(absolute)) !== absolute) {
        return yield* ScriptError.make({
          message: `Development bundle symlinks are forbidden: ${member.id}/${relative}`,
        });
      }
      const stat = yield* fs.stat(absolute);
      if (stat.type === 'Directory') {
        for (const child of yield* fs.readDirectory(absolute)) pending.push(relative ? `${relative}/${child}` : child);
      } else if (stat.type === 'File' && validDevSkillPath(relative)) {
        discovered.push(relative);
      } else {
        return yield* ScriptError.make({message: `Invalid development bundle file: ${member.id}/${relative}`});
      }
    }
    if (JSON.stringify(discovered.sort()) !== JSON.stringify(member.files)) {
      return yield* ScriptError.make({message: `Development bundle file inventory differs: ${member.id}`});
    }
    for (const relative of member.files) {
      files[`${member.id}/${relative}`] = yield* sha256Hex(yield* fs.readFile(path.join(directory, relative)));
    }
  }
  // Hosts discover only the rendered SKILL.md; every other file stays raw in the generation, so a raw SKILL.md copy
  // keeps its placeholders. Every link must reach a shipped file that is not a SKILL.md, and a SKILL.md link must
  // resolve through a rendered root.
  const skillsRoot = path.join(canonicalRoot, 'config', 'agent-skills');
  for (const member of members) {
    for (const relative of member.files) {
      if (!Effect2.pipe(relative, EffectString.endsWith('.md'))) continue;
      for (const file of localMarkdownLinks(yield* fs.readFileString(path.join(skillsRoot, member.id, relative)))) {
        const key =
          relative === 'SKILL.md'
            ? Effect2.pipe(
                file,
                EffectString.replace(/^\{\{THREADNOTE_SKILL_ROOT\}\}\//u, `${member.id}/`),
                EffectString.replace(/^\{\{THREADNOTE_BUNDLE_ROOT\}\}\//u, ''),
              )
            : EffectArray.join(
                Effect2.pipe(
                  path.relative(skillsRoot, path.resolve(skillsRoot, member.id, path.dirname(relative), file)),
                  EffectString.split(path.sep),
                ),
                '/',
              );
        if (key === file || !(key in files) || Effect2.pipe(key, EffectString.endsWith('/SKILL.md'))) {
          return yield* ScriptError.make({
            message: `${member.id}/${relative} must link to a shipped file that is not a SKILL.md${relative === 'SKILL.md' ? ' through {{THREADNOTE_SKILL_ROOT}} or {{THREADNOTE_BUNDLE_ROOT}}' : ''}: ${file}`,
          });
        }
      }
    }
  }
  const writingProfiles = EffectArray.map(members, member => files[`${member.id}/references/writing.md`]);
  if (EffectArray.some(writingProfiles, digest => digest !== writingProfiles[0])) {
    return yield* ScriptError.make({
      message: 'Every development skill must ship the same references/writing.md, or none of them may ship it.',
    });
  }
  const manifest = {
    schemaVersion: 2 as const,
    nativeRequirements: parseNativeRequirements(value.nativeRequirements),
    workflowProtocol: 1 as const,
    stateSchema: 1 as const,
    minimumRuntime: value.minimumRuntime,
    releaseVersion: version,
    prerequisites: {commands: ['threadnote', 'git', 'rg'], prCommands: ['gh']},
    skills: members,
    hashes: files,
  };
  return parseDevSkillsManifest({...manifest, digest: yield* sha256Hex(JSON.stringify(manifest))});
});

if (import.meta.main)
  BunRuntime.runMain(
    provideScriptLayer(
      process.argv.includes(RELINK_SIGNED_NATIVE_TYPESCRIPT) ? relinkSignedNativeTypeScript : build,
      BunServices.layer,
    ),
  );
