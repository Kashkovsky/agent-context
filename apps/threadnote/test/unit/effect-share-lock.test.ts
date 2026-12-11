import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Effect, Fiber, FileSystem, Layer, Option, Path, Result, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {FileLockLost, FileLockTimeout} from '@threadnote/platform/file/lock';
import {
  acquireSharedRepositoryHomeLease,
  CONTAINER_BOOT_ID_SOURCE,
  ContainerInstanceIdentityUnavailable,
  observeSharedRepositoryHomeLock,
  readContainerInstanceIdentity,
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
  const lockFile = (home: string) => join(home, 'threadnote', 'shared-repository.lock');
  /** A lease that an earlier process left with the PID of this one, as another process start. */
  const acquireOverLease = (
    owner: {readonly instanceIdentity?: string; readonly processId?: number},
    instanceIdentity: string | undefined,
    ownerRunning = true,
  ) =>
    TestClock.withLive(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-shared-lease-'});
        yield* fs.makeDirectory(path.join(home, 'threadnote'), {recursive: true});
        yield* fs.writeFileString(
          lockFile(home),
          `${JSON.stringify({processId: system.processId, ...owner, processStartIdentity: 'earlier-start', token: 'earlier', version: 1})}\n`,
          {mode: 0o600},
        );
        const startIdentity = () => Effect.succeed('this-start');
        return yield* acquireSharedRepositoryHomeLease(home, {
          ...(instanceIdentity === undefined ? {} : {instanceIdentity}),
          waitTimeoutMilliseconds: 200,
        }).pipe(
          Effect.provideService(
            SystemInfo,
            SystemInfo.of({
              ...system,
              canonicalProcessStartIdentity: startIdentity,
              isProcessRunning: processId => processId === system.processId || ownerRunning,
              processStartIdentity: startIdentity,
            }),
          ),
          Effect.result,
        );
      }),
    ).pipe(provideTestLayer(TestSystemInfoLayer.pipe(Layer.provideMerge(BunServices.layer))));
  const timedOut = (result: Result.Result<unknown, unknown>) =>
    result._tag === 'Failure' && Schema.is(FileLockTimeout)(result.failure);

  effectIt.effect('a crash restart in the same container takes over the lease of its crashed instance at once', () =>
    Effect.gen(function* () {
      expect((yield* acquireOverLease({instanceIdentity: 'boot/pod-a'}, 'boot/pod-a'))._tag).toBe('Success');
    }),
  );

  effectIt.effect('a lease of another container with the same PID is not taken over early', () =>
    Effect.gen(function* () {
      expect(timedOut(yield* acquireOverLease({instanceIdentity: 'boot/pod-a'}, 'boot/pod-b'))).toBe(true);
    }),
  );

  effectIt.effect('without the container identity on either side the lease waits for the stale age', () =>
    Effect.gen(function* () {
      expect(timedOut(yield* acquireOverLease({}, 'boot/pod-a'))).toBe(true);
      expect(timedOut(yield* acquireOverLease({instanceIdentity: 'boot/pod-a'}, undefined))).toBe(true);
    }),
  );

  effectIt.effect('an owner PID that is not running here proves only an owner of the same container dead', () =>
    Effect.gen(function* () {
      // Another container can run in another PID namespace, where this process does not see the owner PID.
      const owner = {instanceIdentity: 'boot/pod-a', processId: 2_000_000_000};
      expect(timedOut(yield* acquireOverLease(owner, 'boot/pod-b', false))).toBe(true);
      expect(timedOut(yield* acquireOverLease(owner, undefined, false))).toBe(true);
      expect((yield* acquireOverLease(owner, 'boot/pod-a', false))._tag).toBe('Success');
      expect((yield* acquireOverLease({processId: 2_000_000_000}, 'boot/pod-b', false))._tag).toBe('Success');
    }),
  );

  effectIt.effect('the writer fails closed on Linux when a source of the container identity is unreadable', () =>
    Effect.gen(function* () {
      const system = yield* SystemInfo;
      const identity = (platform: NodeJS.Platform, bootId: string | undefined, required: boolean) =>
        readContainerInstanceIdentity({
          readSource: file =>
            file === CONTAINER_BOOT_ID_SOURCE
              ? bootId === undefined
                ? Effect.fail('unreadable')
                : Effect.succeed(bootId)
              : Effect.succeed('pod-a\n'),
          required,
        }).pipe(Effect.provideService(SystemInfo, SystemInfo.of({...system, platform})), Effect.result);
      const unavailable = yield* identity('linux', undefined, true);
      expect(unavailable._tag).toBe('Failure');
      if (unavailable._tag === 'Failure') {
        expect(Schema.is(ContainerInstanceIdentityUnavailable)(unavailable.failure)).toBe(true);
        expect(unavailable.failure.sources).toEqual([CONTAINER_BOOT_ID_SOURCE]);
        expect(unavailable.failure.message).toContain(CONTAINER_BOOT_ID_SOURCE);
      }
      expect((yield* identity('linux', ' ', true))._tag).toBe('Failure');
      // Without `required`, and on other platforms, the lease keeps the stale-age recovery.
      expect(yield* identity('linux', undefined, false)).toEqual(Result.succeed(undefined));
      expect(yield* identity('darwin', undefined, true)).toEqual(Result.succeed(undefined));
      expect(yield* identity('linux', 'boot-1\n', true)).toEqual(Result.succeed('boot-1/pod-a'));
    }).pipe(provideTestLayer(TestSystemInfoLayer.pipe(Layer.provideMerge(BunServices.layer)))),
  );

  effectIt.effect('the lease reports its loss when another process replaces it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-shared-lease-'});
      const {lost} = yield* acquireSharedRepositoryHomeLease(home);
      yield* fs.writeFileString(path.join(home, 'threadnote', 'shared-repository.lock'), 'another-owner\n');
      const fiber = yield* Effect.forkChild(Effect.result(lost));
      yield* TestClock.adjust('201 seconds');
      const result = yield* Fiber.join(fiber);
      expect(result._tag === 'Failure' && Schema.is(FileLockLost)(result.failure)).toBe(true);
    }).pipe(provideTestLayer(TestSystemInfoLayer.pipe(Layer.provideMerge(BunServices.layer)))),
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
