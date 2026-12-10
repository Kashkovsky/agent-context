import {describe, expect, it} from 'vitest';
import {
  contextBriefMemoryEligibilityPolicy,
  memoryCitesOnlyOtherRepositories,
  memoryLacksRepositoryCitation,
} from '../../src/context_brief/memory_evidence.js';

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

  it('requires a repository citation for projectless memories only when no project is configured', () => {
    const scope = {callerCwd: '/work/vscode', kind: 'repository'} as const;
    const derived = {kind: 'repository', project: 'vscode'} as const;
    expect(
      contextBriefMemoryEligibilityPolicy(scope, 'limit editor tabs', {...derived, configured: false})
        .repositoryCitationRequired,
    ).toBe(true);
    expect(
      contextBriefMemoryEligibilityPolicy(scope, 'limit editor tabs', {...derived, configured: true})
        .repositoryCitationRequired,
    ).toBeUndefined();
    // An explicit project is the caller's own scope choice.
    expect(
      contextBriefMemoryEligibilityPolicy({...scope, project: 'vscode'}, 'limit editor tabs', {
        kind: 'repository',
        configured: false,
      }).repositoryCitationRequired,
    ).toBeUndefined();
  });

  it('keeps a projectless memory in an unconfigured repository only when it cites that repository', () => {
    // Uncited projectless memories from other work are not evidence for this repository.
    expect(memoryLacksRepositoryCitation({kind: 'durable'}, here)).toBe(true);
    expect(memoryLacksRepositoryCitation({kind: 'durable', codeCitations: [cite('elsewhere')]}, here)).toBe(true);
    expect(memoryLacksRepositoryCitation({kind: 'durable', codeCitations: [cite('elsewhere'), cite(here)]}, here)).toBe(
      false,
    );
    expect(
      memoryLacksRepositoryCitation(
        {kind: 'durable', codeCitations: [{repositoryId: here, repositoryIdentityKind: 'local'}]},
        here,
      ),
    ).toBe(false);
    // Without a caller identity no projectless memory can prove relevance.
    expect(memoryLacksRepositoryCitation({kind: 'durable', codeCitations: [cite(here)]}, undefined)).toBe(true);
    // Project memories keep the eligibility policy result, and preferences stay global guidance.
    expect(memoryLacksRepositoryCitation({kind: 'durable', project: 'vscode'}, here)).toBe(false);
    expect(memoryLacksRepositoryCitation({kind: 'preference'}, here)).toBe(false);
  });
});
