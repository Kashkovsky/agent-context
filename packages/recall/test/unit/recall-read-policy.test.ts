import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer, Path, PlatformError} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import * as SqlClient from 'effect/sql/SqlClient';
import type {SqlError} from 'effect/sql/SqlError';
import {CurrentTransformer} from 'effect/sql/Statement';
import {describe, expect, it} from 'vitest';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {SystemInfo} from '@threadnote/platform/system';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {loadRecallIndexData, readRecallIndexData, RecallReadyWorkerScope} from '@threadnote/recall/index';
import {removeLegacyRecallIndexArtifacts} from '../../src/index/cleanup.js';
import {useRecallDatabase} from '../../src/index/locks.js';
import {
  boundedRecallReadMmapBytes,
  makeRecallReadyWorkerScope,
  observeRecallReadyGeneration,
  RECALL_READY_READ_MMAP_LIMIT_BYTES,
  useRecallDatabaseReadOnly,
} from '../../src/index/read_policy.js';

const system = SystemInfo.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: import.meta.path}),
      Layer.succeed(ChildEnvironmentPolicy, {preserveIntendedChild: env => env, sanitizeExternal: env => env}),
    ),
  ),
);
const platform = Layer.mergeAll(BunServices.layer, cryptoLayer, system);

const mmapSize = Effect.flatMap(SqlClient.SqlClient, sql =>
  sql.unsafe<{readonly mmap_size: number}>('PRAGMA mmap_size').pipe(Effect.map(rows => rows[0]?.mmap_size)),
);

const database = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({prefix: 'recall-read-policy-'});
  const filename = path.join(directory, 'recall.sqlite');
  yield* useRecallDatabase<unknown, SqlError, never>(
    filename,
    Effect.flatMap(SqlClient.SqlClient, sql => sql.unsafe('CREATE TABLE data (value TEXT)')),
  );
  return filename;
});

describe('ready lexical read memory map', () => {
  effectIt.effect('maps a read-only connection only on request and never beyond the bound', () =>
    Effect.gen(function* () {
      const filename = yield* database;
      expect(yield* useRecallDatabaseReadOnly(filename, mmapSize)).toBe(0);
      expect(yield* useRecallDatabaseReadOnly(filename, mmapSize, {mmapBytes: 0})).toBe(0);
      expect(yield* useRecallDatabaseReadOnly(filename, mmapSize, {mmapBytes: 64 * 1024 * 1024})).toBe(
        64 * 1024 * 1024,
      );
      const requestedTooMuch = yield* useRecallDatabaseReadOnly(filename, mmapSize, {
        mmapBytes: 64 * RECALL_READY_READ_MMAP_LIMIT_BYTES,
      });
      expect(requestedTooMuch).toBeGreaterThan(0);
      expect(requestedTooMuch).toBeLessThanOrEqual(RECALL_READY_READ_MMAP_LIMIT_BYTES);
      expect(
        EffectArray.map([undefined, -1, Number.NaN, Number.POSITIVE_INFINITY], boundedRecallReadMmapBytes),
      ).toEqual([undefined, undefined, undefined, undefined]);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- This test is the scoped entry point for its platform layer.
    }).pipe(Effect.provide(BunServices.layer)),
  );

  effectIt.effect('requests the map only for reads that the ready-read worker opts in', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'recall-read-policy-home-'});
      const config = {account: 'local', agentContextHome: home, user: 'me'};
      const filename = path.join(home, 'data', 'local', 'user', 'me', 'memories', 'durable', 'alpha.md');
      yield* fs.makeDirectory(path.dirname(filename), {recursive: true});
      yield* fs.writeFileString(
        filename,
        formatMemoryDocument(
          'MEMORY',
          {
            kind: 'durable',
            sourceAgentClient: 'codex',
            status: 'active',
            timestamp: '2026-11-01T00:00:00.000Z',
            topic: 'read-policy',
          },
          '# Reader alpha\nUseful alpha sentinel evidence.',
        ),
      );
      yield* loadRecallIndexData(config, {includeInactive: false});
      const pragmas: string[] = [];
      const observe = CurrentTransformer.of(statement =>
        Effect.sync(() => {
          const [text] = statement.compile();
          if (/mmap_size/u.test(text)) pragmas.push(text);
          return statement;
        }),
      );
      const read = readRecallIndexData(config, {includeInactive: false, query: 'alpha'}).pipe(
        Effect.provideService(CurrentTransformer, observe),
      );

      const direct = yield* read;
      expect(pragmas).toEqual([]);
      const mapped = yield* read.pipe(Effect.provideService(RecallReadyWorkerScope, makeRecallReadyWorkerScope()));
      expect(pragmas).toEqual([`PRAGMA mmap_size = ${RECALL_READY_READ_MMAP_LIMIT_BYTES}`]);
      // The map changes how pages are read, never what the read returns.
      expect(mapped.candidates).toEqual(direct.candidates);
      expect(direct.candidates).toHaveLength(1);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- This test is the scoped entry point for its platform layer.
    }).pipe(Effect.provide(platform), TestClock.withLive),
  );

  effectIt.effect('keeps legacy cleanup best-effort when a mapped or open file cannot be removed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'recall-read-policy-cleanup-'});
      const lexical = path.join(home, 'indexes', 'lexical');
      yield* fs.makeDirectory(lexical, {recursive: true});
      for (const name of ['active-v1.sqlite', 'active-v1.sqlite-wal', 'active-v1.sqlite-shm'])
        yield* fs.writeFileString(path.join(lexical, name), '');
      // A legacy pointer whose generation a reader still holds.
      yield* fs.makeDirectory(path.join(lexical, 'generations'));
      yield* fs.writeFileString(path.join(lexical, 'generations', 'old.sqlite'), '');
      yield* fs.writeFileString(
        path.join(lexical, 'active-v1.pointer.json'),
        JSON.stringify({database: 'generations/old.sqlite'}),
      );
      const busy = (tag: 'Busy' | 'PermissionDenied') =>
        FileSystem.FileSystem.of({
          ...fs,
          remove: (target, options) =>
            EffectString.endsWith('.sqlite')(target)
              ? Effect.fail(PlatformError.systemError({_tag: tag, module: 'FileSystem', method: 'remove'}))
              : fs.remove(target, options),
        });
      yield* removeLegacyRecallIndexArtifacts(busy('Busy'), path, home, 2);
      yield* removeLegacyRecallIndexArtifacts(busy('PermissionDenied'), path, home, 2);
      // The held files stay, and so does the pointer to the held generation, so a later cleanup retries it.
      expect([...(yield* fs.readDirectory(lexical))].sort()).toEqual([
        'active-v1.pointer.json',
        'active-v1.sqlite',
        'generations',
      ]);
      expect(yield* fs.readDirectory(path.join(lexical, 'generations'))).toEqual(['old.sqlite']);
      yield* removeLegacyRecallIndexArtifacts(fs, path, home, 2);
      expect(yield* fs.readDirectory(lexical)).toEqual(['generations']);
      expect(yield* fs.readDirectory(path.join(lexical, 'generations'))).toEqual([]);
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- This test is the scoped entry point for its platform layer.
    }).pipe(Effect.provide(BunServices.layer)),
  );
});

describe('ready worker scope generations', () => {
  it('keeps shared state while each snapshot keeps its generation and drops it when a pointer moves', () => {
    const scope = makeRecallReadyWorkerScope();
    const fill = () => {
      scope.validatedSources.set('entry', undefined);
      scope.lexicalTerms.terms.set('text', ['text']);
      scope.lexicalTerms.characters = 4;
    };
    fill();
    observeRecallReadyGeneration(scope, 'active.sqlite', 'g1');
    observeRecallReadyGeneration(scope, 'inactive.sqlite', 'h1');
    observeRecallReadyGeneration(scope, 'active.sqlite', 'g1');
    expect([scope.validatedSources.size, scope.lexicalTerms.terms.size]).toEqual([1, 1]);
    observeRecallReadyGeneration(scope, 'active.sqlite', 'g2');
    expect([scope.validatedSources.size, scope.lexicalTerms.terms.size, scope.lexicalTerms.characters]).toEqual([
      0, 0, 0,
    ]);
    expect([...scope.generations]).toEqual([['active.sqlite', 'g2']]);
  });
});
