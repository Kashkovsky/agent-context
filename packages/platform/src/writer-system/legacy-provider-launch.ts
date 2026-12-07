import {dlopen} from 'bun:ffi';
import {
  platformPathFor,
  runtimeArchitecture,
  runtimeCurrentUserId,
  runtimeNativeDescriptorOperations,
} from '../system.js';
import {sha256HexSync} from '../sha256.js';
import {writerFail as fail} from './fault.js';
import {assertPosixPrivateProviderPath, linuxRuntimeLibc, posixFileFlags} from './posix-native.js';

declare const THREADNOTE_LINUX_PROVIDER_LAUNCHER_SHA256: string | null;

/** Freeze the exact helper image compiled into this standalone release's trust policy. */
export function openLegacyProviderLauncher(): number {
  if (
    typeof THREADNOTE_LINUX_PROVIDER_LAUNCHER_SHA256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(THREADNOTE_LINUX_PROVIDER_LAUNCHER_SHA256)
  )
    return fail('unsupported-platform');
  const fs = runtimeNativeDescriptorOperations();
  const path = platformPathFor('linux');
  const file = path.join(path.dirname(fs.realpathSync('/proc/self/exe')), 'runtime', 'linux-provider-launch');
  assertPosixPrivateProviderPath(file, 'file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | posixFileFlags);
  const digest = THREADNOTE_LINUX_PROVIDER_LAUNCHER_SHA256;
  let bytes: Uint8Array;
  try {
    const before = fs.fstatSync(fd, {bigint: true});
    if (
      !before.isFile() ||
      before.uid !== BigInt(runtimeCurrentUserId() ?? -1) ||
      before.nlink !== 1n ||
      (before.mode & 0o7777n) !== 0o700n ||
      before.size === 0n ||
      before.size > 64n * 1024n
    )
      return fail('identity');
    bytes = new Uint8Array(Number(before.size));
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return fail('identity');
    const after = fs.fstatSync(fd, {bigint: true});
    const named = fs.lstatSync(file, {bigint: true});
    for (const observation of [after, named]) {
      if (
        observation.dev !== before.dev ||
        observation.ino !== before.ino ||
        observation.mode !== before.mode ||
        observation.uid !== before.uid ||
        observation.nlink !== before.nlink ||
        observation.size !== before.size ||
        observation.ctimeNs !== before.ctimeNs ||
        observation.mtimeNs !== before.mtimeNs
      )
        return fail('identity');
    }
    if (sha256HexSync(bytes) !== digest) return fail('identity');
  } finally {
    fs.closeSync(fd);
  }
  return sealLauncher(bytes, digest);
}

const requiredSeals = 0x0f; // F_SEAL_SEAL | F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE

function sealLauncher(bytes: Uint8Array, digest: string): number {
  // The libc floor predates the memfd_create wrapper. Use the Linux syscall on the two supported architectures.
  const systemCall = runtimeArchitecture === 'x64' ? 319n : runtimeArchitecture === 'arm64' ? 279n : undefined;
  if (systemCall === undefined) return fail('unsupported-platform');
  const fs = runtimeNativeDescriptorOperations();
  const lib = dlopen(linuxRuntimeLibc().library, {
    syscall: {args: ['i64', 'buffer', 'u64'], returns: 'i64'},
    fcntl: {args: ['i32', 'i32', 'i64'], returns: 'i32'},
    fchmod: {args: ['i32', 'u32'], returns: 'i32'},
  });
  try {
    const label = new TextEncoder().encode('threadnote-provider-launch\0');
    const created = lib.symbols.syscall(systemCall, label, 3n); // MFD_CLOEXEC | MFD_ALLOW_SEALING
    if (created < 0n || created > 0x7fffffffn) return fail('unsupported-platform');
    const fd = Number(created);
    try {
      if (lib.symbols.fchmod(fd, 0o700) !== 0) return fail('unsupported-platform');
      if (fs.writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return fail('io');
      if (lib.symbols.fcntl(fd, 1033, BigInt(requiredSeals)) !== 0) return fail('unsupported-platform'); // F_ADD_SEALS
      const seals = lib.symbols.fcntl(fd, 1034, 0n); // F_GET_SEALS
      if (seals < 0 || (seals & requiredSeals) !== requiredSeals) return fail('identity');
      // Read back the sealed bytes. This also covers a write through another descriptor before the seals took effect.
      const sealed = new Uint8Array(bytes.length);
      if (
        fs.fstatSync(fd, {bigint: true}).size !== BigInt(bytes.length) ||
        fs.readSync(fd, sealed, 0, sealed.length, 0) !== sealed.length ||
        sha256HexSync(sealed) !== digest
      )
        return fail('identity');
      return fd;
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  } finally {
    lib.close();
  }
}
