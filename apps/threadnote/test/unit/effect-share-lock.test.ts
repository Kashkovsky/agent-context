import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, Option, Path, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {FileLockTimeout} from '@threadnote/platform/file/lock';
import {
  acquireSharedRepositoryHomeLease,
  observeSharedRepositoryHomeLock,
} from '@threadnote/threadnote/effect/share/lock';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {SystemInfo} from '@threadnote/platform/system';
import {join, mkdir, mkdtemp, rm, writeFile} from '../helpers/effect-filesystem.js';
import {runEffect} from '../helpers/effect-runtime.js';

describe('shared repository lock observation', () => {
  let home: string;
  let lockPath: string;

  beforeEach(async () => {
    home = await mkdtemp('threadnote-shared-lock-observation-');
    lockPath = join(home, 'threadnote', 'shared-repository.lock');
    await mkdir(join(home, 'threadnote'), {recursive: true});
  });

  afterEach(async () => {
    await rm(home, {force: true, recursive: true});
  });

  it('accepts a fresh live lease only when process-start identity matches', async () => {
    await writeOwnerLock(lockPath, 'owner-start');

    await expect(observeWithIdentity(home, Option.some('owner-start'))).resolves.toBe('active');
  });

  it('rejects a fresh lease when the process-start identity mismatches', async () => {
    await writeOwnerLock(lockPath, 'owner-start');

    await expect(observeWithIdentity(home, Option.some('replacement-start'))).resolves.toBe('unhealthy');
  });

  it('rejects a fresh lease when the current process-start identity is unavailable', async () => {
    await writeOwnerLock(lockPath, 'owner-start');

    await expect(observeWithIdentity(home, Option.none())).resolves.toBe('unhealthy');
  });

  it('rejects legacy leases without a process-start identity', async () => {
    await writeFile(lockPath, '43210:legacy-owner\n', {mode: 0o600});

    await expect(observeWithIdentity(home, Option.some('owner-start'))).resolves.toBe('unhealthy');
  });
});

describe('shared repository home lease', () => {
  /** A lease that the crashed instance left: same PID as the new one, another process start. */
  const leaseOfCrashedInstance = (recoverReusedProcessIdImmediately: boolean) =>
    TestClock.withLive(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-shared-lease-'});
        yield* fs.makeDirectory(path.join(home, 'threadnote'), {recursive: true});
        yield* fs.writeFileString(
          path.join(home, 'threadnote', 'shared-repository.lock'),
          `${JSON.stringify({processId: process.pid, processStartIdentity: 'crashed-start', token: 'crashed', version: 1})}\n`,
          {mode: 0o600},
        );
        const system = yield* SystemInfo;
        return yield* acquireSharedRepositoryHomeLease(home, {
          recoverReusedProcessIdImmediately,
          waitTimeoutMilliseconds: 200,
        }).pipe(
          Effect.provideService(
            SystemInfo,
            SystemInfo.of({
              ...system,
              isProcessRunning: () => true,
              processStartIdentity: () => Effect.succeed('restarted-start'),
            }),
          ),
          Effect.result,
        );
      }),
    ).pipe(provideTestLayer(TestSystemInfoLayer.pipe(Layer.provideMerge(BunServices.layer))));

  effectIt.effect('a restarted server takes over the lease that its crashed instance left with the same PID', () =>
    Effect.gen(function* () {
      expect((yield* leaseOfCrashedInstance(true))._tag).toBe('Success');
      const waited = yield* leaseOfCrashedInstance(false);
      expect(waited._tag === 'Failure' && Schema.is(FileLockTimeout)(waited.failure)).toBe(true);
    }),
  );
});

async function writeOwnerLock(path: string, processStartIdentity: string): Promise<void> {
  await writeFile(
    path,
    `${JSON.stringify({processId: 43_210, processStartIdentity, token: 'owner-token', version: 1})}\n`,
    {mode: 0o600},
  );
}

async function observeWithIdentity(home: string, identity: Option.Option<string>) {
  return runEffect(
    Effect.gen(function* () {
      const system = yield* SystemInfo;
      return yield* observeSharedRepositoryHomeLock(home).pipe(
        Effect.provideService(
          SystemInfo,
          SystemInfo.of({
            ...system,
            isProcessRunning: () => true,
            processStartIdentity: () => Effect.succeed(Option.getOrUndefined(identity)),
          }),
        ),
      );
    }),
  );
}
