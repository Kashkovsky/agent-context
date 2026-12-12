import {
  verifyNativeVectorReaderPayload,
  sameNativeVectorReaderBuildInfo,
} from '@threadnote/recall/vector/native-reader-payload';
import {verifyNativeInferenceOverlay} from './native-inference-payload.js';
import {readNativeReaderBuildInfo} from './native-vector-reader-payload.js';
import {createTypeScriptSyntaxSession} from '../tools/workspace/typescript-syntax.js';
import {Array as EffectArray} from 'effect';
import {provideScriptLayer, ScriptError} from './effect/errors.js';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import * as BunServices from '@effect/platform-bun/BunServices';
import {Cause, Console, Effect, Exit, FileSystem, Path} from 'effect';
import {sha256FileHex} from '@threadnote/platform/digest';
import {hasUndeclaredPythonRuntimeReference} from './effect/self-contained-source.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

interface PackageManifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly packageManager?: string;
  readonly scripts?: Readonly<Record<string, string>>;
}

function isStringRecord(value: unknown): value is Readonly<Record<string, string>> {
  return isRecord(value) && EffectArray.every(EffectRecord.values(value), item => typeof item === 'string');
}

function isPackageManifest(value: unknown): value is PackageManifest {
  return (
    typeof value === 'object' &&
    value !== null &&
    !EffectArray.isArray(value) &&
    (!('dependencies' in value) || isStringRecord(value.dependencies)) &&
    (!('devDependencies' in value) || isStringRecord(value.devDependencies)) &&
    (!('packageManager' in value) || typeof value.packageManager === 'string') &&
    (!('scripts' in value) || isStringRecord(value.scripts))
  );
}

const ROOT_URL = new URL('..', import.meta.url);
const EXPECTED_BUN_VERSION = '1.4.4';
const EXPECTED_EFFECT_VERSION = '4.1.4';
const EXPECTED_NODE_LLAMA_CPP_VERSION = '3.22.2';
const EXPECTED_TYPESCRIPT_VERSION = '7.1.0-beta';
const EXPECTED_WEB_TREE_SITTER_VERSION = '0.27.1';
const EXPECTED_VSCODE_TREE_SITTER_WASM_VERSION = '0.3.1';
const EXPECTED_REPOMIX_TREE_SITTER_WASMS_VERSION = '0.1.17';
const EXPECTED_TREE_SITTER_HCL_VERSION = '1.2.0';
const EXPECTED_TREE_SITTER_GRAMMAR_PACKAGE_VERSIONS = {
  '@tree-sitter-grammars/tree-sitter-lua': '0.4.1',
  '@tree-sitter-grammars/tree-sitter-svelte': '1.0.2',
  '@tree-sitter-grammars/tree-sitter-zig': '1.1.2',
  'tree-sitter-elixir': '0.3.5',
  'tree-sitter-julia': '0.23.1',
  'tree-sitter-objc': '3.0.2',
  'tree-sitter-scala': '0.24.0',
  'tree-sitter-systemverilog': '0.4.1',
} as const;
const FORBIDDEN_LEGACY_FILES = [
  '.nvmrc',
  'bin/node-warning-filter.cjs',
  'bin/threadnote.cjs',
  'bin/threadnote-mcp-server.cjs',
  'config/ov.conf.template.json',
  'config/ovcli.conf.template.json',
  'scripts/check-node-version.cjs',
  'scripts/local-ai-server.py',
] as const;
const FORBIDDEN_RELEASE_DIRECTORIES = ['apps', 'docs', 'packages', 'training', 'site-dist'] as const;
const REMOTE_MEMORY_MIGRATIONS = [
  '001_initial.sql',
  '002_git_canonical_pointers.sql',
  '003_git_ingest_observations.sql',
  '004_durable_memory_proposals.sql',
  '005_code_link_backlinks.sql',
  '006_identity_client_grant_expiry.sql',
  '007_cloud_admission_profile.sql',
  '008_hosted_context_health.sql',
  '009_hosted_context_ci.sql',
] as const;
const ALLOWED_LEGACY_RUNTIME_SOURCES = new Set([
  'apps/threadnote/src/effect/cli.ts',
  'apps/threadnote/src/lifecycle.ts',
  'apps/threadnote/src/migration/home.ts',
  'apps/threadnote/src/migration/legacy-installations.ts',
  'apps/threadnote/src/migration/legacy-runtime.ts',
  'packages/store/src/layout.ts',
]);
const ALLOWED_LEGACY_IDENTIFIER_SOURCES = new Set([
  'apps/threadnote/src/evaluation/recall-fixture.ts',
  'packages/memory/src/hygiene.ts',
  'apps/threadnote/src/migration/home.ts',
  'apps/threadnote/src/migration/layout.ts',
  'packages/store/src/resource-id.ts',
]);

const checkSelfContained = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(ROOT_URL);
  // One npm TypeScript syntax child for the whole check.
  const nativeSession = yield* Effect.acquireRelease(
    Effect.sync(() => createTypeScriptSyntaxSession({cwd: root})),
    session => Effect.promise(() => session.close()),
  );
  const failures: string[] = [];
  yield* validateCodeGraphAssets(fs, path, path.join(root, 'assets', 'code-graph'), failures, root);
  yield* validateCursorPlugin(fs, path, root, failures);

  for (const file of FORBIDDEN_LEGACY_FILES) {
    if (yield* fs.exists(path.join(root, file))) {
      failures.push(`legacy runtime file remains: ${file}`);
    }
  }

  const runtimeSourceFiles = [...(yield* sourceFiles(fs, path, path.join(root, 'apps', 'threadnote', 'src')))];
  for (const name of yield* fs.readDirectory(path.join(root, 'packages'))) {
    const packageSource = path.join(root, 'packages', name, 'src');
    if (name !== 'testing' && (yield* fs.exists(packageSource)))
      runtimeSourceFiles.push(...(yield* sourceFiles(fs, path, packageSource)));
  }
  for (const file of runtimeSourceFiles) {
    const relativePath = normalizePath(path.relative(root, file));
    const content = yield* fs.readFileString(file);
    if (/\b(?:openviking|pipx)\b/i.test(content) && !ALLOWED_LEGACY_RUNTIME_SOURCES.has(relativePath)) {
      failures.push(`legacy runtime token outside migration boundary: ${relativePath}`);
    }
    if (
      yield* Effect.tryPromise({
        try: () => hasUndeclaredPythonRuntimeReference(nativeSession, relativePath, content),
        catch: cause => ScriptError.make({message: 'Native Python boundary analysis failed.', cause}),
      })
    ) {
      failures.push(
        `Python runtime token outside migration, language, semantic or retained workflow ownership metadata: ${relativePath}`,
      );
    }
    if (/(?:viking:\/\/|data\/viking)/i.test(content) && !ALLOWED_LEGACY_IDENTIFIER_SOURCES.has(relativePath)) {
      failures.push(`legacy identifier or storage path outside compatibility boundary: ${relativePath}`);
    }
    if (/from\s+['"](?:@effect\/platform-node|@effect\/sql-sqlite-node)['"]/.test(content)) {
      failures.push(`Node Effect adapter in production source: ${relativePath}`);
    }
    if (
      /from\s+['"]node-llama-cpp['"]/.test(content) &&
      relativePath !== 'packages/inference/src/engine/node-llama-cpp.ts'
    ) {
      failures.push(`raw node-llama-cpp import outside adapter: ${relativePath}`);
    }
  }

  const manifest = yield* fs.readFileString(path.join(root, 'package.json')).pipe(
    Effect.flatMap(content =>
      Effect.try({
        try: (): unknown => JSON.parse(content),
        catch: cause => ScriptError.make({message: 'Could not parse package.json.', cause}),
      }),
    ),
  );
  if (!isPackageManifest(manifest)) {
    return yield* ScriptError.make({message: 'package.json has an invalid manifest shape.'});
  }
  const allDependencies = {...manifest.dependencies, ...manifest.devDependencies};
  if (manifest.packageManager !== `bun@${EXPECTED_BUN_VERSION}`) {
    failures.push(`packageManager must pin bun@${EXPECTED_BUN_VERSION}`);
  }
  if (manifest.dependencies?.['node-llama-cpp'] !== EXPECTED_NODE_LLAMA_CPP_VERSION) {
    failures.push(`node-llama-cpp must be pinned to ${EXPECTED_NODE_LLAMA_CPP_VERSION}`);
  }
  if (manifest.dependencies?.['@effect/sql-sqlite-bun'] !== EXPECTED_EFFECT_VERSION) {
    failures.push(`@effect/sql-sqlite-bun must be pinned to ${EXPECTED_EFFECT_VERSION}`);
  }
  if (allDependencies.typescript !== EXPECTED_TYPESCRIPT_VERSION) {
    failures.push(`typescript must be pinned to ${EXPECTED_TYPESCRIPT_VERSION}`);
  }
  if (allDependencies['typescript-compiler']) failures.push('The bundled compiler alias belongs to packages/graph.');
  const graphManifest: unknown = JSON.parse(yield* fs.readFileString(path.join(root, 'packages/graph/package.json')));
  if (
    !isPackageManifest(graphManifest) ||
    graphManifest.dependencies?.['typescript-compiler'] !== 'npm:typescript@5.9.3'
  )
    failures.push('packages/graph must pin its bundled typescript-compiler alias to TypeScript 5.9.3.');
  if (manifest.dependencies?.['web-tree-sitter'] !== EXPECTED_WEB_TREE_SITTER_VERSION) {
    failures.push(`web-tree-sitter must be pinned to ${EXPECTED_WEB_TREE_SITTER_VERSION}`);
  }
  if (manifest.dependencies?.['@effect/platform-bun'] !== EXPECTED_EFFECT_VERSION) {
    failures.push(`@effect/platform-bun must be a runtime dependency pinned to ${EXPECTED_EFFECT_VERSION}`);
  }
  if (manifest.devDependencies?.['@vscode/tree-sitter-wasm'] !== EXPECTED_VSCODE_TREE_SITTER_WASM_VERSION) {
    failures.push(`@vscode/tree-sitter-wasm must be pinned to ${EXPECTED_VSCODE_TREE_SITTER_WASM_VERSION}`);
  }
  if (manifest.devDependencies?.['@repomix/tree-sitter-wasms'] !== EXPECTED_REPOMIX_TREE_SITTER_WASMS_VERSION) {
    failures.push(`@repomix/tree-sitter-wasms must be pinned to ${EXPECTED_REPOMIX_TREE_SITTER_WASMS_VERSION}`);
  }
  if (manifest.devDependencies?.['@tree-sitter-grammars/tree-sitter-hcl'] !== EXPECTED_TREE_SITTER_HCL_VERSION) {
    failures.push(`@tree-sitter-grammars/tree-sitter-hcl must be pinned to ${EXPECTED_TREE_SITTER_HCL_VERSION}`);
  }
  for (const [packageName, version] of EffectRecord.toEntries(EXPECTED_TREE_SITTER_GRAMMAR_PACKAGE_VERSIONS)) {
    if (manifest.devDependencies?.[packageName] !== version) {
      failures.push(`${packageName} must be pinned to ${version}`);
    }
  }
  if (allDependencies['@effect/platform-node'] || allDependencies['@effect/sql-sqlite-node']) {
    failures.push('Node Effect runtime adapters must not be dependencies.');
  }
  if (allDependencies.graphify) {
    failures.push('Graphify must not be a runtime or development dependency.');
  }
  const scriptCommands = EffectArray.join(EffectRecord.values(manifest.scripts ?? {}), '\n');
  if (/\b(?:node|npm|npx|pip|pipx|python|python3)\b/.test(scriptCommands)) {
    failures.push('package scripts must run through Bun only and must not invoke a Python runtime.');
  }

  for (const installer of ['scripts/install.sh', 'scripts/install.ps1'] as const) {
    const content = yield* fs.readFileString(path.join(root, installer));
    if (!Effect2.pipe(content, EffectString.includes('/releases/download/'))) {
      failures.push(`${installer} must install standalone GitHub release artifacts.`);
    }
    if (/\b(?:npm|npx|node_modules)\b/i.test(content)) {
      failures.push(`${installer} still depends on the Node package workflow.`);
    }
  }

  const releaseMetadata = path.join(root, 'dist', 'release.json');
  if (yield* fs.exists(path.join(root, 'dist'))) {
    const canonicalLogo = path.join(root, 'assets', 'brand', 'threadnote-logo.svg');
    const packagedLogo = path.join(root, 'dist', 'assets', 'brand', 'threadnote-logo.svg');
    const canonicalModelLicense = path.join(root, 'assets', 'models', 'licenses', 'bge-small-en-v1.5.LICENSE');
    const packagedModelLicense = path.join(root, 'dist', 'assets', 'models', 'licenses', 'bge-small-en-v1.5.LICENSE');
    for (const directory of FORBIDDEN_RELEASE_DIRECTORIES) {
      if (yield* fs.exists(path.join(root, 'dist', directory))) {
        failures.push(`standalone build output contains website content: dist/${directory}`);
      }
    }
    for (const required of [
      releaseMetadata,
      path.join(root, 'dist', process.platform === 'win32' ? 'threadnote.exe' : 'threadnote'),
      path.join(root, 'dist', 'runtime', 'node-llama-cpp.js'),
      path.join(root, 'dist', 'config', 'agent-instructions.md'),
      path.join(root, 'dist', 'config', 'agent-skills', 'threadnote-context', 'SKILL.md'),
      path.join(root, 'dist', 'config', 'agent-skills', 'threadnote-code-graph', 'SKILL.md'),
      path.join(root, 'dist', 'config', 'agent-skills', 'threadnote-memory', 'SKILL.md'),
      path.join(root, 'dist', 'config', 'agent-skills', 'threadnote-health', 'SKILL.md'),
      path.join(root, 'dist', 'config', 'agent-profiles', 'cursor-cloud-personal', 'agent-instructions.md'),
      path.join(
        root,
        'dist',
        'config',
        'agent-profiles',
        'cursor-cloud-personal',
        'agent-skills',
        'threadnote-context',
        'SKILL.md',
      ),
      path.join(
        root,
        'dist',
        'config',
        'agent-profiles',
        'cursor-cloud-personal',
        'agent-skills',
        'threadnote-memory',
        'SKILL.md',
      ),
      ...EffectArray.map(
        [
          'agent-instructions.md',
          'start-skill.md',
          'agent-skills/threadnote-context/SKILL.md',
          'agent-skills/threadnote-memory/SKILL.md',
          'agent-skills/threadnote-code-graph/SKILL.md',
        ],
        file => path.join(root, 'dist', 'config', 'agent-profiles', 'codex-cloud-personal', file),
      ),
      path.join(root, 'dist', 'cursor-plugin', '.cursor-plugin', 'plugin.json'),
      path.join(root, 'dist', 'cursor-plugin', 'assets', 'logo.svg'),
      path.join(root, 'dist', 'cursor-plugin', 'rules', 'threadnote.mdc'),
      path.join(root, 'dist', 'cursor-plugin', 'skills', 'threadnote-team-memory', 'SKILL.md'),
      path.join(root, 'dist', 'cursor-plugin', 'LICENSE'),
      path.join(root, 'dist', 'manager', 'app.css'),
      path.join(root, 'dist', 'manager', 'app.js'),
      path.join(root, 'dist', 'manager', 'index.html'),
      packagedLogo,
      packagedModelLicense,
      path.join(root, 'dist', 'assets', 'code-graph', 'manifest.json'),
      path.join(root, 'dist', 'assets', 'code-graph', 'runtime', 'web-tree-sitter.wasm'),
      path.join(root, 'dist', 'assets', 'code-graph', 'grammars', 'java.wasm'),
      path.join(root, 'dist', 'assets', 'code-graph', 'grammars', 'kotlin.wasm'),
      path.join(root, 'dist', 'assets', 'code-graph', 'grammars', 'swift.wasm'),
      path.join(root, 'dist', 'assets', 'code-graph', 'licenses', 'tree-sitter-java.LICENSE'),
      path.join(root, 'dist', 'assets', 'code-graph', 'licenses', 'tree-sitter-kotlin.LICENSE'),
      path.join(root, 'dist', 'assets', 'code-graph', 'licenses', 'tree-sitter-swift.LICENSE'),
      path.join(root, 'dist', 'assets', 'code-graph', 'licenses', 'web-tree-sitter.LICENSE'),
      path.join(root, 'dist', 'assets', 'code-graph', 'licenses', 'typescript-compiler', 'LICENSE.txt'),
      path.join(root, 'dist', 'assets', 'code-graph', 'licenses', 'typescript-compiler', 'ThirdPartyNoticeText.txt'),
      ...EffectArray.map(REMOTE_MEMORY_MIGRATIONS, name =>
        path.join(root, 'dist', 'remote-memory', 'migrations', name),
      ),
    ]) {
      if (!(yield* fs.exists(required))) {
        failures.push(`standalone build output is missing: ${normalizePath(path.relative(root, required))}`);
      }
    }
    if (
      !(yield* fs.exists(path.join(root, 'dist', 'runtime', 'native'))) &&
      !(yield* fs.exists(path.join(root, 'dist', 'llama', 'localBuilds')))
    )
      failures.push('standalone build output is missing its native inference closure');
    if (yield* fs.exists(path.join(root, 'dist', 'native-inference.json'))) {
      const inference = yield* verifyNativeInferenceOverlay(path.join(root, 'dist')).pipe(Effect.exit);
      if (Exit.isFailure(inference)) failures.push(`Native inference payload: ${Cause.pretty(inference.cause)}`);
    }
    const vectorManifest = path.join(root, 'dist', 'runtime', 'vector-reader', 'manifest.json');
    if (yield* fs.exists(vectorManifest)) {
      const failure = yield* Effect.tryPromise({
        try: async () => {
          const manifest = await verifyNativeVectorReaderPayload(vectorManifest);
          const info = await readNativeReaderBuildInfo(path.join(path.dirname(vectorManifest), manifest.binary));
          if (!sameNativeVectorReaderBuildInfo(info, manifest.buildInfo))
            throw new Error('Native binary build identity differs from manifest.');
          return manifest;
        },
        catch: cause => ScriptError.make({message: cause instanceof Error ? cause.message : String(cause)}),
      }).pipe(
        Effect.match({
          onSuccess: () => undefined,
          onFailure: cause => (cause instanceof Error ? cause.message : String(cause)),
        }),
      );
      if (failure) failures.push(`Native vector reader payload: ${failure}`);
    }
    const personalCursorGraphSkill = path.join(
      root,
      'dist',
      'config',
      'agent-profiles',
      'cursor-cloud-personal',
      'agent-skills',
      'threadnote-code-graph',
      'SKILL.md',
    );
    if (yield* fs.exists(personalCursorGraphSkill)) {
      failures.push(
        `standalone build output must not contain: ${normalizePath(path.relative(root, personalCursorGraphSkill))}`,
      );
    }
    if (process.platform === 'darwin') {
      const keychainLibrary = path.join(root, 'dist', 'runtime', 'graph-keychain.dylib');
      if (!(yield* fs.exists(keychainLibrary))) {
        failures.push('standalone build output is missing: dist/runtime/graph-keychain.dylib');
      } else {
        const info = yield* fs.stat(keychainLibrary);
        if (info.type !== 'File' || (info.mode & 0o111) === 0) {
          failures.push('standalone build output must contain a loadable library: dist/runtime/graph-keychain.dylib');
        }
      }
    }
    if (
      (yield* fs.exists(canonicalLogo)) &&
      (yield* fs.exists(packagedLogo)) &&
      (yield* sha256FileHex(canonicalLogo)) !== (yield* sha256FileHex(packagedLogo))
    ) {
      failures.push('standalone build output does not contain the canonical Threadnote logo');
    }
    if (
      (yield* fs.exists(canonicalModelLicense)) &&
      (yield* fs.exists(packagedModelLicense)) &&
      (yield* sha256FileHex(canonicalModelLicense)) !== (yield* sha256FileHex(packagedModelLicense))
    ) {
      failures.push('standalone build output does not contain the pinned BGE Small license notice');
    }
    if (yield* fs.exists(path.join(root, 'dist', 'assets', 'code-graph', 'manifest.json'))) {
      yield* validateCodeGraphAssets(fs, path, path.join(root, 'dist', 'assets', 'code-graph'), failures);
    }
    if (yield* fs.exists(releaseMetadata)) {
      const metadata = yield* parseJsonFile(fs, releaseMetadata);
      if (
        !isRecord(metadata) ||
        !isRecord(metadata.codeGraphAssets) ||
        metadata.codeGraphAssets.manifest !== 'assets/code-graph/manifest.json' ||
        metadata.codeGraphAssets.version !== 1
      ) {
        failures.push('dist/release.json does not declare the verified code graph asset manifest');
      }
      const helperDigest = isRecord(metadata) ? metadata.nativeProviderLauncherSha256 : undefined;
      const runtime = path.join(root, 'dist', 'runtime');
      const helperName = 'linux-provider-launch';
      if (helperDigest !== undefined || Bun.env.THREADNOTE_NATIVE_SYSROOT_IDENTITY === 'manylinux2014-glibc2.17') {
        const helper = path.join(runtime, helperName);
        const info = yield* fs.stat(helper).pipe(Effect.orElseSucceed(() => undefined));
        if (
          typeof helperDigest !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(helperDigest) ||
          info?.type !== 'File' ||
          (info.mode & 0o7777) !== 0o700 ||
          info.size === 0n ||
          info.size > 64n * 1024n ||
          (yield* fs.realPath(helper)) !== helper ||
          (yield* sha256FileHex(helper)) !== helperDigest
        ) {
          failures.push('dist/runtime/linux-provider-launch does not match the GNU release file and digest');
        }
      } else if ((yield* fs.exists(runtime)) && (yield* fs.readDirectory(runtime)).includes(helperName)) {
        failures.push('dist/runtime/linux-provider-launch is present without a GNU release digest');
      }
    }
  }

  if (failures.length > 0) {
    return yield* ScriptError.make({
      message: EffectArray.join(
        EffectArray.map(failures, failure => `- ${failure}`),
        '\n',
      ),
    });
  }
  yield* Console.log('Self-contained Bun source and release checks passed.');
}).pipe(Effect.scoped);

const sourceFiles = Effect.fn('checkSelfContained.sourceFiles')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
): Effect.fn.Return<readonly string[]> {
  const output: string[] = [];
  for (const name of yield* fs.readDirectory(directory)) {
    const file = path.join(directory, name);
    const info = yield* fs.stat(file);
    if (info.type === 'Directory') {
      output.push(...(yield* sourceFiles(fs, path, file)));
    } else if (info.type === 'File' && /\.(?:[cm]?js|tsx?)$/.test(name)) {
      output.push(file);
    }
  }
  return output;
});

const validateCursorPlugin = Effect.fn('checkSelfContained.validateCursorPlugin')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  failures: string[],
) {
  const instructions = Effect2.pipe(
    normalizeNewlines(yield* fs.readFileString(path.join(root, 'config', 'agent-instructions.md'))),
    EffectString.trim,
  );
  const rule = yield* fs.readFileString(path.join(root, 'cursor-plugin', 'rules', 'threadnote.mdc'));
  if (!/^---\r?\n[\s\S]*?^description:\s*\S.+$[\s\S]*?^alwaysApply:\s*true\s*$[\s\S]*?^---$/m.test(rule)) {
    failures.push('Cursor plugin rule must have a description and alwaysApply: true MDC frontmatter');
  }
  const expectedBlock = EffectArray.join(
    ['<!-- BEGIN THREADNOTE USER INSTRUCTIONS -->', instructions, '<!-- END THREADNOTE USER INSTRUCTIONS -->'],
    '\n',
  );
  if (!Effect2.pipe(normalizeNewlines(rule), EffectString.includes(expectedBlock))) {
    failures.push('Cursor plugin rule is out of sync with config/agent-instructions.md');
  }
});

function normalizePath(value: string): string {
  return Effect2.pipe(value, EffectString.replaceAll('\\', '/'));
}

function normalizeNewlines(value: string): string {
  return Effect2.pipe(value, EffectString.replaceAll('\r\n', '\n'));
}

const validateCodeGraphAssets = Effect.fn('checkSelfContained.validateCodeGraphAssets')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  failures: string[],
  packageRoot?: string,
) {
  const manifestPath = path.join(root, 'manifest.json');
  if (!(yield* fs.exists(manifestPath))) {
    failures.push(`code graph asset manifest is missing: ${manifestPath}`);
    return;
  }
  const manifest = yield* parseJsonFile(fs, manifestPath);
  if (!isRecord(manifest) || manifest.version !== 1 || !isRecord(manifest.runtime) || !isRecord(manifest.grammars)) {
    failures.push(`code graph asset manifest is invalid: ${manifestPath}`);
    return;
  }
  const expected = [
    {id: 'web-tree-sitter', metadata: manifest.runtime, runtime: true},
    ...EffectArray.map(
      EffectRecord.toEntries(manifest.grammars).sort(([left], [right]) =>
        Effect2.pipe(left, EffectString.localeCompare(right)),
      ),
      ([id, metadata]) => ({id, metadata, runtime: false}),
    ),
  ];
  for (const asset of expected) {
    if (
      !isRecord(asset.metadata) ||
      typeof asset.metadata.path !== 'string' ||
      typeof asset.metadata.version !== 'string' ||
      typeof asset.metadata.source !== 'string' ||
      !Effect2.pipe(asset.metadata.source, EffectString.startsWith('https://github.com/')) ||
      typeof asset.metadata.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(asset.metadata.sha256) ||
      (!asset.runtime && (!Number.isInteger(asset.metadata.abi) || Number(asset.metadata.abi) <= 0))
    ) {
      failures.push(`code graph asset metadata is invalid for ${asset.id}`);
      continue;
    }
    const assetPath = path.join(root, ...Effect2.pipe(asset.metadata.path, EffectString.split('/')));
    const packagePath =
      !asset.runtime && packageRoot !== undefined && typeof asset.metadata.packagePath === 'string'
        ? path.join(packageRoot, ...Effect2.pipe(asset.metadata.packagePath, EffectString.split('/')))
        : undefined;
    const verifiablePath = (yield* fs.exists(assetPath)) ? assetPath : packagePath;
    if (verifiablePath === undefined || !(yield* fs.exists(verifiablePath))) {
      failures.push(`code graph asset is missing: ${asset.metadata.path}`);
      continue;
    }
    if ((yield* sha256FileHex(verifiablePath)) !== asset.metadata.sha256) {
      failures.push(`code graph asset checksum does not match: ${asset.metadata.path}`);
    }
    if (!asset.runtime) {
      if (typeof asset.metadata.license !== 'string') {
        failures.push(`code graph asset license metadata is missing for ${asset.id}`);
      } else {
        const bundledLicense = path.join(root, ...Effect2.pipe(asset.metadata.license, EffectString.split('/')));
        const packageLicense =
          packageRoot !== undefined && typeof asset.metadata.licensePackagePath === 'string'
            ? path.join(packageRoot, ...Effect2.pipe(asset.metadata.licensePackagePath, EffectString.split('/')))
            : undefined;
        const licensePath = (yield* fs.exists(bundledLicense)) ? bundledLicense : packageLicense;
        if (licensePath === undefined || !(yield* fs.exists(licensePath)) || (yield* fs.stat(licensePath)).size <= 0) {
          failures.push(`code graph asset license is missing: ${asset.metadata.license}`);
        }
      }
      if (typeof asset.metadata.builderLicense === 'string') {
        const builderLicense = path.join(root, ...Effect2.pipe(asset.metadata.builderLicense, EffectString.split('/')));
        if (!(yield* fs.exists(builderLicense)) || (yield* fs.stat(builderLicense)).size <= 0) {
          failures.push(`code graph asset builder license is missing: ${asset.metadata.builderLicense}`);
        }
      }
    }
  }
  const runtimeLicense = path.join(root, 'licenses', 'web-tree-sitter.LICENSE');
  if (!(yield* fs.exists(runtimeLicense)) || (yield* fs.stat(runtimeLicense)).size <= 0) {
    failures.push('code graph asset license is missing: licenses/web-tree-sitter.LICENSE');
  }
});

function parseJsonFile(fs: FileSystem.FileSystem, path: string): Effect.Effect<unknown> {
  return fs.readFileString(path).pipe(
    Effect.flatMap(content =>
      Effect.try({
        try: () => JSON.parse(content) as unknown,
        catch: cause => ScriptError.make({message: `Could not parse JSON file ${path}.`, cause}),
      }),
    ),
    Effect.orElseSucceed(() => undefined),
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !EffectArray.isArray(value);
}

BunRuntime.runMain(provideScriptLayer(checkSelfContained, BunServices.layer));
