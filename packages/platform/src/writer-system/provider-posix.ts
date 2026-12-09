import {
  runtimeCurrentPlatform,
  runtimeCurrentUserId,
  runtimeAssertProcessExistsSync,
  runtimeAssertProcessGroupExistsSync,
  runtimeNativeDescriptorOperations,
} from '../system.js';
import {providerOutputSource} from './provider-output-source.js';
import {Array as EffectArray, String as EffectString, Record as EffectRecord, Option} from 'effect';
import {dlopen, ptr, read} from 'bun:ffi';
import {withNativeArguments} from './native-arguments.js';
import {openLegacyProviderLauncher} from './legacy-provider-launch.js';
import {writerFail as fail} from './fault.js';
import {
  linuxRuntimeLibc,
  readPosixProcessIdentity,
  requirePosixWriterPlatform,
  readDarwinOriginalProcessResources,
} from './posix-native.js';
import {
  OwnedProviderResourceLedger,
  ownedProviderExpectedDarwinImage,
  type OwnedProviderBackend,
  type RuntimeOwnedProviderExpectedDarwinImage,
  type RuntimeOwnedProviderLaunch,
} from './provider-contract.js';

const fs = runtimeNativeDescriptorOperations();
const validResourceBytes = (value: number) => Number.isSafeInteger(value) && value >= 0;

/**
 * Linux reports VmRSS and VmHWM from approximate per-CPU RSS counters, so a later VmHWM, or wait4's terminal ru_maxrss,
 * can read below an earlier sample of the same process. The tree's peak is the running maximum of every valid sample.
 * An invalid sample yields NaN, so the strict ledger still rejects it. darwin and Windows peaks are monotonic and never
 * pass through this clamp.
 */
export class LinuxRunningResourcePeak {
  private peak = 0;
  next(current: number, highWater: number): number {
    if (!validResourceBytes(current) || !validResourceBytes(highWater)) return Number.NaN;
    this.peak = Math.max(this.peak, current, highWater);
    return this.peak;
  }
}

const encoder = new TextEncoder();
const pause = () => Bun.sleep(5);
const again = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK' || error.code === 'EINTR');
function text(value: string): Uint8Array {
  if (EffectString.includes('\0')(value) || encoder.encode(value).length > 1_048_576) return fail('path');
  return encoder.encode(`${value}\0`);
}
function pointers(values: readonly Uint8Array[]): BigUint64Array {
  return new BigUint64Array([...EffectArray.map(values, value => BigInt(ptr(value))), 0n]);
}

const CS_VALID = 0x1,
  CS_GET_TASK_ALLOW = 0x4,
  CS_HARD = 0x100,
  CS_KILL = 0x200,
  CS_RUNTIME = 0x10000,
  CS_DEBUGGED = 0x10000000;
/** A refused suspended child must be reaped within this bound, so the refusal never quarantines the next launch. */
const SUSPENDED_REAP_MILLISECONDS = 2000;
/**
 * Kernel-attested image binding for a child spawned with POSIX_SPAWN_START_SUSPENDED: no user-space instruction has
 * run yet. An equal cdhash means an identical CodeDirectory, so every page the child can execute is a page hashed by it,
 * and CS_KILL makes the kernel kill the child on any page that differs. The entitlement operations are 7 (XML blob)
 * and 16 (DER blob).
 */
function assertDarwinImage(pid: number, image: RuntimeOwnedProviderExpectedDarwinImage): void {
  const lib = dlopen('/usr/lib/libSystem.B.dylib', {
    csops: {args: ['i32', 'u32', 'buffer', 'u64'], returns: 'i32'},
  });
  try {
    const status = new Uint32Array(1),
      cdhash = new Uint8Array(20);
    if (
      lib.symbols.csops(pid, 0, new Uint8Array(status.buffer), 4n) !== 0 ||
      lib.symbols.csops(pid, 5, cdhash, 20n) !== 0
    )
      fail('code-signature-unavailable');
    for (const operation of [7, 16]) {
      // No entitlements: success with the buffer untouched (or a zero header). A present blob either fails with
      // ERANGE (it is larger than the buffer) or is copied with its nonzero magic.
      const blob = new Uint8Array(16).fill(0xa5),
        header = blob.subarray(0, 8);
      if (
        lib.symbols.csops(pid, operation, blob, 16n) !== 0 ||
        !(header.every(value => value === 0xa5) || header.every(value => value === 0))
      )
        fail('image-mismatch', 'entitlements');
    }
    const flags = status[0];
    if ((flags & CS_VALID) === 0) fail('image-mismatch', 'valid');
    if ((flags & CS_KILL) === 0) fail('image-mismatch', 'kill');
    if (image.requireRuntime && (flags & (CS_HARD | CS_RUNTIME)) !== (CS_HARD | CS_RUNTIME))
      fail('image-mismatch', 'runtime');
    if ((flags & (CS_GET_TASK_ALLOW | CS_DEBUGGED)) !== 0) fail('image-mismatch', 'debuggable');
    if (Buffer.from(cdhash).toString('hex') !== image.cdhash) fail('image-mismatch', 'cdhash');
  } finally {
    lib.close();
  }
}

/**
 * Spawn without a ChildProcess reaper. The unreaped original leader reserves its PID/PGID
 * until the entire original group is observed empty. Signalling never reconstructs ownership
 * from a persisted PID, and never occurs after that reservation is released.
 */
let quarantinedLaunch: (() => boolean) | undefined;
let spawnDirectoryAvailable: boolean | undefined;
/** The direct spawn needs addchdir_np. GNU libc supplies it from 2.29. */
function directSpawnAvailable(): boolean {
  if (runtimeCurrentPlatform() !== 'linux') return runtimeCurrentPlatform() === 'darwin';
  if (spawnDirectoryAvailable !== undefined) return spawnDirectoryAvailable;
  try {
    dlopen(linuxRuntimeLibc().library, {
      posix_spawn_file_actions_addchdir_np: {args: ['buffer', 'buffer'], returns: 'i32'},
    }).close();
    spawnDirectoryAvailable = true;
  } catch {
    spawnDirectoryAvailable = false;
  }
  return spawnDirectoryAvailable;
}

export function posixProviderSpawnAvailable(): boolean {
  if (directSpawnAvailable()) return true;
  if (runtimeCurrentPlatform() !== 'linux' || linuxRuntimeLibc().kind !== 'glibc') return false;
  try {
    fs.closeSync(openLegacyProviderLauncher());
    return true;
  } catch {
    return false;
  }
}

export function spawnPosixProvider(options: RuntimeOwnedProviderLaunch): OwnedProviderBackend {
  const legacy = !directSpawnAvailable();
  if (legacy && (runtimeCurrentPlatform() !== 'linux' || linuxRuntimeLibc().kind !== 'glibc'))
    return fail('unsupported-platform');
  if (quarantinedLaunch) {
    if (!quarantinedLaunch()) return fail('identity');
    quarantinedLaunch = undefined;
  }
  requirePosixWriterPlatform();
  const image = ownedProviderExpectedDarwinImage(options.expectedDarwinImage, runtimeCurrentPlatform());
  if (
    !EffectString.startsWith('/')(options.command) ||
    !EffectString.startsWith('/')(options.cwd) ||
    options.args.length > 4096
  )
    return fail('path');
  const cwdBytes = text(options.cwd);
  const path = runtimeCurrentPlatform() === 'darwin' ? '/usr/lib/libSystem.B.dylib' : linuxRuntimeLibc().library;
  const launchSymbols = {
    posix_spawn: {args: ['buffer', 'buffer', 'buffer', 'buffer', 'buffer', 'buffer'], returns: 'i32'},
    posix_spawnattr_init: {args: ['buffer'], returns: 'i32'},
    posix_spawnattr_destroy: {args: ['buffer'], returns: 'i32'},
    posix_spawnattr_setflags: {args: ['buffer', 'i16'], returns: 'i32'},
    posix_spawnattr_setpgroup: {args: ['buffer', 'i32'], returns: 'i32'},
    posix_spawn_file_actions_init: {args: ['buffer'], returns: 'i32'},
    posix_spawn_file_actions_destroy: {args: ['buffer'], returns: 'i32'},
    posix_spawn_file_actions_adddup2: {args: ['buffer', 'i32', 'i32'], returns: 'i32'},
    posix_spawn_file_actions_addclose: {args: ['buffer', 'i32'], returns: 'i32'},
    getpgid: {args: ['i32'], returns: 'i32'},
    getsid: {args: ['i32'], returns: 'i32'},
    read: {args: ['i32', 'buffer', 'u64'], returns: 'i64'},
    write: {args: ['i32', 'buffer', 'u64'], returns: 'i64'},
    wait4: {args: ['i32', 'buffer', 'i32', 'buffer'], returns: 'i32'},
    kill: {args: ['i32', 'i32'], returns: 'i32'},
  } as const;
  const lib = legacy
    ? dlopen(path, launchSymbols)
    : dlopen(path, {
        ...launchSymbols,
        posix_spawn_file_actions_addchdir_np: {args: ['buffer', 'buffer'], returns: 'i32'},
      });
  const nativeIo = providerIoLibrary(path);
  const fcntl = nativeIo.fcntl;
  const pipes: number[] = [];
  const attr = new BigUint64Array(64),
    actions = new BigUint64Array(16);
  let attrReady = false,
    actionsReady = false,
    transferred = false,
    pid = 0,
    suspended = false,
    groupEstablished = !legacy;
  const check = (status: number) => {
    if (status !== 0) fail('io');
  };
  const closeFd = (fd: number) => {
    const index = pipes.indexOf(fd);
    if (index >= 0) pipes.splice(index, 1);
    fs.closeSync(fd);
  };
  const reserve = (fd: number) => {
    // The launcher consumes descriptors 3–5. Keep every source descriptor outside that range.
    if (!legacy || fd > 5) return fd;
    const relocated = fcntl(fd, 1030, 6); // F_DUPFD_CLOEXEC
    if (relocated < 6) return fail('io');
    pipes.push(relocated);
    closeFd(fd);
    return relocated;
  };
  const keep = (fd: number) => {
    pipes.push(fd);
    return reserve(fd);
  };
  const makePipe = () => {
    const pair = new Int32Array(2);
    check(nativeIo.pipe(pair));
    if (pair[0] < 3 || pair[1] < 3) {
      for (const fd of pair) if (fd >= 0) fs.closeSync(fd);
      return fail('io');
    }
    // Register both ends before relocation so failure still closes both descriptors.
    for (const fd of pair) pipes.push(fd);
    for (const fd of pair) check(fcntl(fd, 2, 1)); // FD_CLOEXEC
    return [reserve(pair[0]), reserve(pair[1])] as const;
  };
  const nonBlocking = (fd: number) => {
    const flags = fcntl(fd, 3, 0);
    if (
      flags < 0 ||
      fcntl(fd, 4, flags | fs.constants.O_NONBLOCK) !== 0 ||
      (fcntl(fd, 3, 0) & fs.constants.O_NONBLOCK) === 0
    )
      fail('io');
  };
  const readLauncherStatus = (fd: number, deadline: number): number | undefined => {
    const word = new Int32Array(1);
    const bytes = new Uint8Array(word.buffer);
    do {
      const length = lib.symbols.read(fd, bytes, 4n);
      if (length === 4n) return word[0];
      if (length === 0n) return undefined;
      if (length !== -1n || ![4, 11].includes(nativeIo.errno())) return fail('io'); // EINTR or EAGAIN
      Bun.sleepSync(1);
    } while (performance.now() < deadline);
    return fail('io');
  };
  try {
    check(lib.symbols.posix_spawnattr_init(attr));
    attrReady = true;
    check(lib.symbols.posix_spawn_file_actions_init(actions));
    actionsReady = true;
    const launcher = legacy ? keep(openLegacyProviderLauncher()) : undefined;
    if (!legacy) {
      check(lib.symbols.posix_spawnattr_setpgroup(attr, 0));
      // Darwin: SETSID | CLOEXEC_DEFAULT, plus START_SUSPENDED for a required image attestation.
      check(
        lib.symbols.posix_spawnattr_setflags(
          attr,
          runtimeCurrentPlatform() === 'darwin' ? 0x0400 | 0x4000 | (image ? 0x0080 : 0) : 0x0080,
        ),
      );
      const addDirectory: unknown = Reflect.get(lib.symbols, 'posix_spawn_file_actions_addchdir_np');
      if (typeof addDirectory !== 'function') return fail('unsupported-platform');
      if (Reflect.apply(addDirectory, undefined, [actions, cwdBytes]) !== 0) fail('io');
    }
    const stdio = [makePipe(), makePipe(), makePipe()];
    for (let i = 0; i < stdio.length; i++)
      check(lib.symbols.posix_spawn_file_actions_adddup2(actions, stdio[i][i === 0 ? 0 : 1], i));
    let control:
      {cwd: number; statusPipe: readonly [number, number]; releasePipe: readonly [number, number]} | undefined;
    if (legacy) {
      const cwd = keep(fs.openSync(options.cwd, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | 0x00080000));
      const statusPipe = makePipe();
      const releasePipe = makePipe();
      check(lib.symbols.posix_spawn_file_actions_adddup2(actions, cwd, 3));
      check(lib.symbols.posix_spawn_file_actions_adddup2(actions, statusPipe[1], 4));
      check(lib.symbols.posix_spawn_file_actions_adddup2(actions, releasePipe[0], 5));
      nonBlocking(statusPipe[0]);
      control = {cwd, statusPipe, releasePipe};
    }
    for (const fd of pipes) if (fd !== launcher) check(lib.symbols.posix_spawn_file_actions_addclose(actions, fd));
    const launchPath = launcher === undefined ? options.command : `/proc/self/fd/${launcher}`;
    const argv = EffectArray.map(
      legacy ? [launchPath, options.command, ...options.args] : [options.command, ...options.args],
      text,
    );
    const env = EffectArray.map(
      EffectArray.filter(
        EffectRecord.toEntries(options.environment),
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
      ([key, value]) => {
        if (!key || EffectString.includes('=')(key) || EffectString.includes('\0')(key)) return fail('identity');
        return text(`${key}=${value}`);
      },
    );
    const output = new Int32Array(1);
    const argumentPointers = pointers(argv),
      environmentPointers = pointers(env),
      command = text(launchPath);
    check(
      withNativeArguments([...argv, ...env, argumentPointers, environmentPointers, command], () =>
        lib.symbols.posix_spawn(output, command, actions, attr, argumentPointers, environmentPointers),
      ),
    );
    pid = output[0];
    if (pid <= 0) fail('identity');
    let identity: string | undefined;
    if (control && launcher !== undefined) {
      const {cwd, statusPipe, releasePipe} = control;
      closeFd(launcher);
      closeFd(cwd);
      closeFd(statusPipe[1]);
      closeFd(releasePipe[0]);
      const deadline = performance.now() + SUSPENDED_REAP_MILLISECONDS;
      if (readLauncherStatus(statusPipe[0], deadline) !== 0) fail('io');
      identity = readPosixProcessIdentity(pid, true);
      if (lib.symbols.getpgid(pid) !== pid || lib.symbols.getsid(pid) !== pid) fail('identity');
      groupEstablished = true;
      if (lib.symbols.write(releasePipe[1], new Uint8Array([1]), 1n) !== 1n) fail('io');
      closeFd(releasePipe[1]);
      if (readLauncherStatus(statusPipe[0], deadline) !== undefined) fail('io');
      closeFd(statusPipe[0]);
    }
    if (image) {
      suspended = true;
      assertDarwinImage(pid, image);
      if (lib.symbols.kill(pid, 19) !== 0) fail('identity'); // SIGCONT
      suspended = false;
    }
    const [[stdinRead, stdinWrite], [stdoutRead, stdoutWrite], [stderrRead, stderrWrite]] = stdio;
    for (const fd of [stdinRead, stdoutWrite, stderrWrite]) closeFd(fd);
    for (const fd of [stdinWrite, stdoutRead, stderrRead]) nonBlocking(fd);
    const result = makeOwned({
      pid,
      identity: identity ?? readPosixProcessIdentity(pid, true),
      stdinWrite,
      stdoutRead,
      stderrRead,
      lib: {
        symbols: lib.symbols,
        close: () => {
          lib.close();
          nativeIo.close();
        },
      },
      errno: nativeIo.errno,
      closeFd,
    });
    transferred = true;
    return result;
  } catch (error) {
    for (const fd of [...pipes])
      try {
        closeFd(fd);
      } catch {
        // Closing an uncertain descriptor is never retried; preserve the original launch failure.
      }
    if (pid > 0) {
      // Before release the helper cannot fork. Its unreaped original PID is the only established authority.
      lib.symbols.kill(groupEstablished ? -pid : pid, 9);
      let reaped = false;
      const cleanup = () => {
        if (!reaped) {
          const result = lib.symbols.wait4(pid, new Int32Array(1), 1, new Uint8Array(144));
          if (result !== pid) return false;
          reaped = true;
        }
        if (!groupEstablished) return true;
        try {
          runtimeAssertProcessGroupExistsSync(pid);
          return false;
        } catch (error) {
          return isMissing(error);
        }
      };
      // A refused suspended child never ran and cannot fork, and SIGKILL ends it without its cooperation. Reap it now,
      // within a bound, so this refusal does not quarantine the next launch. Only a reap that misses the bound falls
      // back to the quarantine below.
      let done = cleanup();
      for (const until = Date.now() + SUSPENDED_REAP_MILLISECONDS; suspended && !done && Date.now() < until;) {
        Bun.sleepSync(1);
        done = cleanup();
      }
      if (!done) {
        transferred = true; // The quarantine, rather than the thrown launch, now owns these native libraries.
        quarantinedLaunch = () => {
          if (!cleanup()) return false;
          lib.close();
          nativeIo.close();
          return true;
        };
      }
    }
    throw error;
  } finally {
    // On success the library remains owned by the capability until close.
    if (actionsReady) lib.symbols.posix_spawn_file_actions_destroy(actions);
    if (attrReady) lib.symbols.posix_spawnattr_destroy(attr);
    if (!transferred) {
      lib.close();
      nativeIo.close();
    }
  }
}

function makeOwned(input: {
  pid: number;
  identity: string;
  stdinWrite: number;
  stdoutRead: number;
  stderrRead: number;
  lib: {
    readonly symbols: {
      readonly wait4: (pid: number, status: Int32Array, flags: number, usage: Uint8Array) => number;
      readonly kill: (pid: number, signal: number) => number;
      readonly read: (fd: number, bytes: Uint8Array, size: bigint) => bigint;
      readonly write: (fd: number, bytes: Uint8Array, size: bigint) => bigint;
    };
    readonly close: () => void;
  };
  closeFd: (fd: number) => void;
  errno: () => number;
}): OwnedProviderBackend {
  const {pid, identity, lib, closeFd} = input;
  const resources = new OwnedProviderResourceLedger(1),
    resourceMember = {},
    linuxPeak = new LinuxRunningResourcePeak();
  const retry = () => {
    const errno = input.errno();
    return errno === 4 || errno === (runtimeCurrentPlatform() === 'darwin' ? 35 : 11);
  };
  let inputOpen = true,
    inputClosing = false,
    closed = false,
    unknown = false,
    ioUnknown = false,
    reaped = false,
    groupEmpty = false;
  let leaderExitCode: number | null = null,
    writes = 0,
    writeBytes = 0;
  const eof = [false, false];
  let tail = Promise.resolve();
  const writable = async (bytes: Uint8Array, signal?: AbortSignal) => {
    let offset = 0;
    while (offset < bytes.length) {
      if (signal?.aborted) throw signal.reason ?? new Error('Provider input aborted');
      if (!inputOpen || closed) throw new Error('Provider input closed');
      try {
        const chunk = bytes.subarray(offset, Math.min(offset + 65_536, bytes.length));
        const result = lib.symbols.write(input.stdinWrite, chunk, BigInt(chunk.length));
        if (result === -1n && retry()) {
          await pause();
          continue;
        }
        const count = Number(result);
        if (count < 1) throw new Error('Provider input made no progress');
        offset += count;
        await Bun.sleep(1);
      } catch (error) {
        if (!again(error)) throw error;
        await pause();
      }
    }
  };
  const streams = EffectArray.map([input.stdoutRead, input.stderrRead], (fd, index) => {
    let discarding = false,
      failed = false;
    const pump = async (controller?: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
      try {
        const bytes = new Uint8Array(65_536);
        while (!closed && !eof[index]) {
          try {
            const result = lib.symbols.read(fd, bytes, BigInt(bytes.length));
            if (result === -1n && retry()) {
              await pause();
              continue;
            }
            if (result < 0n || result > BigInt(bytes.length)) throw new Error('Provider output read failed');
            const count = Number(result);
            if (count === 0) {
              eof[index] = true;
              closeFd(fd);
              if (!discarding) controller?.close();
              return;
            }
            await Bun.sleep(1);
            if (!discarding) {
              controller?.enqueue(bytes.subarray(0, count));
              return;
            }
          } catch (error) {
            if (!again(error)) throw error;
            await pause();
          }
        }
      } catch (error) {
        ioUnknown = true;
        failed = true;
        if (!discarding) controller?.error(error);
      }
    };
    return new ReadableStream<Uint8Array>(
      providerOutputSource(
        pump,
        () => {
          discarding = true;
        },
        () => !closed && !eof[index] && !failed,
      ),
      {highWaterMark: 1},
    );
  });
  const observe = () => {
    const stdioClosed = EffectArray.every(eof, Boolean) && writes === 0;
    if (closed) return {state: 'drained' as const, leaderExitCode, stdioClosed};
    if (!unknown && !groupEmpty)
      try {
        if (reaped) {
          // Reaping releases the PID reservation: no further signalling is permitted, even on a new matching PID.
          try {
            runtimeAssertProcessGroupExistsSync(pid);
            unknown = true;
          } catch (error) {
            if (isMissing(error)) groupEmpty = true;
            else unknown = true;
          }
        } else {
          const leader = readGroupMember(pid);
          if (leader.identity !== identity || leader.group !== pid || leader.uid !== runtimeCurrentUserId())
            unknown = true;
          else if (leader.zombie) {
            leaderExitCode = leader.exitCode;
            const members = listGroup(pid);
            if (members === undefined) unknown = true;
            else if (members.length === 1 && members[0].zombie) {
              const status = new Int32Array(1),
                usage = new Uint8Array(144 + 32);
              usage.fill(0xa5);
              const result = lib.symbols.wait4(pid, status, 1, usage.subarray(0, 144));
              // A zombie leader can still have exiting threads: WNOHANG zero retains the reservation.
              if (result !== pid && result !== 0) unknown = true;
              else if (result === pid) {
                reaped = true;
                // This is the sole original native waiter. Never reap another process for accounting.
                const linux = runtimeCurrentPlatform() === 'linux',
                  peak = new DataView(usage.buffer).getBigInt64(32, true),
                  bytes = Number(peak * (linux ? 1024n : 1n));
                if (peak < 0n || !Number.isSafeInteger(bytes) || !usage.subarray(144).every(value => value === 0xa5))
                  resources.invalidate();
                else resources.capture(resourceMember, 0, linux ? linuxPeak.next(0, bytes) : bytes, true);
                const raw = status[0];
                leaderExitCode = (raw & 0x7f) === 0 ? (raw >>> 8) & 0xff : 128 + (raw & 0x7f);
                try {
                  runtimeAssertProcessGroupExistsSync(pid);
                  unknown = true;
                } catch (error) {
                  if (isMissing(error)) groupEmpty = true;
                  else unknown = true;
                }
              }
            }
          }
        }
      } catch {
        unknown = true;
      }
    return {
      state:
        unknown || ioUnknown
          ? ('unknown' as const)
          : groupEmpty && stdioClosed
            ? ('drained' as const)
            : ('running' as const),
      leaderExitCode,
      stdioClosed,
    };
  };
  return {
    pid,
    identity,
    observeResources() {
      observe();
      if (unknown || ioUnknown) resources.invalidate();
      if (!reaped && !closed) {
        try {
          const member = readGroupMember(pid);
          if (member.identity !== identity || member.group !== pid || member.uid !== runtimeCurrentUserId())
            fail('identity');
          // A zombie's live task/proc image is not a terminal high-water receipt. wait4 owns that transition.
          if (member.zombie) {
            resources.invalidate();
            return {state: 'unknown' as const};
          }
          if (runtimeCurrentPlatform() === 'darwin') {
            const sample = readDarwinOriginalProcessResources(pid, identity);
            resources.capture(resourceMember, sample.current, sample.peak);
          } else {
            const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
            if (status.length > 65536 || readPosixProcessIdentity(pid, true) !== identity) fail('identity');
            const value = (field: string) => {
              const match = new RegExp(`^${field}:[\\t ]+(\\d+)[\\t ]+kB[\\t ]*$`, 'mu').exec(status);
              if (!match) return fail('identity');
              const bytes = Number(match[1]) * 1024;
              if (!Number.isSafeInteger(bytes)) fail('identity');
              return bytes;
            };
            const current = value('VmRSS');
            resources.capture(resourceMember, current, linuxPeak.next(current, value('VmHWM')));
          }
        } catch {
          resources.invalidate();
        }
      }
      // wait4's child roll-up uses MAX, not a simultaneous whole-group sum. Never upgrade this coverage.
      return resources.observe('original-process');
    },
    stdout: streams[0],
    stderr: streams[1],
    observe,
    write(bytes, signal) {
      if (closed || unknown || inputClosing || !inputOpen || signal?.aborted)
        return Promise.reject(new Error('Provider input unavailable'));
      if (writes >= 64 || bytes.byteLength > 32 * 1024 * 1024 - writeBytes)
        return Promise.reject(new Error('Provider input capacity exceeded'));
      const copy = bytes.slice();
      writes++;
      writeBytes += copy.length;
      const accepted = tail.then(() => writable(copy, signal));
      const settled = accepted.finally(() => {
        writes--;
        writeBytes -= copy.length;
      });
      tail = settled.catch(() => undefined);
      return settled;
    },
    closeInput() {
      inputClosing = true;
      return tail.then(() => {
        if (inputOpen) {
          inputOpen = false;
          try {
            closeFd(input.stdinWrite);
          } catch (error) {
            ioUnknown = true;
            throw error;
          }
        }
      });
    },
    terminate(mode) {
      if (closed || groupEmpty) return;
      if (unknown || reaped) return fail('identity');
      const leader = readGroupMember(pid);
      if (leader.identity !== identity || leader.group !== pid || leader.uid !== runtimeCurrentUserId()) {
        unknown = true;
        return fail('identity');
      }
      if (lib.symbols.kill(-pid, mode === 'kill' ? 9 : 15) !== 0) {
        unknown = true;
        fail('identity');
      }
    },
    close() {
      if (closed) return;
      if (observe().state !== 'drained') return fail('identity');
      if (inputOpen) {
        inputOpen = false;
        try {
          closeFd(input.stdinWrite);
        } catch (error) {
          ioUnknown = true;
          throw error;
        }
      }
      closed = true;
      lib.close();
    },
  };
}
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH';
}
interface Member {
  readonly group: number;
  readonly uid: number;
  readonly identity: string;
  readonly zombie: boolean;
  readonly exitCode: number | null;
}
/** Decode a kernel wait status without consuming the original child's PID/PGID reservation. */
export function decodeUnreapedPosixExitStatus(value: string | undefined): number {
  if (value === undefined || !/^(?:0|[1-9]\d*)$/u.test(value)) return fail('identity');
  const status = Number(value);
  if (!Number.isSafeInteger(status) || status > 0xffff) return fail('identity');
  const signal = status & 0x7f;
  if (signal === 0) {
    if ((status & 0xff) !== 0) return fail('identity');
    return status >>> 8;
  }
  // Stopped/continued or malformed statuses cannot authenticate a zombie's termination.
  if (signal > 64 || status > 0xff) return fail('identity');
  return 128 + signal;
}
function readGroupMember(pid: number): Member {
  const identity = readPosixProcessIdentity(pid, true);
  if (runtimeCurrentPlatform() === 'linux') {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'),
      end = Option.getOrElse(EffectString.lastIndexOf(')')(text), () => -1),
      fields = EffectString.split(EffectString.trim(EffectString.slice(end + 2)(text)), /\s+/u);
    const info = fs.lstatSync(`/proc/${pid}`, {bigint: true});
    if (readPosixProcessIdentity(pid, true) !== identity || fields.length < 20) fail('identity');
    const zombie = fields[0] === 'Z';
    return {
      identity,
      uid: Number(info.uid),
      group: Number(fields[2]),
      zombie,
      // /proc/PID/stat field52 is the unreaped wait status; fields starts at field3 (state).
      exitCode: zombie ? decodeUnreapedPosixExitStatus(fields[49]) : null,
    };
  }
  const lib = dlopen('/usr/lib/libproc.dylib', {
    proc_pidinfo: {args: ['i32', 'i32', 'u64', 'buffer', 'i32'], returns: 'i32'},
  });
  try {
    const storage = new BigUint64Array(21),
      bytes = new Uint8Array(storage.buffer);
    bytes.fill(0xa5);
    if (
      lib.symbols.proc_pidinfo(pid, 3, 1n, bytes.subarray(0, 136), 136) !== 136 ||
      !bytes.subarray(136).every(v => v === 0xa5)
    )
      fail('identity');
    const v = new DataView(storage.buffer),
      observed = `darwin-proc-bsd-v1:${v.getBigUint64(120, true)}:${v.getBigUint64(128, true)}`;
    if (v.getUint32(12, true) !== pid || observed !== identity) fail('identity');
    return {
      identity,
      uid: v.getUint32(20, true),
      group: v.getUint32(100, true),
      zombie: v.getUint32(4, true) === 5,
      exitCode: (v.getUint32(8, true) >>> 8) & 0xff,
    };
  } finally {
    lib.close();
  }
}
/** True only when the kernel no longer has the PID: a reaped member, not an unreadable or foreign one. */
function memberGone(pid: number): boolean {
  if (runtimeCurrentPlatform() === 'linux') {
    try {
      fs.lstatSync(`/proc/${pid}`);
      return false;
    } catch (error) {
      return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
    }
  }
  try {
    runtimeAssertProcessExistsSync(pid);
    return false;
  } catch (error) {
    return isMissing(error);
  }
}
function listGroup(group: number): readonly Member[] | undefined {
  if (runtimeCurrentPlatform() === 'linux') {
    const names = fs.readdirSync('/proc');
    if (names.length > 65_536) return undefined;
    const members: Member[] = [];
    for (const name of names)
      if (/^[1-9]\d*$/u.test(name))
        try {
          const value = fs.readFileSync(`/proc/${name}/stat`, 'utf8'),
            end = Option.getOrElse(EffectString.lastIndexOf(')')(value), () => -1),
            fields = EffectString.split(EffectString.trim(EffectString.slice(end + 2)(value)), /\s+/u);
          if (Number(fields[2]) === group) members.push(readGroupMember(Number(name)));
        } catch {
          // A member can be reaped between the listing and its identity read. It has then left the group.
          if (!memberGone(Number(name))) return undefined;
        }
    return members;
  }
  const lib = dlopen('/usr/lib/libproc.dylib', {
    proc_listpids: {args: ['u32', 'u32', 'buffer', 'i32'], returns: 'i32'},
  });
  try {
    const storage = new Int32Array(4097);
    storage.fill(-1);
    const count = lib.symbols.proc_listpids(2, group, new Uint8Array(storage.buffer, 0, 4096 * 4), 4096 * 4);
    if (count < 4 || count >= 4096 * 4 || count % 4 !== 0 || storage[4096] !== -1) return undefined;
    const members: Member[] = [];
    for (const pid of storage.subarray(0, count / 4))
      if (pid > 0) {
        try {
          const member = readGroupMember(pid);
          if (member.group !== group) return undefined;
          members.push(member);
        } catch {
          if (!memberGone(pid)) return undefined;
        }
      }
    return members;
  } finally {
    lib.close();
  }
}

function providerIoLibrary(path: string) {
  if (runtimeCurrentPlatform() === 'darwin') {
    const lib = dlopen(path, {
      __fcntl: {args: ['i32', 'i32', 'i64'], returns: 'i32'},
      pipe: {args: ['buffer'], returns: 'i32'},
      __error: {args: [], returns: 'ptr'},
    });
    return {
      fcntl: (fd: number, command: number, value: number) => lib.symbols.__fcntl(fd, command, BigInt(value)),
      pipe: (pair: Int32Array) => lib.symbols.pipe(pair),
      errno: () => {
        const address = lib.symbols.__error();
        return address === null ? -1 : read.i32(address);
      },
      close: () => lib.close(),
    };
  }
  const lib = dlopen(path, {
    fcntl: {args: ['i32', 'i32', 'i64'], returns: 'i32'},
    pipe2: {args: ['buffer', 'i32'], returns: 'i32'},
    __errno_location: {args: [], returns: 'ptr'},
  });
  return {
    fcntl: (fd: number, command: number, value: number) => lib.symbols.fcntl(fd, command, BigInt(value)),
    pipe: (pair: Int32Array) => lib.symbols.pipe2(pair, 0x00080000),
    errno: () => {
      const address = lib.symbols.__errno_location();
      return address === null ? -1 : read.i32(address);
    },
    close: () => lib.close(),
  };
}

/** A read-only whole-group observation; it never mints the retained-child signalling capability. */
export function probePosixProviderTree(instance: {
  readonly pid: number;
  readonly identity: string;
}): 'present' | 'absent' | 'unknown' {
  if (!Number.isSafeInteger(instance.pid) || instance.pid <= 0 || instance.pid > 0x7fffffff || !instance.identity)
    return 'unknown';
  try {
    runtimeAssertProcessGroupExistsSync(instance.pid);
  } catch (error) {
    return isMissing(error) ? 'absent' : 'unknown';
  }
  try {
    const leader = readGroupMember(instance.pid);
    return leader.group === instance.pid &&
      leader.identity === instance.identity &&
      leader.uid === runtimeCurrentUserId()
      ? 'present'
      : 'unknown';
  } catch {
    return 'unknown';
  }
}
