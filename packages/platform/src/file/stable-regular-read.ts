import {Array as EffectArray, Predicate} from 'effect';
import {SystemOperationError} from '../errors.js';

const nativeFileSystemModule = process.getBuiltinModule('fs');
const nativeFileSystemPromises = nativeFileSystemModule.promises;

export interface RuntimeBigIntStats {
  readonly birthtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mode: bigint;
  readonly mtimeNs: bigint;
  readonly size: bigint;
  readonly isDirectory: () => boolean;
  readonly isFile: () => boolean;
  readonly isSymbolicLink: () => boolean;
}

type StableReadUnavailable = {readonly status: 'replaced'} | {readonly status: 'missing'};
export type RuntimeRegularFileReadAttempt =
  {readonly status: 'read'; readonly bytes: Uint8Array} | StableReadUnavailable;
type StableHashAttempt = {readonly status: 'hashed'; readonly digest: string} | StableReadUnavailable;
type ReadOptions = {
  readonly signal?: AbortSignal;
  readonly replacement?: 'classify' | 'reject';
  readonly allowInitialMissing?: boolean;
};

/** One physical attempt; replacement evidence never carries accepted bytes. */
export function runtimeReadBoundedRegularFileAttempt(
  path: string,
  maximumBytes: number,
  options: {readonly signal?: AbortSignal; readonly replacement?: 'classify' | 'reject'} = {},
): Promise<RuntimeRegularFileReadAttempt> {
  return readBoundedRegularFile(path, maximumBytes, 'bytes', undefined, {
    ...options,
    allowInitialMissing: true,
  });
}

/** Read one regular file without following a stable symbolic-link target and reject path/file races. */
export async function runtimeReadBoundedStableRegularFile(
  path: string,
  maximumBytes: number,
  expected?: RuntimeBigIntStats,
): Promise<Uint8Array> {
  const result = await readBoundedRegularFile(path, maximumBytes, 'bytes', expected, {replacement: 'reject'});
  if (result.status !== 'read') throw SystemOperationError.make({message: 'Target changed during bounded read.'});
  return result.bytes;
}

/**
 * Hash a stable regular file with a bounded buffer and the same descriptor
 * fences as the byte reader. Report a digest only after those fences pass.
 */
export async function runtimeSha256BoundedStableRegularFile(
  path: string,
  maximumBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const result = await readBoundedRegularFile(path, maximumBytes, 'sha256', undefined, {replacement: 'reject', signal});
  if (result.status !== 'hashed') throw SystemOperationError.make({message: 'Target changed during bounded read.'});
  return result.digest;
}

function readBoundedRegularFile(
  path: string,
  maximumBytes: number,
  mode: 'bytes',
  expected: RuntimeBigIntStats | undefined,
  options: ReadOptions,
): Promise<RuntimeRegularFileReadAttempt>;
function readBoundedRegularFile(
  path: string,
  maximumBytes: number,
  mode: 'sha256',
  expected: RuntimeBigIntStats | undefined,
  options: ReadOptions,
): Promise<StableHashAttempt>;
async function readBoundedRegularFile(
  path: string,
  maximumBytes: number,
  mode: 'bytes' | 'sha256',
  expected: RuntimeBigIntStats | undefined,
  options: ReadOptions,
): Promise<RuntimeRegularFileReadAttempt | StableHashAttempt> {
  const checkCancellation = () => options.signal?.throwIfAborted();
  checkCancellation();
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0 || maximumBytes >= Number.MAX_SAFE_INTEGER) {
    throw SystemOperationError.make({message: 'Invalid read bound.'});
  }
  let pathBefore: RuntimeBigIntStats;
  try {
    pathBefore = await nativeFileSystemPromises.lstat(path, {bigint: true});
  } catch (error) {
    checkCancellation();
    if (options.allowInitialMissing && Predicate.isObject(error) && error.code === 'ENOENT') return {status: 'missing'};
    throw error;
  }
  checkCancellation();
  if (expected !== undefined && !sameStableRegularFile(expected, pathBefore)) {
    throw SystemOperationError.make({message: 'Target changed since preparation.'});
  }
  if (!boundedRegularFile(pathBefore, maximumBytes)) {
    throw SystemOperationError.make({message: 'Target is not a bounded stable regular file.'});
  }
  const flags =
    nativeFileSystemModule.constants.O_RDONLY |
    (nativeFileSystemModule.constants.O_NONBLOCK ?? 0) |
    (process.platform === 'win32' ? 0 : (nativeFileSystemModule.constants.O_NOFOLLOW ?? 0));
  checkCancellation();
  const opened = await nativeFileSystemPromises.open(path, flags);
  try {
    // Sequential probes ensure every issued operation settles before close,
    // including interruption and a failing metadata probe.
    checkCancellation();
    const openedBefore = await opened.stat({bigint: true});
    checkCancellation();
    const pathOpened = await nativeFileSystemPromises.lstat(path, {bigint: true});
    checkCancellation();
    if (!sameStableRegularFile(pathBefore, openedBefore) || !sameStableRegularFile(pathBefore, pathOpened)) {
      if (
        options.replacement !== 'reject' &&
        safeRegularFileReplacement([pathBefore, pathOpened], [openedBefore], maximumBytes)
      )
        return {status: 'replaced'};
      throw SystemOperationError.make({message: 'Target changed while opening.'});
    }
    const expectedBytes = Number(openedBefore.size);
    const hash = mode === 'sha256' ? new Bun.CryptoHasher('sha256') : undefined;
    // Byte reads allocate the observed size. Digest reads reuse one chunk.
    const bytes = new Uint8Array(hash === undefined ? expectedBytes : Math.min(1024 * 1024, expectedBytes));
    let offset = 0;
    while (offset < expectedBytes) {
      checkCancellation();
      const bufferOffset = hash === undefined ? offset : 0;
      const length = Math.min(bytes.length - bufferOffset, expectedBytes - offset);
      const {bytesRead} = await opened.read(bytes, bufferOffset, length, null);
      checkCancellation();
      if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > length) {
        throw SystemOperationError.make({message: 'Target returned an invalid read size.'});
      }
      if (bytesRead === 0) break;
      hash?.update(bytes.subarray(0, bytesRead));
      offset += bytesRead;
    }
    // One probe byte past the observed size proves the file did not grow during the read.
    const {bytesRead: grownBytes} = await opened.read(new Uint8Array(1), 0, 1, null);
    checkCancellation();
    if (!Number.isSafeInteger(grownBytes) || grownBytes < 0 || grownBytes > 1)
      throw SystemOperationError.make({message: 'Target returned an invalid read size.'});
    const openedAfter = await opened.stat({bigint: true});
    checkCancellation();
    const pathAfter = await nativeFileSystemPromises.lstat(path, {bigint: true});
    checkCancellation();
    if (
      !sameStableRegularFile(pathBefore, openedAfter) ||
      !sameStableRegularFile(pathBefore, pathAfter) ||
      grownBytes > 0 ||
      offset !== expectedBytes ||
      BigInt(offset) !== pathBefore.size
    ) {
      if (
        options.replacement !== 'reject' &&
        safeRegularFileReplacement([pathBefore, pathOpened, pathAfter], [openedBefore, openedAfter], maximumBytes)
      )
        return {status: 'replaced'};
      throw SystemOperationError.make({message: 'Target changed during bounded read.'});
    }
    return hash === undefined ? {status: 'read', bytes} : {status: 'hashed', digest: hash.digest('hex')};
  } finally {
    await opened.close();
    checkCancellation();
  }
}

function boundedRegularFile(info: RuntimeBigIntStats, maximumBytes: number): boolean {
  return stableRegularFile(info) && info.size >= 0n && info.size <= BigInt(maximumBytes);
}

function safeRegularFileReplacement(
  paths: readonly RuntimeBigIntStats[],
  descriptors: readonly RuntimeBigIntStats[],
  maximumBytes: number,
): boolean {
  const observations = [...paths, ...descriptors];
  const first = observations[0];
  return (
    first !== undefined &&
    EffectArray.every(observations, info => boundedRegularFile(info, maximumBytes) && info.dev === first.dev) &&
    EffectArray.every(descriptors, info => info.ino === descriptors[0]?.ino) &&
    EffectArray.some(observations, info => info.ino !== first.ino)
  );
}

export function stableRegularFile(info: RuntimeBigIntStats): boolean {
  return info.isFile() && !info.isSymbolicLink() && info.dev !== 0n && info.ino !== 0n;
}

export function sameStableRegularFile(left: RuntimeBigIntStats, right: RuntimeBigIntStats): boolean {
  return (
    stableRegularFile(left) &&
    stableRegularFile(right) &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}
