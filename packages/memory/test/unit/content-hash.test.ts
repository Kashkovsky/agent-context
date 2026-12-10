import {describe, expect, it} from 'vitest';
import {callerContentHash} from '../../src/content_hash.js';
import {formatMemoryDocument, parseMemoryDocument, type MemoryMetadata} from '../../src/document.js';

const metadata: MemoryMetadata = {
  kind: 'durable',
  project: 'demo',
  sourceAgentClient: 'mcp',
  status: 'active',
  timestamp: '2026-01-01T00:00:00.000Z',
  topic: 'topic',
};

function hashOf(next: Partial<MemoryMetadata>, body = 'Body text'): string {
  const uri = 'threadnote://user/u/memories/durable/projects/demo/topic.md';
  const record = parseMemoryDocument(uri, formatMemoryDocument('MEMORY', {...metadata, ...next}, body));
  if (!record) throw new Error('document did not parse');
  return callerContentHash({
    body: record.body,
    codeCitations: record.metadata.codeCitations,
    relations: record.metadata.relations,
    status: record.metadata.status,
  });
}

describe('callerContentHash', () => {
  it('ignores server-set fields', () => {
    const base = hashOf({});
    expect(
      hashOf({
        keywords: ['a', 'b'],
        memoryId: 'mem_1',
        sourceAgentClient: 'other',
        timestamp: '2027-02-02T00:00:00.000Z',
        updatedAt: '2027-02-02T00:00:00.000Z',
        workspaceScope: 'scope',
      }),
    ).toBe(base);
  });

  it('changes with the body, the status and the relations', () => {
    const base = hashOf({});
    expect(hashOf({}, 'Other body')).not.toBe(base);
    expect(hashOf({status: 'archived'})).not.toBe(base);
    expect(
      hashOf({relations: [{type: 'related_to', uri: 'threadnote://user/u/memories/durable/projects/demo/x.md'}]}),
    ).not.toBe(base);
  });

  it('orders code references and relations and trims the body', () => {
    const left = callerContentHash({
      body: ' text\n',
      codeCitations: [{id: 'b'}, {id: 'a'}],
      relations: [
        {type: 'related', uri: 'u2'},
        {type: 'related', uri: 'u1'},
      ],
      status: 'active',
    });
    const right = callerContentHash({
      body: 'text',
      codeCitations: [{id: 'a'}, {id: 'b'}],
      relations: [
        {type: 'related', uri: 'u1'},
        {type: 'related', uri: 'u2'},
      ],
      status: 'active',
    });
    expect(left).toBe(right);
  });
});
