import {Array as EffectArray, Option as EffectOption} from 'effect';
import {fcEffectProp} from '@threadnote/testing/fast-check-property';
import {Database} from 'bun:sqlite';
import {expect, it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import * as FC from 'fast-check';
import {CodeGraphStore} from '@threadnote/graph/store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {provideTestLayer} from '../helpers/effect-layer.js';

const exactSymbol = 'runIsolatedCodeGraphIndexSnapshot';
const repositoryId = 'repository-exact-symbol-ranking';
const snapshotId = 'snapshot-exact-symbol-ranking';
const timestamp = '2026-08-27T00:00:00.000Z';
const worktreeId = 'worktree-exact-symbol-ranking';
const spanJson = JSON.stringify({column: 1, endColumn: 2, endLine: 1, line: 1});

effectIt.effect('keeps an exact variable match in a full page of boosted mutation owners', () =>
  Effect.scoped(
    queryExactSymbolRanking(10, 10).pipe(
      Effect.tap(results =>
        Effect.sync(() => {
          expect(results).toHaveLength(10);
          expect(
            EffectOption.getOrUndefined(EffectArray.findFirst(results, result => result.name === exactSymbol)),
          ).toMatchObject({score: 1});
        }),
      ),
    ),
  ).pipe(provideTestLayer(ApplicationLayer)),
);

effectIt.effect('ranks a declaration above more path-matched file modules than the lexical candidate page', () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* CodeGraphStore;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-graph-module-ranking-'});
      const databasePath = path.join(root, 'graph-v3.sqlite');
      yield* store.initialize(databasePath);
      yield* Effect.sync(() => insertPathNamedModuleFixture(databasePath, 120));

      const results = yield* store.searchSymbols(
        databasePath,
        snapshotId,
        'Why does the MCP server spawn a context child?',
        2,
      );

      expect(EffectArray.map(results, result => result.kind)).toEqual(['function', 'module']);
    }),
  ).pipe(provideTestLayer(ApplicationLayer)),
);

effectIt.effect('ranks qualified identities first and fixture copies below production declarations', () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* CodeGraphStore;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-graph-qualified-ranking-'});
      const databasePath = path.join(root, 'graph-v3.sqlite');
      yield* store.initialize(databasePath);
      yield* Effect.sync(() => insertQualifiedIdentityFixture(databasePath));
      const top = (query: string) =>
        store
          .searchSymbols(databasePath, snapshotId, query, 3)
          .pipe(Effect.map(results => EffectArray.map(results, result => [result.id, result.score] as const)));

      expect((yield* top('ApplicationManager.getApplication'))[0]).toEqual(['application-manager-get', 0.99]);
      expect((yield* top('com.intellij.openapi.application.ApplicationManager.getApplication'))[0]).toEqual([
        'application-manager-get',
        1,
      ]);
      const psiElement = yield* top('PsiElement');
      expect(EffectArray.map(psiElement, ([id]) => id)).toEqual(['psi-element', 'psi-element-test', 'psi-fixture-0']);
      expect(EffectArray.map(psiElement, ([, score]) => score)).toEqual([0.98, 0.98 * 0.7, 0.98 * 0.5]);
      expect((yield* top('PsiElement testData'))[0]?.[1]).toBe(0.98);
    }),
  ).pipe(provideTestLayer(ApplicationLayer)),
);

effectIt.effect('returns documentation cut from a full page after the unchanged page only when reserved', () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* CodeGraphStore;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-graph-documentation-reserve-'});
      const databasePath = path.join(root, 'graph-v3.sqlite');
      yield* store.initialize(databasePath);
      yield* Effect.sync(() => insertDocumentationReserveFixture(databasePath));
      const ids = (pages: readonly (readonly {readonly id: string}[])[]) =>
        EffectArray.map(pages, page => EffectArray.map(page, node => node.id));

      const page = ids(yield* store.searchSymbolsMany(databasePath, snapshotId, ['lock recovery'], 3));
      const reserved = ids(yield* store.searchSymbolsMany(databasePath, snapshotId, ['lock recovery'], 3, 2));
      const unfilled = ids(yield* store.searchSymbolsMany(databasePath, snapshotId, ['lock recovery'], 20, 2));

      expect(page).toEqual([['code-0', 'code-1', 'code-2']]);
      expect(reserved).toEqual([['code-0', 'code-1', 'code-2', 'documentation-0', 'documentation-1']]);
      // A page with room holds every candidate, so nothing follows it.
      expect(unfilled[0]).toHaveLength(6);
    }),
  ).pipe(provideTestLayer(ApplicationLayer)),
);

fcEffectProp(
  effectIt,
  'keeps exact identity in bounded result pages above the lexical candidate floor',
  {
    distractorCount: FC.integer({max: 140, min: 101}),
    limit: FC.integer({max: 5, min: 1}),
  },
  ({distractorCount, limit}) =>
    Effect.scoped(
      queryExactSymbolRanking(distractorCount, limit).pipe(
        Effect.tap(results =>
          Effect.sync(() => {
            expect(EffectArray.some(results, result => result.name === exactSymbol)).toBe(true);
          }),
        ),
        Effect.asVoid,
      ),
    ).pipe(provideTestLayer(ApplicationLayer)),
  {fastCheck: {numRuns: 30}},
);

const queryExactSymbolRanking = Effect.fn('test.queryExactSymbolRanking')(function* (
  distractorCount: number,
  limit: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* CodeGraphStore;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-graph-exact-ranking-'});
  const databasePath = path.join(root, 'graph-v3.sqlite');
  yield* store.initialize(databasePath);
  yield* Effect.sync(() => insertExactSymbolRankingFixture(databasePath, distractorCount));
  return yield* store.searchSymbols(databasePath, snapshotId, exactSymbol, limit);
});

function insertRankingSnapshot(database: Database, symbolCount: number) {
  database
    .query(
      `INSERT INTO repositories (id, display_name, object_format, created_at, last_used_at)
       VALUES (?, 'exact-symbol-ranking', 'sha1', ?, ?)`,
    )
    .run(repositoryId, timestamp, timestamp);
  database
    .query(
      `INSERT INTO snapshots (
         id, repository_id, worktree_id, commit_id, extractor_set, dirty, overlay_fingerprint,
         state, file_count, symbol_count, edge_count, started_at, completed_at, failure_summary
       ) VALUES (?, ?, ?, 'commit', 'exact-symbol-ranking', 0, NULL, 'ready', 0, ?, 0, ?, ?, NULL)`,
    )
    .run(snapshotId, repositoryId, worktreeId, symbolCount, timestamp, timestamp);
  return {
    insertSymbol: database.query(`INSERT INTO symbols (
      snapshot_id, id, content_hash, kind, name, qualified_name, path, language, arity,
      lookup_keys_json, resolution_domain, resolution_scope_id, package_name, exported,
      signature, documentation, span_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'typescript', NULL, '[]', 'typescript', NULL, NULL, 1, NULL, NULL, ?)`),
    insertTerm: database.query('INSERT INTO symbol_terms (snapshot_id, term, symbol_id, weight) VALUES (?, ?, ?, ?)'),
  };
}

function insertExactSymbolRankingFixture(databasePath: string, distractorCount: number): void {
  const database = new Database(databasePath, {strict: true});
  try {
    database.transaction(() => {
      const {insertSymbol, insertTerm} = insertRankingSnapshot(database, distractorCount + 1);
      insertSymbol.run(
        snapshotId,
        'exact-symbol',
        'hash-exact-symbol',
        'variable',
        exactSymbol,
        exactSymbol,
        'src/code_graph/isolated/index.ts',
        spanJson,
      );
      for (let index = 0; index < distractorCount; index += 1) {
        const id = `mutation-owner-${index}`;
        const name = `purgeCodeGraphSnapshot${index}`;
        insertSymbol.run(
          snapshotId,
          id,
          `hash-${id}`,
          'function',
          name,
          name,
          `src/code_graph/maintenance-${index}.ts`,
          spanJson,
        );
        for (const term of ['code', 'graph', 'index', 'isolated', 'run', 'snapshot']) {
          insertTerm.run(snapshotId, term, id, 5);
        }
      }
    })();
  } finally {
    database.close(false);
  }
}

/** Term weights mirror the index: a module's name is its path, so each segment carries name weight. */
function insertPathNamedModuleFixture(databasePath: string, moduleCount: number): void {
  const database = new Database(databasePath, {strict: true});
  try {
    database.transaction(() => {
      const {insertSymbol, insertTerm} = insertRankingSnapshot(database, moduleCount + 1);
      for (let index = 0; index < moduleCount; index += 1) {
        const id = `module-${index}`;
        const path = `src/mcp/server/context/module-${index}.ts`;
        insertSymbol.run(snapshotId, id, `hash-${id}`, 'module', path, path, path, spanJson);
        for (const term of ['src', 'mcp', 'server', 'context', `module-${index}.ts`, 'module', 'ts']) {
          insertTerm.run(snapshotId, term, id, 5);
        }
      }
      insertSymbol.run(
        snapshotId,
        'declaration',
        'hash-declaration',
        'function',
        'spawnChild',
        'runner.spawnChild',
        'src/process/runner.ts',
        spanJson,
      );
      for (const [term, weight] of [
        ['spawn', 5],
        ['child', 5],
        ['runner', 4],
        ['src', 3],
        ['process', 3],
        ['ts', 3],
      ] as const) {
        insertTerm.run(snapshotId, term, 'declaration', weight);
      }
    })();
  } finally {
    database.close(false);
  }
}

/** Same-name decoys sort before the real declarations by path, so SQL name order alone would drop them. */
function insertQualifiedIdentityFixture(databasePath: string): void {
  const database = new Database(databasePath, {strict: true});
  try {
    database.transaction(() => {
      const {insertSymbol} = insertRankingSnapshot(database, 83);
      const symbol = (id: string, kind: string, name: string, qualifiedName: string, path: string) =>
        insertSymbol.run(snapshotId, id, `hash-${id}`, kind, name, qualifiedName, path, spanJson);
      for (let index = 0; index < 40; index += 1) {
        symbol(`decoy-${index}`, 'method', 'getApplication', `a.Decoy${index}.getApplication`, `a/Decoy${index}.java`);
        const fixtureDirectory = `java/java-tests/testData/psi/case${index}`;
        symbol(
          `psi-fixture-${index}`,
          'interface',
          'PsiElement',
          'com.intellij.psi.PsiElement',
          `${fixtureDirectory}/PsiElement.java`,
        );
      }
      symbol(
        'application-manager-get',
        'method',
        'getApplication',
        'com.intellij.openapi.application.ApplicationManager.getApplication',
        'platform/core-api/src/com/intellij/openapi/application/ApplicationManager.java',
      );
      symbol(
        'psi-element',
        'interface',
        'PsiElement',
        'com.intellij.psi.PsiElement',
        'platform/core-api/src/PsiElement.java',
      );
      symbol(
        'psi-element-test',
        'class',
        'PsiElement',
        'test.PsiElement',
        'java/java-tests/testSrc/test/PsiElement.java',
      );
    })();
  } finally {
    database.close(false);
  }
}

/** Code symbols outrank the documentation headings; a page of three plus a reserve of two holds two of them. */
function insertDocumentationReserveFixture(databasePath: string): void {
  const database = new Database(databasePath, {strict: true});
  try {
    database.transaction(() => {
      const {insertSymbol, insertTerm} = insertRankingSnapshot(database, 6);
      for (let index = 0; index < 3; index += 1) {
        const id = `code-${index}`;
        insertSymbol.run(
          snapshotId,
          id,
          `hash-${id}`,
          'function',
          `lockRecovery${index}`,
          id,
          `src/lock-${index}.ts`,
          spanJson,
        );
        for (const term of ['lock', 'recovery']) insertTerm.run(snapshotId, term, id, 10 - index);
      }
      for (let index = 0; index < 3; index += 1) {
        const id = `documentation-${index}`;
        insertSymbol.run(
          snapshotId,
          id,
          `hash-${id}`,
          'heading',
          `Lock recovery ${index}`,
          id,
          `docs/lock-${index}.md`,
          spanJson,
        );
        for (const term of ['lock', 'recovery']) insertTerm.run(snapshotId, term, id, 3 - index);
      }
    })();
  } finally {
    database.close(false);
  }
}
