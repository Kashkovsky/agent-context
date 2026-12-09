import {Array as EffectArray} from 'effect';
import {describe, expect, it as effectIt} from '@effect/vitest';
import {Database} from 'bun:sqlite';
import {Effect, FileSystem, Layer, Path} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import * as FC from 'fast-check';
import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import type {ProjectResolutionLookupKey} from '@threadnote/graph/incremental/closure';
import {CodeGraphStore} from '@threadnote/graph/store';
import {CODE_GRAPH_SCHEMA_INITIALIZATION_RECEIPT_REVISION} from '@threadnote/graph/store/schema/revision';
import {
  planProjectResolutionCandidateScan,
  resolveIndexedProjectResolutionCandidateClosure,
  scanProjectResolutionCandidateClosure,
  type ProjectResolutionCandidateClosure,
  type ProjectResolutionCandidateIndex,
  type ProjectResolutionCandidateSpill,
  type ProjectResolutionCandidateSpillError,
  type ProjectResolutionReexportKeys,
} from '@threadnote/graph/store/resolution/candidate_closure';
import type {
  CodeGraphFileFacts,
  CodeGraphInventoryFile,
  CodeGraphReference,
  CodeGraphSymbol,
} from '@threadnote/graph/types';
import {
  createProjectionRecordBuffer,
  PROJECTION_SYMBOL_RECORD,
} from '@threadnote/graph/store/resolution/candidate_projection';
import {citationPlatformLayer} from '../helpers/citation-platform.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const storeLayer = CodeGraphStore.layer.pipe(Layer.provideMerge(citationPlatformLayer));
const CONTEXT = Effect2.pipe('c', EffectString.repeat(64));
const OTHER_CONTEXT = Effect2.pipe('d', EffectString.repeat(64));
const COMMIT = Effect2.pipe('1', EffectString.repeat(40));

describe('resolution-candidate closure oracle', () => {
  fcEffectProp(
    effectIt,
    'selects exactly the consumers an independent reverse model finds for every edit form',
    {edit: editArbitrary(), model: modelArbitrary(), pageMaximumFiles: FC.integer({max: 8, min: 1})},
    ({edit, model, pageMaximumFiles}) =>
      Effect.gen(function* () {
        const repository = repositoryFacts(model);
        const query = editQuery(model, edit);
        const closure = yield* fullScanClosure(repository, query, {pageMaximumFiles});
        const expected = independentClosure(repository, query);

        expect(closure.mode).toBe('eligible');
        if (closure.mode !== 'eligible') return;
        expect(closure.paths).toEqual(expected.paths);
        expect([...closure.affectedAliasLookupIdentities].sort()).toEqual(expected.aliasIdentities);
        expect([...closure.directAliasSymbolConflictIdentities].sort()).toEqual(expected.conflictIdentities);
        expect(canonicalReexports(closure.reexports)).toEqual(canonicalReexports(expected.baseReexports));
      }),
    {fastCheck: {numRuns: 300}},
  );

  fcEffectProp(
    effectIt,
    'spills full record buffers without changing the closure or the recorded evidence',
    {
      edit: editArbitrary(),
      model: modelArbitrary(),
      pageMaximumFiles: FC.integer({max: 8, min: 1}),
      spillCapacity: FC.integer({max: 6, min: 1}),
      weakFingerprint: FC.boolean(),
    },
    ({edit, model, pageMaximumFiles, spillCapacity, weakFingerprint}) =>
      Effect.gen(function* () {
        const repository = repositoryFacts(model);
        const query = editQuery(model, edit);
        const options = {pageMaximumFiles, ...(weakFingerprint ? {projectionFingerprint: collidingFingerprint} : {})};
        let memoryIndex: ProjectResolutionCandidateIndex | undefined;
        let spilledIndex: ProjectResolutionCandidateIndex | undefined;
        const inMemory = yield* fullScanClosure(repository, query, {
          ...options,
          onIndex: value => {
            memoryIndex = value;
          },
        });
        const spill = memorySpill();
        const spilled = yield* fullScanClosure(repository, query, {
          ...options,
          onIndex: value => {
            spilledIndex = value;
          },
          spill,
          spillCapacity,
        });
        if (memoryIndex!.referenceEntries > spillCapacity) expect(spill.appendedBytes()).toBeGreaterThan(0);

        expect(comparableClosure(spilled)).toEqual(comparableClosure(inMemory));
        expect(spilledIndex?.referenceEntries).toBe(memoryIndex?.referenceEntries);
        expect(yield* sortedIndexEntries(spilledIndex!)).toEqual(yield* sortedIndexEntries(memoryIndex!));
      }),
    {fastCheck: {numRuns: 150}},
  );

  effectIt.effect('merges spilled segments larger than one read block in persisted order', () =>
    Effect.gen(function* () {
      // 30 consumers of 400 distinct keys each: 12,000 references and as many symbols.
      const model: ResolutionModel = {
        barrels: [],
        consumers: Array.from({length: 30}, (_, consumer) =>
          Array.from({length: 400}, (_, key) => ({form: 'named' as const, name: `k${consumer}_${key}`, target: 0})),
        ),
        modules: [Array.from({length: 30 * 400}, (_, key) => `k${Math.floor(key / 400)}_${key % 400}`)],
      };
      const repository = repositoryFacts(model);
      const query = {additionalReexports: [], initialLookupKeys: []};
      let memoryIndex: ProjectResolutionCandidateIndex | undefined;
      let spilledIndex: ProjectResolutionCandidateIndex | undefined;
      yield* fullScanClosure(repository, query, {
        onIndex: value => {
          memoryIndex = value;
        },
      });
      const spill = memorySpill();
      yield* fullScanClosure(repository, query, {
        onIndex: value => {
          spilledIndex = value;
        },
        spill,
        spillCapacity: 9_000,
      });

      expect(spill.appendedBytes()).toBeGreaterThan(9_000 * 8);
      const spilledEntries = yield* sortedIndexEntries(spilledIndex!);
      expect(spilledEntries).toEqual(yield* sortedIndexEntries(memoryIndex!));
      expect(spilledEntries.references.length).toBeGreaterThan(4_096);
    }),
  );

  effectIt.effect('bounds spilled records and surfaces scratch storage failures', () =>
    Effect.gen(function* () {
      const model: ResolutionModel = {
        barrels: [],
        consumers: [[{form: 'named', name: 'alpha', target: 0}], [{form: 'named', name: 'beta', target: 0}]],
        modules: [['alpha', 'beta']],
      };
      const repository = repositoryFacts(model);
      const query = {additionalReexports: [], initialLookupKeys: []};
      const capped = yield* fullScanClosure(repository, query, {maximumSpilledRecords: 2, spillCapacity: 1});
      expect(capped).toMatchObject({
        detail: 'candidate-projection-spilled-records',
        mode: 'fallback',
        reason: 'project-closure-unbounded',
      });

      const failing: ProjectResolutionCandidateSpill = {
        append: () => Effect.fail({_tag: 'ProjectResolutionCandidateSpillError', cause: new Error('disk full')}),
        read: () => Effect.succeed(0),
      };
      const failed = yield* Effect.flip(fullScanClosure(repository, query, {spill: failing, spillCapacity: 1}));
      expect(failed._tag).toBe('ProjectResolutionCandidateSpillError');
    }),
  );
});

describe('persisted resolution-candidate index', () => {
  effectIt.layer(storeLayer)(it => {
    fcEffectProp(
      it,
      'resolves the same closure as the full scan for every later edit against the same base',
      {
        edits: FC.array(editArbitrary(), {maxLength: 4, minLength: 1}),
        maximumSelectedFiles: FC.oneof(FC.constant(1_000), FC.integer({max: 4, min: 0})),
        model: modelArbitrary(),
        pageMaximumFiles: FC.integer({max: 8, min: 1}),
        spillCapacity: FC.option(FC.integer({max: 6, min: 1}), {nil: undefined}),
        weakFingerprint: FC.boolean(),
      },
      ({edits, maximumSelectedFiles, model, pageMaximumFiles, spillCapacity, weakFingerprint}) =>
        Effect.gen(function* () {
          const store = yield* CodeGraphStore;
          const databasePath = yield* readyBaseDatabase('base');
          const repository = repositoryFacts(model);
          const options = {
            maximumSelectedFiles,
            pageMaximumFiles,
            ...(weakFingerprint ? {projectionFingerprint: collidingFingerprint} : {}),
          };
          let index: ProjectResolutionCandidateIndex | undefined;
          // The evidence does not depend on the edit that first collected it.
          yield* fullScanClosure(repository, editQuery(model, edits[0]), {
            ...options,
            ...(spillCapacity === undefined ? {} : {spillCapacity}),
            onIndex: value => {
              index = value;
            },
          });
          expect(index).toBeDefined();
          expect(yield* store.recordResolutionCandidateIndex!(databasePath, 'base', CONTEXT, index!)).toBe(true);
          const receipt = yield* store.resolutionCandidateIndex!(databasePath, 'base', CONTEXT);
          if (receipt.state !== 'indexed') throw new Error(`Expected recorded evidence, received ${receipt.state}.`);

          for (const edit of edits) {
            const query = editQuery(model, edit);
            const scanned = yield* fullScanClosure(repository, query, options);
            const indexed = yield* resolveIndexedProjectResolutionCandidateClosure({
              additionalReexports: query.additionalReexports,
              initialLookupKeys: query.initialLookupKeys,
              lookup: lookup => store.matchResolutionCandidateIndex!(databasePath, 'base', CONTEXT, lookup),
              maximumSelectedFiles,
              ...(weakFingerprint ? {projectionFingerprint: collidingFingerprint} : {}),
              reexports: receipt.reexports,
            });
            expect(comparableClosure(indexed)).toEqual(comparableClosure(scanned));
          }
        }),
      {fastCheck: {numRuns: 40}},
    );

    it.effect('reports another attribution context as missing and an absent owner as unavailable', () =>
      Effect.gen(function* () {
        const store = yield* CodeGraphStore;
        const databasePath = yield* readyBaseDatabase('base');
        const index = yield* collectedIndex({barrels: [], consumers: [[]], modules: [['alpha']]});
        expect(yield* store.resolutionCandidateIndex!(databasePath, 'base', CONTEXT)).toEqual({state: 'missing'});
        expect(yield* store.recordResolutionCandidateIndex!(databasePath, 'base', CONTEXT, index)).toBe(true);

        expect(yield* store.resolutionCandidateIndex!(databasePath, 'base', OTHER_CONTEXT)).toEqual({
          state: 'missing',
        });
        expect(yield* store.resolutionCandidateIndex!(databasePath, 'missing', CONTEXT)).toEqual({
          state: 'unavailable',
        });
        expect(
          yield* store.matchResolutionCandidateIndex!(databasePath, 'base', OTHER_CONTEXT, {
            maximumReferencePaths: 10,
            referenceFingerprints: new Set([1n]),
            symbolFingerprints: new Set(),
          }),
        ).toBeUndefined();
        expect(yield* store.recordResolutionCandidateIndex!(databasePath, 'missing', CONTEXT, index)).toBe(false);
      }),
    );

    it.effect('records degraded evidence paths after the scanned paths and returns them with the receipt', () =>
      Effect.gen(function* () {
        const store = yield* CodeGraphStore;
        const databasePath = yield* readyBaseDatabase('base');
        const model: ResolutionModel = {
          barrels: [],
          consumers: [[{form: 'named', name: 'alpha', target: 0}]],
          modules: [['alpha']],
        };
        const repository = repositoryFacts(model);
        const degradedPath = repository.files[0].path;
        let index: ProjectResolutionCandidateIndex | undefined;
        yield* fullScanClosure(
          repository,
          {additionalReexports: [], initialLookupKeys: []},
          {
            degradedPaths: new Set([degradedPath]),
            onIndex: value => {
              index = value;
            },
          },
        );
        expect(index?.degradedPaths).toEqual([degradedPath]);
        expect(yield* store.recordResolutionCandidateIndex!(databasePath, 'base', CONTEXT, index!)).toBe(true);

        expect(yield* store.resolutionCandidateIndex!(databasePath, 'base', CONTEXT)).toEqual({
          degradedPaths: [degradedPath],
          reexports: [],
          state: 'indexed',
        });
        expect(yield* indexRowCounts(databasePath)).toMatchObject({paths: repository.files.length + 1});
      }),
    );

    it.effect('finds every entry across many sorted runs, signed boundaries, and an oversized run', () =>
      Effect.gen(function* () {
        const store = yield* CodeGraphStore;
        const databasePath = yield* readyBaseDatabase('base');
        const crowded = 0x8000_0000_0000_0123n;
        const edges = [0n, 1n, (1n << 63n) - 1n, 1n << 63n, (1n << 64n) - 1n, crowded];
        const fingerprints: bigint[] = [];
        const ordinals: number[] = [];
        for (let ordinal = 0; ordinal < 9_000; ordinal += 1) {
          fingerprints.push(BigInt.asUintN(64, BigInt(ordinal) * 0x9e37_79b9_7f4a_7c15n));
          ordinals.push(ordinal % 700);
        }
        for (let ordinal = 0; ordinal < 3_000; ordinal += 1) {
          fingerprints.push(crowded);
          ordinals.push(ordinal % 700);
        }
        for (const [position, fingerprint] of edges.entries()) {
          fingerprints.push(fingerprint);
          ordinals.push(position);
        }
        const index = projectResolutionCandidateIndexFromEntries({
          paths: Array.from({length: 700}, (_, ordinal) => `src/file-${ordinal}.ts`),
          references: EffectArray.map(fingerprints, (fingerprint, position) => ({
            fingerprint,
            ordinal: ordinals[position],
          })),
          reexports: [],
          symbols: [...fingerprints, ...edges],
        });
        expect(yield* store.recordResolutionCandidateIndex!(databasePath, 'base', CONTEXT, index)).toBe(true);
        const requested = new Set([...edges, fingerprints[17], fingerprints[8_999], 0x1234_5678n]);
        const matches = yield* store.matchResolutionCandidateIndex!(databasePath, 'base', CONTEXT, {
          maximumReferencePaths: 1_000,
          referenceFingerprints: requested,
          symbolFingerprints: requested,
        });
        const expectedPaths = new Set(
          EffectArray.flatMap(fingerprints, (fingerprint, position) =>
            requested.has(fingerprint) ? [index.paths[ordinals[position]]] : [],
          ),
        );

        expect(matches?.referencePaths).toEqual(expectedPaths);
        expect(matches?.symbolFingerprints).toEqual(
          new Set(EffectArray.filter([...requested], value => value !== 0x1234_5678n)),
        );
      }),
    );

    it.effect('falls back on a revision-8 database and creates the evidence tables when it is upgraded', () =>
      Effect.gen(function* () {
        const store = yield* CodeGraphStore;
        const databasePath = yield* readyBaseDatabase('base');
        yield* Effect.sync(() => {
          const database = new Database(databasePath);
          try {
            database.exec(`
              DROP TABLE snapshot_resolution_candidate_runs;
              DROP TABLE snapshot_resolution_candidate_paths;
              DROP TABLE snapshot_resolution_candidate_indexes;
            `);
            const schemaVersion = database
              .query<{readonly schema_version: number}, []>('PRAGMA main.schema_version')
              .get()?.schema_version;
            database
              .query('UPDATE schema_initialization_receipt SET contract_revision = ?, sqlite_schema_version = ?')
              .run(
                CODE_GRAPH_SCHEMA_INITIALIZATION_RECEIPT_REVISION.resolutionCandidateIndexPredecessor,
                schemaVersion ?? 0,
              );
          } finally {
            database.close();
          }
        });
        const index = yield* collectedIndex({barrels: [], consumers: [[]], modules: [['alpha']]});
        expect(yield* store.resolutionCandidateIndex!(databasePath, 'base', CONTEXT)).toEqual({state: 'unavailable'});

        yield* store.withSession(databasePath, store.initialize(databasePath), {
          cleanupCompletedBuildRows: true,
          writerLockPath: `${databasePath}.writer.lock`,
        });

        expect(yield* store.recordResolutionCandidateIndex!(databasePath, 'base', CONTEXT, index)).toBe(true);
        expect(yield* store.resolutionCandidateIndex!(databasePath, 'base', CONTEXT)).toEqual({
          degradedPaths: [],
          reexports: [],
          state: 'indexed',
        });
      }),
    );

    it.effect('removes the evidence with the retired snapshot that owns it', () =>
      Effect.gen(function* () {
        const store = yield* CodeGraphStore;
        const databasePath = yield* readyBaseDatabase('base');
        const index = yield* collectedIndex({
          barrels: [],
          consumers: [[{form: 'named', name: 'alpha', target: 0}]],
          modules: [['alpha']],
        });
        expect(yield* store.recordResolutionCandidateIndex!(databasePath, 'base', CONTEXT, index)).toBe(true);
        yield* store.withSession(
          databasePath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE snapshots SET state = 'retired' WHERE id = 'base'`;
          }),
        );
        yield* store.pruneRetiredSnapshots(databasePath);

        expect(yield* indexRowCounts(databasePath)).toEqual({indexes: 0, paths: 0, runs: 0});
      }),
    );

    it.effect('treats a retired owner as having no evidence while cleanup has deleted only some runs', () =>
      Effect.gen(function* () {
        const store = yield* CodeGraphStore;
        const databasePath = yield* readyBaseDatabase('base');
        const index = yield* collectedIndex({
          barrels: [],
          consumers: [[{form: 'named', name: 'alpha', target: 0}]],
          modules: [['alpha']],
        });
        const entries = yield* sortedIndexEntries(index);
        const query = {
          maximumReferencePaths: 10,
          referenceFingerprints: new Set(EffectArray.map(entries.references, entry => entry.fingerprint)),
          symbolFingerprints: new Set(entries.symbols),
        };
        expect(yield* store.recordResolutionCandidateIndex!(databasePath, 'base', CONTEXT, index)).toBe(true);
        const consumers = new Set(EffectArray.map(entries.references, entry => index.paths[entry.ordinal]));
        expect(consumers.size).toBeGreaterThan(0);
        expect(
          (yield* store.matchResolutionCandidateIndex!(databasePath, 'base', CONTEXT, query))?.referencePaths,
        ).toEqual(consumers);
        // Cleanup commits the reference runs' page before it reaches the symbol runs, paths and receipt.
        yield* store.withSession(
          databasePath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE snapshots SET state = 'retired' WHERE id = 'base'`;
            yield* sql`DELETE FROM snapshot_resolution_candidate_runs WHERE snapshot_id = 'base' AND kind = 0`;
          }),
        );

        expect(yield* indexRowCounts(databasePath)).toMatchObject({indexes: 1, paths: index.paths.length});
        expect(yield* store.resolutionCandidateIndex!(databasePath, 'base', CONTEXT)).toEqual({state: 'unavailable'});
        expect(yield* store.matchResolutionCandidateIndex!(databasePath, 'base', CONTEXT, query)).toBeUndefined();
      }),
    );
  });
});

function comparableClosure(closure: ProjectResolutionCandidateClosure): unknown {
  if (closure.mode !== 'eligible') return closure;
  const {factBytes: _factBytes, scannedFiles: _scannedFiles, ...rest} = closure;
  return {
    ...rest,
    affectedAliasLookupIdentities: [...closure.affectedAliasLookupIdentities].sort(),
    directAliasSymbolConflictIdentities: [...closure.directAliasSymbolConflictIdentities].sort(),
  };
}

/** Two-bit fingerprints force collisions; the index must widen exactly as the scan does. */
function collidingFingerprint(identity: string): bigint {
  return BigInt(identity.length & 3);
}

function collectedIndex(model: ResolutionModel) {
  return Effect.gen(function* () {
    let index: ProjectResolutionCandidateIndex | undefined;
    yield* fullScanClosure(
      repositoryFacts(model),
      {additionalReexports: [], initialLookupKeys: []},
      {
        onIndex: value => {
          index = value;
        },
      },
    );
    return index!;
  });
}

function readyBaseDatabase(snapshotId: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* CodeGraphStore;
    const directory = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-resolution-candidate-index-'});
    const databasePath = path.join(directory, 'graph.sqlite');
    yield* store.initialize(databasePath);
    yield* store.withSession(
      databasePath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO repositories (id, display_name, object_format, created_at, last_used_at)
          VALUES ('repository', 'fixture', 'sha1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
        yield* sql`INSERT INTO snapshots (
            id, repository_id, worktree_id, commit_id, extractor_set, dirty, state,
            file_count, symbol_count, edge_count, started_at, completed_at
          ) VALUES (
            ${snapshotId}, 'repository', 'worktree', ${COMMIT}, 'extractor', 0, 'ready',
            0, 0, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
          )`;
      }),
    );
    return databasePath;
  });
}

function indexRowCounts(databasePath: string) {
  return Effect.gen(function* () {
    const store = yield* CodeGraphStore;
    return yield* store.withSession(
      databasePath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{readonly indexes: number; readonly paths: number; readonly runs: number}>`
          SELECT
            (SELECT COUNT(*) FROM snapshot_resolution_candidate_indexes) AS indexes,
            (SELECT COUNT(*) FROM snapshot_resolution_candidate_paths) AS paths,
            (SELECT COUNT(*) FROM snapshot_resolution_candidate_runs) AS runs
        `;
        return rows[0];
      }),
    );
  });
}

type ConsumerForm = 'default' | 'global' | 'mixed-domain' | 'named' | 'namespace' | 'scoped';

interface ResolutionModel {
  readonly barrels: readonly {
    readonly declares: readonly string[];
    readonly reexports: readonly {readonly alias: string; readonly name: string; readonly target: number}[];
  }[];
  readonly consumers: readonly (readonly {
    readonly form: ConsumerForm;
    readonly name: string;
    readonly target: number;
  }[])[];
  readonly modules: readonly (readonly string[])[];
}

type ResolutionEdit =
  | {readonly kind: 'addition'; readonly module: number; readonly name: string}
  | {
      readonly kind: 'reexport';
      readonly alias: string;
      readonly barrel: number;
      readonly name: string;
      readonly target: number;
    }
  | {readonly kind: 'removal'; readonly module: number; readonly name: string}
  | {readonly from: string; readonly kind: 'rename'; readonly module: number; readonly to: string};

interface ResolutionQuery {
  readonly additionalReexports: readonly ProjectResolutionReexportKeys[];
  readonly initialLookupKeys: readonly ProjectResolutionLookupKey[];
}

interface ResolutionRepository {
  readonly facts: ReadonlyMap<string, CodeGraphFileFacts>;
  readonly files: readonly CodeGraphInventoryFile[];
}

const NAMES = ['alpha', 'beta', 'default', 'gamma'] as const;

function modelArbitrary(): FC.Arbitrary<ResolutionModel> {
  const name = FC.constantFrom(...NAMES);
  return FC.record({
    barrels: FC.array(
      FC.record({
        declares: FC.uniqueArray(name, {maxLength: 2}),
        reexports: FC.array(FC.record({alias: name, name, target: FC.nat(31)}), {maxLength: 3}),
      }),
      {maxLength: 4},
    ),
    consumers: FC.array(
      FC.array(
        FC.record({
          form: FC.constantFrom<ConsumerForm>('default', 'global', 'mixed-domain', 'named', 'namespace', 'scoped'),
          name,
          target: FC.nat(31),
        }),
        {maxLength: 4},
      ),
      {maxLength: 8, minLength: 1},
    ),
    modules: FC.array(FC.uniqueArray(name, {maxLength: 4}), {maxLength: 5, minLength: 1}),
  });
}

function editArbitrary(): FC.Arbitrary<ResolutionEdit> {
  const name = FC.constantFrom(...NAMES, 'renamed');
  return FC.oneof(
    FC.record({from: name, kind: FC.constant('rename' as const), module: FC.nat(31), to: name}),
    FC.record({kind: FC.constant('removal' as const), module: FC.nat(31), name}),
    FC.record({kind: FC.constant('addition' as const), module: FC.nat(31), name}),
    FC.record({alias: name, barrel: FC.nat(31), kind: FC.constant('reexport' as const), name, target: FC.nat(31)}),
  );
}

function modulePath(index: number): string {
  return `src/module-${index}.ts`;
}

function barrelPath(index: number): string {
  return `src/barrel-${index}.ts`;
}

function consumerPath(index: number): string {
  return `src/consumer-${index}.ts`;
}

function exporterPath(model: ResolutionModel, target: number): string {
  const exporters = model.modules.length + model.barrels.length;
  const index = target % exporters;
  return index < model.modules.length ? modulePath(index) : barrelPath(index - model.modules.length);
}

function pathKey(path: string, name: string): string {
  return `typescript:path:${encodeURIComponent(path)}:name:${encodeURIComponent(name)}`;
}

function scopedKey(path: string, name: string): string {
  return `typescript:cgp_fixture:path:${encodeURIComponent(path)}:name:${encodeURIComponent(name)}`;
}

function moduleKey(path: string): string {
  return `typescript:module:${encodeURIComponent(path)}`;
}

function globalKey(name: string): string {
  return `global:name:${encodeURIComponent(name)}`;
}

function exportKeys(path: string, name: string): readonly string[] {
  return [pathKey(path, name), scopedKey(path, name), globalKey(name)];
}

function repositoryFacts(model: ResolutionModel): ResolutionRepository {
  const modules = EffectArray.map(model.modules, (exports, index) => {
    const path = modulePath(index);
    return fileFacts(
      path,
      [],
      [
        symbol(path, path, [moduleKey(path)]),
        ...EffectArray.map(exports, name => symbol(path, name, exportKeys(path, name))),
      ],
    );
  });
  const barrels = EffectArray.map(model.barrels, (barrel, index) => {
    const path = barrelPath(index);
    return fileFacts(
      path,
      EffectArray.map(barrel.reexports, (reexport, order) => {
        const target = exporterPath(model, reexport.target);
        return reference(
          path,
          order,
          'reexports',
          'typescript',
          [[scopedKey(target, reexport.name)], [pathKey(target, reexport.name)]],
          [pathKey(path, reexport.alias), scopedKey(path, reexport.alias)],
        );
      }),
      EffectArray.map(barrel.declares, name => symbol(path, name, [pathKey(path, name)])),
    );
  });
  const consumers = EffectArray.map(model.consumers, (uses, index) => {
    const path = consumerPath(index);
    return fileFacts(
      path,
      EffectArray.map(uses, (use, order) => consumerReference(path, order, exporterPath(model, use.target), use)),
      [],
    );
  });
  const facts = [...modules, ...barrels, ...consumers];
  return {
    facts: new Map(EffectArray.map(facts, value => [value.path, value])),
    files: EffectArray.map(facts, value => inventory(value.path)),
  };
}

function consumerReference(
  path: string,
  order: number,
  target: string,
  use: {readonly form: ConsumerForm; readonly name: string},
): CodeGraphReference {
  switch (use.form) {
    case 'default':
      return reference(path, order, 'references', 'typescript', [[pathKey(target, 'default')]]);
    case 'global':
      return reference(path, order, 'calls', 'global', [[globalKey(use.name)]]);
    // Reference identity uses the reference domain, never the key prefix.
    case 'mixed-domain':
      return reference(path, order, 'calls', 'typescript', [[globalKey(use.name)]]);
    case 'named':
      return reference(path, order, 'calls', 'typescript', [
        [scopedKey(target, use.name)],
        [pathKey(target, use.name)],
      ]);
    case 'namespace':
      return reference(path, order, 'references', 'typescript', [[moduleKey(target)], [pathKey(target, use.name)]]);
    case 'scoped':
      return reference(path, order, 'calls', 'typescript', [[scopedKey(target, use.name)]]);
  }
}

/** Seeds exactly as incremental assessment derives them: changed symbol keys plus changed reexport hyperedges. */
function editQuery(model: ResolutionModel, edit: ResolutionEdit): ResolutionQuery {
  const symbolKeys = (path: string, names: readonly string[]) =>
    EffectArray.flatMap(names, name =>
      EffectArray.map(exportKeys(path, name), key => ({key, resolutionDomain: lookupKeyDomain(key, 'typescript')})),
    );
  switch (edit.kind) {
    case 'addition':
    case 'removal':
      return {
        additionalReexports: [],
        initialLookupKeys: symbolKeys(modulePath(edit.module % model.modules.length), [edit.name]),
      };
    case 'rename':
      return {
        additionalReexports: [],
        initialLookupKeys: symbolKeys(modulePath(edit.module % model.modules.length), [edit.from, edit.to]),
      };
    case 'reexport': {
      const source =
        model.barrels.length === 0 ? 'src/barrel-added.ts' : barrelPath(edit.barrel % model.barrels.length);
      const target = exporterPath(model, edit.target);
      const aliases = EffectArray.map([pathKey(source, edit.alias), scopedKey(source, edit.alias)], key => ({
        key,
        resolutionDomain: 'typescript',
      }));
      return {
        additionalReexports: [
          {
            aliases,
            candidates: EffectArray.map([scopedKey(target, edit.name), pathKey(target, edit.name)], key => ({
              key,
              resolutionDomain: 'typescript',
            })),
            sourcePath: source,
          },
        ],
        initialLookupKeys: aliases,
      };
    }
  }
}

function fullScanClosure(
  repository: ResolutionRepository,
  query: ResolutionQuery,
  options: {
    readonly maximumSelectedFiles?: number;
    readonly onIndex?: (index: ProjectResolutionCandidateIndex) => void;
    readonly pageMaximumFiles?: number;
    readonly projectionFingerprint?: (identity: string) => bigint;
    /** Buffered records per spilled segment; omitted keeps every record in memory. */
    readonly spillCapacity?: number;
    readonly spill?: ProjectResolutionCandidateSpill;
    readonly maximumSpilledRecords?: number;
    readonly degradedPaths?: ReadonlySet<string>;
  } = {},
): Effect.Effect<ProjectResolutionCandidateClosure, ProjectResolutionCandidateSpillError> {
  const plan = planProjectResolutionCandidateScan({
    bytesByPath: new Map(EffectArray.map(repository.files, file => [file.path, 1])),
    files: repository.files,
    pageMaximumFiles: options.pageMaximumFiles ?? 8,
  });
  if (plan.mode !== 'eligible') return Effect.die(new Error(`Expected an eligible scan plan, received ${plan.mode}.`));
  return scanProjectResolutionCandidateClosure({
    additionalReexports: query.additionalReexports,
    initialLookupKeys: query.initialLookupKeys,
    loadPage: files =>
      Effect.succeed({
        bytesByPath: new Map(EffectArray.map(files, file => [file.path, 1])),
        ...(options.degradedPaths === undefined
          ? {}
          : {
              degradedPaths: new Set(
                EffectArray.flatMap(files, file => (options.degradedPaths!.has(file.path) ? [file.path] : [])),
              ),
            }),
        facts: new Map(EffectArray.map(files, file => [file.path, repository.facts.get(file.path)!])),
      }),
    maximumSelectedFiles: options.maximumSelectedFiles ?? 1_000,
    ...(options.onIndex === undefined ? {} : {onIndex: options.onIndex}),
    ...(options.spillCapacity === undefined
      ? {}
      : {
          maximumProjectionObservations: options.spillCapacity,
          spill: options.spill ?? memorySpill(),
          ...(options.maximumSpilledRecords === undefined
            ? {}
            : {maximumSpilledRecords: options.maximumSpilledRecords}),
        }),
    plan,
    ...(options.projectionFingerprint === undefined ? {} : {projectionFingerprint: options.projectionFingerprint}),
  });
}

/** Evidence from explicit entries held in memory; duplicate symbols are recorded once. */
function projectResolutionCandidateIndexFromEntries(input: {
  readonly paths: readonly string[];
  readonly references: readonly {readonly fingerprint: bigint; readonly ordinal: number}[];
  readonly reexports: readonly ProjectResolutionReexportKeys[];
  readonly symbols: readonly bigint[];
}): ProjectResolutionCandidateIndex {
  const buffer = createProjectionRecordBuffer({capacity: input.references.length + input.symbols.length});
  for (const reference of input.references) buffer.append(reference.fingerprint, reference.ordinal);
  for (const symbol of input.symbols) buffer.append(symbol, PROJECTION_SYMBOL_RECORD);
  return {
    degradedPaths: [],
    forEachSortedBlock: buffer.forEachSortedBlock,
    paths: input.paths,
    referenceEntries: input.references.length,
    reexports: input.reexports,
  };
}

/** Append-only in-memory scratch storage with the file contract: reads may return fewer bytes than asked. */
function memorySpill(): ProjectResolutionCandidateSpill & {readonly appendedBytes: () => number} {
  let bytes = new Uint8Array(0);
  return {
    appendedBytes: () => bytes.length,
    append: value =>
      Effect.sync(() => {
        const offset = bytes.length;
        const grown = new Uint8Array(offset + value.length);
        grown.set(bytes);
        grown.set(value, offset);
        bytes = grown;
        return offset;
      }),
    read: (buffer, position) =>
      Effect.sync(() => {
        // Short reads exercise the reader's refill loop.
        const available = Math.min(buffer.length, Math.max(0, bytes.length - position), 20);
        buffer.set(bytes.subarray(position, position + available));
        return available;
      }),
  };
}

/** Decodes the sorted blocks an index would record. */
function sortedIndexEntries(index: ProjectResolutionCandidateIndex) {
  return Effect.gen(function* () {
    const references: {readonly fingerprint: bigint; readonly ordinal: number}[] = [];
    const symbols: bigint[] = [];
    yield* index.forEachSortedBlock('reference', block =>
      Effect.sync(() => {
        const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
        for (let offset = 0; offset < block.byteLength; offset += 12) {
          references.push({
            fingerprint: view.getBigUint64(offset, true),
            ordinal: view.getUint32(offset + 8, true),
          });
        }
      }),
    );
    yield* index.forEachSortedBlock('symbol', block =>
      Effect.sync(() => {
        const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
        for (let offset = 0; offset < block.byteLength; offset += 8) symbols.push(view.getBigUint64(offset, true));
      }),
    );
    return {references, symbols};
  });
}

/** Brute-force reverse model: no fingerprints, pages, or caps. */
function independentClosure(repository: ResolutionRepository, query: ResolutionQuery) {
  const identity = (value: ProjectResolutionLookupKey) => `${value.resolutionDomain}\0${value.key}`;
  const orderedFacts = EffectArray.map(
    [...repository.facts.keys()].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    path => repository.facts.get(path)!,
  );
  const baseReexports = EffectArray.flatMap(orderedFacts, file =>
    EffectArray.flatMap(file.references ?? [], value =>
      value.relation === 'reexports' && (value.aliasLookupKeys?.length ?? 0) > 0
        ? [
            {
              aliases: EffectArray.map(value.aliasLookupKeys!, key => ({
                key,
                resolutionDomain: lookupKeyDomain(key, value.resolutionDomain),
              })),
              candidates: EffectArray.map(value.lookupTiers.flat(), key => ({
                key,
                resolutionDomain: value.resolutionDomain,
              })),
              sourcePath: value.evidencePath,
            },
          ]
        : [],
    ),
  );
  const reexports = [...query.additionalReexports, ...baseReexports];
  const closure = new Set(EffectArray.map(query.initialLookupKeys, identity));
  for (let changed = true; changed;) {
    changed = false;
    for (const reexport of reexports) {
      if (!EffectArray.some(reexport.candidates, candidate => closure.has(identity(candidate)))) continue;
      for (const alias of reexport.aliases) {
        if (closure.has(identity(alias))) continue;
        closure.add(identity(alias));
        changed = true;
      }
    }
  }
  const symbolIdentities = new Set(
    EffectArray.flatMap(orderedFacts, file =>
      EffectArray.flatMap(file.symbols, value =>
        EffectArray.map(value.lookupKeys ?? [], key => `${lookupKeyDomain(key, value.resolutionDomain)}\0${key}`),
      ),
    ),
  );
  const aliasIdentities = new Set(
    EffectArray.flatMap(reexports, reexport => EffectArray.map(reexport.aliases, identity)),
  );
  return {
    aliasIdentities: EffectArray.filter([...aliasIdentities], value => closure.has(value)).sort(),
    baseReexports,
    conflictIdentities: EffectArray.filter([...aliasIdentities], value => symbolIdentities.has(value)).sort(),
    paths: EffectArray.map(
      EffectArray.filter(orderedFacts, file =>
        EffectArray.some(file.references ?? [], value =>
          EffectArray.some(value.lookupTiers.flat(), key => closure.has(`${value.resolutionDomain}\0${key}`)),
        ),
      ),
      file => file.path,
    ),
  };
}

function canonicalReexports(reexports: readonly ProjectResolutionReexportKeys[]): readonly string[] {
  const identity = (value: ProjectResolutionLookupKey) => `${value.resolutionDomain}\0${value.key}`;
  return EffectArray.map(reexports, value =>
    EffectArray.join(
      [
        value.sourcePath,
        EffectArray.join([...new Set(EffectArray.map(value.aliases, identity))].sort(), ','),
        EffectArray.join([...new Set(EffectArray.map(value.candidates, identity))].sort(), ','),
      ],
      '\0',
    ),
  ).sort();
}

function lookupKeyDomain(key: string, fallback: string | undefined): string {
  const separator = Effect2.pipe(
    key,
    EffectString.indexOf(':'),
    Effect2.Option.getOrElse(() => -1),
  );
  return separator > 0 ? Effect2.pipe(key, EffectString.slice(0, separator)) : (fallback ?? 'generic');
}

function inventory(path: string): CodeGraphInventoryFile {
  return {blobId: path, contentHash: path, language: 'typescript', mode: '100644', path, size: 1, source: 'commit'};
}

function fileFacts(
  path: string,
  references: readonly CodeGraphReference[],
  symbols: readonly CodeGraphSymbol[],
): CodeGraphFileFacts {
  return {diagnostics: [], edges: [], path, references, symbols};
}

function symbol(path: string, name: string, lookupKeys: readonly string[]): CodeGraphSymbol {
  return {
    contentHash: `${path}#${name}`,
    exported: true,
    id: `${path}#${name}`,
    kind: 'function',
    language: 'typescript',
    lookupKeys,
    name,
    path,
    qualifiedName: name,
    resolutionDomain: 'typescript',
    span: {column: 1, endColumn: 2, endLine: 1, line: 1},
  };
}

function reference(
  path: string,
  order: number,
  relation: CodeGraphReference['relation'],
  resolutionDomain: string,
  lookupTiers: readonly (readonly string[])[],
  aliasLookupKeys?: readonly string[],
): CodeGraphReference {
  return {
    ...(aliasLookupKeys === undefined ? {} : {aliasLookupKeys}),
    edgeId: `${path}#${order}`,
    evidencePath: path,
    evidenceSpan: {column: 1, endColumn: 2, endLine: order + 1, line: order + 1},
    lookupTiers,
    provenance: 'syntactic',
    relation,
    resolutionDomain,
    sourceName: path,
    targetName: EffectArray.join(lookupTiers.flat(), ','),
  };
}
