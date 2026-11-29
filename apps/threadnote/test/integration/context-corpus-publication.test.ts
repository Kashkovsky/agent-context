import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import {runCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {applyCorpusDecision} from '../../src/memory/context/corpus_changes.js';
import {materializeCorpusPublication} from '../../src/memory/context/corpus_publication.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import type {CorpusCase, CorpusInventory} from '../../src/memory/context/corpus_inventory.js';

const teamFixture = Effect.fn('test.corpusPublicationFixture')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-corpus-git-'});
  const worktree = path.join(home, 'team');
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    user: 'tester',
    manifestPath: path.join(home, 'manifest.yaml'),
  };
  yield* fs.makeDirectory(worktree);
  const git = (args: readonly string[]) => runCommandEffect('git', ['-C', worktree, ...args]);
  yield* git(['init', '--quiet', '--initial-branch=main']);
  yield* git(['config', 'user.name', 'Case Test']);
  yield* git(['config', 'user.email', 'test@example.invalid']);
  yield* git(['config', 'commit.gpgsign', 'false']);
  const hooks = path.join(home, 'empty-hooks');
  yield* fs.makeDirectory(hooks);
  yield* git(['config', 'core.hooksPath', hooks]);
  yield* git(['remote', 'add', 'origin', 'https://example.com/fixture/memories.git']);
  yield* fs.makeDirectory(path.join(home, 'share'));
  yield* fs.writeFileString(
    path.join(home, 'share', 'teams.json'),
    JSON.stringify({
      version: 1,
      defaultTeam: 'default',
      teams: {
        default: {
          name: 'default',
          worktree,
          remote: 'https://example.com/fixture/memories.git',
          access: 'read-write',
        },
      },
    }),
  );
  return {fs, path, home, config, worktree, git};
});

effectIt.effect('materializes an unenrolled shared update only after exact approval and rejects a stale base', () =>
  Effect.gen(function* () {
    const {fs, path, home, config, worktree, git} = yield* teamFixture();
    const relative = 'durable/projects/repo/example.md';
    const filename = path.join(worktree, relative);
    const uri = 'threadnote://user/tester/memories/shared/default/durable/projects/repo/example.md';
    const body = '## Notes\n\nA measured conclusion. A measured conclusion.\n\n## Context\n\nA retained detail.';
    const content = formatMemoryDocument(
      'MEMORY',
      {
        kind: 'durable',
        status: 'active',
        visibility: 'shared',
        schemaVersion: 11,
        project: 'repo',
        topic: 'example',
        memoryId: 'tn_example',
        sourceAgentClient: 'test',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
      body,
    );
    yield* fs.makeDirectory(path.dirname(filename), {recursive: true});
    yield* fs.writeFileString(filename, content);
    yield* git(['add', '--', relative]);
    yield* git(['commit', '--quiet', '-m', 'Publish the initial example.']);
    const head = EffectString.trim((yield* git(['rev-parse', 'HEAD'])).stdout);
    const currentHash = sha256HexSync(content);
    const revision = EffectString.repeat(64)('a');
    const candidate: CorpusCase = {
      id: 'published-example',
      kind: 'publish',
      uris: [uri],
      revision,
      project: 'repo',
      destination: 'default',
    };
    const inventory: CorpusInventory = {
      revision,
      cases: [candidate],
      sources: [],
      complete: true,
      gaps: [],
      teamRevisions: {default: head},
      records: [
        {
          uri,
          project: 'repo',
          sharedTeam: 'default',
          contentHash: currentHash,
          bodyHash: sha256HexSync(body),
          evidenceHash: revision,
          protected: false,
          kind: 'durable',
          status: 'active',
          topic: 'example',
          title: 'Example',
          memoryId: 'tn_example',
          bodyBytes: Buffer.byteLength(body),
          documentBytes: Buffer.byteLength(content),
        },
      ],
    };
    const prepared = yield* applyCorpusDecision(config, {
      runId: 'example',
      case: candidate,
      inventory,
      scope: {projects: ['repo'], teams: ['default']},
      callerCwd: home,
      decision: {
        caseId: candidate.id,
        evidenceRevision: revision,
        action: 'propose-publication',
        support: ['observed'],
        rationale: 'Remove a duplicate sentence from the exact shared record.',
        sectionEdits: [{selector: 'Notes', markdown: '## Notes\n\nA measured conclusion.', support: ['observed']}],
      },
      evidence: [{uri, revision: currentHash, id: 'observed', content: body, fromByte: 0}],
    });
    expect(prepared.status).toBe('proposed');
    if (prepared.status !== 'proposed') return yield* Effect.die('Expected a private publication proposal.');
    const proposalId = prepared.proposal.proposalId;
    expect(prepared.proposal.expectedRevision).toBe(head);
    expect(yield* fs.readFileString(filename)).toBe(content);
    const preview = yield* materializeCorpusPublication(config, {proposalId});
    expect(preview.status).toBe('preview');
    const wrongApproval = yield* Effect.flip(materializeCorpusPublication(config, {proposalId, apply: true}));
    expect(wrongApproval).toMatchObject({message: expect.stringContaining('Approve the exact')});
    expect((yield* git(['branch', '--list', preview.branch])).stdout).toBe('');
    const materialized = yield* materializeCorpusPublication(config, {
      proposalId,
      apply: true,
      approvalDigest: proposalId,
    });
    expect(materialized.status).toBe('materialized');
    const branchContent = (yield* git(['show', materialized.branch + ':' + relative])).stdout;
    expect(branchContent).toContain('## Notes\n\nA measured conclusion.\n\n## Context');
    expect(branchContent).not.toContain('A measured conclusion. A measured conclusion.');
    expect(EffectString.trim((yield* git(['rev-parse', 'HEAD'])).stdout)).toBe(head);
    expect(yield* fs.readFileString(filename)).toBe(content);
    yield* git(['commit', '--allow-empty', '--quiet', '-m', 'Advance the team base.']);
    const stale = yield* Effect.flip(
      materializeCorpusPublication(config, {proposalId, apply: true, approvalDigest: proposalId}),
    );
    expect(stale).toMatchObject({message: expect.stringContaining('Git base changed')});
  }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
);

effectIt.effect('materializes a new personal publication only on an exact approved local branch', () =>
  Effect.gen(function* () {
    const {fs, path, home, config, worktree, git} = yield* teamFixture();
    const store = yield* ResourceStore;
    const relative = 'durable/projects/repo/new-example.md';
    const sourceUri = `threadnote://user/tester/memories/${relative}`;
    const destinationUri = `threadnote://user/tester/memories/shared/default/${relative}`;
    const body = '## Overview\n\nThe new example contains a verified result.';
    const content = formatMemoryDocument(
      'MEMORY',
      {
        kind: 'durable',
        status: 'active',
        visibility: 'personal',
        schemaVersion: 11,
        project: 'repo',
        topic: 'new-example',
        memoryId: 'tn_new_example',
        sourceAgentClient: 'test',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
      body,
    );
    const location = {account: config.account, user: config.user, home};
    yield* store.write(location, sourceUri, content, {mode: 'create'});
    yield* git(['commit', '--quiet', '--allow-empty', '-m', 'Create an empty team base.']);
    const head = EffectString.trim((yield* git(['rev-parse', 'HEAD'])).stdout);
    const revision = EffectString.repeat(64)('a');
    const hash = sha256HexSync(content);
    const candidate: CorpusCase = {
      id: 'new-example',
      kind: 'publish',
      uris: [sourceUri],
      revision,
      project: 'repo',
      destination: 'default',
    };
    const inventory: CorpusInventory = {
      revision,
      cases: [candidate],
      sources: [],
      complete: true,
      gaps: [],
      teamRevisions: {default: head},
      records: [
        {
          uri: sourceUri,
          project: 'repo',
          contentHash: hash,
          bodyHash: sha256HexSync(body),
          evidenceHash: revision,
          protected: false,
          kind: 'durable',
          status: 'active',
          topic: 'new-example',
          title: 'New example',
          memoryId: 'tn_new_example',
          bodyBytes: Buffer.byteLength(body),
          documentBytes: Buffer.byteLength(content),
        },
      ],
    };
    expect((yield* git(['ls-tree', head, '--', relative])).stdout).toBe('');
    const prepared = yield* applyCorpusDecision(config, {
      runId: 'new-example',
      case: candidate,
      inventory,
      scope: {projects: ['repo'], teams: ['default']},
      callerCwd: home,
      decision: {
        caseId: candidate.id,
        evidenceRevision: revision,
        action: 'propose-publication',
        support: ['observed'],
        rationale: 'Propose the new verified example.',
      },
      evidence: [{uri: sourceUri, revision: hash, id: 'observed', content: body, fromByte: 0}],
    });
    if (prepared.status !== 'proposed') return yield* Effect.die('Expected a new private publication proposal.');
    const {proposalId, proposedContentHash, diff} = prepared.proposal;
    expect(prepared.proposal).toMatchObject({destinationUri, path: relative, expectedRevision: head});
    expect(prepared.proposal.expectedContentHash).toBeUndefined();
    expect(diff).toContain('--- /dev/null');
    const preview = yield* materializeCorpusPublication(config, {proposalId});
    expect(preview.status).toBe('preview');
    const wrong = yield* Effect.flip(
      materializeCorpusPublication(config, {proposalId, apply: true, approvalDigest: revision}),
    );
    expect(wrong).toMatchObject({message: expect.stringContaining('Approve the exact')});
    expect((yield* git(['branch', '--list', preview.branch])).stdout).toBe('');
    expect(yield* fs.exists(path.join(worktree, relative))).toBe(false);
    const materialized = yield* materializeCorpusPublication(config, {
      proposalId,
      apply: true,
      approvalDigest: proposalId,
    });
    expect(materialized.status).toBe('materialized');
    expect(EffectString.trim((yield* git(['rev-parse', materialized.branch + '^'])).stdout)).toBe(head);
    const branchContent = (yield* git(['show', materialized.branch + ':' + relative])).stdout;
    expect(sha256HexSync(branchContent)).toBe(proposedContentHash);
    expect(parseMemoryDocument(destinationUri, branchContent)?.metadata).toMatchObject({
      visibility: 'shared',
      memoryId: 'tn_new_example',
    });
    expect(EffectString.trim((yield* git(['rev-parse', 'HEAD'])).stdout)).toBe(head);
    expect((yield* git(['status', '--porcelain'])).stdout).toBe('');
    expect((yield* git(['for-each-ref', 'refs/remotes'])).stdout).toBe('');
    expect(yield* store.read(location, sourceUri)).toBe(content);
  }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
);
