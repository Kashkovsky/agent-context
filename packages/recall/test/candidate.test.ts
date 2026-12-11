import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {indexCandidate, recallExactSearchText, recallTermCandidate} from '@threadnote/recall/index/candidate';
import {candidatePostings} from '@threadnote/recall/index/lexical';
import {formatMemoryDocument} from '@threadnote/memory/document';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';
import {Array as EffectArray} from 'effect';

const uri = 'threadnote://resources/repos/threadnote/fallback.md';

describe('recall candidate heading titles', () => {
  it('skips whitespace-only headings without consuming the next line', () => {
    const content = `#${Effect.pipe('\t', EffectString.repeat(65_536))}\n\n## Actual title\nBody text.`;

    expect(indexCandidate(uri, content, true).fields?.title).toBe('Actual title');
  });

  it('retains the URI title when no supported heading has text', () => {
    expect(indexCandidate(uri, '# \t\n#### Too deep\nOrdinary text', true).fields?.title).toBe('fallback.md');
  });

  it('extracts the same title for arbitrary Markdown heading levels and horizontal spacing', () => {
    fc.assert(
      fc.property(
        fc.integer({min: 1, max: 3}),
        fc.array(fc.constantFrom(' ', '\t'), {minLength: 1, maxLength: 200}),
        fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9 ]{0,60}$/),
        (level, spacing, title) => {
          // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
          const content = `Ordinary text\n${'#'.repeat(level)}${EffectArray.join(spacing, '')}${title}\t \nBody text.`;

          expect(indexCandidate(uri, content, true).fields?.title).toBe(Effect.pipe(title, EffectString.trim));
        },
      ),
      {numRuns: 50},
    );
  });
});

describe('recall candidate native authoring memories', () => {
  const memory = (topic: string, body: string) =>
    formatMemoryDocument(
      'MEMORY',
      {
        kind: 'durable',
        memoryId: `tn_${topic}`,
        status: 'active',
        project: 'threadnote',
        topic,
        sourceAgentClient: 'test',
        timestamp: '2026-11-01T00:00:00Z',
      },
      body,
    );

  it('does not index the authoring payload trailer as text', () => {
    const candidate = indexCandidate(
      'threadnote://user/test/memories/durable/projects/threadnote/workflow-x-plan.md',
      memory(
        'workflow-x-plan',
        '# Plan\n\nVisible text.\n\n<!-- threadnote-authoring:v1 {"kind":"plan","replaceUri":"zzqx"} -->',
      ),
      false,
    );
    expect(candidate.text).toContain('Visible text.');
    expect(candidate.text).not.toContain('zzqx');
    expect(candidate.fields?.title).toBe('Plan');
  });

  it('keeps a retirement history record without searchable text or discovery fields', () => {
    const candidate = indexCandidate(
      'threadnote://user/test/memories/durable/projects/threadnote/workflow-x-history-0.md',
      memory(
        'workflow-x-history-0',
        '# X — Retirement history\n\n{"archive":"zzqx"}\n\n<!-- threadnote-authoring:v1 {"kind":"history"} -->',
      ),
      false,
    );
    expect(candidate.text).toBe('');
    expect(candidate.fields).toEqual({project: 'threadnote', workspaceScope: undefined});
    expect(candidate.memoryId).toBe('tn_workflow-x-history-0');
    // Scope fields serve eligibility only: the record gives no postings or exact-search text.
    expect(candidatePostings(recallTermCandidate(candidate)).size).toBe(0);
    expect(recallExactSearchText(recallTermCandidate(candidate))).toBe('');
  });
});
