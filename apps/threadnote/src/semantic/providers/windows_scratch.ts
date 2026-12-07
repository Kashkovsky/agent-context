import {Effect, Option, Schema, String as EffectString} from 'effect';
import {SecureRandom} from 'effect/crypto';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  RuntimeWriterFault,
  runtimeClosePrivateWriterDirectory,
  runtimeCreateWindowsPrivateScratch,
  runtimeProvisionPrivateWriterDirectory,
} from '@threadnote/platform/system';
import {LspFault, type LspWire} from '../lsp_transport.js';

export interface WindowsProviderScratchOwner {
  readonly wireState: {readonly attempted: boolean; readonly finish?: LspWire['finish']};
  readonly unknown: () => boolean;
}

// A typed disposal refusal retains scratch state. The session still retires its independent process owner.
export const releaseWindowsProviderScratch = (close: () => void) =>
  Effect.sync(close).pipe(
    Effect.catchDefect(cause => (Schema.is(RuntimeWriterFault)(cause) ? Effect.void : Effect.die(cause))),
  );

export const windowsProviderScratchDrained = Effect.fn('semantic.windowsProviderScratchDrained')(function* (
  owner: WindowsProviderScratchOwner | undefined,
) {
  const wire = owner?.wireState.finish;
  const receipt = wire ? yield* wire : undefined;
  return (
    owner !== undefined &&
    !owner.unknown() &&
    (receipt ? receipt.drained && receipt.stdioClosed : !owner.wireState.attempted)
  );
});

export const makeWindowsProviderScratch = Effect.fn('semantic.makeWindowsProviderScratch')(function* (
  path: string,
  prefix: 'go' | 'python' | 'rust',
  children: readonly string[],
  owner: WindowsProviderScratchOwner | undefined,
  retainNames = false,
) {
  const fail = () => LspFault.make({code: 'prerequisite'});
  const crypto = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  if (Option.isNone(crypto)) return yield* fail();
  const name = prefix + '-' + EffectString.slice(0, 32)(sha256HexSync(yield* crypto.value.randomBytes(16)));
  const parent = yield* Effect.acquireRelease(
    Effect.try({try: () => runtimeProvisionPrivateWriterDirectory(path), catch: fail}),
    directory => releaseWindowsProviderScratch(() => runtimeClosePrivateWriterDirectory(directory)),
  );
  const scratch = yield* Effect.acquireRelease(
    Effect.try({try: () => runtimeCreateWindowsPrivateScratch(parent, name, children, retainNames), catch: fail}),
    directory =>
      windowsProviderScratchDrained(owner).pipe(
        Effect.flatMap(drained => releaseWindowsProviderScratch(() => directory.close(drained))),
        Effect.ensuring(releaseWindowsProviderScratch(() => directory.close(false))),
      ),
  );
  return scratch.path;
});
