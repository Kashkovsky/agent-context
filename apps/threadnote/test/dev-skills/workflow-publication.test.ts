import {it} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, vi} from 'vitest';
import {Database} from 'bun:sqlite';
import {runCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {canonicalMemoryDocumentContent} from '@threadnote/memory/document';
import {ResourceStore} from '@threadnote/store/resource-store';
import {resourceAccountMutationLockPath} from '@threadnote/store/resource/lock';
import {readCanonicalMutationGeneration} from '@threadnote/store/resource/mutation_generation';
import {loadRecallIndexData, readRecallIndexData, recallIndexStatus} from '@threadnote/recall/index';
import * as recallRefresh from '@threadnote/recall/mcp/refresh';
import {
  prepareCursorCloudSharedMemory,
  resourceStoreLocation,
  writeCursorCloudSharedMemory,
  type WriteDurableMemoryParams,
} from '../../src/mcp/server/memory.js';
import {
  gitFileContent,
  publishShareGitChangeVerified,
  writeSharedWorktreeFile,
  type ShareGitCommitReceipt,
} from '../../src/share/git.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {ShareOperationError} from '../../src/share/core.js';
import {runShareInit} from '../../src/share/admin.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const fixture = Effect.fn('test.workflowPublicationFixture')(function* (prefix = 'threadnote-workflow-publish-') {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix});
  const remote = path.join(home, 'remote.git');
  const worktree = path.join(home, 'shared');
  const git = (cwd: string, args: readonly string[]) => runCommandEffect('git', ['-C', cwd, ...args]);
  yield* git(home, ['init', '--bare', '--initial-branch=main', remote]);
  yield* git(home, ['clone', remote, worktree]);
  yield* git(worktree, ['config', 'user.email', 'test@example.invalid']);
  yield* git(worktree, ['config', 'user.name', 'Workflow Test']);
  yield* fs.writeFileString(path.join(worktree, 'README.md'), 'Fixture\n');
  yield* git(worktree, ['add', 'README.md']);
  yield* git(worktree, ['commit', '-m', 'seed']);
  yield* git(worktree, ['push', 'origin', 'main']);
  yield* fs.makeDirectory(path.join(home, 'share'));
  yield* fs.writeFileString(
    path.join(home, 'share', 'teams.json'),
    JSON.stringify({
      version: 1,
      defaultTeam: 'default',
      teams: {
        default: {
          name: 'default',
          access: 'read-write',
          remote,
          worktree,
          gitdir: path.join(worktree, '.git'),
        },
      },
    }),
  );
  const config = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    user: 'tester',
    manifestPath: path.join(home, 'manifest.yaml'),
  };
  const scope = {
    team: 'default',
    root: 'threadnote://user/tester/memories/shared/default',
  };
  const params: WriteDurableMemoryParams = {
    operation: 'create',
    bodyText: 'Approved architecture — 仕様.',
    metadata: {
      kind: 'durable',
      status: 'active',
      project: 'fixture',
      topic: 'architecture',
      memoryId: 'tn_workflow_owned',
      sourceAgentClient: 'test',
      timestamp: '2026-10-20T00:00:00.000Z',
    },
  };
  return {fs, path, home, remote, worktree, git, config, scope, params};
});

describe('personal workflow publication', () => {
  it.effect('completes lexical readback after releasing shared publication and canonical locks', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const docsRemote = f.path.join(f.home, 'docs.git');
      yield* f.git(f.home, ['clone', '--bare', f.remote, docsRemote]);
      const original = recallRefresh.refreshRecallDerivedIndexesAfterCanonicalMutation;
      let completions = 0;
      yield* Effect.acquireUseRelease(
        Effect.sync(() =>
          vi.spyOn(recallRefresh, 'refreshRecallDerivedIndexesAfterCanonicalMutation').mockImplementation((...args) =>
            Effect.gen(function* () {
              completions++;
              expect(yield* f.fs.exists(f.path.join(f.home, 'threadnote', 'shared-repository.lock'))).toBe(false);
              expect(yield* f.fs.readDirectory(f.path.join(f.home, 'threadnote', 'memory-locks'))).toEqual([]);
              expect(yield* f.fs.exists(resourceAccountMutationLockPath(f.path, f.home, f.config.account))).toBe(false);
              return yield* original(...args);
            }).pipe(Effect.orDie),
          ),
        ),
        () =>
          Effect.gen(function* () {
            const result = yield* writeCursorCloudSharedMemory(f.config, f.scope, f.params);
            expect(result.isError).not.toBe(true);
            expect(result.structuredContent).toMatchObject({persistence: 'shared-git-pushed'});
            expect(completions).toBe(1);
            const ready = yield* readRecallIndexData(f.config, {includeInactive: false, query: 'architecture'});
            expect(ready.readState).toEqual({freshness: 'current', maintenance: 'unneeded'});
            expect(EffectArray.map(ready.candidates, candidate => candidate.uri)).toEqual([
              'threadnote://user/tester/memories/shared/default/durable/projects/fixture/architecture.md',
            ]);
            const canonical = yield* (yield* ResourceStore).read(
              resourceStoreLocation(f.config),
              ready.candidates[0].uri,
            );
            expect((yield* f.git(f.remote, ['show', 'main:durable/projects/fixture/architecture.md'])).stdout).toBe(
              canonical,
            );
            const generation = yield* readCanonicalMutationGeneration(f.fs, f.path, f.home, f.config.account);
            const status = yield* recallIndexStatus(f.config, false);
            yield* runShareInit(f.config, docsRemote, {team: 'docs', push: false});
            expect(yield* readCanonicalMutationGeneration(f.fs, f.path, f.home, f.config.account)).toBe(generation);
            expect(yield* recallIndexStatus(f.config, false)).toEqual(status);
            const afterRegistration = yield* readRecallIndexData(f.config, {
              includeInactive: false,
              query: 'architecture',
            });
            expect(afterRegistration.candidates).toEqual(ready.candidates);
            expect(afterRegistration.readState).toEqual({freshness: 'current', maintenance: 'unneeded'});
            expect(completions).toBe(1);
          }),
        spy => Effect.sync(() => spy.mockRestore()),
      );
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('retains successful shared Git persistence when required lexical completion is blocked', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* loadRecallIndexData(f.config, {includeInactive: false, memoryIds: []});
      const status = yield* recallIndexStatus(f.config, false);
      yield* Effect.sync(() => {
        const database = new Database(status.databasePath);
        try {
          database.exec("UPDATE metadata SET value = '999' WHERE key = 'schema_version'");
        } finally {
          database.close();
        }
      });
      const result = yield* writeCursorCloudSharedMemory(f.config, f.scope, f.params);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        memoryUri: 'threadnote://user/tester/memories/shared/default/durable/projects/fixture/architecture.md',
        persistence: 'shared-git-pushed',
        mutationOutcome: 'canonical-committed',
        recallReadiness: 'lexical-pending',
      });
      const canonical = yield* (yield* ResourceStore).read(
        resourceStoreLocation(f.config),
        'threadnote://user/tester/memories/shared/default/durable/projects/fixture/architecture.md',
      );
      expect(canonical).toContain(f.params.bodyText);
      expect((yield* f.git(f.remote, ['show', 'main:durable/projects/fixture/architecture.md'])).stdout).toBe(
        canonical,
      );
      expect(result.content).toContainEqual(
        expect.objectContaining({text: expect.stringContaining('instead of creating it again')}),
      );
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('recovers a fixed native and worktree postimage before its first commit', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const prepared = yield* prepareCursorCloudSharedMemory(f.config, f.scope, f.params);
      const relativePath = Effect2.pipe(prepared.memoryUri, EffectString.split('/shared/default/'))[1];
      const store = yield* ResourceStore;
      yield* store.write(resourceStoreLocation(f.config), prepared.memoryUri, prepared.memory, {mode: 'create'});
      yield* writeSharedWorktreeFile(f.worktree, relativePath, prepared.memory);
      const result = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...f.params,
        sharedPublication: {
          prepared,
          expectedRemote: f.remote,
          expectedBranch: 'main',
          resume: true,
        },
      });
      expect(result.isError).not.toBe(true);
      expect((yield* f.git(f.remote, ['show', `main:${relativePath}`])).stdout).toBe(prepared.memory);
      expect(Effect2.pipe((yield* f.git(f.worktree, ['rev-list', '--count', 'HEAD'])).stdout, EffectString.trim)).toBe(
        '2',
      );
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('preserves an account-level concurrent replacement between validation and mutation', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const initial = yield* prepareCursorCloudSharedMemory(f.config, f.scope, f.params);
      expect((yield* writeCursorCloudSharedMemory(f.config, f.scope, f.params)).isError).not.toBe(true);
      const store = yield* ResourceStore;
      const concurrent = Effect2.pipe(
        initial.memory,
        EffectString.replace(f.params.bodyText, 'Concurrent accepted edit'),
      );
      const intercepted = ResourceStore.of({
        ...store,
        writeChecked: (location, uri, content, options, check) =>
          store
            .write(location, uri, concurrent, {mode: 'replace'})
            .pipe(Effect.andThen(store.writeChecked(location, uri, content, options, check))),
      });
      const result = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...f.params,
        operation: 'replace',
        replaceUri: initial.memoryUri,
        bodyText: 'Our stale replacement',
        expectedReplaceContent: initial.memory,
      }).pipe(Effect.provideService(ResourceStore, intercepted));
      expect(result.isError).toBe(true);
      expect(yield* store.read(resourceStoreLocation(f.config), initial.memoryUri)).toBe(concurrent);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('rejects staged third content before creating a native document', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const prepared = yield* prepareCursorCloudSharedMemory(f.config, f.scope, f.params);
      const relativePath = Effect2.pipe(prepared.memoryUri, EffectString.split('/shared/default/'))[1];
      yield* writeSharedWorktreeFile(f.worktree, relativePath, 'Concurrent staged edit');
      yield* f.git(f.worktree, ['add', relativePath]);
      yield* writeSharedWorktreeFile(f.worktree, relativePath, prepared.memory);
      const result = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...f.params,
        sharedPublication: {
          prepared,
          expectedRemote: f.remote,
          expectedBranch: 'main',
          resume: true,
        },
      });
      expect(result.isError).toBe(true);
      const store = yield* ResourceStore;
      const missing = yield* store.read(resourceStoreLocation(f.config), prepared.memoryUri).pipe(Effect.result);
      expect(missing._tag).toBe('Failure');
      expect((yield* f.git(f.worktree, ['show', `:${relativePath}`])).stdout).toBe('Concurrent staged edit');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('recovers the exact committed document after callback and push response loss', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const relativePath = 'durable/projects/fixture/architecture.md';
      const content = 'Exact approved content — 仕様.\n';
      yield* writeSharedWorktreeFile(f.worktree, relativePath, content);
      const options = {
        content,
        expectedRemote: f.remote,
        expectedBranch: 'main',
      };
      let committed: ShareGitCommitReceipt | undefined;
      const failed = yield* publishShareGitChangeVerified(f.worktree, relativePath, 'publish', {
        ...options,
        onCommitted: receipt => {
          committed = receipt;
          return Effect.fail(ShareOperationError.make({message: 'lost callback response'}));
        },
      }).pipe(Effect.result);
      expect(failed._tag).toBe('Failure');
      expect(committed).toBeDefined();
      const before = (yield* f.git(f.worktree, ['rev-list', '--count', 'HEAD'])).stdout;
      const receipt = yield* publishShareGitChangeVerified(f.worktree, relativePath, 'retry', {...options, committed});
      const replay = yield* publishShareGitChangeVerified(f.worktree, relativePath, 'lost response retry', {
        ...options,
        committed,
      });
      expect(replay).toEqual(receipt);
      expect(receipt.contentHash).toBe(sha256HexSync(content));
      expect((yield* f.git(f.remote, ['show', `main:${relativePath}`])).stdout).toBe(content);
      expect((yield* f.git(f.worktree, ['rev-list', '--count', 'HEAD'])).stdout).toBe(before);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('reads exact committed bodies across full-SHA filename disambiguation boundaries', () =>
    Effect.gen(function* () {
      const f = yield* fixture('tn-');
      const prefixBytes = Buffer.byteLength(f.path.join(f.worktree, 'x')) - 1;
      // Windows limits the absolute candidate path; Unix limits each component.
      // Keep three distinct real Windows targets at most 249 bytes, with ASCII
      // basenames at most 220 bytes, while SHA40 + colon adds another 41.
      const windowsBase = Math.min(245 - prefixBytes, 216);
      const lengths = process.platform === 'win32' ? [windowsBase, windowsBase + 2, windowsBase + 4] : [214, 215, 220];
      const content = 'Independent approved body — 仕様.\nTrailing newline retained.\n';
      for (const length of lengths) {
        expect(length).toBeGreaterThanOrEqual(4);
        expect(length).toBeLessThanOrEqual(220);
        // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
        const relativePath = 'x'.repeat(length - 3) + '.md';
        expect(Buffer.byteLength(relativePath)).toBe(length);
        if (process.platform === 'win32') {
          const absoluteTarget = f.path.join(f.worktree, relativePath);
          expect(Buffer.byteLength(absoluteTarget)).toBe(prefixBytes + length);
          expect(Buffer.byteLength(absoluteTarget)).toBeLessThanOrEqual(249);
          expect(absoluteTarget.length).toBeLessThan(260);
          expect(absoluteTarget.length + 41).toBeGreaterThan(260);
        }
        yield* writeSharedWorktreeFile(f.worktree, relativePath, content);
        const options = {
          content,
          expectedRemote: f.remote,
          expectedBranch: 'main',
        };
        const receipt = yield* publishShareGitChangeVerified(
          f.worktree,
          relativePath,
          'publish long filename',
          options,
        );
        expect(receipt.path).toBe(relativePath);
        expect(receipt.contentHash).toBe(sha256HexSync(content));
        const head = Effect2.pipe((yield* f.git(f.worktree, ['rev-parse', 'HEAD'])).stdout, EffectString.trim);
        expect(receipt.commit).toBe(head);
        expect(yield* gitFileContent(f.worktree, receipt.commit, relativePath)).toBe(content);
        expect((yield* f.git(f.remote, ['show', `${receipt.commit}:${relativePath}`, '--'])).stdout).toBe(content);
        const replay = yield* publishShareGitChangeVerified(f.worktree, relativePath, 'replay long filename', {
          ...options,
          committed: receipt,
        });
        expect(replay).toEqual(receipt);
        expect(Effect2.pipe((yield* f.git(f.worktree, ['rev-parse', 'HEAD'])).stdout, EffectString.trim)).toBe(head);
      }
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('keeps a rejected push retryable without creating another commit', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const prepared = yield* prepareCursorCloudSharedMemory(f.config, f.scope, f.params);
      const hook = f.path.join(f.remote, 'hooks', 'pre-receive');
      yield* f.fs.writeFileString(hook, '#!/bin/sh\nexit 1\n', {
        mode: 0o700,
      });
      let committed: ShareGitCommitReceipt | undefined;
      const sharedPublication = {
        prepared,
        expectedRemote: f.remote,
        expectedBranch: 'main',
        onCommitted: (receipt: ShareGitCommitReceipt) =>
          Effect.sync(() => {
            committed = receipt;
          }),
      };
      const failed = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...f.params,
        sharedPublication,
      });
      expect(failed.isError).toBe(true);
      expect(committed).toBeDefined();
      const store = yield* ResourceStore;
      expect(yield* store.read(resourceStoreLocation(f.config), prepared.memoryUri)).toBe(prepared.memory);
      const before = (yield* f.git(f.worktree, ['rev-list', '--count', 'HEAD'])).stdout;
      yield* f.fs.remove(hook);
      const resumed = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...f.params,
        sharedPublication: {...sharedPublication, committed, resume: true},
      });
      expect(resumed.isError).not.toBe(true);
      expect(resumed.structuredContent).toMatchObject({
        publication: {commit: committed!.commit, verified: true},
      });
      expect((yield* f.git(f.worktree, ['rev-list', '--count', 'HEAD'])).stdout).toBe(before);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('enforces native create, replacement hash and identity before mutation', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const prepared = yield* prepareCursorCloudSharedMemory(f.config, f.scope, f.params);
      const created = yield* writeCursorCloudSharedMemory(f.config, f.scope, f.params);
      expect(created.isError).not.toBe(true);
      const duplicate = yield* writeCursorCloudSharedMemory(f.config, f.scope, f.params);
      expect(duplicate.isError).toBe(true);
      const replacement = {
        ...f.params,
        operation: 'replace' as const,
        replaceUri: prepared.memoryUri,
        bodyText: 'Replacement',
      };
      const wrongHash = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...replacement,
        expectedReplaceContentHash: Effect2.pipe('0', EffectString.repeat(64)),
      });
      const wrongIdentity = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...replacement,
        expectedReplaceMemoryId: 'tn_other_owner',
      });
      expect(wrongHash.isError).toBe(true);
      expect(wrongIdentity.isError).toBe(true);
      const store = yield* ResourceStore;
      expect(yield* store.read(resourceStoreLocation(f.config), prepared.memoryUri)).toBe(prepared.memory);
      const update = {
        ...replacement,
        expectedReplaceContent: prepared.memory,
        expectedReplaceMemoryId: 'tn_workflow_owned',
        expectedReplaceContentHash: sha256HexSync(canonicalMemoryDocumentContent(prepared.memory)),
      };
      const next = yield* prepareCursorCloudSharedMemory(f.config, f.scope, update);
      const updated = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...update,
        sharedPublication: {
          prepared: next,
          expectedRemote: f.remote,
          expectedBranch: 'main',
        },
      });
      expect(updated.isError).not.toBe(true);
      expect(yield* store.read(resourceStoreLocation(f.config), next.memoryUri)).toBe(next.memory);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('resumes native-only and worktree postimages but refuses third content or changed binding', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const prepared = yield* prepareCursorCloudSharedMemory(f.config, f.scope, f.params);
      const store = yield* ResourceStore;
      yield* store.write(resourceStoreLocation(f.config), prepared.memoryUri, prepared.memory, {mode: 'create'});
      const sharedPublication = {
        prepared,
        expectedRemote: f.remote,
        expectedBranch: 'main',
        resume: true,
      };
      // Simulate a crash immediately after the native write.
      const result = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...f.params,
        sharedPublication,
      });
      expect(result.isError).not.toBe(true);
      const publication = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          publication: Schema.Struct({path: Schema.String}),
        }),
      )(result.structuredContent);
      const relativePath = publication.publication.path;
      yield* f.fs.writeFileString(f.path.join(f.worktree, relativePath), 'Concurrent worktree edit');
      const conflict = yield* writeCursorCloudSharedMemory(f.config, f.scope, {...f.params, sharedPublication});
      expect(conflict.isError).toBe(true);
      expect(yield* f.fs.readFileString(f.path.join(f.worktree, relativePath))).toBe('Concurrent worktree edit');
      yield* f.git(f.worktree, ['remote', 'set-url', 'origin', f.remote + '-changed']);
      const changed = yield* writeCursorCloudSharedMemory(f.config, f.scope, {
        ...f.params,
        sharedPublication,
      });
      expect(changed.isError).toBe(true);
      expect(yield* store.read(resourceStoreLocation(f.config), prepared.memoryUri)).toBe(prepared.memory);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('does not confuse commit reachability with current remote document readback', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const relativePath = 'durable/projects/fixture/architecture.md';
      const content = 'Approved\n';
      yield* writeSharedWorktreeFile(f.worktree, relativePath, content);
      const options = {
        content,
        expectedRemote: f.remote,
        expectedBranch: 'main',
      };
      const receipt = yield* publishShareGitChangeVerified(f.worktree, relativePath, 'publish', options);
      yield* f.fs.writeFileString(f.path.join(f.worktree, relativePath), 'New remote content\n');
      yield* f.git(f.worktree, ['add', relativePath]);
      yield* f.git(f.worktree, ['commit', '-m', 'concurrent update']);
      yield* f.git(f.worktree, ['push', 'origin', 'main']);
      yield* f.git(f.worktree, ['reset', '--hard', receipt.commit]);
      const result = yield* publishShareGitChangeVerified(f.worktree, relativePath, 'retry', {
        ...options,
        committed: receipt,
      }).pipe(Effect.result);
      expect(result._tag).toBe('Failure');
      expect((yield* f.git(f.remote, ['show', `main:${relativePath}`])).stdout).toBe('New remote content\n');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('refuses foreign unpublished ancestors without discarding their commits', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const remoteBefore = Effect2.pipe((yield* f.git(f.remote, ['rev-parse', 'main'])).stdout, EffectString.trim);
      yield* f.fs.writeFileString(f.path.join(f.worktree, 'README.md'), 'Unapproved pending change\n');
      yield* f.git(f.worktree, ['add', 'README.md']);
      yield* f.git(f.worktree, ['commit', '-m', 'foreign pending change']);
      const foreignCommit = Effect2.pipe((yield* f.git(f.worktree, ['rev-parse', 'HEAD'])).stdout, EffectString.trim);
      const path = 'durable/projects/fixture/approved.md';
      const content = 'Approved document\n';
      yield* writeSharedWorktreeFile(f.worktree, path, content);
      let committed: ShareGitCommitReceipt | undefined;
      const result = yield* publishShareGitChangeVerified(f.worktree, path, 'approved document', {
        content,
        expectedRemote: f.remote,
        expectedBranch: 'main',
        onCommitted: receipt =>
          Effect.sync(() => {
            committed = receipt;
          }),
      }).pipe(Effect.result);
      expect(result).toMatchObject({_tag: 'Failure'});
      expect(committed).toBeDefined();
      expect(Effect2.pipe((yield* f.git(f.remote, ['rev-parse', 'main'])).stdout, EffectString.trim)).toBe(
        remoteBefore,
      );
      expect((yield* f.git(f.worktree, ['show', `${foreignCommit}:README.md`])).stdout).toBe(
        'Unapproved pending change\n',
      );
      expect((yield* f.git(f.worktree, ['show', `${committed!.commit}:${path}`])).stdout).toBe(content);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('refuses an unpublished no-op receipt whose commit also changes unapproved paths', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const remoteBefore = Effect2.pipe((yield* f.git(f.remote, ['rev-parse', 'main'])).stdout, EffectString.trim);
      const path = 'durable/projects/fixture/approved.md';
      const content = 'Approved document\n';
      yield* writeSharedWorktreeFile(f.worktree, path, content);
      yield* f.fs.writeFileString(f.path.join(f.worktree, 'README.md'), 'Unapproved companion change\n');
      yield* f.git(f.worktree, ['add', path, 'README.md']);
      yield* f.git(f.worktree, ['commit', '-m', 'mixed pending change']);
      const head = Effect2.pipe((yield* f.git(f.worktree, ['rev-parse', 'HEAD'])).stdout, EffectString.trim);
      const result = yield* publishShareGitChangeVerified(f.worktree, path, 'adopt existing document', {
        content,
        expectedRemote: f.remote,
        expectedBranch: 'main',
      }).pipe(Effect.result);
      expect(result).toMatchObject({_tag: 'Failure'});
      expect(Effect2.pipe((yield* f.git(f.remote, ['rev-parse', 'main'])).stdout, EffectString.trim)).toBe(
        remoteBefore,
      );
      expect(Effect2.pipe((yield* f.git(f.worktree, ['rev-parse', 'HEAD'])).stdout, EffectString.trim)).toBe(head);
      expect((yield* f.git(f.worktree, ['show', `${head}:README.md`])).stdout).toBe('Unapproved companion change\n');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
