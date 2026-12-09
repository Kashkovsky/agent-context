import {createHash} from 'node:crypto';
import {readFile, mkdir, writeFile, lstat, readdir, statfs} from 'node:fs/promises';
import {join, relative, isAbsolute, sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {strict as assert} from 'node:assert';
import {isDeepStrictEqual} from 'node:util';
import {
  Array as EffectArray,
  Clock,
  Effect,
  Layer,
  Record as EffectRecord,
  Schema,
  String as EffectString,
} from 'effect';
import * as BunServices from '@effect/platform-bun/BunServices';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {isJsonObject} from '@threadnote/platform/json';
import {
  runtimeAssertPrivateWriterDirectoryCurrent,
  runtimeClosePrivateWriterDirectory,
  runtimeOpenPrivateWriterChild,
  runtimeOpenPrivateWriterDirectory,
  runtimePlatform,
  runtimePublishPrivateWriterFile,
} from '@threadnote/platform/system';
import {createSemanticProposal} from '@threadnote/semantic/proposals';
import {semanticTreeDigest, semanticSdkDigest} from '../../../src/semantic/fingerprint.js';
import {
  javaPreparedModelJson,
  javaSourceEncodingImage,
  loadJavaPreparedModel,
  JavaPreparationGradle,
  type JavaPreparedModel,
} from '../../../src/semantic/providers/java_preparation.js';
import {LspFault} from '../../../src/semantic/lsp_transport.js';
import {verifyNativeTypeScriptAsset} from '@threadnote/graph/typescript_runtime';
import {nativeTypeScriptAssetPins} from '@threadnote/graph/typescript_native_asset_pins';
import {goToolPath} from '../../../src/semantic/providers/go.js';
import {rustToolPath} from '../../../src/semantic/providers/rust.js';
import {makeJavaPreparation} from '../../../src/semantic/providers/java.js';
import {
  javaExecutable,
  javaRuntimePinsForHost,
  makeJavaPreparationOwners,
  verifyJavaGradleInstallation,
} from '../../../src/semantic/providers/java_runtime.js';
import {telemetryChildEnvironmentPolicyLayer} from '../../../src/telemetry/session.js';
import {providerFixture} from '../../../../../tools/semantic/semantic_provider_fixture.js';
import {checkProbeDefinition, checkProbeReferences} from '../../../../../tools/semantic/semantic_probe_assertions.js';
import {checkProposalStatusTransportParity} from './transport-oracle.js';
import type {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {SemanticAgentQueryResult, SemanticReadinessResult} from '../../../src/semantic/agent_query_protocol.js';
import {formatSemanticAgentQuery} from '../../../src/semantic/agent_text.js';
import {semanticAgentChangeLimits} from '../../../src/semantic/agent_change_protocol.js';
import {semanticActionChoiceLimits} from '../../../src/semantic/action_choices.js';

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const common = {
  version: Schema.Literal(1),
  notices: Schema.Array(Schema.Struct({component: Schema.String, file: Schema.String, sha256: digest})).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(64),
  ),
};
const node = {
  ...common,
  runtime: Schema.String,
  runtimeDigest: digest,
  runtimeVersion: Schema.Literal('24.19.0'),
  serverDirectory: Schema.String,
  serverTreeDigest: digest,
};
export const ProviderInputs = Schema.Union([
  // The product selects only the native 7.1 compiler for TypeScript and JavaScript; the verified asset supplies it.
  Schema.Struct({
    ...common,
    language: Schema.Literals(['typescript', 'javascript']),
    providerVersion: Schema.Literal(nativeTypeScriptAssetPins.version),
    assetDirectory: Schema.String,
  }),
  Schema.Struct({...node, language: Schema.Literal('python')}),
  Schema.Struct({
    ...common,
    language: Schema.Literal('go'),
    providerVersion: Schema.Literal('v0.24.0'),
    executable: Schema.String,
    executableDigest: digest,
    goVersion: Schema.Literal('1.27.3'),
    goExecutableDigest: digest,
    sdkDirectory: Schema.String,
    sdkTreeDigest: digest,
  }),
  Schema.Struct({
    ...common,
    language: Schema.Literal('rust'),
    providerVersion: Schema.Literal('0.3.3097-standalone (0c4d74686b 2026-10-22)'),
    executable: Schema.String,
    executableDigest: digest,
    rustVersion: Schema.Literal('1.99.1'),
    rustcExecutableDigest: digest,
    cargoExecutableDigest: digest,
    rustdocExecutableDigest: digest,
    sdkDirectory: Schema.String,
    sdkTreeDigest: digest,
  }),
  Schema.Struct({
    ...common,
    language: Schema.Literal('java'),
    providerVersion: Schema.Literal('1.63.0-202610191322'),
    serverDirectory: Schema.String,
    serverTreeDigest: digest,
    configurationDigest: digest,
    runtimeVersion: Schema.Literals(['25.0.5+8', '25.0.5.1+2']),
    runtimeJavaHome: Schema.String,
    runtimeSdkDigest: digest,
    runtimeExecutableDigest: digest,
    projectVersion: Schema.Literals(['21.0.13+9', '21.0.13.1+2']),
    projectJavaHome: Schema.String,
    projectSdkDigest: digest,
    projectExecutableDigest: digest,
    gradle: Schema.optional(JavaPreparationGradle),
  }),
]);
export type ProviderInputs = typeof ProviderInputs.Type;
const hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const tree = (directory: string, sdk: boolean | 'rust-analyzer' = false) =>
  Effect.runPromise(
    (sdk ? semanticSdkDigest(directory, sdk === true ? undefined : sdk) : semanticTreeDigest(directory)).pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Standalone Promise boundary owns the complete byte-verification program and its narrow services.
      Effect.provide(Layer.merge(BunServices.layer, cryptoLayer)),
    ),
  );

export async function readProviderInputs(file: string) {
  const bytes = await readFile(file);
  const input = Schema.decodeUnknownSync(ProviderInputs, {onExcessProperty: 'error'})(JSON.parse(bytes.toString()));
  if (input.language === 'go') {
    assert.equal(hash(await readFile(input.executable)), input.executableDigest, 'Pinned Go provider bytes');
    assert.equal(
      hash(await readFile(goToolPath(input.sdkDirectory))),
      input.goExecutableDigest,
      'Pinned Go tool bytes',
    );
    assert.equal(
      EffectString.split('\n')(await readFile(join(input.sdkDirectory, 'VERSION'), 'utf8'))[0],
      'go' + input.goVersion,
      'Pinned Go SDK version metadata; no runtime execution',
    );
    assert.equal(await tree(input.sdkDirectory, true), input.sdkTreeDigest, 'Complete Go SDK tree');
    assert.ok(
      EffectArray.some(input.notices, notice => notice.component === 'gopls') &&
        EffectArray.some(input.notices, notice => notice.component === 'go-sdk'),
      'Explicit Go provider and SDK notice objects',
    );
  } else if (input.language === 'rust') {
    assert.equal(hash(await readFile(input.executable)), input.executableDigest, 'Pinned Rust provider bytes');
    for (const [tool, expected] of [
      ['rustc', input.rustcExecutableDigest],
      ['cargo', input.cargoExecutableDigest],
      ['rustdoc', input.rustdocExecutableDigest],
    ] as const)
      assert.equal(
        hash(await readFile(rustToolPath(input.sdkDirectory, tool))),
        expected,
        'Pinned Rust ' + tool + ' bytes',
      );
    assert.equal(await tree(input.sdkDirectory, 'rust-analyzer'), input.sdkTreeDigest, 'Complete Rust SDK tree');
    assert.ok(
      EffectArray.every(
        ['rust-analyzer-source-mit', 'rust-analyzer-source-apache', 'rust-sdk-copyright', 'cargo-third-party'],
        component => EffectArray.some(input.notices, notice => notice.component === component),
      ),
      'Explicit Rust provider source and SDK notice objects',
    );
  } else if (input.language === 'java') {
    const pins = javaRuntimePinsForHost();
    assert.ok(pins, 'No reviewed JDT configuration for this native host');
    assert.equal(input.runtimeVersion, pins.runtimeVersion, 'Reviewed Java runtime SDK version');
    assert.equal(input.projectVersion, pins.projectVersion, 'Reviewed Java project SDK version');
    for (const [directory, expected, executable, version] of [
      [input.runtimeJavaHome, input.runtimeSdkDigest, input.runtimeExecutableDigest, input.runtimeVersion],
      [input.projectJavaHome, input.projectSdkDigest, input.projectExecutableDigest, input.projectVersion],
    ]) {
      assert.equal(hash(await readFile(javaExecutable(directory))), executable, 'Pinned Java executable bytes');
      assert.ok(
        EffectString.includes('JAVA_RUNTIME_VERSION="' + version + '-LTS"')(
          await readFile(join(directory, 'release'), 'utf8'),
        ),
        'Pinned Java release metadata; no JVM execution',
      );
      assert.equal(await tree(directory, true), expected, 'Complete Java SDK tree');
    }
    if (input.gradle)
      await Effect.runPromise(
        verifyJavaGradleInstallation(input.gradle).pipe(
          // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Provider-input OS entry boundary verifies pinned SDK bytes without launching Gradle.
          Effect.provide(Layer.merge(BunServices.layer, cryptoLayer)),
        ),
      );
    assert.equal(await tree(input.serverDirectory, true), input.serverTreeDigest, 'Complete JDT provider tree');
    assert.equal(
      hash(await readFile(join(input.serverDirectory, pins.configurationDirectory, 'config.ini'))),
      input.configurationDigest,
      'Pinned JDT host configuration bytes',
    );
    assert.ok(
      EffectArray.every(['jdtls-source', 'java-runtime-sdk', 'java-project-sdk'], component =>
        EffectArray.some(input.notices, notice => notice.component === component),
      ),
      'Explicit JDT source and both Java SDK notice objects',
    );
  } else if ('assetDirectory' in input) {
    // The product's own admission verifies every pinned file, tree and the reviewed compiler bytes.
    await verifyNativeTypeScriptAsset(input.assetDirectory);
    assert.ok(
      EffectArray.some(input.notices, notice => notice.component === 'typescript-native'),
      'Explicit native TypeScript notice object',
    );
  } else {
    assert.equal(hash(await readFile(input.runtime)), input.runtimeDigest, 'Pinned runtime bytes');
    assert.equal(await tree(input.serverDirectory), input.serverTreeDigest, 'Complete provider tree');
  }
  for (const notice of input.notices)
    assert.equal(hash(await readFile(notice.file)), notice.sha256, 'Exact local notice bytes');
  return {
    input,
    manifestSha256: hash(bytes),
    notices: input.notices,
    licenseDisposition: 'notice-bytes-recorded; selected-profile and redistribution review remain required',
    ...(input.language === 'go' || input.language === 'rust' || input.language === 'java'
      ? {
          sdkProofDisposition:
            'complete local bytes recorded; SDK provenance and component inventory remain unqualified',
        }
      : {}),
  };
}

export function selectedFixture(input: ProviderInputs, actions = false) {
  const fixture = providerFixture({
    language: input.language,
    ...(input.language === 'java' && input.gradle ? {fixture: 'java-gradle' as const} : {}),
  });
  const sources = EffectRecord.fromEntries(
    EffectArray.map(EffectRecord.toEntries(fixture.sources), ([name, text]) => [
      name,
      EffectString.replaceAll('SavedName', 'UnsavedName')(text),
    ]),
  );
  const projectFiles = {...fixture.projectFiles};
  if (input.language === 'rust')
    projectFiles['Cargo.lock'] = 'version = 4\n[[package]]\nname = "semantic-fixture"\nversion = "0.1.0"\n';
  const action = actions ? authoredActionFixture(input.language) : undefined;
  if (action) {
    sources[action.file] = action.before;
    if (input.language === 'python')
      projectFiles['pyrightconfig.json'] = JSON.stringify({
        typeCheckingMode: 'strict',
        reportUnusedCallResult: 'warning',
      });
    if (input.language === 'rust') sources['src/lib.rs'] += 'mod action_case;\r\n';
  }
  return {sources, projectFiles, action};
}

const FixtureActionKind = Schema.Literals(['quickfix', 'source.removeUnusedImports.ts']);
type FixtureActionKind = typeof FixtureActionKind.Type;
export interface AuthoredActionFixture {
  readonly id: string;
  readonly kind: FixtureActionKind;
  readonly file: string;
  readonly line: number;
  readonly before: string;
  readonly after: string;
}

/** Authored before any engine response; proposed cases remain unproven until an exact real receipt. */
export function authoredActionFixture(language: ProviderInputs['language']): AuthoredActionFixture {
  switch (language) {
    case 'typescript':
    case 'javascript':
      return {
        id: 'remove-unused-import',
        kind: 'source.removeUnusedImports.ts',
        file: language === 'typescript' ? 'action_case.ts' : 'action_case.js',
        line: 0,
        before: 'import * as unused from "./a";\nexport const result = 1;\n',
        after: 'export const result = 1;\n',
      };
    case 'python':
      return {
        id: 'explicit-discard-unused-call-result',
        kind: 'quickfix',
        file: 'action_case.py',
        line: 3,
        before: 'def selected() -> int:\n    return 1\n\nselected()\n',
        after: 'def selected() -> int:\n    return 1\n\n_ = selected()\n',
      };
    case 'go':
      return {
        id: 'declare-local-with-colon',
        kind: 'quickfix',
        file: 'action_case.go',
        line: 3,
        before: 'package demo\n\nfunc actionCase() {\n\tx = 1\n\t_ = x\n}\n',
        after: 'package demo\n\nfunc actionCase() {\n\tx := 1\n\t_ = x\n}\n',
      };
    case 'rust':
      return {
        id: 'borrow-integer-argument',
        kind: 'quickfix',
        file: 'src/action_case.rs',
        line: 1,
        before: 'fn keep_reference(_value: &i32) {}\npub fn action_total() { keep_reference(37_i32); }\n',
        after: 'fn keep_reference(_value: &i32) {}\npub fn action_total() { keep_reference(&37_i32); }\n',
      };
    case 'java':
      return {
        id: 'remove-unused-java-import',
        kind: 'quickfix',
        file: 'src/main/java/demo/ActionCase.java',
        line: 1,
        before: 'package demo;\nimport java.util.List;\nimport java.util.Map;\nclass ActionCase {}\n',
        after: 'package demo;\nimport java.util.Map;\nclass ActionCase {}\n',
      };
  }
}

export function providerEnvironment(input: ProviderInputs) {
  return input.language === 'python'
    ? {environment: 'p11-static-environment'}
    : input.language === 'java'
      ? {environment: input.gradle ? 'p11-production-gradle-environment' : 'p11-synthetic-java-environment'}
      : {};
}

export function assertProviderFixtureBranch(
  input: ProviderInputs,
  writerFixture: boolean,
  actionFixture = false,
  navigationAnswers = false,
) {
  // Navigation answers only attach to a running session; an edit there makes attach-only reads stale, not mutating.
  if (input.language === 'java' && !writerFixture && !navigationAnswers)
    throw new Error(
      'Java read fixture prerequisite: context source mutations require a separately bound prepared model',
    );
  if (input.language === 'java' && actionFixture && !input.gradle)
    throw new Error('Java action fixture prerequisite: verified production Gradle inputs required');
}

/** In-memory caller capability minted by the verified candidate runner, never decoded from provider JSON. */
export interface JavaCandidateImportAuthority {
  readonly signal: AbortSignal;
  readonly verify: () => Promise<void>;
  readonly deadline: number;
  readonly record: (stage: string, state?: 'preparing' | 'sealed' | 'unknown') => void;
}

export async function providerCatalog(
  input: ProviderInputs,
  scratch: string,
  sources = selectedFixture(input).sources,
  javaAuthority?: JavaCandidateImportAuthority,
) {
  if (input.language === 'java') {
    const project = join(scratch, 'project');
    const artifacts = join(scratch, 'java-artifacts');
    const inside = (root: string, file: string) => {
      const name = relative(root, file);
      return !name || (!isAbsolute(name) && name !== '..' && !EffectString.startsWith('..' + sep)(name));
    };
    for (const directory of [
      project,
      input.serverDirectory,
      input.runtimeJavaHome,
      input.projectJavaHome,
      join(scratch, 'home'),
    ])
      assert.ok(
        !inside(directory, artifacts) && !inside(artifacts, directory),
        'Separate private Java model artifacts',
      );
    if (runtimePlatform !== 'win32' || input.gradle) await mkdir(artifacts, {mode: 0o700});
    if (input.gradle) {
      assert.ok(
        javaAuthority &&
          javaAuthority.signal instanceof AbortSignal &&
          !javaAuthority.signal.aborted &&
          typeof javaAuthority.verify === 'function' &&
          typeof javaAuthority.record === 'function' &&
          Number.isFinite(javaAuthority.deadline) &&
          javaAuthority.deadline > Date.now() &&
          javaAuthority.deadline <= Date.now() + 180000,
        'Original candidate execution authority required',
      );
      const authority = javaAuthority;
      authority.record('production-import-start', 'preparing');
      const privateDirectory = join(scratch, 'java-preparation');
      await mkdir(privateDirectory, {mode: 0o700});
      const originalSource = await tree(project);
      const cacheRoots = new Set<string>();
      let resourceFailure = false;
      const resources = async (initial = false) => {
        const until = performance.now() + 2000;
        let entries = 0,
          cacheBytes = 0,
          otherBytes = 0;
        const check = () => {
          if (performance.now() >= until) throw new Error('Candidate resource scan capacity');
        };
        const walk = async (directory: string, depth: number): Promise<void> => {
          check();
          if (depth > 32) throw new Error('Candidate resource depth');
          const names = await readdir(directory);
          check();
          for (const name of names) {
            if (++entries > 20000) throw new Error('Candidate resource entry capacity');
            check();
            const file = join(directory, name),
              info = await lstat(file);
            check();
            if (info.isSymbolicLink()) throw new Error('Candidate private output symlink');
            if (info.isDirectory()) await walk(file, depth + 1);
            else if (info.isFile()) {
              if (EffectArray.some([...cacheRoots], root => file === root || EffectString.startsWith(root + '/')(file)))
                cacheBytes += info.size;
              else otherBytes += info.size;
              if (cacheBytes > 2 * 1024 ** 3 || otherBytes > 64 * 1024 ** 2)
                throw new Error('Candidate private output budget');
            } else throw new Error('Candidate private output kind');
            check();
          }
        };
        await walk(scratch, 0);
        check();
        const disk = await statfs(scratch);
        check();
        if (disk.bavail * disk.bsize < (initial ? 4 : 2) * 1024 ** 3) throw new Error('Candidate free disk pressure');
      };
      await resources(true);
      const abort = new AbortController();
      const onAbort = () => abort.abort();
      authority.signal.addEventListener('abort', onAbort, {once: true});
      let scan: Promise<void> | undefined;
      const monitor = setInterval(() => {
        if (scan) return;
        scan = resources()
          .catch(() => {
            resourceFailure = true;
            abort.abort();
            authority.record('cold-private-resource-refusal', 'unknown');
          })
          .finally(() => {
            scan = undefined;
          });
      }, 1000);

      const verify = Effect.gen(function* () {
        if (resourceFailure || authority.signal.aborted || (yield* Clock.currentTimeMillis) >= authority.deadline)
          throw new Error('Candidate import deadline');
        yield* Effect.tryPromise(async () => {
          await resources();
          await authority.verify();
          if ((await tree(project)) !== originalSource)
            throw new Error('Candidate authored project changed during import');
        });
      });
      let descriptor: Effect.Success<ReturnType<typeof makeJavaPreparation>> | undefined;
      try {
        descriptor = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const owners = yield* makeJavaPreparationOwners('provider-and-gradle-foreground');
              yield* Effect.addFinalizer(() =>
                owners.finish.pipe(
                  Effect.tap(receipt =>
                    Effect.sync(() => {
                      if (!receipt.drained || !receipt.stdioClosed)
                        authority.record('original-native-drain-unknown', 'unknown');
                    }),
                  ),
                ),
              );
              return yield* makeJavaPreparation(
                {
                  project,
                  worktree: project,
                  privateDirectory,
                  artifactDirectory: artifacts,
                  candidate: {
                    serverDirectory: input.serverDirectory,
                    serverTreeDigest: input.serverTreeDigest,
                    runtimeJavaHome: input.runtimeJavaHome,
                    runtimeSdkDigest: input.runtimeSdkDigest,
                    projectJavaHome: input.projectJavaHome,
                    projectSdkDigest: input.projectSdkDigest,
                  },
                  build: 'gradle',
                  gradle: input.gradle,
                },
                {
                  verifySetup: verify,
                  verifyOwners: owners.verify,
                  beforePreparationLaunch: () => {
                    owners.beforeLaunch('provider');
                    authority.record('jdt-native-create');
                  },
                  capturePreparationProvider: (_pid, finish) => {
                    owners.capture('provider', finish);
                    authority.record('jdt-original-captured');
                  },
                  beforeGradleLaunch: () => {
                    owners.beforeLaunch('gradle-foreground');
                    authority.record('gradle-native-create');
                  },
                  captureGradleForeground: finish => {
                    owners.capture('gradle-foreground', finish);
                    authority.record('gradle-original-captured');
                  },
                  onProviderStarted: () => Effect.sync(() => authority.record('jdt-started-after-foreground-control')),
                  provisionOfflineCache: context =>
                    verify.pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          cacheRoots.add(context.gradleUserHome);
                          authority.record('explicit-cold-private-home-no-external-dependencies');
                        }),
                      ),
                    ),
                  drainBuildProcesses: () =>
                    owners.finish.pipe(
                      Effect.flatMap(receipt =>
                        receipt.drained && receipt.stdioClosed
                          ? Effect.succeed({drained: true})
                          : Effect.fail(LspFault.make({code: 'exit'})),
                      ),
                    ),
                },
              );
            }),
          ).pipe(
            // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Source-bound candidate Promise/OS entry owns the entire production import scope and narrow layers.
            Effect.provide(Layer.mergeAll(BunServices.layer, cryptoLayer, telemetryChildEnvironmentPolicyLayer)),
          ),
          {signal: abort.signal},
        );
        await scan;
        await resources();
        if (resourceFailure) throw new Error('Candidate private resource refusal');
      } catch (error) {
        authority.record('production-import-failed-or-interrupted', 'unknown');
        throw error;
      } finally {
        clearInterval(monitor);
        authority.signal.removeEventListener('abort', onAbort);
        await scan;
      }
      if (resourceFailure || authority.signal.aborted || Date.now() >= authority.deadline || !descriptor) {
        authority.record('production-import-final-disposition-refused', 'unknown');
        throw new Error('Candidate final cleanup, deadline or resource refusal');
      }
      authority.record('real-two-model-operation-closure-drain-seal', 'sealed');
      const environment = {id: 'p11-production-gradle-environment', ...descriptor};
      return {
        catalog: {
          java: {
            runtimeCandidate: {
              serverDirectory: input.serverDirectory,
              serverTreeDigest: input.serverTreeDigest,
              runtimeJavaHome: input.runtimeJavaHome,
              runtimeSdkDigest: input.runtimeSdkDigest,
              projectJavaHome: input.projectJavaHome,
              projectSdkDigest: input.projectSdkDigest,
            },
            environments: [environment],
          },
        },
        environment: {
          ...environment,
          provenance:
            'actual production makeJavaPreparation; source-bound candidate only; no public import or compileJava qualification',
        },
      };
    }
    const common = {
      exported: false,
      combineAccessRules: false,
      inclusions: [],
      exclusions: [],
      attributes: [],
      accessRules: [],
    };
    const root = {
      ...common,
      kind: 3 as const,
      contentKind: 1 as const,
      path: 'src/main/java',
      exists: true,
      output: 'target/classes',
    };
    // A project with Maven test sources gets the test root too, so the image and the provider's source scan agree.
    const roots = EffectArray.some(EffectRecord.keys(sources), name => EffectString.startsWith('src/test/java/')(name))
      ? [root, {...root, path: 'src/test/java', output: 'target/test-classes'}]
      : [root];
    // Host-authored, no-dependency synthetic Maven-shaped facts, not an observed Maven/Gradle import.
    const model: JavaPreparedModel = {
      format: 'threadnote-prepared-java-project-v2',
      provider: 'jdtls-1.63.0-202610191322',
      build: 'maven',
      project,
      worktree: project,
      sourceDigest: await tree(project),
      javaHome: input.projectJavaHome,
      javaSdkDigest: input.projectSdkDigest,
      projectCharset: 'UTF-8',
      sourceInputEncoding: 'utf8-original-inputs-v1',
      sourceEncoding: javaSourceEncodingImage(
        await Promise.all(
          EffectArray.map(EffectRecord.keys(sources), async name => ({
            name,
            digest: hash(await readFile(join(project, name))),
          })),
        ),
      ),
      compilerOptions: {
        'org.eclipse.jdt.core.compiler.compliance': '21',
        'org.eclipse.jdt.core.compiler.source': '21',
        'org.eclipse.jdt.core.compiler.codegen.targetPlatform': '21',
        'org.eclipse.jdt.core.compiler.release': 'enabled',
        'org.eclipse.jdt.core.compiler.processAnnotations': 'disabled',
      },
      resourceFilters: [],
      output: 'target/classes',
      rawClasspath: [
        ...roots,
        {
          ...common,
          kind: 5,
          contentKind: 1,
          path: 'org.eclipse.m2e.MAVEN2_CLASSPATH_CONTAINER',
          combineAccessRules: true,
        },
        {
          ...common,
          kind: 5,
          contentKind: 1,
          path: 'org.eclipse.jdt.launching.JRE_CONTAINER/org.eclipse.jdt.internal.debug.ui.launcher.StandardVMType/JavaSE-21',
          combineAccessRules: true,
        },
      ],
      resolvedClasspath: [
        ...roots,
        {
          ...common,
          kind: 1,
          contentKind: 2,
          path: join(input.projectJavaHome, 'lib/jrt-fs.jar'),
          sourceAttachmentPath: join(input.projectJavaHome, 'lib/src.zip'),
        },
      ],
      libraries: [],
    };
    const text = javaPreparedModelJson(model);
    const metadataFile = join(artifacts, 'model.json');
    if (runtimePlatform === 'win32') {
      const parent = runtimeOpenPrivateWriterDirectory(scratch);
      try {
        const directory = runtimeOpenPrivateWriterChild(parent, 'java-artifacts', 'exclusive');
        try {
          const published = runtimePublishPrivateWriterFile(directory, 'model.json', new TextEncoder().encode(text), {
            mode: 'exclusive',
            nonce: hash(metadataFile),
            assertCurrentSync: () => runtimeAssertPrivateWriterDirectoryCurrent(directory),
          });
          assert.equal(published.status, 'published', 'Protected Windows Java model publication');
        } finally {
          runtimeClosePrivateWriterDirectory(directory);
        }
      } finally {
        runtimeClosePrivateWriterDirectory(parent);
      }
    } else await writeFile(metadataFile, text, {mode: 0o600, flag: 'wx'});
    const environment = {id: 'p11-synthetic-java-environment', metadataFile, metadataDigest: hash(text)};
    await Effect.runPromise(
      Effect.scoped(
        loadJavaPreparedModel({
          metadataFile,
          metadataDigest: environment.metadataDigest,
          project,
          worktree: project,
          javaHome: input.projectJavaHome,
        }),
      ).pipe(
        // oxlint-disable-next-line effecttsgo/strict-effect-provide -- Standalone private-file Promise boundary validates its sealed model with narrow services.
        Effect.provide(Layer.merge(BunServices.layer, cryptoLayer)),
      ),
    );
    const runtimeCandidate = {
      serverDirectory: input.serverDirectory,
      serverTreeDigest: input.serverTreeDigest,
      runtimeJavaHome: input.runtimeJavaHome,
      runtimeSdkDigest: input.runtimeSdkDigest,
      projectJavaHome: input.projectJavaHome,
      projectSdkDigest: input.projectSdkDigest,
    };
    return {
      catalog: {java: {runtimeCandidate, environments: [environment]}},
      environment: {
        ...environment,
        metadata: model,
        provenance: 'host-authored synthetic no-dependency model; no Maven/Gradle import or real-project qualification',
      },
    };
  }
  if (input.language === 'go' || input.language === 'rust') {
    const candidate = {
      executable: input.executable,
      executableDigest: input.executableDigest,
      sdkDirectory: input.sdkDirectory,
      sdkTreeDigest: input.sdkTreeDigest,
    };
    return {catalog: input.language === 'go' ? {go: candidate} : {rust: candidate}, environment: undefined};
  }
  if ('assetDirectory' in input) {
    const asset = await verifyNativeTypeScriptAsset(input.assetDirectory);
    const nativeCandidate = {
      executable: asset.compilerPath,
      executableDigest: asset.pinned,
      version: asset.manifest.version,
      sdkDirectory: asset.sdkDirectory,
      sdkTreeDigest: asset.manifest.frontend.derivedSdkTreeSha256,
      sourceCommit: asset.manifest.provenance.sourceCommit,
      sourceTree: asset.manifest.provenance.sourceTree,
      overlaySha256: asset.manifest.provenance.overlaySha256,
    };
    return {catalog: {nativeCandidate}, environment: undefined};
  }
  const base = {
    runtime: input.runtime,
    runtimeDigest: input.runtimeDigest,
    runtimeVersion: input.runtimeVersion,
    serverDirectory: input.serverDirectory,
    serverTreeDigest: input.serverTreeDigest,
  };
  const prefix = join(scratch, 'python-environment');
  const library = join(prefix, 'static-library');
  await mkdir(library, {recursive: true, mode: 0o700});
  await writeFile(join(library, 'dependency.pyi'), 'def selected() -> str: ...\n');
  const metadata = {
    format: 'threadnote-static-python-environment-v1',
    version: [3, 12, 13],
    provenance: 'P11 synthetic static environment fixture; no interpreter execution',
    prefix,
    roots: [{directory: library, digest: await tree(library)}],
  };
  const metadataFile = join(prefix, 'environment.json');
  const text = JSON.stringify(metadata);
  await writeFile(metadataFile, text, {mode: 0o600});
  const environment = {id: 'p11-static-environment', metadataFile, metadataDigest: hash(text)};
  return {catalog: {python: {...base, environments: [environment]}}, environment: {...environment, metadata}};
}

export function redactCapabilities(value: unknown): unknown {
  if (EffectArray.isArray(value)) return EffectArray.map(value, redactCapabilities);
  if (isJsonObject(value))
    return EffectRecord.fromEntries(
      EffectArray.map(EffectRecord.toEntries(value), ([key, item]) => [
        key,
        key === 'capability' || key === 'token' || key === 'choiceHandle' ? '<redacted>' : redactCapabilities(item),
      ]),
    );
  return value;
}

export function protocolCapabilities(value: unknown): string[] {
  if (EffectArray.isArray(value)) return EffectArray.flatMap(value, protocolCapabilities);
  if (isJsonObject(value))
    return EffectArray.flatMap(EffectRecord.toEntries(value), ([key, item]) =>
      (key === 'capability' || key === 'token' || key === 'choiceHandle') && typeof item === 'string'
        ? [item]
        : protocolCapabilities(item),
    );
  return [];
}

interface CliResult {
  pid: number;
  code: number;
  stdout: string;
  stderr: string;
  value: unknown;
}
/** `raw` keeps stdout as text; `acceptExit` returns a nonzero exit status instead of failing. */
export interface QualificationCliOptions {
  readonly raw?: boolean;
  readonly acceptExit?: boolean;
}
export type QualificationCli = (
  args: readonly string[],
  request: object,
  options?: QualificationCliOptions,
) => Promise<CliResult>;

/**
 * The fixture's query and change budget. On loaded Intel macOS runners rust-analyzer exceeded 10 s for rename
 * preparation and 15 s for a definition query; a request may ask for up to 45 s. Other languages keep 10 s.
 */
export const fixtureRequestMilliseconds = (language: string) => (language === 'rust' ? 30000 : 10000);

/** LSP characters count UTF-16 code units, including any non-BMP prefix in the authored line. */
export function fixtureSymbolPosition(
  text: string,
  symbol: 'UnsavedName' | 'BufferName' = 'UnsavedName',
  occurrence: 'first' | 'last' = 'first',
) {
  const lines = EffectString.split('\n')(text);
  for (let index = 0; index < lines.length; index++) {
    const line = occurrence === 'first' ? index : lines.length - 1 - index;
    const character =
      occurrence === 'first'
        ? EffectString.indexOf(symbol)(lines[line])
        : EffectString.lastIndexOf(symbol)(lines[line]);
    if (character._tag === 'Some') return {line, character: character.value + 2};
  }
  throw new Error('Missing authored fixture symbol');
}

/** Fixed authored fixture operations, never caller-supplied results or assertions. */
/** Explicit observable startup, followed by the original first query; never a synthetic navigation warmup. */
export async function runProviderReadiness(
  input: ProviderInputs,
  project: string,
  sources: Record<string, string>,
  run: QualificationCli,
  client: Client,
  within: <A>(promise: Promise<A>, milliseconds: number) => Promise<A>,
  deadline: number,
  results: unknown[],
  buffer?: {file: string; text: string},
) {
  const request = {
    action: 'start',
    callerCwd: project,
    file: buffer?.file ?? join(project, EffectRecord.keys(sources)[1]),
    ...(buffer ? {view: {kind: 'buffer', text: buffer.text}} : {}),
    language: input.language,
    ...providerEnvironment(input),
  };
  const record: {
    operation: string;
    request: object;
    fullScenarioQualified: false;
    observations: unknown[];
    cancellation?: unknown;
  } = {
    operation: buffer ? 'explicit-owned-buffer-readiness' : 'explicit-saved-disk-readiness',
    request: buffer ? {...request, view: {kind: 'buffer', contentDigest: hash(buffer.text)}} : request,
    fullScenarioQualified: false,
    observations: [],
  };
  results.push(record);
  const start = Schema.decodeUnknownSync(SemanticReadinessResult, {onExcessProperty: 'error'})(
    (await run(['semantic', 'readiness', '--json'], request)).value,
  );
  record.observations.push(redactCapabilities(start));
  assert.ok(start.status === 'ok' && start.job, 'Explicit startup accepted a private job');
  const job = start.job;
  const call = async (action: 'status' | 'cancel', milliseconds: number) => {
    const response = await within(
      client.callTool(
        {name: 'semantic_readiness', arguments: {request: {action, callerCwd: project, job}, responseFormat: 'dual'}},
        undefined,
        {timeout: Math.max(1, milliseconds)},
      ),
      milliseconds,
    );
    assert.ok(
      !response.isError &&
        EffectArray.isArray(response.content) &&
        response.content.length === 1 &&
        isJsonObject(response.content[0]) &&
        response.content[0].type === 'text' &&
        typeof response.content[0].text === 'string',
      'One canonical readiness response',
    );
    return Schema.decodeUnknownSync(SemanticReadinessResult, {onExcessProperty: 'error'})(response.structuredContent);
  };
  let ready = false;
  try {
    let result = await call('status', Math.min(15000, deadline - Date.now()));
    for (;;) {
      record.observations.push(redactCapabilities(result));
      assert.ok(result.status === 'ok', 'Startup refused or lost its exact bound job');
      if (result.progress.state === 'ready') {
        assert.equal(result.progress.cleanup, 'retained', 'Real prepared session remains owned');
        ready = true;
        return job;
      }
      assert.ok(
        ['accepted', 'running'].includes(result.progress.state),
        'Startup terminal failure precedes navigation',
      );
      assert.ok(Date.now() < deadline, 'Complete case deadline expired during explicit startup');
      await within(new Promise<void>(resolve => setTimeout(resolve, 250)), deadline - Date.now());
      result = await call('status', Math.min(15000, deadline - Date.now()));
    }
  } finally {
    if (!ready) {
      try {
        record.cancellation = redactCapabilities(await call('cancel', 250));
      } catch {
        record.cancellation = {status: 'unknown', cleanup: 'unknown'};
      }
    }
  }
}

export async function runProviderNavigation(
  input: ProviderInputs,
  project: string,
  sources: Record<string, string>,
  run: QualificationCli,
  client: Client,
  within: <A>(promise: Promise<A>, milliseconds: number) => Promise<A>,
  deadline: number,
  results: unknown[],
) {
  const names = EffectRecord.keys(sources);
  const declaration = names[0],
    dependent = names[1];
  const queryMilliseconds = fixtureRequestMilliseconds(input.language);
  const request = {
    callerCwd: project,
    language: input.language,
    ...providerEnvironment(input),
    milliseconds: queryMilliseconds,
    maxBytes: 8192,
    maxItems: 32,
  };
  for (const operation of ['definition', 'references'] as const) {
    const selected = {
      ...request,
      file: join(project, operation === 'definition' ? dependent : declaration),
      operation,
      position: fixtureSymbolPosition(
        sources[operation === 'definition' ? dependent : declaration],
        'UnsavedName',
        operation === 'definition' ? 'last' : 'first',
      ),
    };
    const cli = await run(['semantic', 'query', '--json'], selected);
    const mcp = await within(
      client.callTool({name: 'semantic_query', arguments: {request: selected, responseFormat: 'dual'}}, undefined, {
        timeout: Math.max(1, Math.min(queryMilliseconds + 5000, deadline - Date.now())),
      }),
      deadline - Date.now(),
    );
    const canonical = cli.value;
    results.push({
      operation,
      request: selected,
      status: 'observed',
      fullScenarioQualified: false,
      cli: {pid: cli.pid, code: cli.code, stderr: cli.stderr},
      canonical: redactCapabilities(canonical),
      mcp: {isError: mcp.isError ?? false, canonical: redactCapabilities(mcp.structuredContent)},
    });
    assert.ok(
      isJsonObject(canonical) &&
        canonical.version === 1 &&
        canonical.status === 'ok' &&
        isJsonObject(canonical.evidence),
    );
    assert.ok(isDeepStrictEqual(canonical, mcp.structuredContent), 'Complete CLI/MCP evidence parity');
    assert.ok(
      !mcp.isError &&
        EffectArray.isArray(mcp.content) &&
        mcp.content.length === 1 &&
        isJsonObject(mcp.content[0]) &&
        mcp.content[0].type === 'text' &&
        typeof mcp.content[0].text === 'string',
    );
    assert.equal(
      mcp.content[0].text,
      formatSemanticAgentQuery(Schema.decodeUnknownSync(SemanticAgentQueryResult)(canonical)),
      'Compact MCP agent text parity',
    );
    assert.ok(
      operation === 'definition'
        ? checkProbeDefinition(sources, canonical.items, pathToFileURL(project).href)
        : checkProbeReferences(sources, canonical.items, pathToFileURL(project).href),
      `Exact fixture ${operation}`,
    );
  }
  return {status: 'passed', branches: results, fullScenarioQualified: false};
}

const Handle = Schema.Struct({id: digest, capability: digest, digest});
const Page = Schema.Struct({
  digest,
  offset: Schema.Finite,
  next: Schema.NullOr(Schema.Finite),
  chunkCount: Schema.Finite,
  chunks: Schema.Array(
    Schema.Struct({kind: Schema.String, text: Schema.String, target: Schema.optionalKey(Schema.NullOr(Schema.Finite))}),
  ),
});
const Prepared = Schema.Struct({
  status: Schema.Literal('ok'),
  applicable: Schema.Literal(false),
  writerAuthorityRequired: Schema.Literal(true),
  targetCount: Schema.Finite,
  handle: Handle,
  page: Page,
});
const Target = Schema.Struct({
  observation: Schema.Struct({uri: Schema.String, content: digest}),
  precondition: Schema.Struct({rawDigest: digest, sourceKind: Schema.String, physicalIdentity: Schema.String}),
});

async function verifyFixtureProposal(
  project: string,
  sources: Record<string, string>,
  expected: Record<string, string>,
  prepared: typeof Prepared.Type,
  status: (offset: number) => Promise<unknown>,
  action = false,
  onPage: (pages: number) => void = () => {},
) {
  let pages = 0;
  const chunks: (typeof Page.Type.chunks)[number][] = [];
  let page = prepared.page;
  for (;;) {
    assert.ok(
      page.digest === prepared.handle.digest &&
        page.offset === chunks.length &&
        page.chunkCount === prepared.page.chunkCount &&
        page.chunks.length > 0,
      'Stable proposal digest and contiguous pages',
    );
    chunks.push(...page.chunks);
    pages++;
    onPage(pages);
    assert.ok(pages <= 128 && Buffer.byteLength(JSON.stringify(chunks)) <= 1024 * 1024, 'Bounded complete preview');
    if (page.next === null) break;
    assert.ok(page.next === chunks.length && page.next > page.offset, 'Monotonic proposal continuation');
    const next = await status(page.next);
    assert.ok(
      isJsonObject(next) && next.status === 'ok' && next.applicable === false && next.writerAuthorityRequired === true,
      'Current read-only proposal continuation',
    );
    page = Schema.decodeUnknownSync(Page)(next.page);
  }
  assert.equal(chunks.length, page.chunkCount, 'All proposal chunks retrieved');
  const chunkText = (selected: readonly (typeof chunks)[number][]) =>
    EffectArray.join(
      EffectArray.map(selected, chunk => chunk.text),
      '',
    );
  const raw: unknown = JSON.parse(chunkText(EffectArray.filter(chunks, chunk => chunk.kind === 'manifest')));
  assert.ok(isJsonObject(raw) && EffectArray.isArray(raw.targets), 'Complete proposal manifest');
  const targets = Schema.decodeUnknownSync(Schema.Array(Target))(raw.targets);
  assert.equal(prepared.targetCount, targets.length, 'Exact complete proposal target count');
  if (action) {
    for (const chunk of chunks)
      assert.ok(
        chunk.kind === 'manifest'
          ? chunk.target == null
          : EffectArray.contains(['before', 'after'], chunk.kind) &&
              Number.isSafeInteger(chunk.target) &&
              chunk.target != null &&
              chunk.target >= 0 &&
              chunk.target < targets.length,
        'No foreign action chunk',
      );
  }
  const expectedUris = EffectArray.map(
    EffectRecord.keys(expected),
    name => pathToFileURL(join(project, name)).href,
  ).sort();
  const targetUris = EffectArray.map(targets, target => target.observation.uri);
  assert.equal(new Set(targetUris).size, targetUris.length, 'No duplicate proposal targets');
  let matches = isDeepStrictEqual(targetUris.sort(), expectedUris);
  if (!action) assert.ok(matches, 'Exact complete target identity set');
  const actionTargets: Record<string, unknown>[] = [];
  for (const [index, target] of targets.entries()) {
    const found = EffectArray.findFirst(
      EffectRecord.keys(sources),
      name => pathToFileURL(join(project, name)).href === target.observation.uri,
    );
    assert.ok(found._tag === 'Some', 'No foreign proposal target');
    const name = found.value;
    const beforeChunks = EffectArray.filter(chunks, chunk => chunk.target === index && chunk.kind === 'before');
    const afterChunks = EffectArray.filter(chunks, chunk => chunk.target === index && chunk.kind === 'after');
    assert.ok(beforeChunks.length && afterChunks.length, 'Complete proposal source chunks');
    const before = chunkText(beforeChunks),
      after = chunkText(afterChunks);
    assert.equal(before, sources[name], 'Complete original proposal bytes');
    if (!action) assert.equal(after, expected[name], 'Complete exact authored bytes');
    matches &&= after === expected[name];
    const identity = await lstat(join(project, name), {bigint: true});
    assert.ok(
      target.precondition.rawDigest === hash(before) &&
        target.observation.content === hash(before) &&
        target.precondition.sourceKind === 'disk' &&
        target.precondition.physicalIdentity === JSON.stringify([identity.dev.toString(), identity.ino.toString()]),
      'Exact raw-byte physical source preconditions',
    );
    if (action) {
      const entry: unknown = raw.targets[index];
      assert.ok(isJsonObject(entry) && !('beforeText' in entry) && !('afterText' in entry), 'Paged action target');
      actionTargets.push({...entry, beforeText: before, afterText: after});
    }
  }
  if (action) {
    const proposal = createSemanticProposal({...raw, targets: actionTargets, digest: prepared.handle.digest}, hash);
    assert.ok(
      proposal.version === 2 && proposal.qualification === 'qualified-text-only',
      'Qualified V2 action preview',
    );
  }
  return {pages, matches};
}

/** The independent expected before/after bytes cover every provider-returned target and operation. */
export async function runProviderPreview(
  input: ProviderInputs,
  project: string,
  sources: Record<string, string>,
  run: QualificationCli,
  client: Client,
  within: <A>(promise: Promise<A>, milliseconds: number) => Promise<A>,
  deadline: number,
  results: unknown[],
) {
  const declaration = EffectRecord.keys(sources)[0];
  const position = fixtureSymbolPosition(sources[declaration]);
  const changeMilliseconds = fixtureRequestMilliseconds(input.language);
  const common = {version: 1, callerCwd: project, milliseconds: changeMilliseconds, maxBytes: 8192};
  const mcpChange = async (action: 'status' | 'preflight' | 'apply', request: object) => {
    const response = await within(
      client.callTool({name: 'semantic_change_' + action, arguments: {request: {...common, ...request}}}, undefined, {
        timeout: Math.max(1, Math.min(changeMilliseconds + 5000, deadline - Date.now())),
      }),
      deadline - Date.now(),
    );
    assert.ok(
      !response.isError &&
        EffectArray.isArray(response.content) &&
        response.content.length === 1 &&
        isJsonObject(response.content[0]) &&
        typeof response.content[0].text === 'string',
      'One canonical change page',
    );
    const value: unknown = JSON.parse(response.content[0].text);
    assert.ok(isDeepStrictEqual(value, response.structuredContent), 'Complete MCP change canonical parity');
    return value;
  };
  const {milliseconds, ...prepareRequest} = common;
  const selected = {
    ...prepareRequest,
    ...(input.language === 'java' ? {} : {milliseconds}),
    operation: 'rename',
    language: input.language,
    file: join(project, declaration),
    position,
    newName: 'RenamedName',
    ...providerEnvironment(input),
  };
  const cli = await run(['semantic', 'change', 'prepare', '--json'], selected);
  const record = {
    operation: 'complete-rename-preview',
    status: 'observed',
    fullScenarioQualified: false,
    prepared: redactCapabilities(cli.value),
    pages: 0,
  };
  results.push(record);
  const prepared = Schema.decodeUnknownSync(Prepared)(cli.value);
  assert.equal(prepared.targetCount, EffectRecord.keys(sources).length, 'Every fixture file in complete proposal');
  await verifyFixtureProposal(
    project,
    sources,
    EffectRecord.fromEntries(
      EffectArray.map(EffectRecord.toEntries(sources), ([name, text]) => [
        name,
        EffectString.replaceAll('UnsavedName', 'RenamedName')(text),
      ]),
    ),
    prepared,
    offset => mcpChange('status', {handle: prepared.handle, offset}),
    false,
    pages => {
      record.pages = pages;
    },
  );
  const statusStarted = Date.now();
  const cliStatus = await run(['semantic', 'change', 'status', '--json'], {
    ...common,
    handle: prepared.handle,
    offset: 0,
  });
  const mcpStatus = await mcpChange('status', {handle: prepared.handle, offset: 0});
  results.push({
    operation: 'proposal-status-parity',
    status: 'observed',
    fullScenarioQualified: false,
    cli: redactCapabilities(cliStatus.value),
    mcp: redactCapabilities(mcpStatus),
  });
  assert.ok(
    checkProposalStatusTransportParity(cliStatus.value, mcpStatus, statusStarted, Date.now()),
    'Same retained proposal across actual CLI/MCP with bounded ordered check timestamps',
  );
  const preflight = await mcpChange('preflight', {handle: prepared.handle});
  results.push({
    operation: 'unapplied-preflight',
    status: 'observed',
    fullScenarioQualified: false,
    result: redactCapabilities(preflight),
  });
  assert.ok(
    isJsonObject(preflight) &&
      preflight.status === 'ok' &&
      preflight.applicable === false &&
      preflight.writerAuthorityRequired === true,
    'Preflight does not grant writer authority',
  );
  const unauthorized = await mcpChange('apply', {
    handle: prepared.handle,
  });
  results.push({
    operation: 'read-capability-cannot-authorize-write',
    status: 'observed',
    fullScenarioQualified: false,
    result: redactCapabilities(unauthorized),
  });
  assert.ok(
    isJsonObject(unauthorized) && unauthorized.status === 'invalid-request' && unauthorized.applicable === false,
    'Read capability cannot authorize source writes',
  );
  record.status = 'passed';
  return prepared;
}

const actionChoiceFields = {
  choiceHandle: digest,
  title: Schema.String,
  kind: FixtureActionKind,
  command: Schema.Literal(false),
};
const Choice = Schema.Struct({
  ...actionChoiceFields,
  qualified: Schema.Literal(true),
  disabled: Schema.Null,
  blocker: Schema.Null,
});
const JavaSettingsChoice = Schema.Struct({
  ...actionChoiceFields,
  title: Schema.Literal('Ignore compiler problem(s)'),
  kind: Schema.Literal('quickfix'),
  qualified: Schema.Literal(false),
  disabled: Schema.Literal('This complete action requires an unqualified source or resource operation'),
  blocker: Schema.Literal('disabled'),
});
const DisabledJavaSettingsSelection = Schema.Struct({
  status: Schema.Literal('unsupported'),
  reason: Schema.Literal('disabled'),
  applicable: Schema.Literal(false),
  writerAuthorityRequired: Schema.Literal(true),
  choices: Schema.Array(Schema.Union([Choice, JavaSettingsChoice])).check(
    Schema.isMaxLength(semanticActionChoiceLimits.maxChoices),
  ),
  supportedAlternatives: Schema.optionalKey(
    Schema.Struct({
      qualifiedInline: Schema.Array(Choice).check(Schema.isMaxLength(semanticActionChoiceLimits.maxChoices)),
    }),
  ),
});

export function assertDisabledJavaSettingsSelection(value: unknown) {
  const refusal = Schema.decodeUnknownSync(DisabledJavaSettingsSelection)(value);
  const previewCount = refusal.choices.length + (refusal.supportedAlternatives?.qualifiedInline.length ?? 0);
  // Each decoded preview contributes one required choiceHandle at its declared path.
  assert.ok(
    isJsonObject(value) &&
      !('handle' in value) &&
      !('page' in value) &&
      !('writer' in value) &&
      protocolCapabilities(value).length === previewCount,
    'Disabled Java settings choice must refuse selection without a proposal',
  );
}

/** The product returns the complete bounded listing or refuses it. */
export function readFixtureActionListing(
  value: unknown,
  kind: FixtureActionKind = 'quickfix',
  requireJavaSettings = false,
) {
  const listing = Schema.decodeUnknownSync(
    Schema.Struct({
      status: Schema.Literal('choices'),
      applicable: Schema.Literal(false),
      writerAuthorityRequired: Schema.Literal(true),
      choices: Schema.Array(requireJavaSettings ? Schema.Union([Choice, JavaSettingsChoice]) : Choice).check(
        Schema.isBetweenLength(1, semanticActionChoiceLimits.maxChoices),
      ),
      observation: Schema.Struct({uri: Schema.String, content: digest}),
    }),
  )(value);
  assert.ok(
    EffectArray.every(listing.choices, choice => choice.kind === kind),
    'Unexpected action choice kind',
  );
  assert.equal(new Set(EffectArray.map(listing.choices, choice => choice.choiceHandle)).size, listing.choices.length);
  if (requireJavaSettings)
    assert.equal(
      EffectArray.filter(listing.choices, choice => !choice.qualified).length,
      1,
      'One disabled Java settings choice',
    );
  return listing;
}

/** Separate CLI/MCP retained capabilities; compare authored semantics, never borrow another client's choice. */
export async function runProviderActionPreview(
  input: ProviderInputs,
  project: string,
  sources: Record<string, string>,
  action: AuthoredActionFixture,
  run: QualificationCli,
  client: Client,
  within: <A>(promise: Promise<A>, milliseconds: number) => Promise<A>,
  deadline: number,
  results: unknown[],
) {
  assert.equal(sources[action.file], action.before, 'Authored action before bytes were sealed before engine use');
  const file = join(project, action.file),
    uri = pathToFileURL(file).href;
  const common = {version: 1, callerCwd: project, milliseconds: 10000, maxBytes: 8192};
  const javaAction = input.language === 'java';
  const actionMilliseconds = javaAction ? semanticAgentChangeLimits.javaDefaultMilliseconds : common.milliseconds;
  const unchanged = async () => {
    for (const [name, text] of EffectRecord.toEntries(sources))
      assert.equal(await readFile(join(project, name), 'utf8'), text, 'Action reads/preparation must not mutate disk');
  };
  const callMcp = async (name: string, request: object) => {
    const transportMilliseconds =
      name === 'semantic_change_prepare' || name === 'semantic_query' ? actionMilliseconds + 5000 : 15000;
    const response = await within(
      client.callTool(
        {name, arguments: {request, ...(name === 'semantic_query' ? {responseFormat: 'dual'} : {})}},
        undefined,
        {
          timeout: Math.max(1, Math.min(transportMilliseconds, deadline - Date.now())),
        },
      ),
      deadline - Date.now(),
    );
    assert.ok(
      !response.isError &&
        EffectArray.isArray(response.content) &&
        response.content.length === 1 &&
        isJsonObject(response.content[0]) &&
        typeof response.content[0].text === 'string',
      'Canonical MCP action response',
    );
    // semantic_query text is compact agent lines; change tools still print the canonical JSON as text.
    const value: unknown = response.structuredContent;
    if (name !== 'semantic_query')
      assert.ok(isDeepStrictEqual(JSON.parse(response.content[0].text), value), 'MCP action text/canonical parity');
    return value;
  };
  const record = {
    operation: 'public-action-preview',
    actionCase: action.id,
    status: 'observing',
    fullScenarioQualified: false,
    clients: [] as unknown[],
  };
  results.push(record);
  let cliPrepared: typeof Prepared.Type | undefined;
  let cliSelection: unknown;
  for (const channel of ['cli', 'mcp'] as const) {
    const query = {
      callerCwd: project,
      milliseconds: actionMilliseconds,
      maxBytes: 8192,
      language: input.language,
      file,
      ...providerEnvironment(input),
      operation: 'diagnostics',
      maxItems: 32,
    };
    const diagnostics =
      channel === 'cli'
        ? (await run(['semantic', 'query', '--json'], query)).value
        : await callMcp('semantic_query', query);
    record.clients.push({channel, stage: 'diagnostics', result: redactCapabilities(diagnostics)});
    const snapshot = Schema.decodeUnknownSync(
      Schema.Struct({
        status: Schema.Literal('ok'),
        next: Schema.Null,
        evidence: Schema.Struct({observation: Schema.Struct({uri: Schema.String, content: digest})}),
        items: Schema.Array(
          Schema.Struct({
            id: digest,
            range: Schema.Struct({
              start: Schema.Struct({line: Schema.Finite, character: Schema.Finite}),
              end: Schema.Struct({line: Schema.Finite, character: Schema.Finite}),
            }),
          }),
        ),
      }),
    )(diagnostics);
    assert.equal(snapshot.evidence.observation.uri, uri, 'Diagnostic target identity');
    assert.equal(snapshot.evidence.observation.content, hash(action.before), 'Current authored diagnostic bytes');
    const point = {line: action.line, character: 0};
    let range = {start: point, end: point};
    let diagnosticIds: string[] | undefined;
    if (action.kind === 'quickfix') {
      const matches = EffectArray.filter(snapshot.items, item => item.range.start.line === action.line);
      assert.equal(matches.length, 1, 'One exact authored-line diagnostic, no arbitrary fallback');
      range = matches[0].range;
      diagnosticIds = [matches[0].id];
    }
    const request = {
      ...common,
      milliseconds: actionMilliseconds,
      language: input.language,
      file,
      ...providerEnvironment(input),
      operation: 'code-action',
      position: range.start,
      range,
      only: [action.kind],
      ...(diagnosticIds ? {diagnosticIds} : {}),
    };
    const prepare = async (body: object) =>
      channel === 'cli'
        ? (await run(['semantic', 'change', 'prepare', '--json'], body)).value
        : callMcp('semantic_change_prepare', body);
    const listed = await prepare(request);
    record.clients.push({channel, stage: 'listing', result: redactCapabilities(listed)});
    const listing = readFixtureActionListing(listed, action.kind, javaAction);
    assert.equal(listing.observation.uri, uri, 'Action listing exact target');
    assert.equal(listing.observation.content, hash(action.before), 'Action listing exact source');
    await unchanged();
    let match:
      {choice: typeof Choice.Type; selected: unknown; prepared: typeof Prepared.Type; pages: number} | undefined;
    for (const choice of listing.choices) {
      const selected = await prepare({...request, choiceHandle: choice.choiceHandle});
      if (!choice.qualified) {
        record.clients.push({channel, stage: 'disabled-settings-selection', result: redactCapabilities(selected)});
        assertDisabledJavaSettingsSelection(selected);
        await unchanged();
        continue;
      }
      const prepared = Schema.decodeUnknownSync(Prepared)(selected);
      const status = async (offset: number) =>
        channel === 'cli'
          ? (await run(['semantic', 'change', 'status', '--json'], {...common, handle: prepared.handle, offset})).value
          : callMcp('semantic_change_status', {...common, handle: prepared.handle, offset});
      const preview = await verifyFixtureProposal(
        project,
        sources,
        {[action.file]: action.after},
        prepared,
        status,
        true,
      );
      await unchanged();
      if (preview.matches) {
        assert.ok(!match, 'More than one action matches the complete authored preview');
        match = {choice, selected, prepared, pages: preview.pages};
      }
    }
    assert.ok(match, 'No action matches the complete authored preview');
    const {choice, selected, prepared, pages} = match;
    const semantics = {
      range,
      only: request.only,
      title: choice.title,
      kind: choice.kind,
      qualified: choice.qualified,
      disabled: choice.disabled,
      command: choice.command,
      blocker: choice.blocker,
    };
    if (channel === 'cli') cliSelection = semantics;
    else assert.ok(isDeepStrictEqual(semantics, cliSelection), 'CLI/MCP selected action/query semantic parity');
    record.clients.push({channel, stage: 'selected-proposal', result: redactCapabilities(selected)});
    const preflight =
      channel === 'cli'
        ? (await run(['semantic', 'change', 'preflight', '--json'], {...common, handle: prepared.handle})).value
        : await callMcp('semantic_change_preflight', {...common, handle: prepared.handle});
    record.clients.push({channel, stage: 'preflight', pages, result: redactCapabilities(preflight)});
    assert.ok(
      isJsonObject(preflight) &&
        preflight.status === 'ok' &&
        preflight.applicable === false &&
        preflight.writerAuthorityRequired === true,
      'Action preflight requires separate writer authority',
    );
    const denied =
      channel === 'cli'
        ? (await run(['semantic', 'change', 'apply', '--json'], {...common, handle: prepared.handle})).value
        : await callMcp('semantic_change_apply', {...common, handle: prepared.handle});
    record.clients.push({channel, stage: 'unauthorized-application', result: redactCapabilities(denied)});
    assert.ok(
      isJsonObject(denied) && denied.status === 'invalid-request' && denied.applicable === false,
      'Action read capability cannot authorize a write',
    );
    await unchanged();
    if (channel === 'cli') cliPrepared = prepared;
  }
  assert.ok(cliPrepared, 'CLI-selected proposal for local writer admission');
  record.status = 'passed';
  return cliPrepared;
}

/** Volatile owned buffers must preserve disk and reject stale document versions without an editor integration. */
export async function runOwnedBufferFixture(
  input: ProviderInputs,
  project: string,
  sources: Record<string, string>,
  run: QualificationCli,
  client: Client,
  within: <A>(promise: Promise<A>, milliseconds: number) => Promise<A>,
  deadline: number,
  results: unknown[],
) {
  const declaration = EffectRecord.keys(sources)[0];
  const text = EffectString.replaceAll('UnsavedName', 'BufferName')(sources[declaration]);
  const common = {callerCwd: project, milliseconds: 10000};
  const startup = await runProviderReadiness(input, project, sources, run, client, within, deadline, results, {
    file: join(project, declaration),
    text,
  });
  const opened = await run(['semantic', 'view', '--json'], {
    ...common,
    action: 'open',
    startup,
    file: join(project, declaration),
    language: input.language,
    text,
    ...providerEnvironment(input),
  });
  results.push({
    operation: 'owned-buffer-open',
    fullScenarioQualified: false,
    result: redactCapabilities(opened.value),
  });
  if (!isJsonObject(opened.value) || opened.value.status !== 'ok') {
    const cancelled = await within(
      client.callTool(
        {name: 'semantic_readiness', arguments: {request: {action: 'cancel', callerCwd: project, job: startup}}},
        undefined,
        {timeout: 250},
      ),
      250,
    ).catch(() => ({status: 'unknown', cleanup: 'unknown'}));
    results.push({operation: 'owned-buffer-startup-cancel', result: redactCapabilities(cancelled)});
  }
  assert.ok(isJsonObject(opened.value) && opened.value.status === 'ok', 'Explicit owned buffer opens');
  const handle = Schema.decodeUnknownSync(Schema.Struct({id: digest, capability: digest}))(opened.value.handle);
  const query = {
    callerCwd: project,
    language: input.language,
    file: join(project, declaration),
    operation: 'symbols',
    view: {kind: 'buffer', handle, documentVersion: 1},
    milliseconds: fixtureRequestMilliseconds(input.language),
    maxBytes: 8192,
    maxItems: 32,
    ...providerEnvironment(input),
  };
  let stage: 'symbols' | 'preview' | 'disk-conservation' | 'version-update' | 'stale-version' = 'symbols';
  let primaryFailed = false;
  try {
    const cli = await run(['semantic', 'query', '--json'], query);
    const response = await within(
      client.callTool({name: 'semantic_query', arguments: {request: query, responseFormat: 'dual'}}, undefined, {
        timeout: Math.max(1, Math.min(query.milliseconds + 5000, deadline - Date.now())),
      }),
      deadline - Date.now(),
    );
    results.push({
      operation: 'owned-buffer-symbols',
      fullScenarioQualified: false,
      canonical: redactCapabilities(cli.value),
      mcp: redactCapabilities(response.structuredContent),
    });
    assert.ok(
      isJsonObject(cli.value) &&
        cli.value.status === 'ok' &&
        isJsonObject(cli.value.evidence) &&
        isJsonObject(cli.value.evidence.observation),
      'Owned buffer query has current evidence',
    );
    assert.ok(
      cli.value.evidence.observation.content === hash(text) && cli.value.evidence.observation.documentVersion === 1,
      'Exact unsaved byte/version evidence',
    );
    assert.ok(
      EffectArray.isArray(cli.value.items) &&
        EffectArray.some(cli.value.items, item => isJsonObject(item) && item.name === 'BufferName'),
      'Compiler sees exact unsaved symbol',
    );
    assert.ok(isDeepStrictEqual(cli.value, response.structuredContent), 'Owned buffer CLI/MCP evidence parity');
    stage = 'preview';
    const position = fixtureSymbolPosition(text, 'BufferName');
    const preview = await run(['semantic', 'change', 'prepare', '--json'], {
      version: 1,
      ...common,
      milliseconds: fixtureRequestMilliseconds(input.language),
      file: join(project, declaration),
      language: input.language,
      operation: 'rename',
      position,
      newName: 'BufferRenamed',
      view: query.view,
      ...providerEnvironment(input),
    });
    results.push({
      operation: input.language === 'java' ? 'owned-buffer-mutation-refusal' : 'owned-buffer-unapplied-preview',
      fullScenarioQualified: false,
      result: redactCapabilities(preview.value),
    });
    assert.ok(
      isJsonObject(preview.value) &&
        preview.value.applicable === false &&
        preview.value.writerAuthorityRequired === true,
      'Buffer preview cannot become an immediate disk mutation',
    );
    if (input.language === 'java') {
      assert.ok(
        isJsonObject(preview.value) &&
          ['unsupported', 'unavailable', 'stale', 'conflict'].includes(String(preview.value.status)) &&
          preview.value.handle === undefined &&
          preview.value.writer === undefined &&
          protocolCapabilities(preview.value).length === 0,
        'Java owned overlay mutation must refuse without a proposal or writer capability',
      );
    }
    stage = 'disk-conservation';
    for (const [name, bytes] of EffectRecord.toEntries(sources))
      assert.equal(await readFile(join(project, name), 'utf8'), bytes, 'Unsaved owner never rewrites disk');
    stage = 'version-update';
    const updated = await run(['semantic', 'view', '--json'], {
      ...common,
      action: 'update',
      handle,
      expectedVersion: 1,
      text: text + '// owned-version-2\r\n',
    });
    results.push({
      operation: 'owned-buffer-version-update',
      fullScenarioQualified: false,
      result: redactCapabilities(updated.value),
    });
    assert.ok(
      isJsonObject(updated.value) &&
        updated.value.status === 'ok' &&
        isJsonObject(updated.value.observation) &&
        updated.value.observation.documentVersion === 2,
      'Version update acknowledged',
    );
    stage = 'stale-version';
    const stale = await run(['semantic', 'query', '--json'], query);
    results.push({
      operation: 'stale-buffer-version-refusal',
      fullScenarioQualified: false,
      result: redactCapabilities(stale.value),
    });
    assert.ok(
      isJsonObject(stale.value) && ['stale', 'conflict'].includes(String(stale.value.status)),
      'Earlier buffer version must not be silently rebound',
    );
  } catch (cause) {
    primaryFailed = true;
    results.push({operation: 'owned-buffer-failure', stage, fullScenarioQualified: false});
    throw cause;
  } finally {
    await run(['semantic', 'view', '--json'], {...common, action: 'close', handle})
      .then(closed => {
        results.push({
          operation: 'owned-buffer-close',
          fullScenarioQualified: false,
          result: redactCapabilities(closed.value),
        });
        assert.ok(isJsonObject(closed.value) && closed.value.status === 'ok', 'Only our buffer handle closed');
      })
      .catch(cause => {
        results.push({operation: 'owned-buffer-close-failure', fullScenarioQualified: false, cleanup: 'unknown'});
        if (!primaryFailed) return Promise.reject(cause);
      });
  }
}
