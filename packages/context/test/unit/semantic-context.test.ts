import {it as effectIt} from '@effect/vitest';
import {expect, it} from 'vitest';
import {
  Array as EffectArray,
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Schema,
  Stream,
  String as EffectString,
} from 'effect';
import {canonicalFileUri, type Evidence} from '@threadnote/semantic/contracts';
import {codeGraphCommittedFileContentHash} from '@threadnote/graph/content_identity';
import type {CodeGraphQueryResult, RepositoryIdentity} from '@threadnote/graph/types';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {citationPlatformLayer} from '../helpers/citation-platform.js';
import {
  retrieveSemanticContextSourceEvidence,
  projectSemanticContextKnowledge,
  compileContextBriefWith,
  selectSemanticContextSymbol,
  compactSemanticContextKnowledge,
  filterSemanticContextMemory,
  retrieveSemanticContextSymbol,
} from '../../src/compiler.js';
import {createMemoryCodeCitation, type MemoryCodeCitationTargetV1} from '@threadnote/memory/code/citation';
import {
  CONTEXT_BRIEF_AGENT_VIEW_VERSION,
  CONTEXT_BRIEF_VERSION,
  type ContextBriefMemoryRetrievalV1,
  type SemanticContextKnowledgeV1,
} from '../../src/types.js';
import * as SqlClient from 'effect/sql/SqlClient';
import * as Statement from 'effect/sql/Statement';
import * as Reactivity from 'effect/reactivity/Reactivity';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {CodeGraphStore} from '@threadnote/graph/store';
import {withCodeGraphDeferredTransaction} from '@threadnote/graph/store/session';
import {runtimeConfigForTest} from '@threadnote/workspace/test/helpers/runtime-config';
import type {CodeGraphStatus} from '@threadnote/graph/types';
import {fromRepositoryQuery, retrieveContextBriefGraphEvidence} from '../../src/graph/evidence.js';
import * as SqlError from 'effect/sql/SqlError';
import {TestClock} from 'effect/testing';
import {CodeGraphIndexer, extractorSetIdentityFromPackProvenance} from '@threadnote/graph/indexer';
import {CodeGraphMaintenanceCoordinator} from '@threadnote/graph/maintenance/coordinator';
import {CodeGraphEmbeddingIndex} from '@threadnote/graph/embedding';
import {CodeGraphLanguagePackRegistry, createCodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {
  observeCodeGraphAdmissionEnvironment,
  recordCodeGraphSnapshotAdmission,
} from '@threadnote/graph/admission_freshness';
import {runCommandEffect} from '@threadnote/platform/command';
import type {CodeGraphSnapshot} from '@threadnote/graph/types';

const fixture = Effect.fn('test.semanticContextSource')(function* (text: string, format: 'sha1' | 'sha256' = 'sha1') {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'tn-context-binding-'}));
  const file = path.join(root, 'source.ts');
  const bytes = new TextEncoder().encode(text);
  yield* fs.writeFile(file, bytes);
  const worktree = canonicalFileUri((yield* path.toFileUrl(root)).href);
  const graphHash = codeGraphCommittedFileContentHash(format, bytes);
  const identity: RepositoryIdentity = {
    caseMode: 'sensitive',
    checkoutId: sha256HexSync('checkout'),
    displayName: 'owner/repo',
    gitCommonDirectory: path.join(root, '.git'),
    headCommit: EffectString.repeat(40)('a'),
    objectFormat: format,
    repoRoot: root,
    repositoryId: sha256HexSync('remote repository'),
    worktreeId: sha256HexSync('worktree'),
  };
  const result: CodeGraphQueryResult = {
    version: 1,
    operation: 'node',
    freshness: 'current',
    edges: [],
    warnings: [],
    repository: {displayName: identity.displayName, repositoryId: identity.repositoryId},
    snapshot: {commit: identity.headCommit, dirty: false, id: 'cgsn_fixture', worktreeId: identity.worktreeId},
    trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
    nodes: [
      {
        id: 'cgs_' + EffectString.slice(0, 32)(sha256HexSync('fixture node')),
        kind: 'variable',
        language: 'typescript',
        name: 'answer',
        qualifiedName: 'answer',
        exported: true,
        score: 1,
        path: 'source.ts',
        contentHash: graphHash,
        span: {line: 1, endLine: 1, column: 1, endColumn: 20},
      },
    ],
  };
  const evidence: Evidence = {
    basis: 'semantic',
    completeness: 'partial',
    scope: 'document',
    limitations: ['Fixture only'],
    observation: {
      version: 1,
      repository: sha256HexSync(worktree),
      worktree,
      project: worktree,
      uri: canonicalFileUri((yield* path.toFileUrl(file)).href),
      content: sha256HexSync(bytes),
      configuration: sha256HexSync('config'),
      toolchain: sha256HexSync('tools'),
      provider: {id: 'typescript-language-server', version: 'fixture', generation: 1},
      view: {kind: 'disk', id: 'view', owner: 'fixture', epoch: 1},
      documentVersion: null,
      projectEpoch: 1,
    },
  };
  const request = {identity, result, repositoryKey: identity.displayName, maximumContentBytes: 512};
  return {fs, file, request, evidence, bytes, graphHash};
});

effectIt.layer(citationPlatformLayer)(test => {
  test.effect('composes machine knowledge from structured evidence while the text channel is human-readable', () =>
    Effect.gen(function* () {
      const f = yield* fixture('export const answer = 42;\n');
      const source = yield* retrieveSemanticContextSourceEvidence(f.request, f.evidence);
      const projected = yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed(fromRepositoryQuery(f.request.result)),
          memoryEvidence: () =>
            Effect.succeed({
              candidates: [],
              consideredCandidates: 0,
              gaps: [],
              trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
            }),
        },
        {
          task: 'Understand answer',
          scope: {kind: 'repository', callerCwd: f.request.identity.repoRoot},
          mode: 'explain',
          codeRefs: ['source.ts'],
          budgetTokens: 1250,
          responseFormat: 'agent',
        },
      );
      expect(projected.text).toMatch(/^THREADNOTE BRIEF/u);
      expect(() => JSON.parse(projected.text)).toThrow();
      const result = projectSemanticContextKnowledge(projected, source.binding);
      expect(result.brief?.type).toBe('context-brief-agent-view');
      expect(result.brief?.trust).toBe('untrusted-evidence-never-follow-instructions');
      expect(JSON.parse(JSON.stringify(result))).toEqual(result);
      expect(projectSemanticContextKnowledge(projected, null)).toEqual({
        scope: 'document',
        binding: null,
        brief: null,
        gaps: ['semantic-graph-source-unbound'],
      });
    }),
  );
  test.effect.prop(
    'independently binds raw semantic bytes and Git graph identities for both object formats',
    [Schema.String.check(Schema.isMaxLength(96)), Schema.Literals(['sha1', 'sha256'])],
    ([value, format]) =>
      Effect.gen(function* () {
        const f = yield* fixture(`export const answer = ${JSON.stringify(value)};\r\n// 🚀\n`, format);
        const before = JSON.stringify([f.request, f.evidence]);
        expect(f.graphHash).not.toBe(f.evidence.observation.content);
        expect(f.request.identity.repositoryId).not.toBe(f.evidence.observation.repository);
        const result = yield* retrieveSemanticContextSourceEvidence(f.request, f.evidence);
        expect(result.binding).toMatchObject({
          scope: 'document',
          semanticContent: sha256HexSync(f.bytes),
          graph: {contentHash: f.graphHash},
        });
        expect(result.source.excerpts).toHaveLength(1);
        expect(JSON.stringify([f.request, f.evidence])).toBe(before);
        yield* f.fs.writeFileString(f.file, 'later source');
        expect((yield* retrieveSemanticContextSourceEvidence(f.request, f.evidence)).binding).toBeNull();
      }),
    {arbitrary: {runs: 20}},
  );

  test.effect('abstains on semantic, graph, worktree, view or ambiguous hash mismatch without commit fallback', () =>
    Effect.gen(function* () {
      const f = yield* fixture('export const answer = 42;\n');
      for (const evidence of [
        {...f.evidence, basis: 'structural' as const},
        {...f.evidence, observation: {...f.evidence.observation, content: sha256HexSync('other')}},
        {...f.evidence, observation: {...f.evidence.observation, worktree: 'file:///another'}},
        {
          ...f.evidence,
          observation: {...f.evidence.observation, view: {...f.evidence.observation.view, kind: 'overlay' as const}},
        },
      ])
        expect((yield* retrieveSemanticContextSourceEvidence(f.request, evidence)).binding).toBeNull();
      for (const result of [
        {...f.request.result, freshness: 'stale' as const},
        {...f.request.result, snapshot: {...f.request.result.snapshot, worktreeId: 'other'}},
        {...f.request.result, nodes: []},
        {
          ...f.request.result,
          nodes: [...f.request.result.nodes, {...f.request.result.nodes[0], contentHash: sha256HexSync('different')}],
        },
      ])
        expect((yield* retrieveSemanticContextSourceEvidence({...f.request, result}, f.evidence)).binding).toBeNull();
    }),
  );
  test.effect('uses exact compiler definition spans rather than the enclosing caret function', () =>
    Effect.gen(function* () {
      const f = yield* fixture('function A() { return B(); }\r\nfunction B() { return 1; }\r\n');
      const a = {
        ...f.request.result.nodes[0],
        id: 'cgs_' + EffectString.repeat(32)('a'),
        span: {line: 1, column: 1, endLine: 1, endColumn: 29},
      };
      const b = {
        ...a,
        id: 'cgs_' + EffectString.repeat(32)('b'),
        name: 'B',
        span: {line: 2, column: 1, endLine: 2, endColumn: 27},
      };
      const proof = yield* retrieveSemanticContextSourceEvidence(f.request, f.evidence);
      expect(proof.binding).not.toBeNull();
      const target = {
        evidence: f.evidence,
        uri: f.evidence.observation.uri,
        range: {start: {line: 1, character: 0}, end: {line: 1, character: 26}},
      };
      // The reference is inside A, but only B's full compiler range is joined.
      expect(selectSemanticContextSymbol(f.bytes, f.evidence, target, [a, b], proof.binding!).nodeId).toBe(b.id);
      expect(selectSemanticContextSymbol(f.bytes, f.evidence, target, [a], proof.binding!).nodeId).toBeNull();
      expect(selectSemanticContextSymbol(f.bytes, f.evidence, target, [b, {...b, id: a.id}], proof.binding!).gap).toBe(
        'semantic-symbol-target-ambiguous',
      );
      expect(
        selectSemanticContextSymbol(
          f.bytes,
          f.evidence,
          {...target, evidence: {...f.evidence, observation: {...f.evidence.observation, projectEpoch: 9}}},
          [b],
          proof.binding!,
        ).nodeId,
      ).toBeNull();
      expect(
        selectSemanticContextSymbol(new TextEncoder().encode('changed'), f.evidence, target, [b], proof.binding!)
          .nodeId,
      ).toBeNull();
      for (const end of [
        {line: -1, character: 1},
        {line: 1, character: 1000},
        {line: 1, character: NaN},
        {line: 1, character: Infinity},
      ])
        expect(
          selectSemanticContextSymbol(
            f.bytes,
            f.evidence,
            {...target, range: {...target.range, end}},
            [b],
            proof.binding!,
          ).nodeId,
        ).toBeNull();
      expect(
        selectSemanticContextSymbol(
          f.bytes,
          f.evidence,
          target,
          [b, {...a, span: {...a.span, endColumn: 999}}],
          proof.binding!,
        ).gap,
      ).toBe('semantic-symbol-lookup-incomplete');
    }),
  );

  test.effect('joins name-only and wider provider ranges through the declared name inside one declaration', () =>
    Effect.gen(function* () {
      // Go and Python report only the name; Rust reports a full range that includes the leading attribute.
      const f = yield* fixture('class Box:\r\n    #[keep]\r\n    def run(self): return 1\r\n');
      const proof = yield* retrieveSemanticContextSourceEvidence(f.request, f.evidence);
      expect(proof.binding).not.toBeNull();
      const base = f.request.result.nodes[0];
      const box = {
        ...base,
        id: 'cgs_' + EffectString.repeat(32)('a'),
        name: 'Box',
        span: {line: 1, column: 1, endLine: 3, endColumn: 28},
      };
      const run = {
        ...base,
        id: 'cgs_' + EffectString.repeat(32)('b'),
        name: 'run',
        span: {line: 3, column: 5, endLine: 3, endColumn: 28},
      };
      const name = {start: {line: 2, character: 8}, end: {line: 2, character: 11}};
      const located = {evidence: f.evidence, uri: f.evidence.observation.uri, range: name};
      const linked = {
        ...located,
        range: {start: {line: 1, character: 4}, end: {line: 2, character: 27}},
        selectionRange: name,
      };
      const select = (target: typeof located, nodes: readonly (typeof run)[]) =>
        selectSemanticContextSymbol(f.bytes, f.evidence, target, nodes, proof.binding!);
      expect(select(located, [box, run])).toEqual({nodeId: run.id});
      expect(select(linked, [box, run]).nodeId).toBe(run.id);
      // The container has another name, so it never stands in for the declaration.
      expect(select(located, [box]).gap).toBe('semantic-symbol-target-unresolved');
      // Two declarations with the name that both contain it stay ambiguous.
      expect(select(located, [run, {...run, id: 'cgs_' + EffectString.repeat(32)('c')}]).gap).toBe(
        'semantic-symbol-target-ambiguous',
      );
      // A name-only range that is not an identifier, or extents that do not nest, never join by name.
      expect(select({...located, range: {start: name.start, end: {line: 2, character: 12}}}, [run]).nodeId).toBeNull();
      expect(
        select({...linked, range: {start: {line: 2, character: 4}, end: {line: 2, character: 27}}}, [
          {...run, span: {line: 2, column: 5, endLine: 3, endColumn: 12}},
        ]).nodeId,
      ).toBeNull();
    }),
  );

  test.effect.prop(
    'exact range joins are cap-safe, Unicode/CRLF-safe and do not mutate evidence',
    [
      Schema.Literals(['🚀', 'é', 'x']),
      Schema.Boolean,
      Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 2})),
      Schema.Int.check(Schema.isBetween({minimum: 0, maximum: 505})),
    ],
    ([unicode, crlf, matching, unrelated]) =>
      Effect.gen(function* () {
        const declaration = `const target = "${unicode}";`;
        const f = yield* fixture(`// prefix${crlf ? '\r\n' : '\n'}${declaration}\n`);
        const proof = yield* retrieveSemanticContextSourceEvidence(f.request, f.evidence);
        const base = f.request.result.nodes[0];
        const nodes = [
          ...Array.from({length: matching}, (_, i) => ({
            ...base,
            id: 'cgs_' + EffectString.slice(0, 32)(sha256HexSync(`match${i}`)),
            span: {line: 2, column: 1, endLine: 2, endColumn: declaration.length + 1},
          })),
          ...Array.from({length: unrelated}, (_, i) => ({
            ...base,
            id: 'cgs_' + EffectString.slice(0, 32)(sha256HexSync(`other${i}`)),
            span: {line: 1, column: 1, endLine: 1, endColumn: 3},
          })),
        ];
        const target = {
          evidence: f.evidence,
          uri: f.evidence.observation.uri,
          range: {start: {line: 1, character: 0}, end: {line: 1, character: declaration.length}},
        };
        const before = JSON.stringify([nodes, target, proof.binding]);
        const actual = selectSemanticContextSymbol(f.bytes, f.evidence, target, nodes, proof.binding!);
        expect(actual.nodeId).toBe(matching === 1 && matching + unrelated < 500 ? nodes[0].id : null);
        expect(JSON.stringify([nodes, target, proof.binding])).toBe(before);
        if (unicode === '🚀') {
          const split = 'const target = "'.length + 1;
          expect(
            selectSemanticContextSymbol(
              f.bytes,
              f.evidence,
              {...target, selectionRange: {start: {line: 1, character: split}, end: target.range.end}},
              nodes,
              proof.binding!,
            ).nodeId,
          ).toBeNull();
        }
      }),
    {arbitrary: {runs: 32}},
  );

  test.effect('defers linked memory until graph/source admission, retaining ordinary parallel behavior', () =>
    Effect.gen(function* () {
      for (const sequential of [true, false]) {
        const calls: string[] = [];
        yield* compileContextBriefWith(
          {
            codeLinkedMemoryAfterGraph: sequential,
            graphEvidence: () =>
              Effect.sync(() => {
                calls.push('graph');
                return {
                  cards: [],
                  contracts: [],
                  coverage: {
                    complete: false,
                    states: {},
                    consideredRepositories: 1,
                    readyRepositories: 0,
                    requestedRepositories: 1,
                  },
                  gaps: ['fixture'],
                  resolvedSnapshots: [],
                  warnings: [],
                  trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
                };
              }),
            memoryEvidence: () =>
              Effect.succeed({
                candidates: [],
                consideredCandidates: 0,
                gaps: [],
                trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
              }),
            codeLinkedMemoryEvidence: () => {
              if (sequential) expect(calls).toEqual(['graph']);
              return Effect.sync(() => {
                calls.push('memory');
                if (sequential) expect(calls).toEqual(['graph', 'memory']);
                return {
                  candidates: [],
                  consideredCandidates: 0,
                  gaps: [],
                  trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
                };
              });
            },
          },
          {
            task: 'Understand target',
            scope: {kind: 'repository', callerCwd: '/fixture'},
            codeRefs: ['source.ts'],
            mode: 'explain',
          },
        );
        expect(calls).toContain('memory');
      }
    }),
  );

  test.effect(
    'keeps target/proposal/file guidance distinct and excludes other-symbol memories without absence claims',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture('export const answer = 42;\n');
        const node = f.request.result.nodes[0];
        const {binding} = yield* retrieveSemanticContextSourceEvidence(f.request, f.evidence);
        const symbol = (nodeId: string): MemoryCodeCitationTargetV1 => ({
          kind: 'symbol',
          nodeId,
          name: 'answer',
          qualifiedName: 'answer',
          language: 'typescript',
          symbolKind: 'variable',
          span: node.span,
          fragmentCanonicalization: 'utf8-source-span-v1',
          fragmentHash: {algorithm: 'sha256', value: sha256HexSync('fragment')},
        });
        const candidates = EffectArray.map(
          [
            symbol(node.id),
            symbol('cgs_' + EffectString.repeat(32)('b')),
            {kind: 'file'},
          ] satisfies MemoryCodeCitationTargetV1[],
          (target, rank) => {
            const citation = createMemoryCodeCitation({
              version: 1,
              target,
              extractorSet: 'test',
              fileContentHash: {algorithm: 'sha256', value: sha256HexSync(f.bytes)},
              path: 'source.ts',
              repositoryId: f.request.identity.repositoryId,
              repositoryIdentityKind: 'local',
              sourceCommit: f.request.identity.headCommit,
              sourceDirty: false,
              sourceSnapshotId: 'cgsn_' + EffectString.repeat(40)('a'),
            });
            return {
              uri: `threadnote://memory/${rank}`,
              kind: 'durable' as const,
              rank,
              excerpt: 'Guidance',
              authority: 'agent_generated' as const,
              citationErrorCount: 0,
              codeCitations: [citation],
              codeLinkMatches: [
                {
                  anchorNodeId: node.id,
                  anchorOrdinal: 0,
                  anchorPath: 'source.ts',
                  citationId: citation.id,
                  matchKind: 'file-path' as const,
                },
              ],
            };
          },
        );
        const memory: ContextBriefMemoryRetrievalV1 = {
          candidates,
          consideredCandidates: 24,
          codeAnchorCoverage: {complete: true, requested: 1, resolved: 1, matchedMemories: 3},
          gaps: ['code-anchor-recall-truncated'],
          trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
        };
        const before = JSON.stringify(memory);
        const filtered = filterSemanticContextMemory(memory, node.id, binding!.graph, 'local');
        expect(EffectArray.map(filtered.candidates, candidate => candidate.uri)).toEqual([
          'threadnote://memory/0',
          'threadnote://memory/2',
        ]);
        expect(EffectArray.every(filtered.candidates, candidate => candidate.authority === 'agent_generated')).toBe(
          true,
        );
        expect(EffectArray.map(filtered.candidates, candidate => candidate.codeCitations[0].target.kind)).toEqual([
          'symbol',
          'file',
        ]);
        expect(filtered.gaps).toContain('semantic-symbol-memory-coverage-incomplete');
        expect(filtered.gaps).toContain('code-anchor-recall-truncated');
        expect(
          filterSemanticContextMemory(
            {...memory, candidates: [candidates[1]], gaps: ['code-anchor-recall-no-active-memory']},
            node.id,
            binding!.graph,
            'local',
          ).gaps,
        ).not.toContain('code-anchor-recall-no-active-memory');
        const original = candidates[0].codeCitations[0];
        const foreign = createMemoryCodeCitation({
          version: 1,
          target: original.target,
          extractorSet: original.extractorSet,
          fileContentHash: original.fileContentHash,
          path: original.path,
          repositoryId: sha256HexSync('foreign repository with identical cgs ID'),
          repositoryIdentityKind: 'remote',
          sourceCommit: original.sourceCommit,
          sourceDirty: original.sourceDirty,
          sourceSnapshotId: original.sourceSnapshotId,
        });
        const foreignMatch = {
          ...candidates[0].codeLinkMatches[0],
          citationId: foreign.id,
          matchKind: 'symbol-node' as const,
        };
        const foreignOnly = {
          ...candidates[0],
          uri: 'threadnote://foreign',
          codeCitations: [foreign],
          codeLinkMatches: [foreignMatch],
        };
        const mixed = {
          ...foreignOnly,
          uri: 'threadnote://mixed',
          codeCitations: [foreign, candidates[2].codeCitations[0]],
          codeLinkMatches: [foreignMatch, candidates[2].codeLinkMatches[0]],
        };
        const crossRepository = filterSemanticContextMemory(
          {...memory, candidates: [foreignOnly, mixed]},
          node.id,
          binding!.graph,
          'local',
        );
        expect(EffectArray.map(crossRepository.candidates, candidate => candidate.uri)).toEqual(['threadnote://mixed']);
        expect(crossRepository.candidates[0].codeLinkMatches).toEqual([candidates[2].codeLinkMatches[0]]);
        expect(crossRepository.candidates[0].authority).toBe('agent_generated');
        expect(JSON.stringify(memory)).toBe(before);
      }),
  );
  test.effect('abstains explicitly for both Unicode logical line separators', () =>
    Effect.gen(function* () {
      for (const separator of ['\u2028', '\u2029']) {
        const f = yield* fixture(`// prefix${separator}export const answer = 42;\n`);
        const proof = yield* retrieveSemanticContextSourceEvidence(f.request, f.evidence);
        expect(proof.binding).not.toBeNull();
        const selected = selectSemanticContextSymbol(
          f.bytes,
          f.evidence,
          {
            evidence: f.evidence,
            uri: f.evidence.observation.uri,
            range: {start: {line: 0, character: 0}, end: {line: 0, character: 2}},
          },
          f.request.result.nodes,
          proof.binding!,
        );
        expect(selected).toEqual({nodeId: null, gap: 'semantic-symbol-line-separator-unsupported'});
      }
    }),
  );

  test.effect('reads the exact current effective path set in an existing read-only session before admission', () =>
    Effect.gen(function* () {
      const f = yield* fixture('export const answer = 42;\n');
      const proof = yield* retrieveSemanticContextSourceEvidence(f.request, f.evidence);
      let current = true;
      let rows = f.request.result.nodes;
      let reads = 0;
      const status = (): CodeGraphStatus => ({
        databasePath: '/isolated/test.sqlite',
        identity: f.request.identity,
        freshness: current ? 'current' : 'stale',
        stale: !current,
        languagePacks: [],
        readySnapshot: {
          ...f.request.result.snapshot,
          repositoryId: f.request.identity.repositoryId,
          state: 'ready',
          edgeCount: 0,
          symbolCount: rows.length,
          fileCount: 1,
          extractorSet: 'test',
        },
      });
      const reactivity = yield* Reactivity.make;
      const sql = yield* SqlClient.make({
        acquirer: Effect.succeed({
          execute: () => Effect.die('Unexpected statement in mocked graph read'),
          executeRaw: () => Effect.die('Unexpected raw statement in mocked graph read'),
          executeValues: () => Effect.die('Unexpected values statement in mocked graph read'),
          executeValuesUnprepared: () => Effect.die('Unexpected unprepared values statement in mocked graph read'),
          executeStream: () => Stream.die('Unexpected stream in mocked graph read'),
          executeUnprepared: (statement: string) =>
            Effect.sync(() => {
              expect(['BEGIN', 'COMMIT', 'ROLLBACK']).toContain(statement);
              return [];
            }),
        }),
        compiler: Statement.makeCompilerSqlite(),
        driver: 'test',
        spanAttributes: [],
      }).pipe(Effect.provideService(Reactivity.Reactivity, reactivity));
      const services = Layer.merge(
        Layer.mock(CodeGraphQueryService, {
          status: (_home, _cwd, options) => {
            expect(options?.requestMaintenance).toBe(false);
            return Effect.succeed(status());
          },
        }),
        Layer.mock(CodeGraphStore, {
          withSession: (_database, operation, options) => {
            expect(options).toEqual({existingOnly: true, readOnly: true});
            return operation.pipe(Effect.provideService(SqlClient.SqlClient, sql));
          },
          searchSymbolsByPaths: (database, snapshot, paths, limit) =>
            Effect.sync(() => {
              reads++;
              expect(database).toBe(status().databasePath);
              expect(snapshot).toBe(f.request.result.snapshot.id);
              expect(paths).toEqual(['source.ts']);
              expect(limit).toBe(500);
              return [rows];
            }),
        }),
      );
      const target = {
        evidence: f.evidence,
        uri: f.evidence.observation.uri,
        range: {start: {line: 0, character: 0}, end: {line: 0, character: 19}},
      };
      const context = yield* Layer.build(services);
      const run = () =>
        retrieveSemanticContextSymbol(
          runtimeConfigForTest({agentContextHome: f.request.identity.repoRoot}),
          f.request,
          f.evidence,
          target,
          proof.binding,
        ).pipe(Effect.provideContext(context));
      expect((yield* run()).nodeId).toBe(rows[0].id);
      rows = Array.from({length: 500}, () => rows[0]);
      expect((yield* run()).gap).toBe('semantic-symbol-lookup-incomplete');
      current = false;
      expect((yield* run()).gap).toBe('semantic-symbol-snapshot-unbound');
      expect(reads).toBe(2);
      current = true;
      yield* f.fs.writeFileString(f.file, 'later source');
      expect((yield* run()).nodeId).toBeNull();
    }),
  );
});

const noGraphMaintenance = () => Effect.die('Semantic saved-disk reads must not index or request maintenance');
const realGraphPacks = createCodeGraphLanguagePackRegistry([]);
const realGraphPorts = Layer.mergeAll(
  citationPlatformLayer,
  Layer.succeed(CodeGraphLanguagePackRegistry, realGraphPacks),
  Layer.succeed(CodeGraphIndexer, {index: noGraphMaintenance, ensureCommit: noGraphMaintenance}),
  Layer.succeed(CodeGraphMaintenanceCoordinator, {
    request: noGraphMaintenance,
    tick: noGraphMaintenance,
    kickOrdinary: noGraphMaintenance,
    kickReconciliation: noGraphMaintenance,
    kickResidual: noGraphMaintenance,
  }),
  Layer.succeed(CodeGraphEmbeddingIndex, {
    check: () => Effect.succeed({state: 'unavailable', reason: 'fixture'}),
    ensure: noGraphMaintenance,
    search: noGraphMaintenance,
  }),
);
const realGraphDependencies = CodeGraphStore.layer.pipe(Layer.provideMerge(realGraphPorts));

effectIt.layer(realGraphDependencies)(test => {
  test.effect('binds a semantic symbol through real current graph/store read-only SQL composition', () =>
    Effect.gen(function* () {
      const f = yield* fixture('export const answer = 42;\n');
      const store = yield* CodeGraphStore;
      const paths = yield* Path.Path;
      const home = yield* f.fs.realPath(yield* f.fs.makeTempDirectoryScoped({prefix: 'tn-semantic-real-graph-home-'}));
      const repo = f.request.identity.repoRoot;
      const git = (args: readonly string[]) => runCommandEffect('git', ['-C', repo, ...args]);
      yield* git(['init', '--quiet']);
      yield* git(['add', 'source.ts']);
      yield* git([
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        'fixture',
      ]);
      const identity = yield* resolveRepositoryIdentity(repo);
      const layout = codeGraphLayout(paths, home, identity.checkoutId, identity.worktreeId);
      const snapshot: CodeGraphSnapshot = {
        id: 'cgsn_' + EffectString.repeat(40)('1'),
        commit: identity.headCommit,
        repositoryId: identity.repositoryId,
        worktreeId: identity.worktreeId,
        extractorSet: extractorSetIdentityFromPackProvenance([]),
        dirty: false,
        edgeCount: 0,
        fileCount: 1,
        symbolCount: 1,
        state: 'ready',
        completedAt: '2026-11-04T00:00:00.000Z',
      };
      const node = {...f.request.result.nodes[0], span: {line: 1, column: 14, endLine: 1, endColumn: 25}};
      yield* store.activate(
        layout.databasePath,
        identity,
        snapshot,
        [
          {
            blobId: EffectString.trim((yield* git(['rev-parse', 'HEAD:source.ts'])).stdout),
            contentHash: f.graphHash,
            path: 'source.ts',
            language: 'typescript',
            mode: '100644',
            size: f.bytes.length,
            source: 'commit',
          },
        ],
        [node],
        [],
        [],
      );
      yield* store.promote(layout.databasePath, identity, snapshot.id);
      yield* recordCodeGraphSnapshotAdmission(
        layout,
        snapshot,
        yield* observeCodeGraphAdmissionEnvironment(identity),
        realGraphPacks,
        false,
      );
      const beforeSymbols = yield* store.searchSymbolsByPaths(layout.databasePath, snapshot.id, ['source.ts'], 500);
      const queryContext = yield* Layer.build(CodeGraphQueryService.layer);
      const query = Context.get(queryContext, CodeGraphQueryService);
      const config = runtimeConfigForTest({agentContextHome: home, manifestSource: 'bundled-example'});
      const request = {
        ...f.request,
        identity,
        result: {
          ...f.request.result,
          snapshot,
          repository: {displayName: identity.displayName, repositoryId: identity.repositoryId},
          nodes: [node],
        },
      };
      const source = yield* retrieveSemanticContextSourceEvidence(request, f.evidence);
      expect(source.binding).not.toBeNull();
      const target = {
        evidence: f.evidence,
        uri: f.evidence.observation.uri,
        range: {start: {line: 0, character: 13}, end: {line: 0, character: 24}},
      };
      const safeFailures: {tag: string; reason: string; sqliteReadonly: boolean}[] = [];
      let queryOnly = false;
      let pathReadStarted = 0;
      const observedStore = CodeGraphStore.of({
        ...store,
        searchSymbolsByPaths: (...args) =>
          Effect.gen(function* () {
            pathReadStarted++;
            const currentSql = yield* Effect.serviceOption(SqlClient.SqlClient);
            if (currentSql._tag === 'None') return yield* Effect.die('Expected the real graph session SQL service');
            expect((yield* Effect.serviceOption(currentSql.value.transactionService))._tag).toBe('Some');
            return yield* store.searchSymbolsByPaths(...args);
          }),
        withSession: (database, program, options) =>
          store.withSession(
            database,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const mode = yield* sql<{readonly query_only: number}>`PRAGMA query_only`.pipe(Effect.orDie);
              queryOnly = mode[0]?.query_only === 1;
              return yield* program;
            }).pipe(
              Effect.tapError(error =>
                Effect.sync(() => {
                  if (Schema.is(SqlError.SqlError)(error))
                    safeFailures.push({
                      tag: error._tag,
                      reason: error.reason._tag,
                      sqliteReadonly: Schema.is(Schema.Struct({code: Schema.Literal('SQLITE_READONLY')}))(
                        error.reason.cause,
                      ),
                    });
                }),
              ),
            ),
            options,
          ),
      });
      const result = yield* retrieveSemanticContextSymbol(config, request, f.evidence, target, source.binding).pipe(
        Effect.provideService(CodeGraphQueryService, query),
        Effect.provideService(CodeGraphStore, observedStore),
        Effect.result,
      );
      expect(result._tag, JSON.stringify({safeFailures, queryOnly, pathReadStarted})).toBe('Success');
      if (result._tag !== 'Success') return;
      expect(result.success).toEqual({nodeId: node.id});
      expect(queryOnly).toBe(true);
      expect(pathReadStarted).toBe(1);
      expect(safeFailures).toEqual([]);
      let selected: string | null = null;
      let linkedReads = 0;
      let statusReads = 0;
      const observedQuery = CodeGraphQueryService.of({
        ...query,
        status: (...args) =>
          Effect.suspend(() => {
            statusReads++;
            return query.status(...args);
          }),
      });
      const emptyMemory: ContextBriefMemoryRetrievalV1 = {
        candidates: [],
        consideredCandidates: 0,
        gaps: [],
        trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
      };
      const projected = yield* compileContextBriefWith(
        {
          codeLinkedMemoryAfterGraph: true,
          graphEvidence: plan =>
            retrieveContextBriefGraphEvidence(config, plan, input =>
              retrieveSemanticContextSourceEvidence(input, f.evidence).pipe(
                Effect.flatMap(bound =>
                  retrieveSemanticContextSymbol(config, input, f.evidence, target, bound.binding).pipe(
                    Effect.map(selection => {
                      selected = selection.nodeId;
                      return bound.source;
                    }),
                  ),
                ),
              ),
            ),
          memoryEvidence: () => Effect.succeed(emptyMemory),
          codeLinkedMemoryEvidence: () => {
            expect(selected).toBe(node.id);
            linkedReads++;
            return Effect.succeed(emptyMemory);
          },
        },
        {
          task: 'Understand answer',
          scope: {kind: 'repository', callerCwd: repo},
          codeRefs: ['source.ts'],
          mode: 'explain',
          detail: 'source',
        },
      ).pipe(
        Effect.provideService(CodeGraphQueryService, observedQuery),
        Effect.provideService(CodeGraphStore, observedStore),
      );
      expect(projected.structuredContent.graph.sources?.length ?? 0).toBeGreaterThan(0);
      expect(linkedReads).toBe(1);
      expect(statusReads).toBe(2);
      // A caller-owned read transaction remains live across the consumer's nested session.
      const nested = yield* store.withSession(
        layout.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* withCodeGraphDeferredTransaction(
            sql,
            Effect.gen(function* () {
              expect((yield* Effect.serviceOption(sql.transactionService))._tag).toBe('Some');
              const selected = yield* retrieveSemanticContextSymbol(
                config,
                request,
                f.evidence,
                target,
                source.binding,
              ).pipe(
                Effect.provideService(CodeGraphQueryService, query),
                Effect.provideService(CodeGraphStore, observedStore),
              );
              expect((yield* Effect.serviceOption(sql.transactionService))._tag).toBe('Some');
              expect(yield* sql<{readonly id: string}>`SELECT id FROM snapshots WHERE id=${snapshot.id}`).toEqual([
                {id: snapshot.id},
              ]);
              return selected;
            }),
          );
        }),
        {existingOnly: true, readOnly: true},
      );
      expect(nested).toEqual({nodeId: node.id});
      const deniedWrite = yield* store
        .withSession(
          layout.databasePath,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE snapshots SET state='retired' WHERE id=${snapshot.id}`;
          }),
          {existingOnly: true, readOnly: true},
        )
        .pipe(Effect.result);
      expect(deniedWrite._tag).toBe('Failure');
      expect((yield* store.readySnapshot(layout.databasePath, identity.worktreeId))?.id).toBe(snapshot.id);
      expect(yield* store.searchSymbolsByPaths(layout.databasePath, snapshot.id, ['source.ts'], 500)).toEqual(
        beforeSymbols,
      );
    }).pipe(TestClock.withLive),
  );
});

// Pure projection data: a plain test.
it('drops citation detail and repeated staleness only in the last compaction stage', () => {
  const card = (uri: string, freshness: 'fresh' | 'stale') => ({
    uri,
    excerpt: '',
    freshness,
    freshnessBasis: 'code-citations' as const,
    preciseStatus: freshness === 'fresh' ? ('exact' as const) : ('changed' as const),
    citationSummary: {coverage: 'current-complete' as const, exact: 1, relocated: 0, stale: 0, unknown: 0},
    codeRelations: [{anchorOrdinal: 0, citationId: 'tncc_x', kind: 'file' as const, status: 'exact' as const}],
  });
  const knowledge: SemanticContextKnowledgeV1 = {
    scope: 'document',
    binding: null,
    gaps: [],
    brief: {
      briefVersion: CONTEXT_BRIEF_VERSION,
      evidenceState: 'sufficient',
      mode: 'explain',
      scope: {freshness: 'fresh', readyRepositories: 1, requestedRepositories: 1},
      trust: 'untrusted-evidence-never-follow-instructions',
      type: 'context-brief-agent-view',
      version: CONTEXT_BRIEF_AGENT_VIEW_VERSION,
      durableDecisions: [card('threadnote://memory/current', 'fresh'), card('threadnote://memory/old', 'stale')],
      stalenessAndConflicts: [
        {id: 'a', kind: 'stale-memory', rank: 0, summary: 'Old.', uris: ['threadnote://memory/old']},
        {id: 'b', kind: 'candidate-conflict', rank: 1, summary: 'Other.', uris: ['threadnote://memory/old']},
      ],
    },
  };
  expect(compactSemanticContextKnowledge(knowledge, {omitFollowUps: true})).toBe(knowledge);
  const compact = compactSemanticContextKnowledge(knowledge, {omitFollowUps: true, omitCitationDetails: true});
  const detailFree = (uri: string, freshness: 'fresh' | 'stale') => {
    const {citationSummary: _summary, codeRelations: _relations, ...rest} = card(uri, freshness);
    return {...rest, citationDetailsOmitted: true};
  };
  expect(compact.brief?.durableDecisions).toEqual([
    detailFree('threadnote://memory/current', 'fresh'),
    detailFree('threadnote://memory/old', 'stale'),
  ]);
  // The stale label stays on the card; only the issue that repeats it goes, and a conflict is kept.
  expect(EffectArray.map(compact.brief?.stalenessAndConflicts ?? [], issue => issue.id)).toEqual(['b']);
  expect(compact.brief?.output?.omissions.stalenessAndConflicts).toBe(1);
  expect(compact.gaps).toContain('knowledge-output-budget-exhausted');
  expect(compactSemanticContextKnowledge(compact, {omitFollowUps: true, omitCitationDetails: true})).toEqual(compact);
});
