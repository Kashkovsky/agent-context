import {Array as EffectArray, Schema} from 'effect';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {createMemoryCodeCitation} from '@threadnote/memory/code/citation';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {
  MEMORY_READ_MAXIMUM_CONTENT_BYTES,
  MEMORY_READ_PAGE_BYTES,
  MemoryReadProjectionError,
  MemoryReadTooLargeError,
  memoryMarkdownOutline,
  memoryReadMcpNotices,
  memoryReadMcpText,
  memoryReadContentBytes,
  projectMemoryRead,
  selectMemoryMarkdownSection,
} from '@threadnote/memory/read/projection';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

describe('complete memory read projection', () => {
  it('carries sources and warnings as text unless the client asked for structured content', () => {
    const read = projectMemoryRead([{text: 'Plain note.', uri: 'threadnote://test/decision.md'}], {
      warnings: ['Auto-sync warning: queued.'],
    });
    expect(memoryReadMcpNotices(read)).toEqual([
      'Sources: threadnote://test/decision.md',
      'Warning: Auto-sync warning: queued.',
    ]);
    expect(memoryReadMcpNotices(read, 'agent')).toEqual(memoryReadMcpNotices(read));
    expect(memoryReadMcpNotices(read, 'text')).toEqual(['Warning: Auto-sync warning: queued.']);
    expect(memoryReadMcpNotices(read, 'dual')).toEqual([]);
    expect(read.structuredContent.warnings).toEqual(['Auto-sync warning: queued.']);
    expect(memoryReadMcpText(read, 'text')).toBe('Plain note.');
  });

  it('replaces raw citation JSON with compact code evidence without changing the memory body', () => {
    const citation = createMemoryCodeCitation({
      extractorSet: Effect.pipe('e', EffectString.repeat(64)),
      fileContentHash: {algorithm: 'sha256', value: Effect.pipe('f', EffectString.repeat(64))},
      path: 'packages/context/src/projector.ts',
      repositoryId: Effect.pipe('a', EffectString.repeat(64)),
      repositoryIdentityKind: 'remote',
      sourceCommit: Effect.pipe('b', EffectString.repeat(40)),
      sourceDirty: false,
      sourceSnapshotId: `cgsn_${Effect.pipe('c', EffectString.repeat(40))}`,
      target: {kind: 'file'},
      version: 1,
    });
    const body = '  # Decision\nPreserve the complete approved body.  \n\n';
    const formatted = formatMemoryDocument(
      'MEMORY',
      {
        codeCitations: [citation],
        kind: 'durable',
        project: 'threadnote',
        relations: [
          {type: 'references', uri: 'threadnote://user/test/memories/durable/projects/threadnote/related.md'},
          {type: 'references', uri: 'threadnote://user/other/memories/durable/projects/threadnote/external.md'},
        ],
        schemaVersion: 5,
        sourceAgentClient: 'test',
        status: 'active',
        timestamp: '2026-10-02T00:00:00.000Z',
        topic: 'compact-read',
        visibility: 'personal',
      },
      Effect.pipe(body, EffectString.trim),
    );
    const separator = Effect.pipe(
      formatted,
      EffectString.indexOf('\n\n'),
      Effect.Option.getOrElse(() => -1),
    );
    const canonical = `${Effect.pipe(formatted, EffectString.slice(0, separator + 2))}${body}`;
    const read = projectMemoryRead([
      {
        text: canonical,
        uri: 'threadnote://user/test/memories/durable/projects/threadnote/compact-read.md',
      },
    ]);
    const agent = memoryReadMcpText(read);

    expect(agent).toContain('TN-MEMORY/1');
    expect(agent).toContain(
      `Code evidence [remote:${Effect.pipe(citation.repositoryId, EffectString.slice(0, 12))} @ ${citation.sourceCommit}]: packages/context/src/projector.ts`,
    );
    expect(agent).toContain('Relation: references memories/durable/projects/threadnote/related.md');
    expect(agent).toContain(
      'Relation: references threadnote://user/other/memories/durable/projects/threadnote/external.md',
    );
    expect(agent).toContain('Source: memories/durable/projects/threadnote/compact-read.md');
    expect(Effect.pipe(agent, EffectString.endsWith(body))).toBe(true);
    expect(agent).not.toContain('code_citation:');
    expect(agent).not.toContain(citation.repositoryId);
    expect(memoryReadMcpText(read, 'text')).toBe(canonical);
    expect(memoryReadContentBytes(agent)).toBeLessThan(memoryReadContentBytes(canonical));

    const mixed = projectMemoryRead([
      {text: canonical, uri: 'threadnote://user/test/memories/durable/projects/threadnote/compact-read.md'},
      {text: 'Plain fallback.', uri: 'threadnote://user/test/memories/durable/projects/threadnote/plain.md'},
    ]);
    expect(memoryReadMcpNotices(mixed)).toEqual(['Sources: memories/durable/projects/threadnote/plain.md']);
    expect(memoryReadMcpText(mixed)).toContain('Plain fallback.');
  });

  it('omits a final authoring payload trailer from agent text only', () => {
    const uri = 'threadnote://user/test/memories/durable/projects/threadnote/plan.md';
    const read = (body: string) => {
      const canonical = formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          project: 'threadnote',
          schemaVersion: 5,
          sourceAgentClient: 'test',
          status: 'active',
          timestamp: '2026-10-02T00:00:00.000Z',
          topic: 'plan',
          visibility: 'personal',
        },
        body,
      );
      return {canonical, read: projectMemoryRead([{text: canonical, uri}])};
    };
    // A real payload repeats the whole document as JSON, so it is larger than the agent header rows.
    const trailer = `<!-- threadnote-authoring:v1 {"kind":"plan","objective":"${Effect.pipe('x', EffectString.repeat(400))}"} -->`;
    const withTrailer = read(`# Plan\n\nReadable body.\n${trailer}\n`);
    expect(memoryReadMcpText(withTrailer.read)).toContain('Readable body.');
    expect(memoryReadMcpText(withTrailer.read)).not.toContain('threadnote-authoring');
    expect(memoryReadMcpText(withTrailer.read, 'text')).toBe(withTrailer.canonical);

    const notFinal = read(`# Plan\n\n${trailer}\nMore prose after the marker line.\n`);
    expect(memoryReadMcpText(notFinal.read)).toContain(trailer);
  });

  it('moves complete text into one authoritative channel', () => {
    fc.assert(
      fc.property(fc.string({maxLength: 2_000}), text => {
        const read = projectMemoryRead([{text, uri: 'threadnote://test/decision.md'}]);
        expect(memoryReadContentBytes(memoryReadMcpText(read))).toBeLessThanOrEqual(
          memoryReadContentBytes(read.content),
        );
        expect(read.content).toBe(text);
      }),
      {numRuns: 50},
    );
  });

  it('returns exact under-cap source bytes in one shot', () => {
    fc.assert(
      fc.property(fc.string({maxLength: 2_000}), text => {
        const resources = [{text, uri: 'threadnote://test/complete.md'}];
        const read = projectMemoryRead(resources);
        expect(read.structuredContent.complete).toBe(true);
        expect(read.structuredContent.content).toBe(text);
        expect(read.content).toBe(text);
        expect(read.structuredContent.contentBytes).toBe(memoryReadContentBytes(text));
        expect(read.structuredContent).not.toHaveProperty('budgetTokens');
        expect(read.structuredContent).not.toHaveProperty('cursor');
      }),
      {numRuns: 50},
    );
  });

  it('is deterministic for a stable source', () => {
    const resources = [
      {text: `${Effect.pipe('🙂 bounded evidence\n', EffectString.repeat(50))}`, uri: 'threadnote://test/stable.md'},
    ];
    expect(projectMemoryRead(resources)).toEqual(projectMemoryRead(resources));
  });

  it('refuses over-cap memories with an outline and no body prefix', () => {
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
    const body = `${'x'.repeat(MEMORY_READ_MAXIMUM_CONTENT_BYTES + 1)}`;
    const content = `# Ledger\n## Open\n${body}\n`;
    expect(() => projectMemoryRead([{text: content, uri: 'threadnote://test/huge.md'}])).toThrow(
      MemoryReadTooLargeError,
    );
    try {
      projectMemoryRead([{text: content, uri: 'threadnote://test/huge.md'}]);
    } catch (error) {
      expect(error).toBeInstanceOf(MemoryReadTooLargeError);
      if (!Schema.is(MemoryReadTooLargeError)(error)) throw error;
      const failure = error;
      expect(failure.message).toContain(`${MEMORY_READ_MAXIMUM_CONTENT_BYTES} bytes`);
      expect(failure.message).toContain('mode=outline');
      expect(failure.message).toContain('section=');
      expect(failure.message).toContain('## Open');
      expect(failure.outline).toContain('# Ledger');
      expect(Effect.pipe(failure.message, EffectString.includes(Effect.pipe(body, EffectString.slice(0, 80))))).toBe(
        false,
      );
    }
  });

  it('returns the complete memory at the exact byte cap', () => {
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
    const text = 'a'.repeat(MEMORY_READ_MAXIMUM_CONTENT_BYTES);
    const read = projectMemoryRead([{text, uri: 'threadnote://test/exact.md'}]);
    expect(read.structuredContent.complete).toBe(true);
    expect(read.structuredContent.contentBytes).toBe(MEMORY_READ_MAXIMUM_CONTENT_BYTES);
    expect(read.content).toBe(text);
  });

  it('refuses any over-cap payload without returning a successful prefix', () => {
    fc.assert(
      fc.property(fc.integer({max: 32, min: 1}), extra => {
        // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
        const text = 'x'.repeat(MEMORY_READ_MAXIMUM_CONTENT_BYTES + extra);
        expect(() => projectMemoryRead([{text, uri: 'threadnote://test/cap.md'}])).toThrow(MemoryReadTooLargeError);
      }),
      {numRuns: 10},
    );
  });

  it('reconstructs heading-less Unicode memories only when paging is explicitly requested', () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('a', 'é', '🙂', '\n', '\ud800', '\udc00'), {maxLength: 12, minLength: 1}),
        characters => {
          const segment = EffectArray.join(characters, '');
          // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
          const text = segment.repeat(Math.ceil(70_000 / segment.length));
          const resources = [{text, uri: 'threadnote://test/headingless.md'}];
          expect(memoryReadContentBytes(text)).toBeGreaterThan(MEMORY_READ_MAXIMUM_CONTENT_BYTES);
          expect(() => projectMemoryRead(resources)).toThrow(MemoryReadTooLargeError);
          let offsetBytes = 0;
          let sourceHash: string | undefined;
          const parts: string[] = [];
          let complete = false;
          for (let pageNumber = 0; pageNumber < 100; pageNumber += 1) {
            const read = projectMemoryRead(resources, {offsetBytes, sourceHash});
            const page = read.structuredContent;
            expect(page.contentBytes).toBeLessThanOrEqual(MEMORY_READ_PAGE_BYTES);
            expect(page.content).toBe(read.content);
            expect(memoryReadMcpText(read)).toBe(read.content);
            expect(memoryReadMcpNotices(read)).toEqual(['Sources: threadnote://test/headingless.md']);
            expect(page.offsetBytes).toBe(offsetBytes);
            expect(page.totalBytes).toBe(memoryReadContentBytes(text));
            expect(page.sourceHash).toMatch(/^[a-f0-9]{64}$/u);
            if (!page.complete) expect(read.continuation).toContain(`offsetBytes=${page.nextOffsetBytes}`);
            parts.push(page.content);
            sourceHash = page.sourceHash;
            if (page.complete) {
              expect(page.nextOffsetBytes).toBeUndefined();
              expect(read.continuation).toBeUndefined();
              complete = true;
              break;
            }
            expect(page.nextOffsetBytes).toBeGreaterThan(offsetBytes);
            offsetBytes = page.nextOffsetBytes!;
          }
          expect(complete).toBe(true);
          expect(EffectArray.join(parts, '')).toBe(text);
        },
      ),
      {numRuns: 10},
    );
  });

  it('pages a 1 MiB memory without rescanning each preceding character', () => {
    const text = `${Effect.pipe('a', EffectString.repeat(1_048_576))}🙂\ud800`;
    const resources = [{text, uri: 'threadnote://test/megabyte.md'}];
    const parts: string[] = [];
    let offsetBytes = 0;
    let sourceHash: string | undefined;
    for (let pageNumber = 0; pageNumber < 70; pageNumber += 1) {
      const page = projectMemoryRead(resources, {offsetBytes, sourceHash}).structuredContent;
      parts.push(page.content);
      expect(page.contentBytes).toBeLessThanOrEqual(MEMORY_READ_PAGE_BYTES);
      if (page.complete) {
        expect(page.nextOffsetBytes).toBeUndefined();
        expect(EffectArray.join(parts, '')).toBe(text);
        return;
      }
      expect(page.nextOffsetBytes).toBeGreaterThan(offsetBytes);
      offsetBytes = page.nextOffsetBytes!;
      sourceHash = page.sourceHash;
    }
    throw new Error('The memory did not complete within 70 pages.');
  });

  it('keeps repeated surrogate-boundary content above the one-shot cap', () => {
    const segment = '\udc00\ud800';
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
    const text = segment.repeat(Math.ceil(70_000 / segment.length));
    expect(memoryReadContentBytes(text)).toBeGreaterThan(MEMORY_READ_MAXIMUM_CONTENT_BYTES);
    expect(() => projectMemoryRead([{text, uri: 'threadnote://test/surrogate-boundary.md'}])).toThrow(
      MemoryReadTooLargeError,
    );
  });

  it('rejects stale and invalid page continuations', () => {
    const resources = [{text: `🙂${Effect.pipe('a', EffectString.repeat(70_000))}`, uri: 'threadnote://test/large.md'}];
    const first = projectMemoryRead(resources, {offsetBytes: 0}).structuredContent;
    expect(() => projectMemoryRead(resources, {offsetBytes: first.nextOffsetBytes})).toThrow(MemoryReadProjectionError);
    expect(() => projectMemoryRead(resources, {offsetBytes: 1, sourceHash: first.sourceHash})).toThrow(
      MemoryReadProjectionError,
    );
    expect(() =>
      projectMemoryRead([{...resources[0], text: `${resources[0].text}!`}], {
        offsetBytes: first.nextOffsetBytes,
        sourceHash: first.sourceHash,
      }),
    ).toThrow('Memory changed between pages');
    expect(() => projectMemoryRead(resources, {offsetBytes: 0, mode: 'outline'})).toThrow(MemoryReadProjectionError);
    expect(() => projectMemoryRead([...resources, ...resources], {offsetBytes: 0})).toThrow(MemoryReadProjectionError);
  });

  it('mirrors a complete outline without paging', () => {
    const read = projectMemoryRead(
      [{text: '# Root\nintro\n## Details\nevidence\n', uri: 'threadnote://test/outline.md'}],
      {mode: 'outline'},
    );

    expect(read.structuredContent.complete).toBe(true);
    expect(read.content).toContain('## Details');
    expect(read.structuredContent.content).toBe(read.content);
    expect(read.structuredContent.mode).toBe('outline');
  });

  it('mirrors relocation guidance for content-only and structured-first clients', () => {
    const requestedUri = 'threadnote://user/test/memories/durable/projects/threadnote/old.md';
    const canonicalUri = 'threadnote://user/test/memories/shared/default/durable/projects/threadnote/current.md';
    const read = projectMemoryRead([
      {
        canonicalUri,
        requestedUri,
        text: 'Complete canonical evidence.',
        uri: canonicalUri,
      },
    ]);

    expect(read.structuredContent.complete).toBe(true);
    expect(read.content).toBe('Complete canonical evidence.');
    expect(read.receipt).toContain(`requested ${requestedUri}`);
    expect(read.receipt).toContain(`canonical ${canonicalUri}`);
    expect(read.structuredContent).toMatchObject({canonicalUri, content: read.content, requestedUri});
  });

  it('joins multiple under-cap URIs without a continuation cursor', () => {
    const read = projectMemoryRead([
      {text: 'first', uri: 'threadnote://test/one.md'},
      {text: 'second', uri: 'threadnote://test/two.md'},
    ]);
    expect(read.content).toBe('first\n\nsecond');
    expect(read.structuredContent.complete).toBe(true);
    expect(read.structuredContent.resourceCount).toBe(2);
  });

  it('renders heading outlines and exact Markdown sections without including their siblings', () => {
    const content = '# Root\nintro\n## Alpha\nalpha body\n### Child\nchild body\n## Beta\nbeta body\n';
    expect(memoryMarkdownOutline(content)).toContain('## Alpha');
    expect(memoryMarkdownOutline(content)).toContain('bytes)');
    expect(selectMemoryMarkdownSection(content, '## Alpha')).toBe('## Alpha\nalpha body\n### Child\nchild body\n');
    expect(selectMemoryMarkdownSection(content, 'Alpha')).not.toContain('## Beta');
  });

  it('ignores ATX pseudoheadings inside backtick and tilde code fences', () => {
    const content = EffectArray.join(
      [
        '# Root',
        '```sh',
        '# Install',
        'echo pseudo',
        '```',
        '~~~python',
        '## Usage',
        'print("pseudo")',
        '~~~~',
        '## Install',
        'real instructions',
        '## Usage',
        'real usage',
        '',
      ],
      '\n',
    );

    const outline = memoryMarkdownOutline(content);
    expect(
      Effect.pipe(
        outline,
        EffectString.match(/Install/gu),
        Effect.Option.getOrElse(() => null),
      ),
    ).toHaveLength(1);
    expect(
      Effect.pipe(
        outline,
        EffectString.match(/Usage/gu),
        Effect.Option.getOrElse(() => null),
      ),
    ).toHaveLength(1);
    expect(selectMemoryMarkdownSection(content, 'Install')).toBe('## Install\nreal instructions\n');
    expect(selectMemoryMarkdownSection(content, 'Usage')).toBe('## Usage\nreal usage\n');
  });

  it('keeps fenced pseudoheadings out of section selection for arbitrary fence lengths', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('`' as const, '~' as const),
        fc.integer({max: 8, min: 3}),
        fc.array(
          fc
            .stringMatching(/^[A-Za-z][A-Za-z0-9 -]{0,20}$/)
            .filter(title => title !== 'Real section' && title !== 'Next'),
          {maxLength: 8},
        ),
        (character, length, pseudoTitles) => {
          // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
          const fence = character.repeat(length);
          const content = EffectArray.join(
            [
              `${fence} language`,
              ...EffectArray.map(pseudoTitles, title => `## ${title}`),
              fence,
              '## Real section',
              'authoritative body',
              '## Next',
              '',
            ],
            '\n',
          );

          expect(selectMemoryMarkdownSection(content, 'Real section')).toBe('## Real section\nauthoritative body\n');
          const outline = memoryMarkdownOutline(content);
          for (const title of pseudoTitles) expect(outline).not.toContain(`## ${title} (`);
        },
      ),
      {numRuns: 50},
    );
  });
});
