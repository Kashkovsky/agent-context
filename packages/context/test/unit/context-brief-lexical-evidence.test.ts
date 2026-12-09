import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Fiber} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, it} from 'vitest';
import {compileContextBriefWith} from '../../src/compiler.js';
import {unavailableContextBriefGraphEvidence} from '../../src/graph/evidence.js';
import {
  contextBriefLexicalPatterns,
  parseContextBriefLexicalGrepOutput,
  rankContextBriefLexicalHits,
} from '../../src/lexical_evidence.js';
import {projectContextBrief} from '../../src/projector.js';
import type {ContextBriefLogicalResultV1, ContextBriefMemoryRetrievalV1} from '../../src/types.js';

const noMemory: ContextBriefMemoryRetrievalV1 = {
  candidates: [],
  consideredCandidates: 0,
  gaps: [],
  trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
};
const request = {
  budgetTokens: 1250,
  mode: 'brief',
  responseFormat: 'agent',
  scope: {kind: 'repository', callerCwd: '/workspace/editor'},
  task: 'Add a setting that limits the number of editor tabs per group',
} as const;

describe('Context Brief lexical patterns', () => {
  it('joins nearby content words into camel and dotted patterns, never one common word alone', () => {
    const patterns = contextBriefLexicalPatterns(request.task);
    expect(patterns.length).toBeLessThanOrEqual(12);
    expect(patterns).toEqual(expect.arrayContaining(['editortab', 'editor.limit', 'editorgroup']));
    expect(patterns).not.toContain('editor');
    expect(patterns).not.toContain('limit');
  });

  it('puts explicit identifiers first', () => {
    expect(
      contextBriefLexicalPatterns('Rename `workbench.editor.limit` and perEditorGroup handling').slice(0, 2),
    ).toEqual(['workbench.editor.limit', 'pereditorgroup']);
  });
});

describe('Context Brief lexical hits', () => {
  it('parses git grep records and ranks files by distinct, then rarer, matched texts', () => {
    const output = EffectArray.join(
      [
        'src/a.ts\x0010\x00EditorTab',
        'src/a.ts\x0011\x00tabGroup',
        'src/b.ts\x003\x00EditorTab',
        'src/b.ts\x004\x00editor.limit',
        'src/c.ts\x001\x00EditorTab',
        'src/c.ts\x002\x00TabGroup',
        'resources/actions.xml\x007\x00EditorTab',
        'src/e.ts\x001\x00EditorTab',
        'malformed line',
        'src/d.ts\x00zero\x00EditorTab',
      ],
      '\n',
    );
    const matches = parseContextBriefLexicalGrepOutput(output);
    expect(matches).toHaveLength(8);
    const hits = rankContextBriefLexicalHits(matches);
    // Two texts rank first; editor.limit matches one file, so b.ts leads. A configuration file wins a tie.
    expect(EffectArray.map(hits, hit => hit.path)).toEqual([
      'src/b.ts',
      'src/a.ts',
      'src/c.ts',
      'resources/actions.xml',
      'src/e.ts',
    ]);
    expect(hits[0]).toMatchObject({line: 4, rank: 0, terms: ['editor.limit', 'EditorTab']});
  });
});

describe('Context Brief lexical lane', () => {
  effectIt.effect('projects lexical hits as labeled text matches, separate from graph cards', () =>
    Effect.gen(function* () {
      let logical: ContextBriefLogicalResultV1 | undefined;
      let scanned: string | undefined;
      const brief = yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed(unavailableContextBriefGraphEvidence('graph-ready-snapshot-missing', 1)),
          memoryEvidence: () => Effect.succeed(noMemory),
          lexicalEvidence: callerCwd =>
            Effect.sync(() => {
              scanned = callerCwd;
              return {
                gaps: [],
                hits: [
                  {
                    id: 'lexical:src/workbench.contribution.ts:494',
                    line: 494,
                    path: 'src/workbench.contribution.ts',
                    rank: 0,
                    terms: ['editor.limit'],
                  },
                ],
              };
            }),
          projection: (value, budget, format) =>
            Effect.sync(() => {
              logical = value;
              return projectContextBrief(value, budget, format);
            }),
        },
        request,
      );
      expect(scanned).toBe('/workspace/editor');
      expect(brief.structuredContent.graph.cards).toEqual([]);
      expect(brief.structuredContent.graph.lexical).toEqual([
        {line: 494, path: 'src/workbench.contribution.ts', terms: ['editor.limit']},
      ]);
      expect(brief.text).toContain('Text matches (untrusted lexical hits; not graph evidence)');
      expect(brief.text).toContain('src/workbench.contribution.ts:494');
      expect(logical?.graph.lexicalHits).toHaveLength(1);
    }),
  );

  effectIt.effect('a scan that outlives the shared deadline leaves a gap and the brief still completes', () =>
    Effect.gen(function* () {
      let logical: ContextBriefLogicalResultV1 | undefined;
      const fiber = yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed(unavailableContextBriefGraphEvidence('graph-ready-snapshot-missing', 1)),
          memoryEvidence: () => Effect.succeed(noMemory),
          lexicalEvidence: () => Effect.never,
          projection: (value, budget, format) =>
            Effect.sync(() => {
              logical = value;
              return projectContextBrief(value, budget, format);
            }),
        },
        request,
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(5000);
      yield* Fiber.join(fiber);
      expect(logical?.coverage.gaps).toContain('lexical-scan-deadline');
      expect(logical?.graph.lexicalHits).toBeUndefined();
    }),
  );

  effectIt.effect('a workset brief never runs the repository text scan', () =>
    Effect.gen(function* () {
      let scans = 0;
      yield* compileContextBriefWith(
        {
          graphEvidence: () => Effect.succeed(unavailableContextBriefGraphEvidence('graph-ready-snapshot-missing', 0)),
          memoryEvidence: () => Effect.succeed(noMemory),
          lexicalEvidence: () =>
            Effect.sync(() => {
              scans += 1;
              return {gaps: [], hits: []};
            }),
        },
        {...request, scope: {kind: 'workset', name: 'linked-worktrees'}},
      );
      expect(scans).toBe(0);
    }),
  );
});
