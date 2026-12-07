import * as EffectArray from 'effect/Array';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {Deferred, Effect, FileSystem, Option, Path, Schema} from 'effect';
import {parse as parseToml} from 'smol-toml';
import {CommandExecutor} from '@threadnote/platform/command';
import {makeReadDeadline} from '@threadnote/platform/read_deadline';
import {
  platformPathFor,
  runtimeAssertPrivateWriterDirectoryCurrent,
  runtimeClosePrivateWriterDirectory,
  runtimeNativePlatformTarget,
  runtimeOpenPrivateWriterDirectory,
  runtimePlatform,
  runtimePublishPrivateWriterFile,
  runtimeRetainWindowsPrivateWriterFiles,
  type RuntimePrivateWriterDirectory,
} from '@threadnote/platform/system';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {LspFault, runWindowsProjectProbe, type LspClient} from '../lsp_transport.js';
import {boundedFileDigest, readBounded} from '../fingerprint.js';
import {makeLspSession, type LspSessionOptions, type SemanticSession} from '../provider.js';
import {observationKey, type Observation} from '@threadnote/semantic/contracts';
import {isJsonObject} from '@threadnote/platform/json';
import {
  makeWindowsProviderScratch,
  releaseWindowsProviderScratch,
  windowsProviderScratchDrained,
  type WindowsProviderScratchOwner,
} from './windows_scratch.js';
export const rustProviderVersion = '0.3.3097-standalone (0c4d74686b 2026-10-22)';
export const rustExecutableDigest = '29e8a7d408e7d6936c6d762f2982820812578d7f97a3f5013789de6fc8a711d4';
export const rustToolDigest = '1ba7bb8e273bd64125f4048d2ecce530e0a6470e565ab1b3aecf0b82b532f7b1';
export const cargoToolDigest = '6d576d8058f8ca643e8fce55b64ee3c614ba64c9da2e536bae843e6a2e1f3951';
// Only reviewed shipped bytes can enter this allowlist; ledger rows cannot grant execution.
const darwinArm64RustRuntimePins = Object.freeze({
  provider: 'rust-analyzer' as const,
  providerExecutableDigest: rustExecutableDigest,
  rustcExecutableDigest: rustToolDigest,
  cargoExecutableDigest: cargoToolDigest,
  sdkTreeDigest: undefined as string | undefined,
});
// Official Intel release bytes. The pinned analyzer requires macOS 14 or later.
const darwinX64RustRuntimePins = Object.freeze({
  provider: 'rust-analyzer' as const,
  providerExecutableDigest: 'dcc2f1b8565b90f24f9b1109233a8aa41c77f77ee604a1805dc47aca2e710a53',
  rustcExecutableDigest: 'bebf98c3c77ccd2c882306b248613221ccb179812aca1022262094ee48cf5834',
  cargoExecutableDigest: '619be0e44ade112caf096d56f6e19c85a6316a8982696d4146fb9ee04d9a6311',
  sdkTreeDigest: '49a5952c32fe71daddd5038255bfecd00d28acbf9bb48dd0bfe1471353bfc4be',
});
// Exact rust-analyzer release source built on glibc 2.17 with the official Rust 1.99.1 SDK.
const linuxArm64RustRuntimePins = Object.freeze({
  provider: 'rust-analyzer' as const,
  providerExecutableDigest: 'adc24f24830a7de02484196bee952477572f5b10a0923ba263fd5b33def8e414',
  rustcExecutableDigest: '08383c36a0893aa8bb95fd43ee4616b112a5b20a181683192ca4130c3d3d603c',
  cargoExecutableDigest: '25b6901ec9ecffaa6a88591a77d3036a63a96ecffd1a45dd622a88385d0956af',
  // The verified SDK tree excludes the generated installer log.
  sdkTreeDigest: '1628d4a28ed74b865238ae631675acfbf6a30bd637f2fb18c503857dd00e603f',
});
// Exact rust-analyzer release source reproduced on Alpine 3.17.10 with the official Rust 1.99.1 SDK.
const linuxArm64MuslRustRuntimePins = Object.freeze({
  provider: 'rust-analyzer' as const,
  providerExecutableDigest: 'c2a3f89dd80d3e276018dba912fb3a9097fa116e4a27b717403860269c85d46c',
  rustcExecutableDigest: '35a879b4fa3ec835098cb29c139528f88186a302ce1241e754121fb5c40e3a3b',
  cargoExecutableDigest: '5c5889213da0b609180454ac680cd9a48ce2c13b14717c1c023a4a1db0d84a95',
  sdkTreeDigest: '92faa7fad16df9fe328c0b040752355306d7f99c4226625acc875df88d01789f',
});
// Exact rust-analyzer release source built on glibc 2.17 with the official Rust 1.99.1 SDK.
const linuxX64RustRuntimePins = Object.freeze({
  provider: 'rust-analyzer' as const,
  providerExecutableDigest: '1c7def1e929f3d465e9fac1ce21cc8ec9340d88b0c9282d8420fe8fb705808b8',
  rustcExecutableDigest: 'b53b780f77f952062f8ca8a3b70aef2390b1e45ad91939be94afdc9543026853',
  cargoExecutableDigest: 'a670e02cfa39ac2e53f77a2d911ca1fc9e2c479b0603ec956625be1daf24e3af',
  sdkTreeDigest: 'bc10c155fe56f3dee0ebad059b19604ddb7ec2ac6c28628b1db0e513eb13f381',
});
// Official x64 musl analyzer and Rust 1.99.1 SDK. Native writer qualification is pending.
const linuxX64MuslRustRuntimePins = Object.freeze({
  provider: 'rust-analyzer' as const,
  providerExecutableDigest: '6ff9814d022e03a5dcf889d7588d10546f2c8c2b730226e21726985f67e17fe0',
  rustcExecutableDigest: '3a8e9bc790160cb2e6f85b157c56f59b6aa920def6baa12d4ff28db7be796fb4',
  cargoExecutableDigest: '3e758149a1a738c2098256cf9e5c47eab3ff9ffae8b2fa90805cad96113d0773',
  sdkTreeDigest: 'eec1d4cb929f8282c9d1ae5f1adaf170d007e71ec3c17992a6e89af4d1980c28',
});
// Official Rust 1.99.1 portable SDKs and rust-analyzer release bytes. Native writer qualification is pending.
const windowsX64RustRuntimePins = Object.freeze({
  provider: 'rust-analyzer' as const,
  providerExecutableDigest: 'e967eb0b1743befa5c0b34c1c26223f92aa37ad8ead472e7bec65b8b97df4570',
  rustcExecutableDigest: 'ba03e3ba03a73d9fef19ab3659140f94b43615ec1d587fe9befc9aed3bd5aa72',
  cargoExecutableDigest: 'aa5b8980be3681899fde765ba47e2ed361463ae9dd8ee7cd1963c18d23743a0f',
  sdkTreeDigest: '1095715bd482ff6f149399ad11f1c1f12741b7ab2949dcdc396d46e039f086c5',
});
const windowsArm64RustRuntimePins = Object.freeze({
  provider: 'rust-analyzer' as const,
  providerExecutableDigest: '06ecb151ff4f1c5c65bb763071472849d141bda3125f8f41280432462c8d6e45',
  rustcExecutableDigest: '14a540d484c147360be68d9b26bd0a6484a60a22210961ab7ce230c3694b732b',
  cargoExecutableDigest: '8669ea8436131c0a75cb0179fdba719a3d63c3dd667ec2b35d2d9e5d2531dbdd',
  sdkTreeDigest: '790e5306e2f90465d24c59f0fb8e4b3324bafbaa81506fa5c7e818784a7f429d',
});
export function rustRuntimePinsForHost() {
  const target = runtimeNativePlatformTarget();
  if (target === 'darwin-x64') return darwinX64RustRuntimePins;
  if (target === 'windows-x64-baseline') return windowsX64RustRuntimePins;
  if (target === 'windows-arm64') return windowsArm64RustRuntimePins;
  if (target === 'linux-arm64') return linuxArm64RustRuntimePins;
  if (target === 'linux-arm64-musl') return linuxArm64MuslRustRuntimePins;
  if (target === 'linux-x64-baseline') return linuxX64RustRuntimePins;
  if (target === 'linux-x64-baseline-musl') return linuxX64MuslRustRuntimePins;
  return target === 'darwin-arm64' ? darwinArm64RustRuntimePins : undefined;
}
const fail = () => LspFault.make({code: 'prerequisite'});
const staticPath = (value: string) =>
  value.length > 0 &&
  value.length <= 8192 &&
  !/[\p{Cc}$]/u.test(value) &&
  !EffectString.startsWith('~')(value) &&
  (runtimePlatform === 'win32'
    ? !EffectString.includes(':')(EffectString.replace(/^[a-z]:[\\/]/iu, '')(value)) &&
      !EffectString.startsWith('\\\\')(value)
    : !/[:\\]/u.test(value));
const record = (value: unknown): Record<string, unknown> => (isJsonObject(value) ? value : {});
export const rustToolPath = (
  sdk: string,
  tool: 'cargo' | 'rustc' | 'rustdoc',
  platform: NodeJS.Platform = runtimePlatform,
) => platformPathFor(platform).join(sdk, 'bin', tool + (platform === 'win32' ? '.exe' : ''));
export const rustEnvironment = (
  sdk: string,
  directory: string,
  platform: NodeJS.Platform = runtimePlatform,
): Record<string, string> => {
  const path = platformPathFor(platform);
  return {
    PATH: path.join(sdk, 'bin') + (platform === 'win32' ? '' : ':/usr/bin:/bin'),
    HOME: path.join(directory, 'home'),
    // Cargo uses the retained extensionless config in this home before considering config.toml.
    CARGO_HOME: path.join(directory, platform === 'win32' ? 'config' : 'cargo'),
    CARGO: rustToolPath(sdk, 'cargo', platform),
    RUSTC: rustToolPath(sdk, 'rustc', platform),
    RUSTDOC: rustToolPath(sdk, 'rustdoc', platform),
    RUSTUP_TOOLCHAIN: sdk,
    RUSTUP_AUTO_INSTALL: '0',
    CARGO_NET_OFFLINE: 'true',
    CARGO_TARGET_DIR: path.join(directory, 'target'),
    CARGO_BUILD_BUILD_DIR: path.join(directory, 'build'),
    CARGO_CACHE_RUSTC_INFO: '0',
    RUSTC_WRAPPER: '',
    RUSTC_WORKSPACE_WRAPPER: '',
    CARGO_BUILD_RUSTC_WRAPPER: '',
    CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER: '',
    RUSTFLAGS: '',
    CARGO_ENCODED_RUSTFLAGS: '',
    XDG_CACHE_HOME: path.join(directory, 'cache'),
    XDG_CONFIG_HOME: path.join(directory, 'config'),
    TMPDIR: path.join(directory, 'tmp'),
    ...(platform === 'win32'
      ? {TEMP: path.join(directory, 'tmp'), TMP: path.join(directory, 'tmp'), USERPROFILE: path.join(directory, 'home')}
      : {}),
  };
};
export const rustScratchRoot = runtimePlatform === 'win32' ? 'rust-scratch-v1' : 'environments';
const privateChildren = ['home', 'cargo', 'cache', 'config', 'target', 'build', 'tmp'] as const;
export const makeRustProject = Effect.fn('semantic.makeRustProject')(function* (options: {
  readonly project: string;
  readonly worktree: string;
  readonly sdk: string;
  readonly privateDirectory: string;
  readonly windowsOwner?: WindowsProviderScratchOwner;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const command = yield* CommandExecutor;
  const probeTimeout = 10000;
  const windowsDeadline = runtimePlatform === 'win32' ? yield* makeReadDeadline(probeTimeout) : undefined;
  const inside = (file: string) =>
    file === options.worktree || EffectString.startsWith(options.worktree + path.sep)(file);
  const canonical = (file: string) =>
    Effect.gen(function* () {
      if (!inside(file) || EffectString.split(path.sep)(file).includes('.git') || (yield* fs.realPath(file)) !== file)
        return yield* fail();
      return file;
    });
  // Cargo reads ancestor config even when an explicit manifest is supplied. Reject before any tool probe.
  const configAncestry = (directory: string) =>
    Effect.gen(function* () {
      let current = directory;
      while (true) {
        for (const name of [
          '.cargo/config',
          '.cargo/config.toml',
          'rust-analyzer.toml',
          '.rust-analyzer.toml',
          'rust-toolchain',
          'rust-toolchain.toml',
        ])
          if (yield* fs.exists(path.join(current, name))) return yield* fail();
        const parent = path.dirname(current);
        if (current === parent) return;
        current = parent;
      }
    });
  yield* configAncestry(options.project);
  const candidates: string[] = [];
  const walk = [options.worktree];
  let count = 0;
  while (walk.length) {
    const directory = walk.pop()!;
    for (const name of yield* fs.readDirectory(directory)) {
      if (name === '.git') continue;
      if (++count > 20000) return yield* LspFault.make({code: 'capacity'});
      const file = path.join(directory, name);
      yield* canonical(file);
      const info = yield* fs.stat(file);
      if (info.type === 'Directory') walk.push(file);
      else if (name === 'Cargo.toml') candidates.push(file);
    }
  }
  const manifests = new Map<string, string>();
  const pending = [path.join(options.project, 'Cargo.toml')];
  const addPath = (directory: string, value: unknown, manifest: boolean) =>
    Effect.gen(function* () {
      if (typeof value !== 'string' || !staticPath(value)) return yield* fail();
      const target = yield* canonical(path.resolve(directory, value));
      if (manifest) pending.push(path.join(target, 'Cargo.toml'));
    });
  const dependencies = (directory: string, value: unknown) =>
    Effect.gen(function* () {
      for (const dependency of EffectRecord.values(record(value))) {
        const item = record(dependency);
        if (item.path !== undefined) yield* addPath(directory, item.path, true);
      }
    });
  while (pending.length) {
    const file = pending.pop()!;
    if (manifests.has(file)) continue;
    if (manifests.size >= 128) return yield* LspFault.make({code: 'capacity'});
    yield* canonical(file);
    const directory = path.dirname(file);
    yield* configAncestry(directory);
    const bytes = yield* readBounded(file, 1024 * 1024);
    const text = yield* Effect.try({try: () => new TextDecoder('utf-8', {fatal: true}).decode(bytes), catch: fail});
    const raw = yield* Effect.try({try: () => parseToml(text), catch: fail});
    manifests.set(file, sha256HexSync(bytes));
    const workspace = record(raw.workspace);
    const pkg = record(raw.package);
    if (pkg.workspace !== undefined) yield* addPath(directory, pkg.workspace, true);
    if (typeof pkg.build === 'string') yield* addPath(directory, pkg.build, false);
    for (const member of EffectArray.isArray(workspace.members) ? workspace.members : []) {
      if (typeof member !== 'string' || !staticPath(member)) return yield* fail();
      if (!/[?*[]/u.test(member)) yield* addPath(directory, member, true);
      else {
        if (path.isAbsolute(member) || EffectString.split(/[\\/]/u)(member).includes('..')) return yield* fail();
        const glob = new Bun.Glob(member + '/Cargo.toml');
        for (const candidate of candidates)
          if (
            EffectString.startsWith(directory + path.sep)(candidate) &&
            glob.match(EffectString.replaceAll('\\', '/')(path.relative(directory, candidate)))
          )
            pending.push(candidate);
      }
    }
    for (const group of [raw, workspace, ...EffectArray.map(EffectRecord.values(record(raw.target)), record)]) {
      for (const key of ['dependencies', 'dev-dependencies', 'build-dependencies'])
        yield* dependencies(directory, group[key]);
    }
    for (const patch of EffectRecord.values(record(raw.patch))) yield* dependencies(directory, patch);
    yield* dependencies(directory, raw.replace);
    for (const target of [
      record(raw.lib),
      ...EffectArray.flatMap(['bin', 'test', 'example', 'bench'], kind =>
        EffectArray.isArray(raw[kind]) ? EffectArray.map(raw[kind], record) : [],
      ),
    ])
      if (target.path !== undefined) yield* addPath(directory, target.path, false);
  }
  let directory: string;
  let windowsConfig: RuntimePrivateWriterDirectory | undefined;
  if (windowsDeadline) {
    const owner = options.windowsOwner;
    if (!owner) return yield* fail();
    directory = yield* makeWindowsProviderScratch(options.privateDirectory, 'rust', privateChildren, owner, true);
    windowsConfig = yield* Effect.acquireRelease(
      Effect.try({try: () => runtimeOpenPrivateWriterDirectory(path.join(directory, 'config')), catch: fail}),
      handle =>
        windowsProviderScratchDrained(owner).pipe(
          Effect.flatMap(drained =>
            drained ? releaseWindowsProviderScratch(() => runtimeClosePrivateWriterDirectory(handle)) : Effect.void,
          ),
        ),
    );
  } else {
    yield* fs.makeDirectory(options.privateDirectory, {recursive: true, mode: 0o700});
    if (
      (yield* fs.realPath(options.privateDirectory)) !== options.privateDirectory ||
      (yield* fs.stat(options.privateDirectory)).mode & 0o077
    )
      return yield* fail();
    directory = yield* fs.makeTempDirectoryScoped({directory: options.privateDirectory, prefix: 'rust-'});
    for (const child of privateChildren) yield* fs.makeDirectory(path.join(directory, child), {mode: 0o700});
  }
  const environment = rustEnvironment(options.sdk, directory);
  const configName = windowsConfig ? 'config' : 'cargo-policy.toml';
  const configFile = path.join(windowsConfig?.path ?? directory, configName);
  const policy = {
    build: {
      rustc: environment.RUSTC,
      'rustc-wrapper': '',
      'rustc-workspace-wrapper': '',
      'target-dir': environment.CARGO_TARGET_DIR,
      'build-dir': environment.CARGO_BUILD_BUILD_DIR,
    },
    net: {offline: true},
    env: EffectRecord.fromEntries(
      EffectArray.map(
        EffectArray.filter(EffectRecord.toEntries(environment), ([key]) =>
          [
            'RUSTC',
            'RUSTDOC',
            'RUSTC_WRAPPER',
            'RUSTC_WORKSPACE_WRAPPER',
            'CARGO_BUILD_RUSTC_WRAPPER',
            'CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER',
            'RUSTFLAGS',
            'CARGO_ENCODED_RUSTFLAGS',
            'CARGO_CACHE_RUSTC_INFO',
          ].includes(key),
        ),
        ([key, value]) => [key, {value, force: true}],
      ),
    ),
  };
  // JSON strings are valid TOML basic strings for these canonical host paths and fixed values.
  const lines = [
    '[build]',
    ...EffectArray.map(EffectRecord.toEntries(policy.build), ([key, value]) => key + ' = ' + JSON.stringify(value)),
    '[net]',
    'offline = true',
    ...EffectArray.flatMap(EffectRecord.toEntries(policy.env), ([key, value]) => [
      '[env.' + key + ']',
      'value = ' + JSON.stringify(value.value),
      'force = true',
    ]),
  ];
  const configText = EffectArray.join(lines, '\n') + '\n';
  const configBound = 64 * 1024;
  const ownedConfig = windowsConfig;
  const retainedConfig = ownedConfig
    ? yield* Effect.try({
        try: () => {
          const bytes = new TextEncoder().encode(configText);
          if (bytes.length > configBound) throw fail();
          const result = runtimePublishPrivateWriterFile(ownedConfig, configName, bytes, {
            mode: 'exclusive',
            nonce: sha256HexSync(configFile),
            assertCurrentSync: () => runtimeAssertPrivateWriterDirectoryCurrent(ownedConfig),
          });
          if (result.status !== 'published') throw fail();
          const read = runtimeRetainWindowsPrivateWriterFiles(ownedConfig, [
            {name: configName, identity: result.identity, maximumBytes: configBound, allowWrite: false},
          ]);
          return Effect.try({try: () => sha256HexSync(read(configName)), catch: fail});
        },
        catch: fail,
      })
    : undefined;
  if (!retainedConfig) yield* fs.writeFileString(configFile, configText, {flag: 'wx', mode: 0o600});
  const currentConfigDigest = retainedConfig ?? boundedFileDigest(configFile, configBound);
  const configDigest = retainedConfig ? sha256HexSync(configText) : yield* currentConfigDigest;
  const verify = Effect.gen(function* () {
    if ((yield* currentConfigDigest) !== configDigest) return yield* fail();
    for (const [file, digest] of manifests) {
      yield* configAncestry(path.dirname(file));
      if ((yield* boundedFileDigest(file, 1024 * 1024)) !== digest) return yield* fail();
    }
  });
  yield* verify;
  const manifest = path.join(options.project, 'Cargo.toml');
  const args = [
    'metadata',
    '--format-version',
    '1',
    '--offline',
    '--locked',
    '--manifest-path',
    manifest,
    '--config',
    configFile,
  ];
  const maxOutputBytes = 4 * 1024 * 1024;
  const stdout = windowsDeadline
    ? yield* runWindowsProjectProbe({
        label: 'cargo',
        executable: environment.CARGO,
        args,
        cwd: options.project,
        environment,
        milliseconds: probeTimeout,
        maxOutputBytes,
        deadline: windowsDeadline,
      })
    : (yield* command.execute(environment.CARGO, args, {
        cwd: options.project,
        env: environment,
        timeoutMs: probeTimeout,
        maxOutputBytes,
      })).stdout;
  const metadata = yield* Effect.try({try: () => JSON.parse(stdout) as unknown, catch: fail}).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Struct({
          packages: Schema.Array(
            Schema.Struct({
              manifest_path: Schema.String,
              name: Schema.String.check(Schema.isBetweenLength(1, 1024)),
              version: Schema.String.check(Schema.isBetweenLength(1, 1024)),
              targets: Schema.Array(
                Schema.Struct({src_path: Schema.String.check(Schema.isBetweenLength(1, 8192))}),
              ).check(Schema.isBetweenLength(1, 256)),
            }),
          ).check(Schema.isMaxLength(128)),
          workspace_root: Schema.String,
        }),
      ),
    ),
  );
  yield* canonical(metadata.workspace_root);
  for (const pkg of metadata.packages) {
    if (!manifests.has(pkg.manifest_path)) return yield* fail();
    for (const target of pkg.targets) yield* canonical(target.src_path);
  }
  yield* verify;
  const initializationOptions = {
    linkedProjects: [manifest],
    diagnostics: {enable: true, experimental: {enable: true}},
    vfs: {extraIncludes: []},
    workspace: {discoverConfig: null},
    cargo: {
      buildScripts: {enable: false, overrideCommand: null, rebuildOnSave: false},
      noDeps: false,
      sysroot: options.sdk,
      sysrootSrc: path.join(options.sdk, 'lib/rustlib/src/rust/library'),
      configPath: configFile,
      metadataExtraArgs: ['--offline', '--locked'],
      extraArgs: [],
      extraEnv: environment,
      targetDir: environment.CARGO_TARGET_DIR,
    },
    procMacro: {enable: false, server: null},
    checkOnSave: false,
    check: {overrideCommand: null},
    cachePriming: {enable: false},
    rustc: {source: null},
  };
  return {
    verify,
    environment,
    ready: Effect.void,
    roots: [options.sdk],
    initializationOptions,
    settings: {'rust-analyzer': initializationOptions},
    profile: {
      kind: 'rust-offline',
      version: '1.99.1',
      workspace: metadata.workspace_root,
      manifests: [...manifests.keys()],
      packages: EffectArray.map(metadata.packages, pkg => ({
        name: pkg.name,
        version: pkg.version,
        manifest: pkg.manifest_path,
      })),
      buildScripts: false,
      proceduralMacros: false,
      cargoChecks: false,
      dependencyAcquisition: false,
    },
  };
});
// The coordinator owns the native lease. This lookup cannot attach or update a document.
export const readySavedDiskObservation = Effect.fn('semantic.rustReadySavedDiskObservation')(function* (
  api: Pick<SemanticSession, 'observation'>,
  basis: Observation,
  requested: Observation,
) {
  if (requested.view.kind !== 'disk') return;
  const current = yield* api.observation(requested.uri);
  if (!current) return;
  const expected = {
    ...requested,
    configuration: basis.configuration,
    provider: basis.provider,
    projectEpoch: current.projectEpoch,
  };
  if (observationKey(current) === observationKey(expected)) return current;
});

const Status = Schema.Struct({health: Schema.Literals(['ok', 'warning', 'error']), quiescent: Schema.Boolean});
export const makeRustSession = Effect.fn('semantic.makeRustSession')(function* (
  client: LspClient,
  options: Omit<LspSessionOptions, 'policy'> & {
    readonly initializationOptions: Schema.Json;
  },
) {
  // This exact upstream musl analyzer omits Git metadata from its LSP version.
  const serverVersion =
    rustRuntimePinsForHost() === linuxX64MuslRustRuntimePins ? '0.3.3097-standalone' : rustProviderVersion;
  let status: typeof Status.Type | undefined;
  let wake = Deferred.makeUnsafe<void>();
  const quiet = Effect.gen(function* () {
    while (!status?.quiescent) yield* Deferred.await(wake);
    if (status.health !== 'ok') return yield* fail();
  });
  const session = yield* makeLspSession(client, {
    ...options,
    ready: options.ready.pipe(Effect.andThen(quiet), Effect.timeout(options.startupMilliseconds)),
    policy: {
      language: 'rust',
      editSourceQualification: 'versioned-text-document-v1',
      resolveCodeActions: true,
      pullDiagnostics: true,
      codeActionKinds: ['', 'quickfix', 'refactor'],
      workspaceName: 'semantic-rust-project',
      acceptsServer: server => server?.name === 'rust-analyzer' && server.version === serverVersion,
      initializationOptions: options.initializationOptions,
      experimentalCapabilities: {serverStatusNotification: true},
      receive: (method, params) => {
        if (method !== 'experimental/serverStatus' || !Schema.is(Status)(params)) return;
        status = params;
        const previous = wake;
        wake = Deferred.makeUnsafe<void>();
        Deferred.doneUnsafe(previous, Effect.void);
      },
      limitations: [
        'Experimental Rust offline Cargo workspace profile',
        'Selected Cargo manifests and resolved local dependencies only',
        'Build scripts, procedural macros, cargo checks, commands and dependency acquisition disabled; generated and macro-dependent coverage is partial',
        'Native experimental diagnostics may report false positives; cargo-check diagnostics are unavailable',
      ],
    },
  });
  const close = yield* Effect.cached(
    Effect.gen(function* () {
      const quiescent = yield* quiet.pipe(
        Effect.timeoutOption(10000),
        Effect.map(Option.isSome),
        Effect.orElseSucceed(() => false),
      );
      const receipt = yield* session.close;
      return quiescent
        ? receipt
        : {...receipt, graceful: false, fault: receipt.fault ?? LspFault.make({code: 'timeout'})};
    }),
  );
  return {...session, close};
});
