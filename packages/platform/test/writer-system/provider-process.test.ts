import {dlopen, type FFIFunction} from 'bun:ffi';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {windowsProcessIdentity} from '../../src/writer-system/windows-native.js';
import {windowsProviderCommandLine, WindowsDebugThreadLedger} from '../../src/writer-system/provider-windows.js';
import * as EffectString from 'effect/String';
import * as EffectArray from 'effect/Array';
import * as EffectRecord from 'effect/Record';
import {Schema} from 'effect';
import {expect, it, vi} from 'vitest';
import fc from 'fast-check';
import {decodeUnreapedPosixExitStatus, LinuxRunningResourcePeak} from '../../src/writer-system/provider-posix.js';
import {OwnedProviderResourceLedger, ownedProviderMaxProcesses} from '../../src/writer-system/provider-contract.js';
import {RuntimeWriterFault} from '../../src/writer-system/fault.js';
import {
  runtimeSpawnOwnedProviderTree,
  runtimeObserveOwnedProviderTree,
  runtimeObserveOwnedProviderResources,
  runtimeTerminateOwnedProviderTree,
  runtimeCloseOwnedProviderTree,
  runtimeProbeProviderTree,
  runtimeNativePlatformSupport,
  type RuntimeOwnedProviderProcess,
} from '../../src/system.js';

// Borrow only the original Job while its production owner retains it. No handles enter emitted metadata.
const jobSample = vi.hoisted(() => ({
  active: undefined as
    | {
        incomplete: boolean;
        getLastError(): number;
        setLastError(code: number): void;
        called(name: string, args: readonly unknown[], result: unknown): void;
        sample?(name: string, args: readonly unknown[], result: unknown, lastError: number): void;
        failed?(name: string): void;
        closed?(symbols: Readonly<Record<string, FFIFunction>>): void;
      }
    | undefined,
}));
const posixWaitSample = vi.hoisted(() => ({
  active: undefined as
    | {
        enabled: boolean;
        wait(pid: number, status: Int32Array, flags: number, original: () => number): number;
        release: (() => void)[];
      }
    | undefined,
}));
vi.mock('bun:ffi', async importOriginal => {
  const real = await importOriginal<typeof import('bun:ffi')>();
  return {
    ...real,
    dlopen: <Fns extends Record<string, FFIFunction>>(name: Parameters<typeof real.dlopen>[0], symbols: Fns) => {
      const library = real.dlopen(name, symbols),
        posix = posixWaitSample.active,
        observed = new Map<string, (...args: unknown[]) => unknown>();
      for (const key of [
        'CreateJobObjectW',
        'QueryInformationJobObject',
        'TerminateJobObject',
        'CloseHandle',
        'GetCurrentThreadId',
        'GetProcessId',
        'GetProcessTimes',
        'WaitForDebugEvent',
        'ContinueDebugEvent',
        'DuplicateHandle',
        'ResumeThread',
        'WaitForSingleObject',
        'CreateProcessW',
        'GetThreadId',
        'GetProcessIdOfThread',
        'IsProcessInJob',
        'CompareObjectHandles',
        'DebugSetProcessKillOnExit',
        'ConnectNamedPipe',
        'ReadFile',
        'WriteFile',
        'GetOverlappedResult',
      ]) {
        const original: unknown = Reflect.get(library.symbols, key);
        if (typeof original !== 'function') continue;
        observed.set(key, (...args: unknown[]) => {
          const result: unknown = Reflect.apply(original, undefined, args);
          const active = jobSample.active;
          if (active && (active.sample || (key !== 'GetProcessId' && key !== 'GetProcessTimes'))) {
            let lastError: number | undefined;
            try {
              lastError = active.getLastError();
              active.sample?.(key, args, result, lastError);
              // Existing Job/close oracles observe successful transitions only. Other calls also
              // expose finite failure status to the bounded startup discriminator, without native retries.
              if (
                key !== 'GetProcessId' &&
                key !== 'GetProcessTimes' &&
                ((result !== 0 && result !== 0n) ||
                  (key !== 'CreateJobObjectW' &&
                    key !== 'QueryInformationJobObject' &&
                    key !== 'TerminateJobObject' &&
                    key !== 'CloseHandle'))
              )
                active.called(key, args, result);
            } catch {
              active.incomplete = true;
              active.failed?.(key);
            } finally {
              try {
                if (lastError !== undefined) active.setLastError(lastError);
              } catch {
                active.incomplete = true;
                active.failed?.(key);
              }
            }
          }
          return result;
        });
      }
      const waitName = typeof Reflect.get(library.symbols, 'wait4') === 'function' ? 'wait4' : 'waitpid';
      const nativeWait: unknown = Reflect.get(library.symbols, waitName);
      const posixWait =
        posix && typeof nativeWait === 'function'
          ? (pid: number, status: Int32Array, flags: number, usage?: Uint8Array) =>
              posix.enabled
                ? posix.wait(pid, status, flags, () => nativeWait(pid, status, flags, usage))
                : nativeWait(pid, status, flags, usage)
          : undefined;
      let released = false;
      const close = () => {
        if (!released) {
          released = true;
          library.close();
          jobSample.active?.closed?.(symbols);
        }
      };
      posix?.release.push(close);
      return {
        ...library,
        close: posix || jobSample.active?.closed ? close : library.close,
        symbols: new Proxy(library.symbols, {
          get(target, key, receiver) {
            if (key === waitName && posixWait) return posixWait;
            return typeof key === 'string' && observed.has(key)
              ? observed.get(key)
              : Reflect.get(target, key, receiver);
          },
        }),
      };
    },
  };
});

const supported = runtimeNativePlatformSupport().providerTree;

it('retains kernel member peaks across retirement independently of live RSS and order', () => {
  fc.assert(
    fc.property(
      fc.array(fc.integer({min: 0, max: 1_000_000}), {minLength: 1, maxLength: 8}),
      fc.nat(),
      (peaks, cut) => {
        const ledger = new OwnedProviderResourceLedger(8),
          members = EffectArray.map(peaks, () => ({})),
          retired = new Set<number>(),
          totalPeak = EffectArray.reduce(peaks, 0, (total, value) => total + value);
        for (let index = 0; index < peaks.length; index++) ledger.capture(members[index], peaks[index], peaks[index]);
        for (let offset = 0; offset < peaks.length; offset++) {
          const index = (offset + (cut % peaks.length)) % peaks.length;
          ledger.capture(members[index], 0, peaks[index], true);
          retired.add(index);
          const expectedCurrent = EffectArray.reduce(
            peaks,
            0,
            (total, value, position) => total + (retired.has(position) ? 0 : value),
          );
          expect(ledger.observe('complete-captured-tree')).toEqual({
            state: 'known',
            coverage: 'complete-captured-tree',
            currentRssBytes: expectedCurrent,
            peakRssUpperBoundBytes: totalPeak,
            capturedProcesses: peaks.length,
          });
        }
      },
    ),
    {numRuns: 32},
  );
});

it('keeps invalid, regressing and overflowing resource evidence unknown without reopening retired members', () => {
  for (const invalid of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const ledger = new OwnedProviderResourceLedger(2),
      member = {};
    ledger.capture(member, 0, invalid);
    ledger.capture(member, 1, 2);
    expect(ledger.observe('original-process')).toEqual({state: 'unknown'});
  }
  const regressed = new OwnedProviderResourceLedger(2),
    member = {};
  regressed.capture(member, 1, 20);
  regressed.capture(member, 0, 19, true);
  expect(regressed.observe('original-process')).toEqual({state: 'unknown'});
  const retired = new OwnedProviderResourceLedger(2);
  retired.capture(member, 0, 20, true);
  retired.capture(member, 1, 20);
  expect(retired.observe('original-process')).toEqual({state: 'unknown'});
  const overflow = new OwnedProviderResourceLedger(2);
  overflow.capture({}, 0, Number.MAX_SAFE_INTEGER);
  overflow.capture({}, 0, 1);
  expect(overflow.observe('complete-captured-tree')).toEqual({state: 'unknown'});
});

it('keeps a decreasing Linux high-water sequence known and still rejects invalid Linux samples', () => {
  // [VmRSS, VmHWM] samples whose approximate high-water mark decreases, then a lower wait4 ru_maxrss at reap.
  const samples = [
      [100, 200],
      [150, 190],
      [210, 205],
      [120, 180],
    ],
    raw = new OwnedProviderResourceLedger(1),
    clamped = new OwnedProviderResourceLedger(1),
    peak = new LinuxRunningResourcePeak(),
    rawMember = {},
    member = {};
  for (const [current, highWater] of samples) {
    raw.capture(rawMember, current, highWater);
    clamped.capture(member, current, peak.next(current, highWater));
  }
  expect(raw.observe('original-process')).toEqual({state: 'unknown'});
  const live = {state: 'known', coverage: 'original-process', peakRssUpperBoundBytes: 210, capturedProcesses: 1};
  expect(clamped.observe('original-process')).toEqual({...live, currentRssBytes: 120});
  clamped.capture(member, 0, peak.next(0, 170), true);
  expect(clamped.observe('original-process')).toEqual({...live, currentRssBytes: 0});
  for (const [current, highWater] of [
    [-1, 300],
    [100, -1],
    [Number.NaN, 300],
    [100, Number.NaN],
    [100, 1.5],
  ]) {
    const ledger = new OwnedProviderResourceLedger(1),
      sampled = {},
      sampler = new LinuxRunningResourcePeak();
    ledger.capture(sampled, 10, sampler.next(10, 20));
    ledger.capture(sampled, current, sampler.next(current, highWater));
    ledger.capture(sampled, 10, sampler.next(10, 400));
    expect(ledger.observe('original-process')).toEqual({state: 'unknown'});
  }
});

const faultReason = (launch: () => unknown): string | undefined => {
  try {
    launch();
  } catch (error) {
    return Schema.is(RuntimeWriterFault)(error) ? error.reason : undefined;
  }
  return undefined;
};

it('bounds the per-launch Windows Job process cap and keeps the 256 default', () => {
  expect(ownedProviderMaxProcesses(undefined)).toBe(256);
  for (const valid of [1, 256, 2048, 4096]) expect(ownedProviderMaxProcesses(valid)).toBe(valid);
  for (const invalid of [0, -1, 1.5, 4097, NaN, Infinity])
    expect(faultReason(() => ownedProviderMaxProcesses(invalid))).toBe('identity');
});

const childOutputLimit = 65536,
  hostFiles = process.getBuiltinModule('fs'),
  hostPath = process.getBuiltinModule('path'),
  hostCrypto = process.getBuiltinModule('crypto');
async function boundedChildOutput(stream: ReadableStream<Uint8Array>, overflow: () => void) {
  const reader = stream.getReader(),
    chunks: Uint8Array[] = [];
  let bytes = 0,
    retained = 0,
    truncated = false;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      const kept = part.value.slice(0, childOutputLimit - retained);
      retained += kept.length;
      if (kept.length) chunks.push(kept);
      if (bytes > childOutputLimit && !truncated) {
        truncated = true;
        overflow();
      }
    }
  } finally {
    reader.releaseLock();
  }
  const backing = new Uint8Array(retained);
  let offset = 0;
  for (const chunk of chunks) {
    backing.set(chunk, offset);
    offset += chunk.length;
  }
  return {text: new TextDecoder().decode(backing), bytes, truncated};
}
function sanitizedChildText(text: string) {
  // Keep the useful startup prefix, then withhold the whole line tail. Token-by-token
  // redaction cannot safely delimit Bearer/quoted values or Windows paths with spaces.
  return EffectString.replace(
    /["']?\b(token|password|secret|authorization|api[_-]?key)\b["']?\s*[:=][^\r\n]*/giu,
    '$1=<redacted>',
  )(
    EffectString.replace(
      /(^|[\s('"=])(?:[A-Za-z]:[\\/]|file:\/{2,3}|[\\/])[^\r\n]*/gmu,
      '$1<path>',
    )(EffectString.replace(new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'gu'), '')(text)),
  );
}
function assertEmptyChildStderr(stderr: string, diagnostic: string) {
  expect(stderr === '', diagnostic).toBe(true);
}
type RootReceiptRelation = 'equal' | 'mismatch' | 'missing';
type ObserverCallback =
  | 'job-create'
  | 'process-create'
  | 'job-accounting'
  | 'job-membership'
  | 'thread-identity'
  | 'debug-event'
  | 'handle-close'
  | 'thread-resume'
  | 'event-continue'
  | 'other';
type ObserverCheckStage =
  | 'job-create-check'
  | 'process-create-check'
  | 'job-accounting-check'
  | 'job-membership-check'
  | 'thread-identity-check'
  | 'debug-event-check'
  | 'handle-close-check'
  | 'thread-resume-check'
  | 'event-continue-check'
  | 'other-check';
function observerCallback(name: string): ObserverCallback {
  switch (name) {
    case 'CreateJobObjectW':
      return 'job-create';
    case 'CreateProcessW':
      return 'process-create';
    case 'QueryInformationJobObject':
      return 'job-accounting';
    case 'IsProcessInJob':
      return 'job-membership';
    case 'GetCurrentThreadId':
    case 'GetThreadId':
    case 'GetProcessIdOfThread':
      return 'thread-identity';
    case 'WaitForDebugEvent':
      return 'debug-event';
    case 'CloseHandle':
      return 'handle-close';
    case 'ResumeThread':
      return 'thread-resume';
    case 'ContinueDebugEvent':
      return 'event-continue';
    default:
      return 'other';
  }
}
function observerCheckStage(callback: ObserverCallback): ObserverCheckStage {
  return callback === 'job-create'
    ? 'job-create-check'
    : callback === 'process-create'
      ? 'process-create-check'
      : callback === 'job-accounting'
        ? 'job-accounting-check'
        : callback === 'job-membership'
          ? 'job-membership-check'
          : callback === 'thread-identity'
            ? 'thread-identity-check'
            : callback === 'debug-event'
              ? 'debug-event-check'
              : callback === 'handle-close'
                ? 'handle-close-check'
                : callback === 'thread-resume'
                  ? 'thread-resume-check'
                  : callback === 'event-continue'
                    ? 'event-continue-check'
                    : 'other-check';
}
function rootReceiptRelation(actual: readonly number[], expected: readonly number[]): RootReceiptRelation {
  if (actual.length === 0) return 'missing';
  return actual.length === expected.length && EffectArray.every(actual, (pid, index) => pid === expected[index])
    ? 'equal'
    : 'mismatch';
}
function rootVitestRunner(repository: string) {
  const require = createRequire(hostPath.join(repository, 'package.json')),
    packageFile = require.resolve('vitest/package.json'),
    packageRunner = hostPath.join(hostPath.dirname(packageFile), 'vitest.mjs'),
    runner = hostPath.join(repository, 'node_modules', 'vitest', 'vitest.mjs'),
    version: unknown = JSON.parse(hostFiles.readFileSync(packageFile, 'utf8')).version,
    pinned: unknown = JSON.parse(hostFiles.readFileSync(hostPath.join(repository, 'package.json'), 'utf8'))
      .devDependencies.vitest,
    relative = hostPath.relative(repository, runner);
  return {
    runner,
    localRunner:
      hostFiles.realpathSync(runner) === hostFiles.realpathSync(packageRunner) &&
      !hostPath.isAbsolute(relative) &&
      !EffectString.startsWith('..')(relative) &&
      EffectString.startsWith('node_modules')(relative),
    version: typeof version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+$/u.test(version) ? version : 'unrecognized',
    pinMatches: version === pinned,
  };
}
function isPinnedRootRunner(facts: {localRunner: boolean; pinMatches: boolean}) {
  return facts.localRunner && facts.pinMatches;
}
it('uses the pinned root Vitest and classifies sanitized native receipts', () => {
  const repository = fileURLToPath(new URL('../../../../', import.meta.url)),
    runner = rootVitestRunner(repository);
  expect(runner.localRunner && runner.pinMatches).toBe(true);
  expect(runner.pinMatches && runner.version === '5.0.5').toBe(true);
  expect(isPinnedRootRunner({localRunner: true, pinMatches: false})).toBe(false);
  expect(isPinnedRootRunner({localRunner: false, pinMatches: true})).toBe(false);
  expect(rootReceiptRelation([], [11, 12])).toBe('missing');
  expect(rootReceiptRelation([11, 12], [11, 12])).toBe('equal');
  expect(rootReceiptRelation([11], [11, 12])).toBe('mismatch');
  fc.assert(
    fc.property(fc.array(fc.integer({min: 0, max: 10000}), {maxLength: 20}), roots => {
      if (roots.length === 0) {
        expect(rootReceiptRelation(roots, roots)).toBe('missing');
        return;
      }
      expect(rootReceiptRelation(roots, roots)).toBe('equal');
      expect(rootReceiptRelation([...roots, Math.max(...roots) + 1], roots)).toBe('mismatch');
    }),
    {numRuns: 32},
  );
});
it.each([
  ['Bearer credential', 'Error: Authorization: Bearer probe-private-credential'],
  ['quoted multiword credential', 'Error: token="first word probe-private-credential"'],
  ['quoted JSON credential', 'Error: "secret": "first word probe-private-credential"'],
  ['quoted drive path with spaces', 'Error: at "C:\\Program Files\\probe-private-directory\\runner.mjs":7'],
  ['UNC path', 'Error: at \\\\probe-private-host\\share\\runner.mjs:7'],
  ['device path', 'Error: at \\\\?\\C:\\Program Files\\probe-private-directory\\runner.mjs:7'],
  ['quoted POSIX path with spaces', 'Error: at "/private/Program Files/probe-private-directory/runner.mjs":7'],
])('withholds complete private child text for %s', (_shape, text) => {
  const safe = sanitizedChildText(text);
  expect(safe).not.toContain('probe-private');
  expect(safe).toContain('Error:');
});
it('keeps the actual stderr assertion failure private without accepting nonempty stderr', () => {
  const raw = 'Error: at C:\\probe-private-directory\\runner.mjs',
    diagnostic = JSON.stringify({exit: 0, stderr: sanitizedChildText(raw)});
  let caught: unknown;
  try {
    assertEmptyChildStderr(raw, diagnostic);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  if (!(caught instanceof Error)) throw new Error('Missing original assertion failure.');
  const rendered = JSON.stringify({message: caught.message, actual: 'actual' in caught ? caught.actual : undefined});
  expect(rendered).not.toContain('probe-private');
  expect(() => assertEmptyChildStderr('', diagnostic)).not.toThrow();
});
it('withholds generated credential and path suffixes through the actual failure-rendering sink', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('Bearer', 'quoted', 'plain'),
      fc.constantFrom('drive', 'UNC', 'device', 'POSIX'),
      fc
        .array(fc.constantFrom('a', 'b', 'c', 'd'), {minLength: 1, maxLength: 12})
        .map(parts => EffectArray.join(parts, '')),
      (credential, pathKind, suffix) => {
        const secret = 'probe-private-' + suffix,
          value =
            credential === 'Bearer'
              ? 'Bearer ' + secret
              : credential === 'quoted'
                ? '"first word ' + secret + '"'
                : 'first word ' + secret,
          privatePath =
            pathKind === 'drive'
              ? '"C:\\Program Files\\' + secret + '\\runner.mjs"'
              : pathKind === 'UNC'
                ? '\\\\' + secret + '\\share\\runner.mjs'
                : pathKind === 'device'
                  ? '\\\\?\\C:\\Program Files\\' + secret + '\\runner.mjs'
                  : '"/private/Program Files/' + secret + '/runner.mjs"',
          raw = 'TypeError: unsupported --pool option\nAuthorization: ' + value + '\n at ' + privatePath,
          safe = sanitizedChildText(raw);
        expect(safe).toContain('TypeError: unsupported --pool option');
        expect(safe).not.toContain(secret);
        let caught: unknown;
        try {
          assertEmptyChildStderr(raw, JSON.stringify({exit: 0, stderr: safe}));
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        if (!(caught instanceof Error)) throw new Error('Nonempty stderr was accepted.');
        expect(
          JSON.stringify({message: caught.message, actual: 'actual' in caught ? caught.actual : undefined}),
        ).not.toContain(secret);
      },
    ),
    {numRuns: 24},
  );
});
it('bounds owned-host output and forwards sanitized failure stderr without changing its exit', async () => {
  let stopped = 0;
  const chunks = [new Uint8Array(childOutputLimit - 4).fill(97), new Uint8Array(16).fill(98)],
    stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    observed = await boundedChildOutput(stream, () => stopped++);
  expect(observed.bytes).toBe(childOutputLimit + 12);
  expect(new TextEncoder().encode(observed.text).length).toBe(childOutputLimit);
  expect(observed.truncated).toBe(true);
  expect(stopped).toBe(1);
  const nativeExit = 1,
    stderr =
      'Error: unsupported --pool option\n at C:\\private\\runner.mjs:7\n at /private/checkout/test.ts:8 token=credential';
  const message = JSON.stringify({exit: nativeExit, stderr: sanitizedChildText(stderr)});
  expect(nativeExit).toBe(1);
  expect(message).toContain('unsupported --pool option');
  expect(message).not.toContain('credential');
  expect(message).not.toContain('private');
});

it('retains bounded debug thread roles until successful exit continuation and separates PI alias ownership', () => {
  const shared = {threads: 0, pi: 0},
    member = {},
    child = {},
    ledger = new WindowsDebugThreadLedger(shared, 3, 3, 1);
  expect(shared).toEqual({threads: 1, pi: 1});
  ledger.create(member, 10, true);
  ledger.releasePi(); // either one successful distinct PI close or transfer of the actual alias
  ledger.create(member, 11);
  ledger.create(child, 20);
  expect(shared).toEqual({threads: 3, pi: 0});
  expect(() => ledger.create(member, 12)).toThrow();
  expect(() => ledger.create(member, 11)).toThrow();
  expect(() => ledger.releasePi()).toThrow();
  // A pending/failed native continuation does not call an exit transition and keeps occupied roles.
  expect(ledger.live).toBe(3);
  ledger.exitThread(member, 11);
  expect(() => ledger.exitThread(member, 11)).toThrow();
  ledger.create(member, 11); // only successful retirement permits numeric TID reuse
  ledger.exitProcess(member); // final thread needs no separate EXIT_THREAD
  expect(shared).toEqual({threads: 1, pi: 0});
  ledger.exitProcess(child);
  expect(shared).toEqual({threads: 0, pi: 0});
  expect(() => ledger.exitProcess(child)).toThrow();
});

it('matches an independent active-thread model across bounded valid creation and exit orders', () => {
  fc.assert(
    fc.property(fc.uniqueArray(fc.integer({min: 2, max: 1000}), {maxLength: 6}), fc.nat(), (tids, cut) => {
      const shared = {threads: 0, pi: 0},
        member = {},
        ledger = new WindowsDebugThreadLedger(shared, 8, 8, 1),
        model = new Set([1]);
      ledger.create(member, 1, true);
      ledger.releasePi();
      for (const tid of tids) {
        ledger.create(member, tid);
        model.add(tid);
      }
      for (const tid of tids.slice(0, cut % (tids.length + 1))) {
        expect(ledger.live).toBe(model.size); // no release while an exit remains pending
        ledger.exitThread(member, tid);
        model.delete(tid);
        expect(shared.threads).toBe(model.size);
        expect(ledger.has(member, tid)).toBe(false);
      }
      ledger.exitProcess(member);
      expect(shared).toEqual({threads: 0, pi: 0});
      expect(ledger.live).toBe(0);
    }),
    {numRuns: 100},
  );
});

it('decodes unreaped kernel exit statuses without treating stop or malformed records as termination', () => {
  expect(decodeUnreapedPosixExitStatus(String(7 * 256))).toBe(7);
  fc.assert(
    fc.property(
      fc.oneof(
        fc.integer({min: 0, max: 255}).map(code => ({status: code * 256, code})),
        fc.record({signal: fc.integer({min: 1, max: 64}), core: fc.boolean()}).map(({signal, core}) => ({
          status: signal + (core ? 128 : 0),
          code: 128 + signal,
        })),
      ),
      ({status, code}) => {
        expect(decodeUnreapedPosixExitStatus(String(status))).toBe(code);
      },
    ),
    {numRuns: 100},
  );
  for (const invalid of [
    undefined,
    '',
    '-1',
    '1.5',
    'NaN',
    'Infinity',
    ' 1792',
    '01792',
    '65536',
    '127',
    '65535',
    '128',
    '257',
  ])
    expect(() => decodeUnreapedPosixExitStatus(invalid)).toThrow();
});

const spawn = (source: string) =>
  runtimeSpawnOwnedProviderTree({
    command: process.execPath,
    args: ['-e', source],
    cwd: process.cwd(),
    environment: process.env,
  });
async function until<T>(read: () => T, accept: (value: T) => boolean, milliseconds = 3000): Promise<T> {
  const deadline = Date.now() + milliseconds;
  while (true) {
    const value = read();
    if (accept(value)) return value;
    if (Date.now() >= deadline) throw new Error('Native provider fixture deadline expired');
    await Bun.sleep(5);
  }
}
async function stop(
  provider: RuntimeOwnedProviderProcess,
  sampled?: (observation: ReturnType<typeof runtimeObserveOwnedProviderTree>) => void,
): Promise<void> {
  const observe = () => {
    const observation = runtimeObserveOwnedProviderTree(provider.handle);
    sampled?.(observation);
    return observation;
  };
  if (observe().state !== 'drained') runtimeTerminateOwnedProviderTree(provider.handle, 'kill');
  await until(observe, o => o.state === 'drained');
  runtimeCloseOwnedProviderTree(provider.handle);
}

it.skipIf(!supported)(
  'observes original-process RSS and retains its kernel peak after the owned child exits',
  async () => {
    const provider = spawn(
      'const bytes=new Uint8Array(32*1024*1024);for(let i=0;i<bytes.length;i+=4096)bytes[i]=1;globalThis.ownedResourceBytes=bytes;process.stdout.write("RESOURCE_READY");for await(const chunk of Bun.stdin.stream())break;',
    );
    let output = '';
    const stdout = (async () => {
        for await (const chunk of provider.stdout) output += new TextDecoder().decode(chunk);
      })(),
      stderr = new Response(provider.stderr).text();
    void stdout.catch(() => undefined);
    void stderr.catch(() => undefined);
    const failures: unknown[] = [];
    let first: ReturnType<typeof runtimeObserveOwnedProviderTree> | undefined;
    let last: typeof first;
    let stage = 'wait-resource-ready';
    try {
      await until(
        () => {
          runtimeObserveOwnedProviderTree(provider.handle);
          return output;
        },
        text => text === 'RESOURCE_READY',
      );
      stage = 'sample-live-resources';
      expect(() => Reflect.apply(runtimeObserveOwnedProviderResources, undefined, [Object.freeze({})])).toThrow();
      const live = runtimeObserveOwnedProviderResources(provider.handle);
      expect(live.state).toBe('known');
      if (live.state !== 'known') throw new Error('Original native RSS capability is unavailable');
      expect(live.coverage).toBe(process.platform === 'win32' ? 'complete-captured-tree' : 'original-process');
      expect(live.currentRssBytes).toBeGreaterThan(0);
      expect(live.peakRssUpperBoundBytes).toBeGreaterThanOrEqual(live.currentRssBytes);
      expect(live.peakRssUpperBoundBytes).toBeGreaterThanOrEqual(32 * 1024 * 1024);
      stage = 'finish-stdio';
      await provider.write(new Uint8Array([1]));
      await provider.closeInput();
      await stdout;
      expect((await stderr).length).toBe(0);
      stage = 'wait-job-drain';
      const final = await until(
        () => runtimeObserveOwnedProviderTree(provider.handle),
        value => value.state === 'drained',
      );
      expect(final.leaderExitCode).toBe(0);
      expect(final.stdioClosed).toBe(true);
      stage = 'sample-terminal-resources';
      const terminal = runtimeObserveOwnedProviderResources(provider.handle);
      // Windows captures the complete Job tree, which can hold a console host beside the original process.
      expect(terminal).toMatchObject({
        state: 'known',
        currentRssBytes: 0,
        capturedProcesses: process.platform === 'win32' ? expect.any(Number) : 1,
      });
      if (terminal.state === 'known') expect(terminal.capturedProcesses).toBeGreaterThanOrEqual(1);
      if (terminal.state !== 'known') throw new Error('Original terminal peak was not retained');
      expect(terminal.peakRssUpperBoundBytes).toBeGreaterThanOrEqual(live.peakRssUpperBoundBytes);
      stage = 'close-owner';
      runtimeCloseOwnedProviderTree(provider.handle);
      expect(runtimeObserveOwnedProviderResources(provider.handle)).toEqual(terminal);
      stage = 'complete';
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        await stop(provider, observation => {
          first ??= observation;
          last = observation;
        });
        await stdout;
        await stderr;
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      const summary = (observation: typeof first) =>
        observation === undefined
          ? null
          : {state: observation.state, stdioClosed: observation.stdioClosed, lossCategory: observation.lossCategory};
      // Vitest reports the aggregate members, so include the bounded context as a member.
      failures.push(
        new Error(
          `Native provider RSS fixture: ${JSON.stringify({stage, first: summary(first), last: summary(last)})}`,
        ),
      );
      throw new AggregateError(failures);
    }
  },
);

// Fixed test-only wire command. Its emitted function is the same decoder exercised below.
function fixtureExitCommand(progress: number, bytes: Uint8Array): number {
  const command = [101, 120, 105, 116, 10];
  if (
    !Number.isSafeInteger(progress) ||
    progress < 0 ||
    progress >= command.length ||
    bytes.length === 0 ||
    progress + bytes.length > command.length
  )
    throw new Error('Invalid bounded fixture exit command.');
  for (const byte of bytes) {
    if (byte !== command[progress]) throw new Error('Invalid bounded fixture exit command.');
    progress++;
  }
  return progress;
}
it('decodes the fixed exit command once across every byte partition and refuses malformed input', () => {
  const command = new TextEncoder().encode('exit\n');
  expect(fixtureExitCommand(fixtureExitCommand(0, command.subarray(0, 1)), command.subarray(1))).toBe(5);
  // Four boundaries give exactly sixteen partitions, independent of operating-system chunking.
  for (let mask = 0; mask < 16; mask++) {
    let start = 0,
      progress = 0;
    for (let end = 1; end <= command.length; end++) {
      if (end !== command.length && (mask & (1 << (end - 1))) === 0) continue;
      progress = fixtureExitCommand(progress, command.subarray(start, end));
      expect(progress === 5).toBe(end === command.length);
      start = end;
    }
    expect(progress).toBe(5);
    expect(() => fixtureExitCommand(progress, command)).toThrow();
  }
  for (const invalid of ['', 'x', 'exat', 'exit\r', 'exit\nextra'])
    expect(() => fixtureExitCommand(0, new TextEncoder().encode(invalid))).toThrow();
});

// These exercise the synchronous native spawn / Promise stdio boundary, rather than an Effect program.
it.skipIf(!supported)(
  'binds actual stdio and refuses close until whole-group zero, EOF and accepted writes settle',
  async () => {
    const windows = process.platform === 'win32',
      marker = 'native-ready\n',
      prior = jobSample.active,
      kernel = windows
        ? dlopen('kernel32.dll', {
            GetLastError: {args: [], returns: 'u32'},
            SetLastError: {args: ['u32'], returns: 'void'},
          })
        : undefined;
    // Only fixed API names, finite scalars and bounded event samples enter failure output.
    // No HANDLE, PID, path, provider bytes or exception pointers are emitted.
    const calls = new Map<string, {count: number; result: number; error: number}>(),
      creators = new Set<number>(),
      events: {kind: number; exception: number | null; firstChance: number | null}[] = [],
      sequence: {name: string; result: number; error: number}[] = [];
    let stage = 'spawn',
      provider: RuntimeOwnedProviderProcess | undefined,
      passed = false,
      outputText = '',
      observation: ReturnType<typeof runtimeObserveOwnedProviderTree> | undefined;
    const diagnostic: NonNullable<typeof jobSample.active> = {
      incomplete: false,
      getLastError: () => kernel?.symbols.GetLastError() ?? 0,
      setLastError: code => {
        kernel?.symbols.SetLastError(code);
      },
      called(name, args, result) {
        if (typeof result !== 'number') return;
        if (name === 'GetCurrentThreadId') creators.add(result);
        const scalar =
            name === 'GetCurrentThreadId' || name === 'GetThreadId' || name === 'GetProcessIdOfThread'
              ? Number(result > 0)
              : result,
          error = diagnostic.getLastError(),
          priorCall = calls.get(name);
        calls.set(name, {count: Math.min((priorCall?.count ?? 0) + 1, 100000), result: scalar, error});
        if (
          sequence.length < 24 &&
          (name === 'CreateProcessW' ||
            name === 'ResumeThread' ||
            name === 'ContinueDebugEvent' ||
            name === 'DebugSetProcessKillOnExit' ||
            (name === 'WaitForDebugEvent' && result !== 0))
        )
          sequence.push({name, result: scalar, error});
        if (name === 'WaitForDebugEvent' && result !== 0 && events.length < 16) {
          if (!(args[0] instanceof Uint8Array)) throw new Error('No actual debug event backing.');
          const view = new DataView(args[0].buffer, args[0].byteOffset, args[0].byteLength),
            kind = view.getUint32(0, true);
          events.push({
            kind,
            exception: kind === 1 ? view.getUint32(16, true) : null,
            firstChance: kind === 1 ? view.getUint32(168, true) : null,
          });
        }
      },
    };
    const emit = (point: string) => {
      if (windows && !passed)
        process.stdout.write(
          'WINDOWS_PROVIDER_STARTUP_SAMPLE ' +
            JSON.stringify({
              point,
              stage,
              calls: EffectRecord.fromEntries(calls),
              creatorThreadCount: creators.size,
              events,
              sequence,
              observation,
              observationIncomplete: diagnostic.incomplete,
              markerObserved: EffectString.includes(marker)(outputText),
            }) +
            String.fromCharCode(10),
        );
    };
    if (windows) jobSample.active = diagnostic;
    try {
      provider = spawn(
        `process.stdout.write(${JSON.stringify(marker)});for await(const bytes of Bun.stdin.stream()) await Bun.write(Bun.stdout,bytes);`,
      );
      const owned = provider,
        reader = owned.stdout.getReader(),
        output = (async () => {
          try {
            while (true) {
              const item = await reader.read();
              if (item.done) return;
              outputText += new TextDecoder().decode(item.value);
              if (outputText.length > 65536) throw new Error('Native stdio fixture output bound exceeded.');
            }
          } finally {
            reader.releaseLock();
          }
        })(),
        errors = new Response(owned.stderr).text();
      // Retain rejection handlers while the existing finite readiness gate is running.
      void output.catch(() => undefined);
      void errors.catch(() => undefined);
      observation = runtimeObserveOwnedProviderTree(owned.handle);
      expect(observation.state).toBe('running');
      expect(() => runtimeCloseOwnedProviderTree(owned.handle)).toThrow();
      expect(() => Reflect.apply(runtimeObserveOwnedProviderTree, undefined, [Object.freeze({})])).toThrow();
      expect(runtimeProbeProviderTree({pid: owned.pid, identity: owned.identity})).toBe(
        windows ? 'unknown' : 'present',
      );
      expect(runtimeProbeProviderTree({pid: owned.pid, identity: owned.identity + '-different'})).toBe('unknown');
      stage = 'startup-marker';
      await until(
        () => {
          observation = runtimeObserveOwnedProviderTree(owned.handle);
          return outputText;
        },
        text => EffectString.includes(marker)(text),
      );
      stage = 'write';
      await owned.write(new TextEncoder().encode('native-stdio-fixture'));
      stage = 'close-input';
      await owned.closeInput();
      stage = 'stdio-eof';
      await output;
      expect(outputText).toBe(marker + 'native-stdio-fixture');
      expect(await errors).toBe('');
      stage = 'drain';
      const final = await until(
        () => runtimeObserveOwnedProviderTree(owned.handle),
        o => o.state === 'drained',
      );
      expect(final.leaderExitCode).toBe(0);
      expect(final.stdioClosed).toBe(true);
      expect(runtimeProbeProviderTree({pid: owned.pid, identity: owned.identity})).toBe(windows ? 'unknown' : 'absent');
      passed = true;
    } finally {
      emit('before-owned-cleanup');
      try {
        if (provider) await stop(provider);
      } finally {
        emit('after-owned-cleanup');
        jobSample.active = prior;
        kernel?.close();
      }
    }
  },
);

it.skipIf(process.platform !== 'win32' || !supported)(
  'contains the original Job when temporary launch cleanup fails before ownership transfers',
  async () => {
    const marker = 'NATIVE_RELEASE_FAILURE_HOST_PASS';
    if (process.env.THREADNOTE_NATIVE_RELEASE_FAILURE_HOST !== '1') {
      // UNKNOWN permanently closes this dispatch domain to new launches. End only its owning host;
      // the ordinary test worker must retain its independent healthy native domain.
      const repository = fileURLToPath(new URL('../../../../', import.meta.url)),
        resolvedRunner = rootVitestRunner(repository),
        runner = resolvedRunner.runner,
        facts = {
          localRunner: resolvedRunner.localRunner,
          version: resolvedRunner.version,
          pinMatches: resolvedRunner.pinMatches,
          entrySHA256: hostCrypto.createHash('sha256').update(hostFiles.readFileSync(runner)).digest('hex'),
          pool: 'threads',
          workers: 1,
          exactFilter: true,
        },
        preflight = JSON.stringify({runner: facts});
      // Refuse a foreign or mismatched runner before spawning it; this never downloads dependencies.
      expect(isPinnedRootRunner(facts), preflight).toBe(true);
      const child = Bun.spawn(
          [
            process.execPath,
            '--no-install',
            '--bun',
            runner,
            'run',
            '--config',
            'vitest.config.ts',
            'packages/platform/test/writer-system/provider-process.test.ts',
            '-t',
            '^contains the original Job when temporary launch cleanup fails before ownership transfers$',
            '--pool=threads', // The native owner stays inside the exact host the parent can terminate/join.
            '--maxWorkers=1',
            '--reporter=dot',
          ],
          {
            cwd: repository,
            env: {
              ...process.env,
              THREADNOTE_VITEST_LONG_GROUP: undefined,
              THREADNOTE_NATIVE_RELEASE_FAILURE_HOST: '1',
            },
            stdout: 'pipe',
            stderr: 'pipe',
            timeout: 10000,
            killSignal: 'SIGKILL',
            maxBuffer: 65536,
          },
        ),
        overflow = () => {
          if (child.exitCode === null) child.kill('SIGKILL');
        },
        output = boundedChildOutput(child.stdout, overflow),
        errors = boundedChildOutput(child.stderr, overflow);
      try {
        const [exit, stdout, stderr] = await Promise.all([child.exited, output, errors]);
        const diagnostic = JSON.stringify({
          exit,
          runner: facts,
          stdout: {...stdout, text: sanitizedChildText(stdout.text)},
          stderr: {...stderr, text: sanitizedChildText(stderr.text)},
        });
        expect(exit, diagnostic).toBe(0);
        expect(stdout.truncated || stderr.truncated, diagnostic).toBe(false);
        assertEmptyChildStderr(stderr.text, diagnostic);
        expect(EffectString.includes(marker)(stdout.text), diagnostic).toBe(true);
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
        await child.exited;
      }
      return;
    }
    const prior = jobSample.active,
      kernel = dlopen('kernel32.dll', {
        GetLastError: {args: [], returns: 'u32'},
        SetLastError: {args: ['u32'], returns: 'void'},
      }),
      failure = new Error('Injected temporary launch release failure');
    let job: unknown,
      exactJobStops = 0,
      resumes = 0,
      securityCloses = 0,
      baseCloses = 0,
      thrown: unknown,
      returned: RuntimeOwnedProviderProcess | undefined;
    const sample: NonNullable<typeof jobSample.active> = {
      incomplete: false,
      getLastError: () => kernel.symbols.GetLastError(),
      setLastError: code => kernel.symbols.SetLastError(code),
      called(name, args, result) {
        if (name === 'CreateJobObjectW') job = result;
        if (name === 'TerminateJobObject' && job !== undefined && args[0] === job) exactJobStops++;
        if (name === 'ResumeThread') resumes++;
      },
      closed(symbols) {
        if ('ConvertStringSecurityDescriptorToSecurityDescriptorW' in symbols) {
          securityCloses++;
          throw failure;
        }
        if (securityCloses > 0 && 'LocalFree' in symbols && 'GetProcessId' in symbols) baseCloses++;
      },
    };
    jobSample.active = sample;
    try {
      try {
        // No long-lived fixture code even if an old implementation incorrectly resumes it.
        returned = spawn('process.exit(0);');
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBe(failure);
      expect(returned).toBeUndefined();
      expect(securityCloses).toBe(1);
      expect(baseCloses).toBe(1);
      expect(exactJobStops).toBe(1);
      expect(resumes).toBe(0);
      expect(sample.incomplete).toBe(false);
      // The failed unreturned capability stays UNKNOWN in its bounded native owner, not force-closed.
    } finally {
      jobSample.active = prior;
      try {
        if (returned) await stop(returned);
      } finally {
        kernel.close();
      }
    }
    process.stdout.write(marker + String.fromCharCode(10));
  },
);

it.skipIf(!supported)(
  'retains original group authority after leader exit and terminates its actual surviving descendant',
  async () => {
    const childSource = `process.stdout.write('descendant-ready'+String.fromCharCode(10));setInterval(()=>{},1000);`;
    // Windows uses native creation: Bun.spawn teardown must not decide whether the fixture child survives.
    const windows = process.platform === 'win32';
    const windowsLeader = windows
      ? `
      import {dlopen,ptr} from 'bun:ffi';
      const k=dlopen('kernel32.dll',{
        CreateProcessW:{args:['buffer','buffer','ptr','ptr','i32','u32','ptr','ptr','buffer','buffer'],returns:'i32'},
        GetStdHandle:{args:['u32'],returns:'u64'},
        GetCurrentProcess:{args:[],returns:'u64'},GetLastError:{args:[],returns:'u32'},
        DuplicateHandle:{args:['u64','u64','u64','buffer','u32','i32','u32'],returns:'i32'},
        GetHandleInformation:{args:['u64','buffer'],returns:'i32'},
        InitializeProcThreadAttributeList:{args:['ptr','u32','u32','buffer'],returns:'i32'},
        UpdateProcThreadAttribute:{args:['buffer','u32','u64','buffer','u64','ptr','ptr'],returns:'i32'},
        DeleteProcThreadAttributeList:{args:['buffer'],returns:'void'},
        GetProcessTimes:{args:['u64','buffer','buffer','buffer','buffer'],returns:'i32'},
        ResumeThread:{args:['u64'],returns:'u32'},CloseHandle:{args:['u64'],returns:'i32'}
      });
      const wide=s=>{const b=new Uint16Array(s.length+1);for(let i=0;i<s.length;i++)b[i]=s.charCodeAt(i);return b;};
      const failed=(stage,code)=>{throw new Error('Native fixture '+stage+' failed: '+code);};
      const startup=new BigUint64Array(14), v=new DataView(startup.buffer), info=new BigUint64Array(3),
        handles=new BigUint64Array(new ArrayBuffer(24)), attributeSize=new BigUint64Array(1);
      let attributes,attributesReady=false;
      try {
        const current=k.symbols.GetCurrentProcess();
        for(let i=0;i<3;i++) {
          const source=k.symbols.GetStdHandle(0xfffffff6-i), duplicate=new BigUint64Array(1), flags=new Uint32Array(1);
          if(source===0n||source===0xffffffffffffffffn)failed('std-handles',0);
          if(k.symbols.DuplicateHandle(current,source,current,duplicate,0,1,2)!==1)failed('std-handles',k.symbols.GetLastError());
          handles[i]=duplicate[0];
          if(k.symbols.GetHandleInformation(handles[i],flags)!==1)failed('std-handles',k.symbols.GetLastError());
          if((flags[0]&1)!==1)failed('std-handles',0);
        }
        if(k.symbols.InitializeProcThreadAttributeList(null,1,0,attributeSize)!==0)failed('attributes',0);
        const sizeError=k.symbols.GetLastError();
        if(sizeError!==122||attributeSize[0]===0n||attributeSize[0]>65536n)failed('attributes',sizeError);
        const attributeBuffer=new ArrayBuffer(Number(attributeSize[0]));
        attributes=new Uint8Array(attributeBuffer);
        const attributeAddress=ptr(attributes);
        if(k.symbols.InitializeProcThreadAttributeList(attributeAddress,1,0,attributeSize)!==1)failed('attributes',k.symbols.GetLastError());
        attributesReady=true;
        if(k.symbols.UpdateProcThreadAttribute(attributes,0,0x00020002n,handles,24n,null,null)!==1)failed('attributes',k.symbols.GetLastError());
        v.setUint32(0,112,true);v.setUint32(60,0x100,true);
        startup[10]=handles[0];startup[11]=handles[1];startup[12]=handles[2];startup[13]=BigInt(attributeAddress);
        // No breakaway/new Job: this suspended child inherits the leader's original native Job.
        if(k.symbols.CreateProcessW(wide(${JSON.stringify(process.execPath)}),wide(${JSON.stringify(windowsProviderCommandLine(process.execPath, ['-e', childSource]))}),null,null,1,0x08080004,null,null,startup,info)!==1)failed('create',k.symbols.GetLastError());
        const creation=new BigUint64Array(1), exit=new BigUint64Array(1), kernel=new BigUint64Array(1), user=new BigUint64Array(1);
        if(k.symbols.GetProcessTimes(info[0],creation,exit,kernel,user)!==1)failed('identity',k.symbols.GetLastError());
        if(creation[0]===0n)failed('identity',0);
        await Bun.write(Bun.stdout,JSON.stringify({childPid:new DataView(info.buffer).getUint32(16,true),childIdentity:'win32:'+(creation[0]+504911232000000000n)})+String.fromCharCode(10));
        if(k.symbols.ResumeThread(info[1])!==1)failed('resume',k.symbols.GetLastError());
        const decodeExitCommand=${fixtureExitCommand.toString()};
        let commandBytes=0;
        for await(const bytes of Bun.stdin.stream()) {commandBytes=decodeExitCommand(commandBytes,bytes);if(commandBytes===5)break;}
        if(commandBytes!==5)throw new Error('Incomplete fixture exit command.');
      } finally {
        let closed=true;
        if(attributesReady)k.symbols.DeleteProcThreadAttributeList(attributes);
        for(const handle of handles)if(handle!==0n&&k.symbols.CloseHandle(handle)!==1)closed=false;
        for(const handle of [info[1],info[0]])if(handle!==0n&&k.symbols.CloseHandle(handle)!==1)closed=false;
        k.close();
        if(!closed)failed('cleanup',0);
      }
      process.exit(7);
    `
      : '';
    const kernel = windows
      ? dlopen('kernel32.dll', {
          OpenProcess: {args: ['u32', 'i32', 'u32'], returns: 'u64'},
          WaitForSingleObject: {args: ['u64', 'u32'], returns: 'u32'},
          IsProcessInJob: {args: ['u64', 'u64', 'buffer'], returns: 'i32'},
          GetLastError: {args: [], returns: 'u32'},
          SetLastError: {args: ['u32'], returns: 'void'},
          CloseHandle: {args: ['u64'], returns: 'i32'},
        })
      : undefined;
    type JobQuery = {
      active: number;
      total: number;
      terminatedByLimit: number;
      childMember: 'yes' | 'no' | 'unknown';
      membershipCode: number;
      childWait: number;
    };
    let childHandle = 0n,
      originalJob = 0n,
      jobClosed = false,
      queryCount = 0,
      terminationCalls = 0,
      beforeTermination: JobQuery | undefined,
      firstAfterTermination: JobQuery | undefined,
      lastAfterTermination: JobQuery | undefined,
      firstZeroAfterTermination: JobQuery | undefined,
      drainedQuery: JobQuery | undefined,
      drainedChildWait: number | undefined;
    const priorJobSample = jobSample.active;
    const observation: NonNullable<typeof jobSample.active> = {
      incomplete: false,
      getLastError() {
        if (!kernel) throw new Error('Windows observation has no native kernel boundary.');
        return kernel.symbols.GetLastError();
      },
      setLastError(code) {
        if (!kernel) throw new Error('Windows observation has no native kernel boundary.');
        kernel.symbols.SetLastError(code);
      },
      called(name, args, result) {
        if (name === 'CreateJobObjectW') {
          if (originalJob !== 0n || typeof result !== 'bigint' || result === 0xffffffffffffffffn) {
            observation.incomplete = true;
            return;
          }
          originalJob = result;
          return;
        }
        if (args[0] !== originalJob || originalJob === 0n) return;
        if (name === 'CloseHandle') {
          jobClosed = true;
          return;
        }
        if (jobClosed) {
          observation.incomplete = true;
          return;
        }
        if (name === 'TerminateJobObject') {
          terminationCalls++;
          return;
        }
        if (name !== 'QueryInformationJobObject' || childHandle === 0n || !kernel) return;
        if (
          typeof result !== 'number' ||
          result === 0 ||
          args[1] !== 1 ||
          !(args[2] instanceof Uint8Array) ||
          args[2].byteLength !== 48 ||
          args[3] !== 48 ||
          !(args[4] instanceof Uint32Array) ||
          args[4][0] !== 48 ||
          ++queryCount > 10000
        ) {
          observation.incomplete = true;
          return;
        }
        const view = new DataView(args[2].buffer, args[2].byteOffset, args[2].byteLength),
          member = new Int32Array(1),
          membershipResult = kernel.symbols.IsProcessInJob(childHandle, originalJob, member),
          membershipCode = membershipResult === 0 ? kernel.symbols.GetLastError() : 0,
          query: JobQuery = {
            active: view.getUint32(40, true),
            total: view.getUint32(36, true),
            terminatedByLimit: view.getUint32(44, true),
            childMember: membershipResult === 0 ? 'unknown' : member[0] !== 0 ? 'yes' : 'no',
            membershipCode,
            childWait: kernel.symbols.WaitForSingleObject(childHandle, 0),
          };
        if (terminationCalls === 0) beforeTermination = query;
        else {
          firstAfterTermination ??= query;
          lastAfterTermination = query;
          if (query.active === 0) firstZeroAfterTermination ??= query;
        }
      },
    };
    if (windows) jobSample.active = observation;
    const provider = (() => {
      try {
        return spawn(
          windows
            ? windowsLeader
            : `Bun.spawn([process.execPath,'-e',${JSON.stringify(childSource)}],{stdin:'ignore',stdout:'inherit',stderr:'inherit'});setTimeout(()=>process.exit(7),100);`,
        );
      } catch (error) {
        jobSample.active = priorJobSample;
        kernel?.close();
        throw error;
      }
    })();
    const reader = provider.stdout.getReader();
    let output = '';
    const collect = (async () => {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        output += new TextDecoder().decode(item.value);
      }
    })();
    const errors = new Response(provider.stderr).text();
    let passed = false;
    try {
      await until(
        () => output,
        text => EffectString.includes('descendant-ready')(text),
      );
      if (kernel) {
        const record = await until(
          () => {
            for (const line of EffectString.split(output, '\n')) {
              if (!EffectString.startsWith('{')(line) || !EffectString.endsWith('}')(line)) continue;
              const value: unknown = JSON.parse(line);
              if (
                typeof value === 'object' &&
                value !== null &&
                'childPid' in value &&
                typeof value.childPid === 'number' &&
                Number.isSafeInteger(value.childPid) &&
                value.childPid > 0 &&
                value.childPid <= 0xffffffff &&
                'childIdentity' in value &&
                typeof value.childIdentity === 'string' &&
                /^win32:[0-9]+$/u.test(value.childIdentity)
              )
                return {pid: value.childPid, identity: value.childIdentity};
            }
            return undefined;
          },
          value => value !== undefined,
        );
        if (!record) throw new Error('Native child identity was not observed.');
        childHandle = kernel.symbols.OpenProcess(0x00101000, 0, record.pid);
        expect(childHandle !== 0n && childHandle !== 0xffffffffffffffffn).toBe(true);
        expect(windowsProcessIdentity(childHandle, record.pid) === record.identity).toBe(true);
        expect(kernel.symbols.WaitForSingleObject(childHandle, 0)).toBe(258);
        await provider.write(new TextEncoder().encode('exit\n'));
      }
      const leaderExited = await until(
        () => runtimeObserveOwnedProviderTree(provider.handle),
        o => o.leaderExitCode === 7,
      );
      // Query the same retained creation-authenticated HANDLE after leader exit, before backend-state assertions.
      if (kernel) {
        expect(kernel.symbols.WaitForSingleObject(childHandle, 0)).toBe(258);
        expect(beforeTermination?.childMember).toBe('yes');
        expect(beforeTermination?.active).toBeGreaterThanOrEqual(1);
      }
      expect(leaderExited.state).toBe('running');
      expect(leaderExited.stdioClosed).toBe(false);
      runtimeTerminateOwnedProviderTree(provider.handle, 'kill');
      if (kernel) expect(terminationCalls).toBe(1);
      await provider.closeInput();
      await collect;
      expect(await errors).toBe('');
      const final = await until(
        () => runtimeObserveOwnedProviderTree(provider.handle),
        o => o.state === 'drained',
      );
      expect(final.leaderExitCode).toBe(7);
      if (kernel) {
        drainedQuery = lastAfterTermination;
        drainedChildWait = kernel.symbols.WaitForSingleObject(childHandle, 0);
        expect(drainedQuery?.active).toBe(0);
        expect(drainedQuery?.childWait).toBe(0);
        expect(drainedChildWait).toBe(0);
        expect(observation.incomplete).toBe(false);
      }
      passed = true;
    } finally {
      try {
        await stop(provider);
        if (windows && (!passed || observation.incomplete || !jobClosed)) {
          const settled = await Promise.allSettled([collect, errors]),
            stderr = settled[1].status === 'fulfilled' ? settled[1].value : '',
            failure =
              /Native fixture (std-handles|attributes|create|identity|resume|cleanup) failed: ([0-9]{1,10})/u.exec(
                stderr,
              );
          process.stdout.write(
            'WINDOWS_CHILD_SAMPLE ' +
              JSON.stringify({
                nativeStage: failure?.[1] ?? 'unobserved',
                nativeCode: failure ? Number(failure[2]) : null,
                originalJobObserved: originalJob !== 0n,
                originalJobClosed: jobClosed,
                jobObservationIncomplete: observation.incomplete,
                queryCount,
                terminationCalls,
                beforeTermination,
                firstAfterTermination,
                firstZeroAfterTermination,
                lastAfterTermination,
                drainedQuery,
                drainedChildWait,
                receiptObserved: /"childIdentity":"win32:[0-9]+"/u.test(output),
                childReadyObserved: EffectString.includes('descendant-ready')(output),
                stdoutBytes: new TextEncoder().encode(output).length,
                stderrBytes: new TextEncoder().encode(stderr).length,
                streamReadFailed: EffectArray.some(settled, result => result.status === 'rejected'),
              }) +
              String.fromCharCode(10),
          );
        }
        if (windows) {
          expect(observation.incomplete).toBe(false);
          expect(jobClosed).toBe(true);
        }
      } finally {
        jobSample.active = priorJobSample;
        if (kernel) {
          if (childHandle !== 0n && childHandle !== 0xffffffffffffffffn)
            expect(kernel.symbols.CloseHandle(childHandle)).toBe(1);
          kernel.close();
        }
      }
    }
  },
);

it.skipIf(process.platform !== 'win32' || !supported)(
  'captures fast native children and real worker threads across two interleaved original Jobs',
  async () => {
    const kernel = dlopen('kernel32.dll', {
      GetLastError: {args: [], returns: 'u32'},
      SetLastError: {args: ['u32'], returns: 'void'},
    });
    const prior = jobSample.active,
      creatorIds = new Set<number>(),
      processes = new Map<number, {process: bigint; threads: Map<number, bigint>; jobs: Set<bigint>; exit: boolean}>(),
      jobs = new Map<bigint, {total: number; active: number; queries: number}>(),
      launchedRoots: number[] = [],
      requiredChildren = new Set<number>(),
      borrowed = new Set<bigint>();
    let pending: {kind: number; pid: number; tid: number} | undefined,
      creates = 0,
      threadCreates = 0,
      exits = 0,
      emptyPolls = 0,
      resumes = 0,
      passed = false,
      firstObserverCallback: ObserverCallback | 'none' = 'none',
      firstObserverCheckStage: ObserverCheckStage | 'none' = 'none';
    let checkStage: ObserverCheckStage = 'other-check';
    const observation: NonNullable<typeof jobSample.active> = {
      incomplete: false,
      getLastError: () => kernel.symbols.GetLastError(),
      setLastError: code => kernel.symbols.SetLastError(code),
      failed(name) {
        if (firstObserverCallback !== 'none') return;
        firstObserverCallback = observerCallback(name);
        firstObserverCheckStage = checkStage;
      },
      called(name, args, result) {
        const callback = observerCallback(name);
        checkStage = observerCheckStage(callback);
        if (name === 'CreateJobObjectW') {
          expect(jobs.size).toBeLessThan(2);
          jobs.set(BigInt(String(result)), {total: 0, active: 0, queries: 0});
        }
        if (name === 'CreateProcessW' && result !== 0) {
          const output = args[9];
          if (!(output instanceof BigUint64Array)) throw new Error('No original process-information backing.');
          expect(output.length).toBe(3);
          expect(output.byteLength).toBe(24);
          const pi = new DataView(output.buffer, output.byteOffset, output.byteLength);
          expect(launchedRoots.length).toBeLessThan(2);
          launchedRoots.push(pi.getUint32(16, true));
        }
        if (name === 'QueryInformationJobObject' && args[1] === 1) {
          const job = jobs.get(BigInt(String(args[0])));
          if (!job || !(args[2] instanceof Uint8Array)) throw new Error('Missing original Job accounting backing.');
          const accounting = new DataView(args[2].buffer, args[2].byteOffset, args[2].byteLength),
            total = accounting.getUint32(36, true),
            active = accounting.getUint32(40, true);
          expect(total).toBeGreaterThanOrEqual(job.total);
          expect(total).toBeLessThanOrEqual(256);
          expect(active).toBeLessThanOrEqual(total);
          job.total = total;
          job.active = active;
          job.queries++;
        }
        if (name === 'IsProcessInJob' && result !== 0 && pending?.kind === 3) {
          const member = processes.get(pending.pid),
            job = BigInt(String(args[1]));
          if (member && args[0] === member.process) {
            if (!jobs.has(job) || !(args[2] instanceof Int32Array))
              throw new Error('Missing original membership backing.');
            if (args[2][0] === 1) member.jobs.add(job);
          }
        }
        if (name === 'GetCurrentThreadId' && typeof result === 'number') creatorIds.add(result);
        if (name === 'WaitForDebugEvent') {
          if (result === 0) {
            expect(kernel.symbols.GetLastError()).toBe(121);
            emptyPolls++;
            return;
          }
          expect(pending).toBeUndefined();
          if (!(args[0] instanceof Uint8Array)) throw new Error('No actual debug event backing.');
          const view = new DataView(args[0].buffer, args[0].byteOffset, args[0].byteLength);
          pending = {kind: view.getUint32(0, true), pid: view.getUint32(4, true), tid: view.getUint32(8, true)};
          const {kind, pid, tid} = pending;
          if (kind === 3) {
            const process = view.getBigUint64(24, true),
              thread = view.getBigUint64(32, true);
            expect(processes.has(pid)).toBe(false);
            expect(processes.size).toBeLessThan(512);
            processes.set(pid, {process, threads: new Map([[tid, thread]]), jobs: new Set(), exit: false});
            borrowed.add(process);
            borrowed.add(thread);
            creates++;
          } else if (kind === 2) {
            const member = processes.get(pid),
              thread = view.getBigUint64(16, true);
            if (!member) throw new Error('Thread without native CREATE.');
            expect(member.threads.has(tid)).toBe(false);
            member.threads.set(tid, thread);
            borrowed.add(thread);
            threadCreates++;
          }
        }
        if (name === 'CloseHandle') expect(borrowed.has(BigInt(String(args[0])))).toBe(false);
        if (name === 'ResumeThread') {
          expect(result).toBe(1);
          resumes++;
        }
        if (name === 'ContinueDebugEvent') {
          expect(result).toBe(1);
          if (!pending) throw new Error('Continue without actual delivered event.');
          expect(args.slice(0, 2)).toEqual([pending.pid, pending.tid]);
          const member = processes.get(pending.pid);
          if (!member) throw new Error('Continue without captured native process.');
          if (pending.kind === 3) expect(member.jobs.size).toBe(1);
          if (pending.kind === 4) {
            const thread = member.threads.get(pending.tid);
            if (thread === undefined) throw new Error('Exit without captured native thread.');
            borrowed.delete(thread);
            member.threads.delete(pending.tid);
          }
          if (pending.kind === 5) {
            borrowed.delete(member.process);
            for (const thread of member.threads.values()) borrowed.delete(thread);
            member.threads.clear();
            member.exit = true;
            exits++;
          }
          pending = undefined;
        }
      },
    };
    jobSample.active = observation;
    const providers: RuntimeOwnedProviderProcess[] = [];
    try {
      providers.push(
        spawn(`
        const worker = new Worker(URL.createObjectURL(new Blob(['postMessage("ready");close();'], {type:'application/javascript'})));
        await new Promise((resolve,reject)=>{worker.onmessage=resolve;worker.onerror=reject;});
        const children=Array.from({length:3},()=>Bun.spawn([process.execPath,'-e','process.exit(0)'],{stdout:'ignore',stderr:'ignore'}));
        const created=children.map(child=>child.pid);
        await Promise.all(children.map(child=>child.exited));
        process.stdout.write(JSON.stringify({role:'first',children:created}));
      `),
      );
      providers.push(spawn("for await (const bytes of Bun.stdin.stream()) {} process.stdout.write('second');"));
      const outputs = EffectArray.map(providers, provider => new Response(provider.stdout).text()),
        errors = EffectArray.map(providers, provider => new Response(provider.stderr).text());
      // Keep the second actual debuggee alive until a genuine empty/121 poll is observed.
      // The existing input EOF releases it; queue scheduling cannot erase this proof obligation.
      await until(
        () => emptyPolls,
        count => count > 0,
      );
      for (const provider of providers) await provider.closeInput();
      const [first, second] = await Promise.all(outputs);
      // Creation receipts identify required fixture actors only. Native HANDLE/Job observations
      // independently authenticate every member; a numeric receipt never supplies cleanup authority.
      expect(first.length).toBeLessThan(512);
      const actors: unknown = JSON.parse(first);
      if (
        typeof actors !== 'object' ||
        actors === null ||
        !('role' in actors) ||
        actors.role !== 'first' ||
        !('children' in actors) ||
        !EffectArray.isArray(actors.children)
      )
        throw new Error('Invalid required-actor receipt.');
      expect(actors.children.length).toBe(3);
      for (const pid of actors.children) {
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)
          throw new Error('Invalid fixture child receipt.');
        requiredChildren.add(pid);
      }
      expect(requiredChildren.size).toBe(3);
      expect(second).toBe('second');
      const standardErrors = await Promise.all(errors);
      expect(
        EffectArray.every(standardErrors, stderr => stderr === ''),
        JSON.stringify({stderr: EffectArray.map(standardErrors, sanitizedChildText)}),
      ).toBe(true);
      for (const provider of providers)
        await until(
          () => runtimeObserveOwnedProviderTree(provider.handle),
          o => o.state === 'drained',
        );
      expect(exits).toBe(creates);
      expect(threadCreates).toBeGreaterThan(0);
      expect(emptyPolls).toBeGreaterThan(0);
      expect(resumes).toBe(2);
      expect(creatorIds.size).toBe(1);
      expect(pending === undefined).toBe(true);
      expect(borrowed.size).toBe(0);
      expect(observation.incomplete).toBe(false);
      expect(
        launchedRoots.length === 2 && EffectArray.every(launchedRoots, (pid, index) => pid === providers[index].pid),
      ).toBe(true);
      expect(jobs.size).toBe(2);
      const firstJob = processes.get(providers[0].pid)?.jobs.values().next().value;
      if (firstJob === undefined) throw new Error('Missing original first-root membership.');
      for (const pid of requiredChildren) {
        const member = processes.get(pid);
        expect(member !== undefined && member.jobs.size === 1 && member.jobs.has(firstJob) && member.exit).toBe(true);
      }
      for (const [handle, accounting] of jobs) {
        const members = EffectArray.filter([...processes.values()], member => member.jobs.has(handle));
        expect(accounting.queries).toBeGreaterThan(0);
        expect(accounting.active).toBe(0);
        expect(accounting.total).toBe(members.length);
        expect(
          EffectArray.every(members, member => member.exit && member.jobs.size === 1 && member.threads.size === 0),
        ).toBe(true);
      }
      // Native Job totals independently account for every authenticated member, including extra actors.
      expect(creates).toBe(EffectArray.reduce([...jobs.values()], 0, (total, accounting) => total + accounting.total));
      passed = true;
    } finally {
      try {
        for (const provider of providers) await stop(provider);
      } finally {
        if (!passed) {
          const roots = new Set(EffectArray.map(providers, provider => provider.pid));
          process.stdout.write(
            'WINDOWS_JOB_MEMBER_SAMPLE ' +
              JSON.stringify({
                creates,
                exits,
                threadCreates,
                emptyPolls,
                resumes,
                creators: creatorIds.size,
                pendingEvent: pending !== undefined,
                borrowedRoles: borrowed.size,
                incomplete: observation.incomplete,
                firstObserverCallback,
                firstObserverCheckStage,
                rootReceiptRelation: rootReceiptRelation(
                  launchedRoots,
                  EffectArray.map(providers, provider => provider.pid),
                ),
                requiredChildReceipts: requiredChildren.size,
                jobs: EffectArray.map([...jobs.entries()], ([handle, accounting], ordinal) => {
                  const members = EffectArray.filter([...processes.entries()], ([, member]) => member.jobs.has(handle));
                  return {
                    ordinal,
                    ...accounting,
                    captured: members.length,
                    exited: EffectArray.filter(members, ([, member]) => member.exit).length,
                    roots: EffectArray.filter(members, ([pid]) => roots.has(pid)).length,
                    requiredChildren: EffectArray.filter(members, ([pid]) => requiredChildren.has(pid)).length,
                    additionalInOriginalJob: EffectArray.filter(
                      members,
                      ([pid]) => !roots.has(pid) && !requiredChildren.has(pid),
                    ).length,
                  };
                }),
                unassigned: EffectArray.filter([...processes.values()], member => member.jobs.size !== 1).length,
              }) +
              '\n',
          );
        }
        jobSample.active = prior;
        kernel.close();
      }
    }
  },
);

it.skipIf(process.platform !== 'win32' || !supported)(
  'keeps actual debugger-chain override coverage UNKNOWN in an isolated owning host',
  async () => {
    // This root really becomes a second debugger. Its creation-owned duplicate proves inner cleanup;
    // its inherited original Job lifetime total still cannot supply the missing production CREATE handle.
    const fixture = `
      import {dlopen} from 'bun:ffi';
      const k=dlopen('kernel32.dll',{
        CreateProcessW:{args:['buffer','buffer','ptr','ptr','i32','u32','ptr','ptr','buffer','buffer'],returns:'i32'},
        GetCurrentProcess:{args:[],returns:'u64'},DuplicateHandle:{args:['u64','u64','u64','buffer','u32','i32','u32'],returns:'i32'},
        WaitForDebugEvent:{args:['buffer','u32'],returns:'i32'},ContinueDebugEvent:{args:['u32','u32','u32'],returns:'i32'},
        WaitForSingleObject:{args:['u64','u32'],returns:'u32'},CloseHandle:{args:['u64'],returns:'i32'},GetLastError:{args:[],returns:'u32'}
      });
      const wide=s=>{const b=new Uint16Array(s.length+1);for(let i=0;i<s.length;i++)b[i]=s.charCodeAt(i);return b;};
      const startup=new BigUint64Array(13),info=new BigUint64Array(3),completion=new BigUint64Array(1),
        event=new Uint8Array(208),view=new DataView(event.buffer);
      new DataView(startup.buffer).setUint32(0,104,true);
      const check=v=>{if(!v)throw new Error('Native override fixture failed.');};
      let stageCount=0,stageBytes=0;
      const stage=async code=>{
        const completion=code.startsWith('completion-');
        if(stageCount>=(completion?96:88)||stageBytes+code.length+1>(completion?2048:1792))return;
        stageCount++;stageBytes+=code.length+1;
        await new Promise(resolve=>process.stdout.write(code+'\\n',resolve));
      };
      await stage('create:before');
      check(k.symbols.CreateProcessW(wide(process.execPath),wide(${JSON.stringify(windowsProviderCommandLine(process.execPath, ['-e', 'process.exit(0)']))}),null,null,0,0x08000001,null,null,startup,info));
      await stage('create:after');
      await stage('duplicate:before');
      const self=k.symbols.GetCurrentProcess();check(k.symbols.DuplicateHandle(self,info[0],self,completion,0x00101000,0,0));
      await stage('duplicate:after');
      const rootPid=Number(info[2]&0xffffffffn);
      const deadline=Date.now()+2500;let exited=false,initial=true,piRolesConsumed=false;
      await stage('wait:before');
      while(!exited&&Date.now()<deadline){
        event.fill(0xa5);
        if(!k.symbols.WaitForDebugEvent(event.subarray(0,176),0)){check(k.symbols.GetLastError()===121);await Bun.sleep(1);continue;}
        check(event.subarray(176).every(v=>v===0xa5));
        const kind=view.getUint32(0,true),pid=view.getUint32(4,true),tid=view.getUint32(8,true);let status=0x10002;
        await stage('wait:after:'+kind);
        if(kind===3&&pid===rootPid){
          check(!piRolesConsumed);
          if(info[0]!==view.getBigUint64(24,true)){await stage('pi-process:before');check(k.symbols.CloseHandle(info[0]));await stage('pi-process:after');}
          info[0]=0n;
          if(info[1]!==view.getBigUint64(32,true)){await stage('pi-thread:before');check(k.symbols.CloseHandle(info[1]));await stage('pi-thread:after');}
          info[1]=0n;piRolesConsumed=true;
        }
        if(kind===3||kind===6){const file=view.getBigUint64(16,true);if(file!==0n){await stage('image:'+kind+':before');check(k.symbols.CloseHandle(file));await stage('image:'+kind+':after');}}
        if(kind===1){if(initial&&view.getUint32(16,true)===0x80000003&&view.getUint32(168,true)===1)initial=false;else status=0x80010001;}
        check(kind>=1&&kind<=8);await stage('continue:'+kind+':before');check(k.symbols.ContinueDebugEvent(pid,tid,status));await stage('continue:'+kind+':after');
        if(kind!==5)await stage('wait:before');
        if(kind===5)exited=true;
      }
      check(exited);
      check(piRolesConsumed);
      await stage('completion-wait:before');
      while(k.symbols.WaitForSingleObject(completion[0],0)===258&&Date.now()<deadline)await Bun.sleep(1);
      check(k.symbols.WaitForSingleObject(completion[0],0)===0);await stage('completion-wait:after');
      await stage('completion-close:before');check(k.symbols.CloseHandle(completion[0]));await stage('completion-close:after');k.close();
    `;
    const host = `
      const api=await import(${JSON.stringify(new URL('../../src/system.ts', import.meta.url).href)});
      const provider=api.runtimeSpawnOwnedProviderTree({command:process.execPath,args:['-e',${JSON.stringify(fixture)}],cwd:process.cwd(),environment:process.env});
      const output=new Response(provider.stdout).text(),errors=new Response(provider.stderr).text();
      await provider.closeInput();const stages=await output,stderr=await errors;
      let observation;const deadline=Date.now()+3000;
      do { observation=api.runtimeObserveOwnedProviderTree(provider.handle);if(observation.state==='unknown')break;await Bun.sleep(5); }while(Date.now()<deadline);
      let closeRefused=false;try{api.runtimeCloseOwnedProviderTree(provider.handle);}catch{closeRefused=true;}
      api.runtimeTerminateOwnedProviderTree(provider.handle,'kill');
      process.stdout.write(JSON.stringify({state:observation.state,leaderExitCode:observation.leaderExitCode,closeRefused,stderr,stages}));
    `;
    const child = Bun.spawn([process.execPath, '-e', host], {stdout: 'pipe', stderr: 'pipe'}),
      output = new Response(child.stdout).text(),
      errors = new Response(child.stderr).text();
    try {
      expect(await child.exited).toBe(0);
      expect(await errors).toBe('');
      const {stages, ...actual} = JSON.parse(await output);
      expect(actual, 'Native debugger stages: ' + String(stages)).toEqual({
        state: 'unknown',
        leaderExitCode: 0,
        closeRefused: true,
        stderr: '',
      });
      expect(stages).toContain('create:before\n');
      expect(stages).toContain('completion-close:after\n');
      expect(stages.length).toBeLessThanOrEqual(2048);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  },
);

it.skipIf(!supported)(
  'cancels a real full-pipe input without blocking escalation and drains cancelled output readers',
  async () => {
    const provider = spawn('setInterval(()=>{},1000)');
    const controller = new AbortController();
    const output = provider.stdout.cancel(),
      errors = provider.stderr.cancel();
    try {
      const write = provider.write(new Uint8Array(2 * 1024 * 1024), controller.signal);
      const rejection = expect(write).rejects.toThrow();
      await Bun.sleep(20);
      controller.abort(new Error('cancel fixture'));
      await rejection;
      runtimeTerminateOwnedProviderTree(provider.handle, 'kill');
      await provider.closeInput();
      await output;
      await errors;
      expect(
        (
          await until(
            () => runtimeObserveOwnedProviderTree(provider.handle),
            o => o.state === 'drained',
          )
        ).stdioClosed,
      ).toBe(true);
    } finally {
      await stop(provider);
    }
  },
);

it.skipIf(!supported)('allows finite cancellation while an actual provider continuously fills output', async () => {
  const provider = spawn('const bytes=new Uint8Array(65536);while(true)await Bun.write(Bun.stdout,bytes)');
  const stdout = provider.stdout.cancel(),
    stderr = provider.stderr.cancel();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    runtimeTerminateOwnedProviderTree(provider.handle, 'kill');
  }, 30);
  try {
    await stdout;
    await stderr;
    await provider.closeInput();
    expect(fired).toBe(true);
    await until(
      () => runtimeObserveOwnedProviderTree(provider.handle),
      o => o.state === 'drained',
    );
  } finally {
    clearTimeout(timer);
    await stop(provider);
  }
});

it.skipIf(!supported)('refuses an invalid process cap before launch and runs a launch at the bound', async () => {
  const directory = fileURLToPath(new URL('.', import.meta.url));
  const launch = (source: string, maxProcesses: number) =>
    runtimeSpawnOwnedProviderTree({
      command: process.execPath,
      args: ['-e', source],
      cwd: directory,
      environment: {...process.env, THREADNOTE_PROVIDER_TEST_VALUE: 'literal value'},
      maxProcesses,
    });
  for (const invalid of [0, 4097, 1.5]) expect(faultReason(() => launch('process.exit(9)', invalid))).toBe('identity');
  const provider = launch(
    'console.log(JSON.stringify([process.cwd(), process.env.THREADNOTE_PROVIDER_TEST_VALUE]))',
    4096,
  );
  const output = new Response(provider.stdout).text(),
    errors = new Response(provider.stderr).text();
  try {
    expect(JSON.parse(await output)).toEqual([EffectString.replace(/[\\/]$/u, '')(directory), 'literal value']);
    await errors;
    await provider.closeInput();
    const final = await until(
      () => runtimeObserveOwnedProviderTree(provider.handle),
      o => o.state === 'drained',
    );
    expect(final.leaderExitCode).toBe(0);
  } finally {
    await stop(provider);
  }
});

it.skipIf(!supported)('retains the native unreaped group anchor while independent Bun children complete', async () => {
  const provider = spawn('process.exit(3)');
  const output = new Response(provider.stdout).text(),
    errors = new Response(provider.stderr).text();
  try {
    await output;
    await errors;
    await provider.closeInput();
    for (let attempt = 0; attempt < 3; attempt++) {
      const other = Bun.spawn([process.execPath, '-e', 'process.exit(0)'], {stdout: 'ignore', stderr: 'ignore'});
      expect(await other.exited).toBe(0);
    }
    const final = await until(
      () => runtimeObserveOwnedProviderTree(provider.handle),
      o => o.state === 'drained',
    );
    expect(final.leaderExitCode).toBe(3);
  } finally {
    await stop(provider);
  }
});

it.skipIf(process.platform === 'win32' || !supported).each([0, -1, 1])(
  'retains the POSIX child reservation across zero waits and classifies terminal wait %i',
  async terminal => {
    // Generate bounded transient prefixes within one retained native launch per terminal example.
    const zeroCount = 65;
    let disposed = false,
      nativeReaped = false,
      calls = 0,
      originalWait: (() => number) | undefined,
      originalPid = 0;
    const sample = {
      enabled: false,
      release: [] as (() => void)[],
      wait(pid: number, _status: Int32Array, _flags: number, original: () => number) {
        const wait = () => {
          const result = original();
          if (result === pid) nativeReaped = true;
          return result;
        };
        originalWait = wait;
        originalPid = pid;
        calls++;
        if (calls <= zeroCount) return 0;
        return terminal === 0 ? wait() : terminal === -1 ? -1 : pid + 1;
      },
    };
    const previousSample = posixWaitSample.active;
    let cleanupProvider: RuntimeOwnedProviderProcess | undefined;
    posixWaitSample.active = sample;
    try {
      const provider = spawn('process.exit(3)');
      cleanupProvider = provider;
      sample.enabled = true;
      await new Response(provider.stdout).text();
      await new Response(provider.stderr).text();
      await provider.closeInput();
      // These synthetic zero returns do not consume the original native child or its PID reservation.
      const initial = await until(
        () => runtimeObserveOwnedProviderTree(provider.handle),
        () => calls > 0,
      );
      expect(initial).toMatchObject({state: 'running', stdioClosed: true});
      fc.assert(
        fc.property(fc.integer({min: 1, max: 8}), count => {
          const before = calls;
          for (let index = 0; index < count; index++)
            expect(runtimeObserveOwnedProviderTree(provider.handle)).toMatchObject({
              state: 'running',
              stdioClosed: true,
            });
          expect(calls).toBe(before + count);
        }),
        {numRuns: 8},
      );
      while (calls < zeroCount) expect(runtimeObserveOwnedProviderTree(provider.handle).state).toBe('running');
      if (terminal === 0) {
        const final = await until(
          () => runtimeObserveOwnedProviderTree(provider.handle),
          value => value.state === 'drained',
        );
        expect(final).toMatchObject({leaderExitCode: 3, stdioClosed: true});
        runtimeCloseOwnedProviderTree(provider.handle);
        disposed = true;
      } else {
        expect(runtimeObserveOwnedProviderTree(provider.handle).state).toBe('unknown');
        const failedCalls = calls;
        expect(runtimeObserveOwnedProviderTree(provider.handle).state).toBe('unknown');
        expect(calls).toBe(failedCalls);
        expect(() => runtimeTerminateOwnedProviderTree(provider.handle, 'kill')).toThrow();
        expect(() => runtimeCloseOwnedProviderTree(provider.handle)).toThrow();
      }
    } finally {
      sample.enabled = false;
      posixWaitSample.active = previousSample;
      // An injected unknown cannot use production close. Reap only this launch's captured native child,
      // then release the test's libraries; no reconstructed PID lookup or signal is used for cleanup.
      const provider = cleanupProvider;
      if (provider) {
        if (!nativeReaped && originalWait) {
          const wait = originalWait;
          await until(wait, value => value === originalPid);
        } else if (!nativeReaped && !disposed) await stop(provider);
        for (const release of sample.release) release();
      }
      // If spawn throws, native launch cleanup or its quarantine still owns every retained library.
      // Injection stays disabled, including in the proxy captured by a quarantined launch.
    }
  },
);

it.skipIf(process.platform !== 'win32' || !supported)(
  'atomically contains native child creation and refuses an actual Job breakaway request',
  async () => {
    const fixture = `
    import {dlopen} from 'bun:ffi';
    const k=dlopen('kernel32.dll',{
      CreateProcessW:{args:['buffer','buffer','ptr','ptr','i32','u32','ptr','ptr','buffer','buffer'],returns:'i32'},
      CloseHandle:{args:['u64'],returns:'i32'},GetLastError:{args:[],returns:'u32'}
    });
    const wide=s=>{const b=new Uint16Array(s.length+1);for(let i=0;i<s.length;i++)b[i]=s.charCodeAt(i);return b;};
    const app=process.execPath;
    const run=flags=>{const start=new BigUint64Array(13);new DataView(start.buffer).setUint32(0,104,true);const info=new BigUint64Array(3);
      const ok=k.symbols.CreateProcessW(wide(app),wide('"'+app+'" -e "process.exit(0)"'),null,null,0,0x08000000|flags,null,null,start,info);
      const error=ok?0:k.symbols.GetLastError();if(ok){k.symbols.CloseHandle(info[1]);k.symbols.CloseHandle(info[0]);}return {ok,error};};
    process.stdout.write(JSON.stringify({contained:run(0),breakaway:run(0x01000000)})+String.fromCharCode(10));k.close();
  `;
    const provider = spawn(fixture);
    const output = new Response(provider.stdout).text(),
      errors = new Response(provider.stderr).text();
    try {
      await provider.closeInput();
      expect(JSON.parse(await output)).toEqual({contained: {ok: 1, error: 0}, breakaway: {ok: 0, error: 5}});
      expect(await errors).toBe('');
      await until(
        () => runtimeObserveOwnedProviderTree(provider.handle),
        o => o.state === 'drained',
      );
    } finally {
      await stop(provider);
    }
  },
);

it.skipIf(!supported)(
  'signals only the captured original group or Job and leaves a separate owned provider running',
  async () => {
    const windows = process.platform === 'win32',
      prior = jobSample.active,
      kernel = windows
        ? dlopen('kernel32.dll', {
            GetLastError: {args: [], returns: 'u32'},
            SetLastError: {args: ['u32'], returns: 'void'},
          })
        : undefined;
    // Actual handles/IDs remain private keys. Only two aliases, finite results and counts are rendered.
    const jobs: {
        accounting: {total: number; active: number} | null;
        createsContinued: number;
        exitsSeen: number;
        exitsContinued: number;
        threadsCreated: number;
        threadsExited: number;
        wait: number | null;
        identityQueriesFailed: boolean;
        identityMatches: boolean;
      }[] = [],
      handles = new Map<unknown, number>(),
      processes = new Map<number, number>(),
      processIds = new Map<unknown, number>(),
      creationTimes = new Map<number, bigint>(),
      trace: {api: string; job: number | null; result: number; error: number; kind: number | null}[] = [];
    let creator: number | undefined,
      affinityMatches = true,
      pendingEvent: {pid: number; kind: number} | undefined,
      currentJob: number | undefined,
      secondKillAt: number | undefined,
      firstUnknown: {millisecondsSinceKill: number | null; native: ReturnType<typeof snapshot>} | undefined;
    const snapshot = () => ({
      jobs: EffectArray.map(jobs, job => ({...job, accounting: job.accounting ? {...job.accounting} : null})),
      affinityMatches,
      trace: EffectArray.map(trace, call => ({...call})),
      observerIncomplete: diagnostic.incomplete,
    });
    const diagnostic: NonNullable<typeof jobSample.active> = {
      incomplete: false,
      getLastError: () => kernel?.symbols.GetLastError() ?? 0,
      setLastError: code => {
        kernel?.symbols.SetLastError(code);
      },
      called() {},
      sample(name, args, result, error) {
        if (name === 'CreateJobObjectW' && result !== 0n && result !== 0) {
          if (jobs.length >= 2) {
            diagnostic.incomplete = true;
            return;
          }
          currentJob = jobs.length;
          handles.set(result, currentJob);
          jobs.push({
            accounting: null,
            createsContinued: 0,
            exitsSeen: 0,
            exitsContinued: 0,
            threadsCreated: 0,
            threadsExited: 0,
            wait: null,
            identityQueriesFailed: false,
            identityMatches: true,
          });
        }
        if (name === 'GetCurrentThreadId' && typeof result === 'number') {
          creator ??= result;
          affinityMatches &&= result === creator;
          return;
        }
        if (
          name === 'CreateProcessW' &&
          result !== 0 &&
          args[9] instanceof BigUint64Array &&
          currentJob !== undefined
        ) {
          const pi = args[9];
          processes.set(Number(pi[2] & 0xffffffffn), currentJob);
          handles.set(pi[0], currentJob);
          processIds.set(pi[0], Number(pi[2] & 0xffffffffn));
        }
        if (name === 'WaitForDebugEvent' && result !== 0 && args[0] instanceof Uint8Array) {
          const view = new DataView(args[0].buffer, args[0].byteOffset, args[0].byteLength);
          pendingEvent = {pid: view.getUint32(4, true), kind: view.getUint32(0, true)};
        }
        if (name === 'IsProcessInJob' && result !== 0 && args[2] instanceof Int32Array && args[2][0] === 1) {
          const owner = handles.get(args[1]);
          if (owner !== undefined && handles.size < 2048) {
            handles.set(args[0], owner);
            if (pendingEvent?.kind === 3 && processes.size < 512) {
              processes.set(pendingEvent.pid, owner);
              processIds.set(args[0], pendingEvent.pid);
            }
          }
        }
        const owner =
            handles.get(args[0]) ??
            (name === 'ContinueDebugEvent' && typeof args[0] === 'number' ? processes.get(args[0]) : undefined) ??
            (name === 'WaitForDebugEvent' && result !== 0 && pendingEvent
              ? processes.get(pendingEvent.pid)
              : undefined),
          job = owner === undefined ? undefined : jobs[owner];
        if (name === 'DuplicateHandle' && result !== 0 && args[3] instanceof BigUint64Array) {
          const source = handles.get(args[1]);
          if (source !== undefined && handles.size < 2048) {
            handles.set(args[3][0], source);
            const pid = processIds.get(args[1]);
            if (pid !== undefined) processIds.set(args[3][0], pid);
          }
        }
        if (
          name === 'QueryInformationJobObject' &&
          args[1] === 1 &&
          job &&
          result !== 0 &&
          args[2] instanceof Uint8Array
        ) {
          const view = new DataView(args[2].buffer, args[2].byteOffset, args[2].byteLength);
          job.accounting = {total: view.getUint32(36, true), active: view.getUint32(40, true)};
        }
        if (name === 'WaitForSingleObject' && job && typeof result === 'number') job.wait = result;
        if ((name === 'GetProcessId' || name === 'GetProcessTimes') && job && result === 0)
          job.identityQueriesFailed = true;
        const expectedPid = processIds.get(args[0]);
        if (name === 'GetProcessId' && job && expectedPid !== undefined) job.identityMatches &&= result === expectedPid;
        if (
          name === 'GetProcessTimes' &&
          job &&
          result !== 0 &&
          expectedPid !== undefined &&
          args[1] instanceof BigUint64Array
        ) {
          const creation = args[1][0],
            priorCreation = creationTimes.get(expectedPid);
          job.identityMatches &&= creation !== 0n && (priorCreation === undefined || creation === priorCreation);
          if (creationTimes.size < 512) creationTimes.set(expectedPid, creation);
        }
        if (name === 'WaitForDebugEvent' && result !== 0 && job && pendingEvent?.kind === 5) job.exitsSeen++;
        if (name === 'ContinueDebugEvent' && result !== 0 && job && pendingEvent) {
          if (pendingEvent.kind === 3) job.createsContinued++;
          if (pendingEvent.kind === 5) job.exitsContinued++;
          if (pendingEvent.kind === 2 || pendingEvent.kind === 3) job.threadsCreated++;
          if (pendingEvent.kind === 4) job.threadsExited++;
        }
        if (name === 'TerminateJobObject' && owner === 1) secondKillAt ??= performance.now();
        if (
          typeof result === 'number' &&
          (name === 'WaitForDebugEvent' ||
            name === 'ContinueDebugEvent' ||
            name === 'QueryInformationJobObject' ||
            name === 'WaitForSingleObject' ||
            name === 'GetOverlappedResult' ||
            ((name === 'GetProcessId' || name === 'GetProcessTimes') && result === 0))
        ) {
          if (trace.length === 16) trace.shift();
          trace.push({
            api: name,
            job: owner ?? null,
            result: name === 'GetProcessId' ? Number(result > 0) : result,
            error,
            kind:
              name === 'ContinueDebugEvent' || (name === 'WaitForDebugEvent' && result !== 0)
                ? (pendingEvent?.kind ?? null)
                : null,
          });
        }
      },
    };
    if (windows) jobSample.active = diagnostic;
    try {
      const first = spawn('setInterval(()=>{},1000)'),
        second = spawn('setInterval(()=>{},1000)');
      const outputs = [first.stdout.cancel(), first.stderr.cancel(), second.stdout.cancel(), second.stderr.cancel()];
      const secondCancellation: Array<'pending' | 'fulfilled' | 'rejected'> = ['pending', 'pending'];
      for (const [index, output] of outputs.slice(2).entries())
        void output.then(
          () => {
            secondCancellation[index] = 'fulfilled';
          },
          () => {
            secondCancellation[index] = 'rejected';
          },
        );
      let firstDrained: ReturnType<typeof runtimeObserveOwnedProviderTree> | undefined;
      try {
        runtimeTerminateOwnedProviderTree(first.handle, 'kill');
        await first.closeInput();
        await outputs[0];
        await outputs[1];
        firstDrained = await until(
          () => runtimeObserveOwnedProviderTree(first.handle),
          o => o.state === 'drained',
        );
        expect(runtimeObserveOwnedProviderTree(second.handle).state).toBe('running');
      } finally {
        await stop(first);
        await stop(second, observation => {
          if (windows && observation.state === 'unknown' && !firstUnknown)
            firstUnknown = {
              millisecondsSinceKill: secondKillAt === undefined ? null : Math.round(performance.now() - secondKillAt),
              native: snapshot(),
            };
        }).catch(error => {
          if (error instanceof Error) {
            let secondObserved: ReturnType<typeof runtimeObserveOwnedProviderTree> | 'unavailable' = 'unavailable';
            try {
              secondObserved = runtimeObserveOwnedProviderTree(second.handle);
            } catch {
              // Preserve the original stop failure if observation itself is unavailable.
            }
            error.message += `; two-provider drain ${JSON.stringify({
              first: firstDrained
                ? {
                    state: firstDrained.state,
                    stdioClosed: firstDrained.stdioClosed,
                    leaderExitCode: firstDrained.leaderExitCode,
                  }
                : 'unavailable',
              second:
                secondObserved === 'unavailable'
                  ? 'unavailable'
                  : {
                      state: secondObserved.state,
                      stdioClosed: secondObserved.stdioClosed,
                      leaderExitCode: secondObserved.leaderExitCode,
                    },
              secondCancellation,
              nativeProof: windows ? {firstUnknown, final: snapshot()} : undefined,
            })}`;
          }
          return Promise.reject(error);
        });
        await Promise.all(outputs);
      }
    } finally {
      jobSample.active = prior;
      kernel?.close();
    }
  },
);

it.skipIf(process.platform !== 'win32' || !supported)(
  'round-trips actual Windows argv without a shell, including empty, quote, backslash and metacharacter arguments',
  async () => {
    const expected = ['', 'space value', 'quote"value', 'tail\\', '\\"', '%PATH%&|^<>'];
    const provider = runtimeSpawnOwnedProviderTree({
      command: process.execPath,
      args: [
        '-e',
        'process.stdout.write(JSON.stringify(process.argv.slice(1))+String.fromCharCode(10))',
        '--',
        ...expected,
      ],
      cwd: process.cwd(),
      environment: process.env,
    });
    const output = new Response(provider.stdout).text(),
      errors = new Response(provider.stderr).text();
    try {
      await provider.closeInput();
      expect(JSON.parse(await output)).toEqual(expected);
      expect(await errors).toBe('');
      await until(
        () => runtimeObserveOwnedProviderTree(provider.handle),
        o => o.state === 'drained',
      );
    } finally {
      await stop(provider);
    }
  },
);

it.skipIf(!supported)(
  'drains actual stdout through EOF when its reader cancels immediately after one delivered chunk',
  async () => {
    const provider = spawn("process.stdout.write('one'+String.fromCharCode(10));setInterval(()=>{},1000)");
    const reader = provider.stdout.getReader();
    const errors = provider.stderr.cancel();
    try {
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.length).toBeGreaterThan(0);
      const cancelled = reader.cancel();
      runtimeTerminateOwnedProviderTree(provider.handle, 'kill');
      await provider.closeInput();
      await cancelled;
      await errors;
      const final = await until(
        () => runtimeObserveOwnedProviderTree(provider.handle),
        o => o.state === 'drained',
      );
      expect(final.stdioClosed).toBe(true);
    } finally {
      reader.releaseLock();
      await stop(provider);
    }
  },
);
