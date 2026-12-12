import * as BunServices from '@effect/platform-bun/BunServices';
import {describe, expect, it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import type {CodeGraphProgress} from '@threadnote/graph/types';
import {
  CODE_GRAPH_BUILD_STORAGE_FLOOR_BYTES as GIB,
  planCodeGraphBuildStorage,
} from '@threadnote/graph/indexer/storage_preflight';

let durableFree = 0;
let temporaryFree = 0;
const testSystem = SystemInfo.of({
  architecture: 'x64',
  availableDiskBytes: directory => Effect.succeed(directory === '/tmp' ? temporaryFree : durableFree),
  currentDirectory: () => process.cwd(),
  environment: () => process.env,
  developmentEntrypoint: '/test/threadnote.ts',
  intendedChildEnvironment: environment => environment,
  executablePath: process.execPath,
  homeDirectory: process.env.HOME ?? '/tmp',
  hardwareInfo: Effect.succeed({cpuModel: 'test', memoryBytes: 1, effectiveMemoryBytes: 1, operatingSystem: 'test'}),
  isProcessRunning: processId => processId === process.pid,
  memoryUsage: () => ({external: 0, heapUsed: 0, rss: 0}),
  processStartIdentity: () => Effect.as(Effect.void, undefined),
  runtimeVersion: Bun.version,
  pathDelimiter: process.platform === 'win32' ? ';' : ':',
  platform: process.platform,
  processId: process.pid,
  processArguments: process.argv,
  readLine: () => () => undefined,
  signalProcess: () => undefined,
  setExitCode: () => undefined,
  setEnvironmentVariable: () => undefined,
  stdinIsTTY: false,
  stdoutIsTTY: false,
  tempDirectory: '/tmp',
  userName: 'fixture',
});

const scanning: CodeGraphProgress = {
  accepted: 10,
  completed: 10,
  excluded: 0,
  phase: 'scanning',
  skipped: 0,
  total: 10,
  unit: 'files',
};

/** A 2 GiB sparse graph database stands in for a large existing graph. */
const plan = (durable: number, temporary: number, onProgress?: (progress: CodeGraphProgress) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    durableFree = durable;
    temporaryFree = temporary;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const database = path.join(directory, 'graph-v3.sqlite');
    yield* fs.writeFileString(database, '');
    yield* fs.truncate(database, 2 * GIB);
    return yield* planCodeGraphBuildStorage(database, testSystem.availableDiskBytes, onProgress, scanning).pipe(
      Effect.provideService(SystemInfo, testSystem),
    );
  });

describe('code graph build storage plan', () => {
  effectIt.layer(BunServices.layer)(it => {
    it.effect('refuses below the floor on either volume with the free space and the volume', () =>
      Effect.gen(function* () {
        expect(yield* plan(GIB / 2, 100 * GIB).pipe(Effect.flip)).toMatchObject({
          _tag: 'CodeGraphStoreNoSpaceError',
          message: expect.stringMatching(/1\.0 GiB free on the graph database volume.*0\.5 GiB is free/),
        });
        expect(yield* plan(100 * GIB, GIB / 4).pipe(Effect.flip)).toMatchObject({
          message: expect.stringContaining('temporary-files volume (TMPDIR)'),
        });
      }),
    );

    it.effect('warns and drains first below the database size, and defers the drain with room to spare', () =>
      Effect.gen(function* () {
        const reported: CodeGraphProgress[] = [];
        const warning = {availableBytes: 2 * GIB, filesystem: 'durable', requiredBytes: 3 * GIB} as const;
        expect(yield* plan(2 * GIB, 100 * GIB, progress => Effect.sync(() => reported.push(progress)))).toEqual({
          reclaimMode: 'required',
          warning,
        });
        // The warning rides on the build's current phase instead of reporting a phase the build left.
        expect(reported).toEqual([{...scanning, storage: warning}]);
        expect(yield* plan(10 * GIB, 100 * GIB)).toEqual({reclaimMode: 'deferred'});
      }),
    );
  });
});
