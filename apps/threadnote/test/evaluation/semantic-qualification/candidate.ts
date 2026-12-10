import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {Array as EffectArray, Record as EffectRecord, Schema, String as EffectString} from 'effect';
import {isJsonObject} from '@threadnote/platform/json';
import {javaRuntimePinsForHost} from '../../../src/semantic/providers/java_runtime.js';
import {JavaPreparationDiagnostic, LspFault} from '../../../src/semantic/lsp_transport.js';
import {
  runtimeAssertPrivateWriterDirectoryCurrent,
  runtimeClosePrivateWriterDirectory,
  runtimeNativePlatformTarget,
  runtimeOpenPrivateWriterChild,
  runtimeProvisionPrivateWriterDirectory,
  runtimeReadStableOsUserIdentity,
  RuntimeWriterFault,
  type RuntimePrivateWriterDirectory,
} from '@threadnote/platform/system';
import {BUN_STANDALONE_TARGETS} from '../../../../../scripts/release-targets.js';
import {createHash, randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp, mkdir, writeFile, readFile, realpath, readdir, rm, lstat} from 'node:fs/promises';
import {tmpdir, release} from 'node:os';
import {dirname, isAbsolute, join, resolve, relative} from 'node:path';
import {parseArgs} from 'node:util';
import {pathToFileURL, fileURLToPath} from 'node:url';
import {observeCandidateCli, observeCandidateTransport} from './transport-lifecycle.js';
import {installProbeSignalCleanup} from '../../../../../tools/semantic/semantic_probe_process.js';
import {qualificationInventory} from './inventory.js';
import {
  readProviderInputs,
  ProviderInputs,
  assertProviderFixtureBranch,
  selectedFixture,
  providerCatalog,
  runProviderNavigation,
  runProviderReadiness,
  runOwnedBufferFixture,
  runProviderPreview,
  runProviderActionPreview,
  fixtureRequestMilliseconds,
  redactCapabilities,
  protocolCapabilities,
  type JavaCandidateImportAuthority,
  type QualificationCli,
} from './provider-fixture.js';
import {runContextFixture} from './context-fixture.js';
import {
  NAVIGATION_ANSWERS_SOURCE_PATHS,
  navigationAnswersProject,
  readNavigationAnswersManifest,
  runNavigationAnswers,
} from './navigation-answers-fixture.js';
import {runProviderApplication, type WriterFixtureRecord} from './writer-fixture.js';
import {captureFixtureProviderWitness, shutdownFixtureProviders} from './provider-shutdown.js';
import {checkMissingProfileTransportParity} from './transport-oracle.js';

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const gitId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u));
export const Candidate = Schema.Struct({
  binary: Schema.String,
  binarySha256: digest,
  releaseSha256: digest,
  sourceCommit: gitId,
  sourceTree: gitId,
});

const CandidateRelease = Schema.Struct({
  version: Schema.String,
  runtime: Schema.String,
  target: Schema.String,
  sourceIdentity: Schema.optionalKey(
    Schema.Struct({
      version: Schema.Literal(1),
      commit: gitId,
      tree: gitId,
      bun: Schema.String.check(Schema.isMinLength(1)),
      target: Schema.String,
    }),
  ),
});

/** Use the build identity when present. Only legacy metadata may use the local version suffix. */
export function verifyCandidateRelease(
  input: unknown,
  candidate: Pick<typeof Candidate.Type, 'sourceCommit' | 'sourceTree'>,
) {
  const release = Schema.decodeUnknownSync(CandidateRelease)(input);
  const identity = release.sourceIdentity;
  const matches = identity
    ? identity.commit === candidate.sourceCommit &&
      identity.tree === candidate.sourceTree &&
      identity.target === release.target &&
      `bun-${identity.bun}` === release.runtime
    : EffectString.endsWith(`.g${candidate.sourceCommit}`)(release.version);
  if (!matches) throw new Error('Candidate source/release binding mismatch');
  return release;
}

/** Compare exact release identities; unknown libc/CPU and non-baseline aliases cannot qualify a host. */
export function candidateTargetMatchesHost(target: string, nativeHostTarget: string | undefined): boolean {
  return (
    nativeHostTarget !== undefined &&
    EffectArray.some(
      BUN_STANDALONE_TARGETS,
      releaseTarget => releaseTarget === target && releaseTarget === `bun-${nativeHostTarget}`,
    )
  );
}
const execute = promisify(execFile);
const repository = new URL('../../../../../', import.meta.url);
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** All tracked caller and production bytes must belong to the actual clean candidate HEAD. */
async function assertExactCandidateCheckout(candidate: typeof Candidate.Type) {
  const identity = await execute('git', ['show', '-s', '--format=%H%n%T', 'HEAD'], {
    cwd: repository,
    maxBuffer: 4096,
    timeout: 5000,
  });
  if (EffectString.trim(identity.stdout) !== candidate.sourceCommit + '\n' + candidate.sourceTree)
    throw new Error('Candidate requires actual current exact HEAD/tree');
  const status = await execute('git', ['status', '--porcelain=v1', '--untracked-files=all'], {
    cwd: repository,
    maxBuffer: 65536,
    timeout: 5000,
  });
  if (EffectString.trim(status.stdout)) throw new Error('Candidate requires clean source and harness');
}

/** Byte bindings constrain the existing metadata handoff; they never select a cleanup policy. */
export async function candidateDispatchInputBinding(arguments_: readonly string[]) {
  const {values} = candidateArguments(arguments_);
  if (!values['candidate-manifest']) return undefined;
  return {
    candidateSha256: hash(await readFile(values['candidate-manifest'])),
    ...(values['provider-inputs'] ? {providerSha256: hash(await readFile(values['provider-inputs']))} : {}),
  };
}
async function assertDispatchInputBinding(manifestPath: string, providerInputsPath?: string) {
  const raw = process.env.THREADNOTE_QUALIFICATION_INPUT_BINDING;
  if (raw === undefined) return; // Direct source entry still performs complete source/payload/SDK qualification.
  const binding = Schema.decodeUnknownSync(
    Schema.Struct({candidateSha256: digest, providerSha256: Schema.optional(digest)}),
    {onExcessProperty: 'error'},
  )(JSON.parse(raw));
  if (
    hash(await readFile(manifestPath)) !== binding.candidateSha256 ||
    (providerInputsPath === undefined
      ? binding.providerSha256 !== undefined
      : hash(await readFile(providerInputsPath)) !== binding.providerSha256)
  )
    throw new Error('Candidate metadata changed across dispatcher handoff');
}

interface JavaCandidateTiming {
  readonly gradle: boolean;
  readonly workMilliseconds: number;
  readonly dispatcherSignalMilliseconds: number;
  readonly candidateMilliseconds?: number;
  readonly dispatcherMilliseconds?: number;
  readonly childJoinMilliseconds?: number;
}

/** Finite source-selected timing. Provider JSON and argv supply no deadline. */
export async function verifiedJavaCandidateTiming(
  arguments_: readonly string[],
): Promise<JavaCandidateTiming | undefined> {
  try {
    const {values} = candidateArguments(arguments_);
    if (
      values.inventory ||
      !values['candidate-manifest'] ||
      !values['provider-inputs'] ||
      !values['writer-fixture'] ||
      !values.output
    )
      return undefined;
    const rawBytes = await readFile(values['provider-inputs']);
    const raw = Schema.decodeUnknownSync(ProviderInputs, {onExcessProperty: 'error'})(JSON.parse(rawBytes.toString()));
    if (raw.language !== 'java') return undefined;
    const host = runtimeNativePlatformTarget();
    const gradle = raw.gradle !== undefined;
    if (!gradle && (values['action-fixture'] || (host !== 'windows-x64-baseline' && host !== 'windows-arm64')))
      return undefined;
    const pins = javaRuntimePinsForHost();
    if (
      !pins ||
      raw.serverTreeDigest !== pins.serverTreeDigest ||
      raw.runtimeSdkDigest !== pins.runtimeSdkDigest ||
      raw.projectSdkDigest !== pins.projectSdkDigest
    )
      return undefined;
    const candidate = Schema.decodeUnknownSync(Candidate, {onExcessProperty: 'error'})(
      JSON.parse(await readFile(values['candidate-manifest'], 'utf8')),
    );
    if (!isAbsolute(candidate.binary)) return undefined;
    await assertExactCandidateCheckout(candidate);
    const releaseBytes = await readFile(join(dirname(candidate.binary), 'release.json'));
    if (
      hash(await readFile(candidate.binary)) !== candidate.binarySha256 ||
      hash(releaseBytes) !== candidate.releaseSha256
    )
      return undefined;
    const release = verifyCandidateRelease(JSON.parse(releaseBytes.toString()), candidate);
    if (!candidateTargetMatchesHost(release.target, host)) return undefined;
    const verified = await readProviderInputs(values['provider-inputs']);
    if (
      verified.manifestSha256 !== hash(rawBytes) ||
      verified.input.language !== 'java' ||
      (verified.input.gradle !== undefined) !== gradle
    )
      return undefined;
    await assertExactCandidateCheckout(candidate);
    if (!gradle)
      return Object.freeze({
        gradle,
        workMilliseconds: 240000,
        dispatcherSignalMilliseconds: 270000,
      });
    return Object.freeze({
      gradle,
      workMilliseconds: 960000,
      dispatcherSignalMilliseconds: 1010000,
      candidateMilliseconds: 40000,
      dispatcherMilliseconds: 45000,
      childJoinMilliseconds: 40000,
    } as const);
  } catch {
    return undefined; // Apply the original defaults when verification fails.
  }
}

/** Project only the closed production fault code; preserve existing unexpected-error behavior. */
export const candidateFailure = (error: unknown) =>
  Schema.is(LspFault)(error) && Schema.is(LspFault.fields.code)(error.code)
    ? 'Semantic provider fault: ' + error.code
    : process.platform === 'win32' && Schema.is(RuntimeWriterFault)(error)
      ? 'Windows native writer fault: ' + error.reason
      : error instanceof Error
        ? error.message
        : 'Unknown failure';
/** Fixture diagnostics only: source coordinates never attest admission, operation success or ownership. */
export function candidateFailureEvidence(error: unknown, sourceHashes: Readonly<Record<string, string>> = {}) {
  if (!Schema.is(LspFault)(error) || !Schema.is(LspFault.fields.code)(error.code)) return undefined;
  try {
    const sources = new Map<string, string>();
    for (const [file, digest] of EffectRecord.toEntries(sourceHashes)) {
      if (!/^[a-f0-9]{64}$/u.test(digest)) continue;
      const absolute = fileURLToPath(new URL(file, import.meta.url));
      const path = EffectString.replaceAll('\\', '/')(relative(fileURLToPath(repository), absolute));
      if (isAbsolute(path) || path === '..' || EffectString.startsWith('../')(path)) continue;
      if (EffectString.endsWith('.ts')(path) && !EffectString.startsWith('node_modules/')(path))
        sources.set(absolute, path);
    }
    const frames: {path: string; line: number; column: number}[] = [];
    // 4096 UTF-16 units occupy at most 16 KiB in UTF-8; never scan an unbounded stack.
    const stack = typeof error.stack === 'string' ? EffectString.slice(0, 4096)(error.stack) : '';
    for (const line of EffectString.split('\n')(stack)) {
      const match = /^\s+at (?:[^()\r\n]{0,256} \()?(.+):([1-9][0-9]{0,6}):([1-9][0-9]{0,6})\)?$/u.exec(line);
      if (!match) continue;
      const path = sources.get(match[1]);
      if (!path) continue;
      frames.push({path, line: Number(match[2]), column: Number(match[3])});
      if (frames.length === 4) break;
    }
    const context = error.preparationDiagnostic;
    const relativePath = context?.relativePath;
    const diagnostic = {
      reason: context?.reason,
      entryType: context !== undefined && 'entryType' in context ? context.entryType : undefined,
      ...(relativePath === undefined ? {} : {relativePath}),
    };
    return {
      code: error.code,
      sourceFrames: frames,
      ...(error.code === 'prerequisite' && Schema.is(JavaPreparationDiagnostic)(diagnostic)
        ? {
            preparationDiagnostic: {
              reason: diagnostic.reason,
              entryType: diagnostic.entryType,
              ...(diagnostic.relativePath === undefined ? {} : {relativePath: diagnostic.relativePath}),
            },
          }
        : {}),
    };
  } catch {
    return undefined; // Diagnostic projection must never replace the original failure.
  }
}
/** Install rejection ownership immediately, even when transport shutdown must finish before consuming the receipt. */
export const settleProviderShutdown = (pending: ReturnType<typeof shutdownFixtureProviders>) =>
  pending.then(
    value => ({status: 'observed' as const, value}),
    (error: unknown) => ({status: 'unknown' as const, reason: candidateFailure(error)}),
  );
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isJsonObject(error) && error.code === 'ESRCH') return false;
    if (isJsonObject(error) && error.code === 'EPERM') return true;
    throw error;
  }
};
const within = async <A>(promise: Promise<A>, milliseconds: number): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Deadline')), Math.max(1, milliseconds));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
const streamText = async (stream: ReadableStream<Uint8Array>, capacity: number) => {
  let bytes = 0,
    text = '';
  const decoder = new TextDecoder('utf-8', {fatal: true});
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > capacity) throw new Error('Output capacity exceeded');
    text += decoder.decode(chunk, {stream: true});
  }
  return text + decoder.decode();
};
interface SmokeReport {
  schemaVersion: number;
  kind: string;
  status: 'passed' | 'failed';
  scenario: string;
  branch: string;
  fullScenarioQualified: false;
  cost: {modelCalls: number; providerLaunches: number | null; downloads: number};
  candidate?: unknown;
  sourceHashes?: Record<string, string>;
  sourceResult?: unknown;
  releaseGate?: ReturnType<typeof qualificationInventory>;
  provider: {started: boolean | null; artifact: unknown; runtime: unknown};
  providerChecks?: unknown;
  operations?: unknown[];
  writerRecords?: WriterFixtureRecord[];
  harnessSha256?: string;
  manifestSha256?: string;
  fixture?: unknown;
  request?: unknown;
  environment?: unknown;
  cli?: unknown;
  mcp?: unknown;
  homeInventory?: string[];
  failure?: string;
  failureEvidence?: ReturnType<typeof candidateFailureEvidence>;
  checks?: unknown;
  elapsedMilliseconds?: number;
  cleanup: {
    mcpCloseObserved?: boolean;
    mcpCloseCompleted?: boolean;
    closeFailure?: string;
    ownedProcesses?: {pid: number; absent: boolean}[];
    ownedProcessesGone?: boolean;
    fixtureRemoved?: boolean;
    fixtureRetained?: string;
    productionJavaImport?: {
      state: 'unused' | 'preparing' | 'sealed' | 'unknown';
      stages: {stage: string; elapsedMilliseconds: number}[];
    };
    semantic?: Awaited<ReturnType<typeof shutdownFixtureProviders>>;
  };
}

/** One real transport branch. No configured provider, proposal, or whole scenario is qualified. */
export async function runCandidateChecks(
  manifestPath: string,
  output: string,
  providerInputsPath?: string,
  writerFixture = false,
  actionFixture = false,
  navigationAnswers = false,
) {
  await assertDispatchInputBinding(manifestPath, providerInputsPath);
  const answers = navigationAnswers ? await readNavigationAnswersManifest() : undefined;
  const timing =
    providerInputsPath && writerFixture
      ? await verifiedJavaCandidateTiming([
          '--candidate-manifest',
          manifestPath,
          '--provider-inputs',
          providerInputsPath,
          '--writer-fixture',
          ...(actionFixture ? ['--action-fixture'] : []),
          '--output',
          output,
        ])
      : undefined;
  // Reserve before launching; an existing receipt is never overwritten or rerun.
  await writeFile(
    output,
    JSON.stringify({
      schemaVersion: 1,
      kind: 'candidate-transport-branch',
      status: 'started',
      ...(timing?.gradle ? {cleanupPendingFile: output + '.cleanup-pending.json'} : {}),
    }) + '\n',
    {mode: 0o600, flag: 'wx'},
  );
  const started = Date.now(),
    deadline = started + (timing?.workMilliseconds ?? (providerInputsPath ? 240_000 : 42_000));
  const windows = process.platform === 'win32';
  let root = '',
    home = '';
  let windowsRoot: RuntimePrivateWriterDirectory | undefined;
  let windowsRuntimeIdentity: string | undefined;
  let windowsBeforeApply: Awaited<ReturnType<typeof captureFixtureProviderWitness>>;
  let transport: StdioClientTransport | undefined, client: Client | undefined;
  let close: ReturnType<typeof observeCandidateTransport> | undefined;
  const privateCapabilities = new Set<string>();
  const cliProducers: ReturnType<typeof observeCandidateCli>[] = [];
  const report: SmokeReport = {
    schemaVersion: 1,
    kind: 'candidate-transport-branch',
    status: 'failed',
    scenario: 'S33',
    branch: 'unavailable-provider',
    fullScenarioQualified: false,
    cost: {modelCalls: 0, providerLaunches: 0, downloads: 0},
    cleanup: {},
    provider: {started: false, artifact: null, runtime: null},
  };
  const javaImportAbort = new AbortController();
  let javaImportTask: Promise<unknown> | undefined;
  const javaImport = {
    state: 'unused' as 'unused' | 'preparing' | 'sealed' | 'unknown',
    stages: [] as {stage: string; elapsedMilliseconds: number}[],
  };
  let finishing: Promise<void> | undefined;
  const assertRequestProducersOpen = () => {
    if (windows && finishing) throw new Error('Candidate execution ended');
  };
  const stopCliProducers = () => {
    for (const child of cliProducers) {
      if (windows ? child.exitObserved : !alive(child.pid)) continue;
      try {
        child.kill();
      } catch {
        /* Exit checked below. */
      }
    }
  };
  const shutdownSemantic = () =>
    providerInputsPath && home
      ? settleProviderShutdown(
          shutdownFixtureProviders(
            home,
            join(root, 'project'),
            report.provider.started === true,
            windowsRuntimeIdentity,
            report.provider.started === true ? windowsBeforeApply : undefined,
          ),
        )
      : undefined;
  const finish = () =>
    (finishing ??= (async () => {
      const pendingImport = javaImportTask && javaImport.state === 'preparing';
      javaImportAbort.abort(); // Start ORIGINAL native cleanup before any publication wait.
      if (pendingImport) {
        javaImport.state = 'unknown';
        report.status = 'failed';
        report.cleanup.productionJavaImport = javaImport;
        report.cleanup.fixtureRetained = root;
        try {
          const pending =
            JSON.stringify({
              schemaVersion: 1,
              kind: report.kind,
              status: 'failed',
              fullScenarioQualified: false,
              failure: 'Original production import cleanup pending; disposition unknown',
              cleanup: {productionJavaImport: javaImport, fixtureRetained: root},
            }) + '\n';
          if (Buffer.byteLength(pending) > 16384) throw new Error('Pending cleanup receipt capacity');
          await writeFile(output + '.cleanup-pending.json', pending, {
            mode: 0o600,
            flag: 'wx',
            signal: AbortSignal.timeout(500),
          });
        } catch {
          process.stderr.write(
            'Production import cleanup receipt could not be persisted; disposition unknown and scratch retained.\n',
          );
        }
      }
      if (javaImportTask) {
        try {
          await within(javaImportTask, 30000);
        } catch {
          javaImport.state = 'unknown';
        }
        report.cleanup.productionJavaImport = javaImport;
      }
      // Stop request producers before withdrawing our bootstrap, so timed-out CLI calls cannot relaunch it.
      stopCliProducers();
      const posixSemanticCleanup = windows ? undefined : shutdownSemantic();
      try {
        await within(close?.close() ?? Promise.resolve(), 4500);
        report.cleanup.mcpCloseCompleted = true;
        if (close) await close.waitForCloseIfStarted(AbortSignal.timeout(500));
        report.cleanup.mcpCloseObserved = close?.closeObserved ?? false;
      } catch (error) {
        report.cleanup.closeFailure = candidateFailure(error);
        report.status = 'failed';
      }
      stopCliProducers();
      const mcpPid = close?.pid;
      // The SDK closes its original Windows child. A raw PID can outlive that child or name a replacement.
      if (!windows && mcpPid != null && alive(mcpPid)) {
        try {
          process.kill(mcpPid, 'SIGKILL');
        } catch {
          /* Absence checked below. */
        }
      }
      for (const child of cliProducers) await within(child.exited, 500).catch(() => undefined);
      report.cleanup.ownedProcesses = EffectArray.map(cliProducers, child => ({
        pid: child.pid,
        absent: windows ? child.exitObserved : !alive(child.pid),
      }));
      if (close && mcpPid != null)
        report.cleanup.ownedProcesses.push({pid: mcpPid, absent: windows ? close.closeObserved : !alive(mcpPid)});
      report.cleanup.ownedProcessesGone = EffectArray.every(report.cleanup.ownedProcesses, process => process.absent);
      const mcpCleanupKnown = close?.pid == null || (report.cleanup.mcpCloseCompleted && close.closeObserved);
      const javaImportKnown = javaImport.state === 'unused' || javaImport.state === 'sealed';
      const producersSettled = report.cleanup.ownedProcessesGone && mcpCleanupKnown && javaImportKnown;
      const semanticCleanup = windows && producersSettled ? shutdownSemantic() : posixSemanticCleanup;
      let semanticDrained = !windows || !providerInputsPath || !home || semanticCleanup !== undefined;
      if (!semanticDrained) report.cleanup.closeFailure ??= 'Windows request producers did not settle before shutdown';
      if (semanticCleanup) {
        try {
          const result = await semanticCleanup;
          if (result.status === 'unknown') {
            semanticDrained = false;
            report.cleanup.closeFailure = result.reason;
          } else {
            report.cleanup.semantic = result.value;
            if (result.value.providers.length > 0) report.provider.started = true;
            semanticDrained = result.value.drained;
          }
        } catch (error) {
          semanticDrained = false;
          report.cleanup.closeFailure = candidateFailure(error);
        }
      }
      const writerRetired = EffectArray.every(report.writerRecords ?? [], record => record.retired);
      if (!mcpCleanupKnown || !semanticDrained || !writerRetired || !javaImportKnown) report.status = 'failed';
      const canRemove =
        root &&
        (!windows || windowsRoot !== undefined) &&
        report.cleanup.ownedProcessesGone &&
        mcpCleanupKnown &&
        semanticDrained &&
        writerRetired &&
        javaImportKnown;
      try {
        try {
          if (canRemove) {
            if (windowsRoot) runtimeAssertPrivateWriterDirectoryCurrent(windowsRoot);
            await rm(root, {recursive: true, force: !windows});
          }
        } finally {
          if (windowsRoot) runtimeClosePrivateWriterDirectory(windowsRoot);
        }
        if (canRemove && windows) {
          const absent = await within(
            lstat(root).then(
              () => false,
              (error: unknown) => {
                if (isJsonObject(error) && error.code === 'ENOENT') return true;
                throw error;
              },
            ),
            500,
          );
          if (!absent) throw new Error('Windows fixture removal was not confirmed');
        }
        if (canRemove) report.cleanup.fixtureRemoved = true;
      } catch (error) {
        if (!windows) throw error;
        report.cleanup.closeFailure ??= candidateFailure(error);
      }
      if (root && !report.cleanup.fixtureRemoved) {
        report.cleanup.fixtureRetained = root;
        report.status = 'failed';
      }
      report.elapsedMilliseconds = Date.now() - started;
      const serialized = JSON.stringify(report, null, 2) + '\n';
      if (
        EffectArray.some(
          [...privateCapabilities],
          capability => capability.length > 0 && EffectString.includes(capability)(serialized),
        )
      ) {
        report.status = 'failed';
        report.failure = 'Private capability detected in attempted receipt; detailed content withheld';
        await writeFile(
          output,
          JSON.stringify(
            {
              schemaVersion: 1,
              kind: report.kind,
              status: report.status,
              failure: report.failure,
              cleanup: report.cleanup,
              fullScenarioQualified: false,
            },
            null,
            2,
          ) + '\n',
          {mode: 0o600},
        );
      } else await writeFile(output, serialized, {mode: 0o600});
    })());
  const signals = installProbeSignalCleanup(
    async signal => {
      report.status = 'failed';
      report.failure = `Interrupted: ${signal}`;
      await finish();
    },
    {milliseconds: timing?.candidateMilliseconds},
  );
  try {
    if (actionFixture && (!providerInputsPath || !writerFixture))
      throw new Error('Action fixture requires pinned provider inputs and writer fixture');
    report.releaseGate = qualificationInventory(
      JSON.parse(
        await readFile(
          new URL('../../../../../config/semantic-providers/qualification-lock.json', import.meta.url),
          'utf8',
        ),
      ),
    );
    const manifestBytes = await readFile(manifestPath);
    const candidate = Schema.decodeUnknownSync(Candidate, {onExcessProperty: 'error'})(
      JSON.parse(manifestBytes.toString()),
    );
    if (!isAbsolute(candidate.binary)) throw new Error('Candidate binary must be absolute');
    const binary = windows ? await realpath(candidate.binary) : resolve(candidate.binary),
      releaseBytes = await readFile(join(dirname(binary), 'release.json'));
    if (hash(await readFile(binary)) !== candidate.binarySha256 || hash(releaseBytes) !== candidate.releaseSha256)
      throw new Error('Candidate hash mismatch');
    const built = verifyCandidateRelease(JSON.parse(releaseBytes.toString()), candidate);
    const git = await execute('git', ['rev-parse', `${candidate.sourceCommit}^{tree}`], {
      cwd: repository,
      timeout: 5000,
      maxBuffer: 4096,
    });
    if (EffectString.trim(git.stdout) !== candidate.sourceTree)
      throw new Error('Candidate source/release binding mismatch');
    const nativeHostTarget = runtimeNativePlatformTarget();
    if (!candidateTargetMatchesHost(built.target, nativeHostTarget))
      throw new Error('Candidate target does not match a proven native host target');
    report.candidate = {
      ...candidate,
      release: built,
      nativeHostTarget,
      sourceBinding: built.sourceIdentity
        ? 'operator-captured-build-manifest; git-tree-and-release-source-identity-verified'
        : 'operator-captured-build-manifest; git-tree-and-release-commit-verified',
      finalCombinedCandidate: false,
    };
    const provider = providerInputsPath ? await readProviderInputs(providerInputsPath) : undefined;
    if (provider) {
      if (actionFixture) report.scenario = 'S01';
      report.branch = answers
        ? 'pinned-provider-navigation-answers'
        : actionFixture
          ? 'pinned-provider-public-action-writer-fixture'
          : writerFixture
            ? 'pinned-provider-authorized-writer-fixture'
            : 'pinned-provider-read-fixture';
      report.provider = {
        started: null,
        artifact: provider,
        runtime:
          provider.input.language === 'go'
            ? {
                version: provider.input.goVersion,
                sha256: provider.input.goExecutableDigest,
                sdkTreeDigest: provider.input.sdkTreeDigest,
              }
            : provider.input.language === 'rust'
              ? {
                  version: provider.input.rustVersion,
                  sha256: provider.input.rustcExecutableDigest,
                  cargoSha256: provider.input.cargoExecutableDigest,
                  rustdocSha256: provider.input.rustdocExecutableDigest,
                  sdkTreeDigest: provider.input.sdkTreeDigest,
                }
              : provider.input.language === 'java'
                ? {
                    version: provider.input.runtimeVersion,
                    sha256: provider.input.runtimeExecutableDigest,
                    sdkTreeDigest: provider.input.runtimeSdkDigest,
                    projectVersion: provider.input.projectVersion,
                    projectSha256: provider.input.projectExecutableDigest,
                    projectSdkTreeDigest: provider.input.projectSdkDigest,
                  }
                : 'assetDirectory' in provider.input
                  ? {version: provider.input.providerVersion, assetDirectory: provider.input.assetDirectory}
                  : {version: provider.input.runtimeVersion, sha256: provider.input.runtimeDigest},
      };
      if (provider.input.language === 'java' && !writerFixture) report.provider.started = false;
      assertProviderFixtureBranch(provider.input, writerFixture, actionFixture, answers !== undefined);
      if (answers && provider.input.language === 'java' && provider.input.gradle)
        throw new Error('The navigation-answer Java project is a Maven project');
      report.cost.providerLaunches = null;
    }
    report.operations = [];
    report.writerRecords = [];
    report.sourceHashes = {};
    for (const path of [
      'candidate.ts',
      'entrypoint.ts',
      'provider-fixture.ts',
      'context-fixture.ts',
      'provider-shutdown.ts',
      'writer-fixture.ts',
      '../../../src/semantic/fingerprint.ts',
      '../../../src/semantic/providers/java_preparation.ts',
      '../../../src/semantic/providers/java_runtime.ts',
      '../../../src/semantic/providers/java.ts',
      '../../../src/semantic/java_import.ts',
      '../../../src/semantic/host_profile.ts',
      '../../../src/semantic/lsp_transport.ts',
      '../../../src/telemetry/session.ts',
      '../../../../../packages/platform/src/system.ts',
      '../../../../../packages/platform/src/writer_system.ts',
      '../../../src/semantic/providers/java_project.ts',
      '../../../../../tools/semantic/semantic_provider_fixture.ts',
      '../../../../../tools/semantic/semantic_probe_assertions.ts',
      'inventory.ts',
      'transport-oracle.ts',
      'transport-lifecycle.ts',
      'scenario-contracts.json',
      '../../helpers/stdio-client-transport-close.ts',
      '../../../../../tools/semantic/semantic_probe_process.ts',
      '../../../../../scripts/release-targets.ts',
      '../../../../../scripts/qualify-semantic-providers.ts',
      '../../../../../scripts/qualify-semantic-editors.ts',
      '../../../../../config/semantic-providers/qualification-lock.json',
      '../../../../../bun.lock',
      '../../../../../node_modules/@modelcontextprotocol/sdk/package.json',
      ...(answers ? NAVIGATION_ANSWERS_SOURCE_PATHS : []),
    ])
      report.sourceHashes[path] = hash(await readFile(new URL(path, import.meta.url)));
    report.manifestSha256 = hash(manifestBytes);
    report.harnessSha256 = hash(await readFile(import.meta.path));
    if (windows) {
      assertRequestProducersOpen();
      if (provider)
        windowsRuntimeIdentity = hash(
          JSON.stringify(['threadnote-agent-read-v1', built.version, binary, candidate.binarySha256]),
        );
      // The coordinator and the compiler require real NTFS privacy. Only the native account can supply that ancestry.
      const account = runtimeReadStableOsUserIdentity();
      root = join(account.accountHome, `tn11-${randomBytes(12).toString('hex')}`);
      windowsRoot = runtimeProvisionPrivateWriterDirectory(root);
      const privateHome = runtimeOpenPrivateWriterChild(windowsRoot, 'home', true);
      home = privateHome.path;
      runtimeClosePrivateWriterDirectory(privateHome);
    } else {
      root = await realpath(
        await mkdtemp(
          join(
            provider && process.platform === 'darwin' ? '/tmp' : tmpdir(),
            provider ? 'tn11-provider-' : 'tn11-transport-',
          ),
        ),
      );
      home = join(root, 'home');
      await mkdir(home, {mode: 0o700});
    }
    const project = join(root, 'project');
    await mkdir(project, {mode: 0o700});
    const fixture = provider
      ? answers
        ? navigationAnswersProject(answers.manifest, provider.input.language)
        : selectedFixture(provider.input, actionFixture)
      : {
          sources: {'a.ts': 'export const selected = "🧵 private-fixture";\r\n'},
          projectFiles: {'tsconfig.json': '{"files":["a.ts"]}\n'},
          action: undefined,
        };
    const files = {...fixture.sources, ...fixture.projectFiles};
    let expectedFiles = files;
    for (const [name, text] of EffectRecord.toEntries(files)) {
      await mkdir(dirname(join(project, name)), {recursive: true});
      await writeFile(join(project, name), text);
    }
    const environment = {
      HOME: home,
      USERPROFILE: home,
      PATH: windows ? (process.env.SystemRoot ?? 'C:\\Windows') + '\\System32' : '/usr/bin:/bin',
      ...(windows ? {SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', TEMP: root, TMP: root} : {}),
      THREADNOTE_HOME: home,
      THREADNOTE_ACCOUNT: 'local',
      THREADNOTE_USER: 'synthetic-p11-smoke',
      THREADNOTE_AGENT_ID: 'threadnote',
      THREADNOTE_MANIFEST: join(home, 'manifest.yaml'),
      THREADNOTE_MCP_TOOLSET: 'full',
      THREADNOTE_MODEL_SETUP: 'off',
      THREADNOTE_EFFECT_AI: 'off',
    };
    if (provider && !writerFixture) {
      // Seal the repository identity before the provider binds its configuration to this worktree.
      const initializeRepository = async () => {
        const gitOptions = {
          cwd: project,
          timeout: 5000,
          env: {...environment, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'},
        };
        await execute('git', ['init', '--quiet', '--object-format=sha1'], gitOptions);
        await execute('git', ['add', '--', ...EffectRecord.keys(files)], gitOptions);
        await execute(
          'git',
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'commit.gpgsign=false',
            '-c',
            'user.name=Threadnote Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            'commit',
            '-qm',
            'P11 authored fixture',
          ],
          gitOptions,
        );
      };
      await within(initializeRepository(), deadline - Date.now());
    }
    const sdk = Schema.decodeUnknownSync(Schema.Struct({version: Schema.String}))(
      JSON.parse(
        await readFile(
          new URL('../../../../../node_modules/@modelcontextprotocol/sdk/package.json', import.meta.url),
          'utf8',
        ),
      ),
    );
    report.environment = {
      sdkVersion: sdk.version,
      os: process.platform,
      osRelease: release(),
      architecture: process.arch,
      harnessBun: Bun.version,
      variables: environment,
    };
    report.fixture = {
      id: answers ? answers.manifest.id : provider ? 'pinned-provider-unicode-crlf' : 'missing-profile-unicode-crlf',
      version: 1,
      ...(answers ? {manifestSha256: answers.sha256} : {}),
      ...(fixture.action
        ? {action: {...fixture.action, engineShape: 'unproven-proposed-case', fullScenarioQualified: false}}
        : {}),
      root,
      files: EffectRecord.fromEntries(
        EffectArray.map(EffectRecord.toEntries(files), ([name, text]) => [name, hash(text)]),
      ),
    };
    const run: QualificationCli = async (args, request, options = {}) => {
      assertRequestProducersOpen();
      const cli = Bun.spawn([binary, ...args], {
        cwd: project,
        env: environment,
        stdin: new Blob([JSON.stringify(request)]),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const producer = observeCandidateCli(cli);
      cliProducers.push(producer);
      const [stdout, stderr, code] = await within(
        Promise.all([streamText(cli.stdout, 2 * 1024 * 1024), streamText(cli.stderr, 65536), producer.exited]),
        deadline - Date.now(),
      );
      if (code !== 0 && options.acceptExit !== true) throw new Error('CLI returned nonzero');
      let value: unknown = {text: stdout};
      if (args[0] !== 'remember' && options.raw !== true)
        try {
          value = JSON.parse(stdout);
        } catch (error) {
          if (code === 0) throw error;
        }
      for (const capability of protocolCapabilities(value)) privateCapabilities.add(capability);
      report.operations?.push({
        args,
        request: redactCapabilities(request),
        pid: cli.pid,
        code,
        stderr,
        canonical: redactCapabilities(value),
      });
      return {pid: cli.pid, code, stdout, stderr, value};
    };
    const request = {
      callerCwd: project,
      file: join(project, 'a.ts'),
      language: 'typescript',
      operation: 'definition',
      position: {line: 0, character: 14},
      milliseconds: 1000,
      maxBytes: 8192,
      maxItems: 8,
    };
    if (provider) {
      let javaAuthority: JavaCandidateImportAuthority | undefined;
      if (provider.input.language === 'java' && provider.input.gradle) {
        if (!timing?.gradle) throw new Error('Verified production cleanup policy unavailable');
        await assertDispatchInputBinding(manifestPath, providerInputsPath);
        const boundSourceHashes = {...report.sourceHashes};
        const verifyCandidateSource = async () => {
          await assertExactCandidateCheckout(candidate);
          for (const [file, expected] of EffectRecord.toEntries(boundSourceHashes)) {
            // Installed SDK metadata is an explicit lock-bound input, not a tracked source file.
            if (file === '../../../../../node_modules/@modelcontextprotocol/sdk/package.json') continue;
            const path = relative(fileURLToPath(repository), fileURLToPath(new URL(file, import.meta.url)));
            const atCommit = await execute('git', ['show', `${candidate.sourceCommit}:${path}`], {
              cwd: repository,
              maxBuffer: 4 * 1024 * 1024,
              encoding: 'buffer',
              timeout: 5000,
            });
            if (hash(atCommit.stdout) !== expected)
              throw new Error('Candidate source/harness differs from committed HEAD');
          }
        };
        await verifyCandidateSource();
        const importDeadline = Math.min(deadline, Date.now() + 180000);
        javaAuthority = Object.freeze({
          signal: javaImportAbort.signal,
          deadline: importDeadline,
          verify: async () => {
            if (Date.now() >= importDeadline || javaImportAbort.signal.aborted)
              throw new Error('Candidate execution ended');
            await verifyCandidateSource();
            await assertDispatchInputBinding(manifestPath, providerInputsPath);
            for (const [file, expected] of EffectRecord.toEntries(boundSourceHashes))
              if (hash(await readFile(new URL(file, import.meta.url))) !== expected)
                throw new Error('Candidate source changed during production import');
            if (
              hash(await readFile(binary)) !== candidate.binarySha256 ||
              hash(await readFile(join(dirname(binary), 'release.json'))) !== candidate.releaseSha256
            )
              throw new Error('Candidate payload changed during production import');
            if (hash(await readFile(providerInputsPath!)) !== provider.manifestSha256)
              throw new Error('Candidate provider inputs changed');
          },
          record: (stage: string, state?: 'preparing' | 'sealed' | 'unknown') => {
            if (javaImport.stages.length >= 64) throw new Error('Candidate import stage capacity');
            javaImport.stages.push({stage, elapsedMilliseconds: Date.now() - started});
            if (javaImport.state === 'unknown' && state === 'sealed')
              throw new Error('Unknown native preparation cannot become sealed');
            if (state) javaImport.state = state;
          },
        });
      }
      assertRequestProducersOpen();
      const selection = providerCatalog(provider.input, root, fixture.sources, javaAuthority);
      if (javaAuthority) javaImportTask = selection;
      const selected = await selection;
      const setup = await run(['semantic', 'setup', '--json'], {
        version: 1,
        callerCwd: project,
        language: provider.input.language,
        profile: {version: 1, enabled: true, worktree: pathToFileURL(project).href, catalog: selected.catalog},
        apply: true,
      });
      report.providerChecks = {setup: setup.value, environment: selected.environment};
      if (!isJsonObject(setup.value) || setup.value.state !== 'configured')
        throw new Error('Pinned provider setup refused');
    }
    const cli = provider ? undefined : await run(['semantic', 'query', '--json'], request);
    if (cli) {
      report.cli = cli;
      report.request = request;
    }
    assertRequestProducersOpen();
    transport = new StdioClientTransport({
      command: binary,
      args: ['mcp-server'],
      cwd: project,
      env: environment,
      stderr: 'pipe',
      maxBufferSize: 2 * 1024 * 1024,
    });
    close = observeCandidateTransport(transport);
    let stderrBytes = 0,
      diagnostics = '',
      stderrExceeded = false;
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= 65536) diagnostics += chunk.toString();
      else {
        stderrExceeded = true;
        void close?.close().catch(() => undefined);
      }
    });
    client = new Client({name: 'threadnote-p11-qualification', version: '1.0.0'});
    await within(client.connect(transport), deadline - Date.now());
    if (provider) {
      const branches: unknown[] = [];
      const setup = report.providerChecks;
      report.providerChecks = {setup, navigation: {status: 'observing', branches, fullScenarioQualified: false}};
      if (answers) {
        await runNavigationAnswers({
          input: provider.input,
          project,
          manifest: answers.manifest,
          manifestSha256: answers.sha256,
          candidate: candidate.sourceCommit,
          cli: async args => {
            const result = await run(args, {}, {raw: true, acceptExit: true});
            return {code: result.code, stdout: result.stdout};
          },
          index: async () => (await run(['graph', 'index', '--cwd', project, '--no-vectors', '--json'], {})).value,
          disableProfile: async () => {
            const profileDigest =
              isJsonObject(setup) && isJsonObject(setup.setup) ? setup.setup.profileDigest : undefined;
            const disabled = (
              await run(['semantic', 'disable', '--json'], {
                version: 1,
                callerCwd: project,
                apply: true,
                expectedDigest: profileDigest,
              })
            ).value;
            if (!isJsonObject(disabled) || disabled.state !== 'disabled')
              throw new Error('Semantic profile disable refused');
            return disabled;
          },
          readiness: run,
          client,
          within,
          deadline,
          results: branches,
        });
      } else {
        await runProviderReadiness(provider.input, project, fixture.sources, run, client, within, deadline, branches);
        await runProviderNavigation(provider.input, project, fixture.sources, run, client, within, deadline, branches);
        await runOwnedBufferFixture(provider.input, project, fixture.sources, run, client, within, deadline, branches);
        const prepared = fixture.action
          ? await runProviderActionPreview(
              provider.input,
              project,
              fixture.sources,
              fixture.action,
              run,
              client,
              within,
              deadline,
              branches,
            )
          : await runProviderPreview(provider.input, project, fixture.sources, run, client, within, deadline, branches);
        if (!writerFixture) await runContextFixture(provider.input, project, fixture.sources, run, branches);
        if (writerFixture) {
          branches.push({
            operation: 'semantic-context-graph-memory-join',
            status: 'not-run',
            reason: 'This writer fixture does not exercise the separate context branch',
            fullScenarioQualified: false,
          });
          if (windowsRuntimeIdentity)
            windowsBeforeApply = await captureFixtureProviderWitness(home, project, windowsRuntimeIdentity);
          const written = await runProviderApplication(
            home,
            project,
            fixture.sources,
            prepared,
            run,
            client,
            within,
            deadline,
            branches,
            report.writerRecords,
            fixture.action ? {...fixture.sources, [fixture.action.file]: fixture.action.after} : undefined,
            fixtureRequestMilliseconds(provider.input.language),
          );
          expectedFiles = {...files, ...written};
        }
      }
      report.providerChecks = {setup, navigation: {status: 'passed', branches, fullScenarioQualified: false}};
      report.provider.started = true;
    } else {
      const response = await within(
        client.callTool({name: 'semantic_query', arguments: {request, responseFormat: 'dual'}}, undefined, {
          timeout: Math.max(1, Math.min(5000, deadline - Date.now())),
        }),
        deadline - Date.now(),
      );
      report.mcp = {pid: transport.pid, response, stderr: diagnostics, stderrBytes};
      if (!cli || stderrExceeded || !checkMissingProfileTransportParity(cli.value, response))
        throw new Error('Missing-profile transport contract mismatch');
    }
    const finalHashes: Record<string, string> = {};
    for (const [name, text] of EffectRecord.toEntries(expectedFiles)) {
      const observed = await readFile(join(project, name), 'utf8');
      if (observed !== text) throw new Error('Source changed');
      finalHashes[name] = hash(observed);
    }
    report.sourceResult = {files: finalHashes, onlyExpectedAuthoredChanges: writerFixture};
    if (provider && providerInputsPath) {
      const after = await readProviderInputs(providerInputsPath);
      if (after.manifestSha256 !== provider.manifestSha256) throw new Error('Provider input manifest changed');
    }
    const paths: string[] = [];
    const visit = async (directory: string, prefix = '') => {
      for (const entry of await readdir(directory, {withFileTypes: true})) {
        const key = prefix + entry.name;
        paths.push(key);
        if (entry.isDirectory()) await visit(join(directory, entry.name), key + '/');
      }
    };
    await visit(home);
    report.homeInventory = paths;
    if (!provider && EffectArray.some(paths, path => path === 'semantic' || EffectString.startsWith('semantic/')(path)))
      throw new Error('Unexpected semantic runtime state');
    report.checks = {
      ...(provider
        ? {sameCanonicalEvidence: true}
        : {sameCanonicalFailure: true, noSemanticProfileAdmissionBootstrapOrSocket: true}),
      ...(writerFixture ? {onlyExpectedAuthoredSourceChanges: true} : {sourceUnchanged: true}),
    };
    report.status = 'passed';
  } catch (error) {
    report.failure = candidateFailure(error);
    report.failureEvidence = candidateFailureEvidence(error, report.sourceHashes);
  } finally {
    await finish();
    signals.dispose();
  }
  return report;
}

function candidateArguments(arguments_: readonly string[]) {
  return parseArgs({
    args: [...arguments_],
    options: {
      inventory: {type: 'boolean'},
      'candidate-manifest': {type: 'string'},
      'provider-inputs': {type: 'string'},
      'writer-fixture': {type: 'boolean'},
      'action-fixture': {type: 'boolean'},
      'navigation-answers': {type: 'boolean'},
      output: {type: 'string'},
    },
    strict: true,
  });
}

export async function runQualificationCommand(arguments_: readonly string[] = process.argv.slice(2)) {
  const {values} = candidateArguments(arguments_);
  if (!values.output || Boolean(values.inventory) === Boolean(values['candidate-manifest']))
    throw new Error('Use --inventory OR --candidate-manifest <manifest.json>, and --output <new-report.json>');
  if (
    (values['action-fixture'] && !values['writer-fixture']) ||
    (values['writer-fixture'] && !values['provider-inputs']) ||
    (values.inventory && (values['provider-inputs'] || values['writer-fixture'])) ||
    (values['navigation-answers'] && (!values['provider-inputs'] || values['writer-fixture']))
  )
    throw new Error(
      'Provider/writer fixture requires candidate-manifest; writer-fixture also requires provider-inputs; navigation-answers requires provider-inputs without writer-fixture',
    );
  const ledger = JSON.parse(
    await readFile(
      new URL('../../../../../config/semantic-providers/qualification-lock.json', import.meta.url),
      'utf8',
    ),
  );
  const inventory = qualificationInventory(ledger);
  if (values.inventory) {
    await writeFile(values.output, JSON.stringify(inventory, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
    process.stdout.write(JSON.stringify(inventory.counts) + '\n');
  } else if (values['candidate-manifest']) {
    const report = await runCandidateChecks(
      values['candidate-manifest'],
      values.output,
      values['provider-inputs'],
      values['writer-fixture'],
      values['action-fixture'],
      values['navigation-answers'],
    );
    // A branch receipt is not a complete scenario or family/platform/client receipt.
    // There is intentionally no input that promotes caller assertions into qualification.
    process.stdout.write(
      JSON.stringify({
        status: report.status === 'passed' ? 'blocked' : 'failed',
        receipt: values.output,
        branch: report.status,
        fullScenarioQualified: false,
        ...inventory.counts,
      }) + '\n',
    );
    process.exitCode = report.status === 'passed' ? 2 : 1;
  }
}

if (import.meta.main) await runQualificationCommand();
