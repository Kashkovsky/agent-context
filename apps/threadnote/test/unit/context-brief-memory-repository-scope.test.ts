import {describe, expect, it} from 'vitest';
import {memoryCitesOnlyOtherRepositories} from '../../src/context_brief/memory_evidence.js';

const here = 'repository-here';
const cite = (repositoryId: string) => ({repositoryId, repositoryIdentityKind: 'remote'});

describe('context brief memory repository scope', () => {
  it('drops a projectless memory only when every citation names another repository', () => {
    expect(memoryCitesOnlyOtherRepositories({kind: 'durable', codeCitations: [cite('elsewhere')]}, here)).toBe(true);
    expect(
      memoryCitesOnlyOtherRepositories({kind: 'durable', codeCitations: [cite('elsewhere'), cite(here)]}, here),
    ).toBe(false);
    // Uncited projectless guidance and project-scoped memories keep their normal eligibility.
    expect(memoryCitesOnlyOtherRepositories({kind: 'durable'}, here)).toBe(false);
    expect(
      memoryCitesOnlyOtherRepositories({kind: 'durable', project: 'other', codeCitations: [cite('elsewhere')]}, here),
    ).toBe(false);
    expect(memoryCitesOnlyOtherRepositories({kind: 'preference', codeCitations: [cite('elsewhere')]}, here)).toBe(
      false,
    );
    // A local identity is not stable across remotes and moves, so it never drops a memory.
    expect(
      memoryCitesOnlyOtherRepositories(
        {kind: 'durable', codeCitations: [{repositoryId: 'elsewhere', repositoryIdentityKind: 'local'}]},
        here,
      ),
    ).toBe(false);
    // Without a resolved caller repository nothing is dropped.
    expect(memoryCitesOnlyOtherRepositories({kind: 'durable', codeCitations: [cite('elsewhere')]}, undefined)).toBe(
      false,
    );
  });
});
