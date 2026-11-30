import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import * as Native from '@threadnote/platform/system';
import {Effect} from 'effect';
import {LspFault} from './lsp_transport.js';
import type {
  JavaHostCandidate,
  NativeTypeScriptHostCandidate,
  PythonHostCandidate,
  SdkHostCandidate,
  TypeScriptHostCandidate,
} from './host_catalog.js';

type SdkCandidate = typeof SdkHostCandidate.Type;

type Candidate =
  TypeScriptHostCandidate | NativeTypeScriptHostCandidate | PythonHostCandidate | SdkCandidate | JavaHostCandidate;

/** Every file tree a selected candidate executes or reads; the same roots the coordinator storage fence checks. */
export function semanticCandidateRoots(candidate: Candidate): readonly string[] {
  return 'runtimeCandidate' in candidate
    ? [
        candidate.runtimeCandidate.serverDirectory,
        candidate.runtimeCandidate.runtimeJavaHome,
        candidate.runtimeCandidate.projectJavaHome,
      ]
    : 'runtime' in candidate
      ? [candidate.runtime, candidate.serverDirectory, ...('sdkDirectory' in candidate ? [candidate.sdkDirectory] : [])]
      : [candidate.executable, candidate.sdkDirectory];
}

/**
 * A metadata snapshot of the candidate trees, without following links: path, device, inode, mode, link count, size,
 * and modification and change times in nanoseconds. Writing a file's bytes changes its change time even when the
 * modification time is reset, so an unchanged snapshot is the cheap per-request fence after one full digest.
 * Undefined means the snapshot could not be taken completely.
 */
export function semanticCandidateMetadata(
  roots: readonly string[],
  nativeSdk?: string,
  requireCanonicalRoots = false,
): string | undefined {
  const native = Native.runtimeNativeDescriptorOperations();
  const path = Native.platformPathFor(Native.runtimePlatform);
  const hasher = new Bun.CryptoHasher('sha256');
  // Bound native snapshots by the SDK verifier's entry limit, including the roots.
  const maximumEntries = nativeSdk === undefined ? 200_000 : 20_000;
  let entries = 0;
  const visit = (file: string): boolean => {
    if (++entries > maximumEntries) return false;
    const info = native.lstatSync(file, {bigint: true});
    hasher.update(
      JSON.stringify([
        file,
        String(info.dev),
        String(info.ino),
        String(info.mode),
        String(info.nlink),
        String(info.size),
        String(info.mtimeNs),
        String(info.ctimeNs),
      ]) + '\n',
    );
    if (!info.isDirectory()) return true;
    const directoryEntries = native.readdirSync(file);
    if (nativeSdk !== undefined && directoryEntries.length + entries > maximumEntries) return false;
    const names = EffectArray.map(directoryEntries, String).sort();
    // The SDK digest can follow Git metadata beyond these roots. Keep full verification for those SDKs.
    if (file === nativeSdk && EffectArray.some(names, name => EffectString.toLowerCase(name) === '.git')) return false;
    for (const name of names) if (!visit(path.join(file, name))) return false;
    return true;
  };
  try {
    for (const root of [...roots].sort()) {
      if ((nativeSdk !== undefined || requireCanonicalRoots) && native.realpathSync(root) !== root) return undefined;
      if (!visit(root)) return undefined;
    }
  } catch {
    return undefined;
  }
  return hasher.digest('hex');
}

/** Bind full candidate verification and its metadata to one coordinator session. */
export function makeSemanticCandidateFence<E, R>(
  candidate: Candidate,
  providerId: string,
  verifyStartup: () => Effect.Effect<void, E, R>,
) {
  return Effect.gen(function* () {
    const roots = semanticCandidateRoots(candidate);
    const nativeSdk =
      (providerId === 'gopls' || providerId === 'rust-analyzer') && 'sdkDirectory' in candidate
        ? candidate.sdkDirectory
        : undefined;
    const javaCandidate = providerId === 'jdtls' && 'runtimeCandidate' in candidate;
    const candidateMetadata = () => semanticCandidateMetadata(roots, nativeSdk, javaCandidate);
    // Native startup and read-time verification use the same full verifier.
    const startupMetadata = nativeSdk === undefined && !javaCandidate ? undefined : candidateMetadata();
    yield* verifyStartup();
    let fence = startupMetadata !== undefined && candidateMetadata() === startupMetadata ? startupMetadata : undefined;
    // Later requests compare metadata from around the last complete verification.
    const verifyCurrent = <A, E, R>(check: () => Effect.Effect<A, E, R>, cached?: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const before = candidateMetadata();
        if (cached !== undefined && before !== undefined && before === fence) return cached;
        fence = undefined;
        return check().pipe(
          Effect.tap(() =>
            Effect.suspend(() => {
              if (before === undefined) return Effect.void;
              const after = candidateMetadata();
              if (after !== before) return Effect.fail(LspFault.make({code: 'rejected'}));
              fence = after;
              return Effect.void;
            }),
          ),
        );
      });
    return verifyCurrent;
  });
}
