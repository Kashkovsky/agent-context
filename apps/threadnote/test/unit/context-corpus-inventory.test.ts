import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer, Option, Path, Result} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {
  formatMemoryDocument,
  memoryArchiveBody,
  parseMemoryDocument,
  type MemoryMetadata,
} from '@threadnote/memory/document';
import {createMemoryCodeCitation} from '@threadnote/memory/code/citation';
import {readMemoryWithRelocations, recordMemoryRelocation} from '@threadnote/memory/relocation';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {CodeGraphStore} from '@threadnote/graph/store';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {loadRecallIndex} from '@threadnote/recall/index';
import {
  initializeNativeCycle,
  recordNativeCycleDelivery,
  validateNativeCyclePhase,
} from '@threadnote/workflow-automations/cycle';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ResourceRecallInvalidation} from '@threadnote/store/resource/recall-invalidation';
import {
  nativeAuthoringPrefixDigest,
  nativeWorkflowIntentDigest,
  type NativeWorkflowState,
} from '@threadnote/workflow-automations/native';
import {
  buildCorpusInventory,
  checkCorpusWorkflowProtection,
  readCorpusSourceFile,
  readCorpusTeamRecord,
  verifyCorpusSource,
  type CorpusInventory,
  type CorpusScope,
} from '../../src/memory/context/corpus_inventory.js';
import {
  readNativeCorpusWorkflowOwners,
  readNativeWorkflowState,
  writeNativeWorkflowState,
} from '../../src/workflow_automation/store.js';
import {encodeBoundedWorkflowJson} from '../../src/workflow_memory/journal_codec.js';
import {encodeAuthoringArtifact} from '../../src/workflow_automation/authoring_artifacts.js';
import {applyCorpusDecision} from '../../src/memory/context/corpus_changes.js';
import {
  readCorpusArchivedWorkflowOriginal,
  readCorpusResource,
  readCorpusWorkflowHistoryLink,
} from '../../src/memory/context/corpus_change_journal.js';
import {renderCorpusMemoryLink, resolveCorpusMemoryLink} from '../../src/memory/context/corpus_report.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const policy = Layer.mergeAll(
  Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'corpus-test.ts'}),
  Layer.succeed(ChildEnvironmentPolicy, {
    preserveIntendedChild: env => ({...env}),
    sanitizeExternal: env => ({...env}),
  }),
);
const prerequisites = Layer.mergeAll(
  BunServices.layer,
  cryptoLayer,
  Layer.succeed(ResourceRecallInvalidation, {expire: () => Effect.void}),
  SystemInfo.layer.pipe(Layer.provideMerge(policy)),
);
const testLayer = Layer.mergeAll(
  ResourceStore.layer,
  CommandExecutor.layer,
  CodeGraphLanguagePackRegistry.layer,
  Layer.mock(CodeGraphQueryService, {}),
  Layer.mock(CodeGraphStore, {}),
).pipe(Layer.provideMerge(prerequisites));
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(Layer.build(testLayer).pipe(Effect.flatMap(context => effect.pipe(Effect.provide(context)))));
const find = <A>(items: readonly A[], predicate: (item: A) => boolean) =>
  Option.getOrUndefined(EffectArray.findFirst(items, predicate));
const scope = {projects: [], teams: []};

const fixture = Effect.fn('corpusTest.fixture')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* ResourceStore;
  const temporary = yield* fs.makeTempDirectoryScoped({prefix: 'context-corpus-inventory-'});
  const home = yield* fs.realPath(temporary);
  const config = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    user: 'tester',
    manifestPath: path.join(home, 'manifest.yaml'),
  };
  const location = {account: 'local', home, user: 'tester'};
  const root = 'threadnote://user/tester/memories';
  const body = '# Reviewed facts\n\nExact facts about this topic.';
  const content = (
    id: string,
    project?: string,
    draft = body,
    options?: {
      readonly sourceAgentClient?: string;
      readonly sourceSessionId?: string;
      readonly status?: 'active' | 'archived';
      readonly relations?: MemoryMetadata['relations'];
      readonly topic?: string;
      readonly visibility?: MemoryMetadata['visibility'];
    },
  ) =>
    formatMemoryDocument(
      'MEMORY',
      {
        kind: 'durable',
        schemaVersion: 5,
        memoryId: `tn_${id}`,
        topic: options?.topic ?? 'facts',
        ...(project === undefined ? {} : {project}),
        status: options?.status ?? 'active',
        sourceAgentClient: options?.sourceAgentClient ?? 'test',
        ...(options?.sourceSessionId === undefined ? {} : {sourceSessionId: options.sourceSessionId}),
        timestamp: '2026-10-03T15:00:00.000Z',
        ...(options?.relations === undefined ? {} : {relations: options.relations}),
        ...(options?.visibility === undefined ? {} : {visibility: options.visibility}),
      },
      draft,
    );
  const save = (relative: string, text: string) => store.write(location, `${root}/${relative}`, text, {mode: 'create'});
  return {config, home, root, fs, path, store, location, content, save};
});

const git = (cwd: string, args: readonly string[]) =>
  runCommandEffect('git', ['-C', cwd, ...args], {maxOutputBytes: 16_384, timeoutMs: 10_000});

const initialize = Effect.fn('corpusTest.gitInit')(function* (directory: string) {
  yield* git(directory, ['init', '--quiet', '--initial-branch=main']);
  yield* git(directory, ['config', 'user.name', 'Corpus Test']);
  yield* git(directory, ['config', 'user.email', 'test@example.invalid']);
  yield* git(directory, ['config', 'commit.gpgsign', 'false']);
  yield* git(directory, ['config', 'core.hooksPath', '.git/corpus-test-no-hooks']);
});

const commit = Effect.fn('corpusTest.commit')(function* (directory: string) {
  yield* git(directory, ['add', '.']);
  yield* git(directory, ['commit', '--quiet', '-m', 'Fixture']);
  return EffectString.trim((yield* git(directory, ['rev-parse', 'HEAD'])).stdout);
});

const preservationMemory = Effect.fn('corpusTest.preservationMemory')(function* (
  f: Effect.Success<ReturnType<typeof fixture>>,
  topic: string,
  query: string,
  body: string,
) {
  const path = 'durable/projects/test/preservation.md';
  const document = f.content('preservation', 'test', body, {topic, visibility: 'personal'});
  yield* f.save(path, document);
  yield* loadRecallIndex(f.config, {forceRefresh: true, includeInactive: false});
  return {uri: `${f.root}/${path}`, revision: sha256HexSync(document), query};
});

describe('corpus inventory', () => {
  effectIt.effect('archives an ordinary handoff only with current exact pull and completion evidence', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const repo = f.path.join(f.home, 'test');
      yield* f.fs.makeDirectory(repo);
      yield* initialize(repo);
      yield* git(repo, ['remote', 'add', 'origin', 'https://github.com/team/test.git']);
      yield* git(repo, ['commit', '--allow-empty', '-m', 'Previous primary commit']);
      yield* git(repo, ['commit', '--allow-empty', '-m', 'Fix timeout']);
      const head = EffectString.trim((yield* git(repo, ['rev-parse', 'HEAD'])).stdout);
      yield* git(repo, ['update-ref', 'refs/remotes/origin/main', head]);
      const path = 'handoffs/active/test/timeout.md';
      const uri = `${f.root}/${path}`;
      const facts = `Delivery: PR https://github.com/team/test/pull/42 was admin squash merged to main at ${head}.`;
      const completed = 'Next step: No task work remains. The installed binary is the verified review build.';
      const save = (name: string, body: string) =>
        f.save(
          `handoffs/active/test/${name}.md`,
          formatMemoryDocument(
            'MEMORY',
            {
              kind: 'handoff',
              status: 'active',
              visibility: 'personal',
              project: 'test',
              topic: name,
              memoryId: `tn_${name}`,
              sourceAgentClient: 'test',
              timestamp: '2025-10-03T15:00:00.000Z',
            },
            body,
          ),
        );
      yield* save('timeout', `${facts}\n${completed}`);
      yield* save('foreign', `${EffectString.replace('/team/test/', '/other/test/')(facts)}\n${completed}`);
      yield* save('wrong', `${EffectString.replace(head, EffectString.repeat(40)('a'))(facts)}\n${completed}`);
      yield* save('pending', `${facts}\n${completed} Refresh the retained receipt.`);
      yield* save('failed', `${facts}\nNext step: No task work remains. The migration is failing.`);
      yield* save(
        'incidental',
        `${EffectString.replace('Delivery:', 'Delivery: Earlier related work.')(facts)}\n${completed}`,
      );
      const preservation = yield* preservationMemory(
        f,
        'timeout',
        'network timeout recovery',
        '# Network timeout recovery\n\nRetry a timed-out request once after the connection recovers.',
      );
      const command = yield* CommandExecutor;
      let pull = {state: 'MERGED', baseRefName: 'main', mergeCommit: {oid: head}};
      const mocked = {
        ...command,
        executeBytes: (
          executable: string,
          args: readonly string[],
          options?: Parameters<NonNullable<typeof command.executeBytes>>[2],
        ) => {
          if (executable !== 'gh') return command.executeBytes!(executable, args, options);
          expect(args).toEqual(expect.arrayContaining(['owner=team', 'name=test', 'number=42']));
          return Effect.succeed({
            exitCode: 0,
            stderr: '',
            stdout: new TextEncoder().encode(JSON.stringify({data: {repository: {pullRequest: pull}}})),
          });
        },
      };
      const inventory = yield* buildCorpusInventory(f.config, {callerCwd: repo, scope}).pipe(
        Effect.provideService(CommandExecutor, mocked),
      );
      const completedCases = EffectArray.filter(inventory.cases, item => item.category === 'completed-handoff');
      expect(completedCases).toMatchObject([
        {uris: [uri], pullProof: {repository: 'github.com/team/test', number: '42', commit: head}},
      ]);
      const [candidate] = completedCases;
      const apply = applyCorpusDecision(f.config, {
        runId: 'merged-pull-case',
        case: candidate,
        decision: {
          caseId: candidate.id,
          evidenceRevision: candidate.revision,
          action: 'archive',
          targetUri: uri,
          preservation,
          support: [],
          rationale: 'Exact merged pull request.',
        },
        inventory,
        scope,
        callerCwd: repo,
        evidence: [],
      }).pipe(Effect.provideService(CommandExecutor, mocked));
      pull = {...pull, baseRefName: 'another-branch'};
      expect(yield* apply.pipe(Effect.flip)).toMatchObject({message: expect.stringContaining('completion proof')});
      pull = {...pull, baseRefName: 'main'};
      expect(yield* apply).toMatchObject({status: 'applied'});
      expect(yield* readCorpusResource(f.config, uri)).toBeUndefined();
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('requires published handoff proof and fences late inbound references before archive', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const repo = f.path.join(f.home, 'test');
      yield* f.fs.makeDirectory(f.path.join(repo, '.github', 'release-notes'), {recursive: true});
      yield* initialize(repo);
      yield* git(repo, ['remote', 'add', 'origin', 'https://github.com/team/test.git']);
      yield* f.fs.writeFileString(f.path.join(repo, '.github', 'release-notes', 'v1.2.3.md'), 'Release notes.');
      yield* f.fs.writeFileString(f.path.join(repo, 'package.json'), '{"version":"1.2.3"}');
      const head = yield* commit(repo);
      yield* git(repo, ['tag', '--no-sign', '-a', 'v1.2.3', '-m', 'Stable tag']);
      const handoff = (id: string, topic: string, body: string) =>
        formatMemoryDocument(
          'MEMORY',
          {
            kind: 'handoff',
            status: 'active',
            visibility: 'personal',
            project: 'test',
            topic,
            memoryId: `tn_${id}`,
            sourceAgentClient: 'test',
            timestamp: '2025-10-03T15:00:00.000Z',
          },
          body,
        );
      const releasePath = 'handoffs/active/test/preparation.md';
      const releaseUri = `${f.root}/${releasePath}`;
      const releaseBody = 'Prepare the v1.2.3 release.\n\nNext: publish v1.2.3.';
      const release = handoff('release', 'release-1.2.3-preparation', releaseBody);
      yield* f.save(releasePath, release);
      yield* f.save(
        'handoffs/active/test/final.md',
        handoff('final', 'v1.2.3-release-preparation', 'GitHub published stable v1.2.3.'),
      );
      yield* f.save(
        'handoffs/active/test/paused.md',
        handoff('paused', 'v1.2.3-release-prep', 'The v1.2.3 release is paused. A separate issue still needs review.'),
      );
      yield* f.save(
        'handoffs/active/test/unfinished.md',
        handoff(
          'unfinished',
          'v1.2.3-release-prep',
          'Prepare v1.2.3.\nStatus: in progress.\nNext step: rotate signing keys.',
        ),
      );
      const continuation = '## Next steps\n\nNone.\n- Rotate signing keys.';
      yield* f.save(
        'handoffs/active/test/release-continuation.md',
        handoff('release_continuation', 'v1.2.3-release-prep', `Prepare v1.2.3.\n\n${continuation}`),
      );
      yield* f.save(
        'handoffs/active/test/nested-continuation.md',
        handoff(
          'nested_continuation',
          'v1.2.3-release-prep',
          'Prepare v1.2.3.\n\n## Next steps\nNone.\n### Signing keys\n- Rotate signing keys.',
        ),
      );
      yield* f.save(
        'handoffs/active/test/terminal-continuation.md',
        handoff('terminal_continuation', 'terminal-continuation', `Status: complete.\n\n${continuation}`),
      );
      yield* f.save('handoffs/active/test/old.md', handoff('old', 'old', 'The task still needs review.'));
      yield* f.save(
        'handoffs/active/test/unverified.md',
        handoff('terminal', 'terminal', 'Status: complete.\nNext step: none.'),
      );
      yield* f.save(
        'handoffs/active/test/protected.md',
        handoff('protected', 'release-1.2.3-preparation-pr', 'Prepare the v1.2.3 release.'),
      );
      const command = yield* CommandExecutor;
      let published = false;
      let hostedCommit = head;
      const mocked = {
        ...command,
        executeBytes: (
          executable: string,
          args: readonly string[],
          options?: Parameters<NonNullable<typeof command.executeBytes>>[2],
        ) => {
          if (executable !== 'gh') return command.executeBytes!(executable, args, options);
          expect(args).toContain('owner=team');
          expect(args).toContain('name=test');
          expect(args).toContain('tag=v1.2.3');
          const release = {
            tagName: 'v1.2.3',
            tagCommit: {oid: hostedCommit},
            isDraft: !published,
            isPrerelease: false,
            publishedAt: '2025-10-04T00:00:00Z',
          };
          return Effect.succeed({
            exitCode: 0,
            stderr: '',
            stdout: new TextEncoder().encode(JSON.stringify({data: {repository: {release}}})),
          });
        },
      };
      const scope = {projects: ['test'], teams: [], activeFeatures: ['test/release-1.2.3-preparation-pr']};
      const preservation = yield* preservationMemory(
        f,
        'release-1.2.3-preparation',
        'stable release publication',
        '# Stable release publication\n\nVerify the publication and the tag commit before retirement of the release handoff.',
      );
      const inspect = buildCorpusInventory(f.config, {callerCwd: repo, scope}).pipe(
        Effect.provideService(CommandExecutor, mocked),
      );
      const findHandoff = (inventory: CorpusInventory, uri: string) =>
        find(inventory.cases, item => item.uris[0] === uri && /handoff/u.test(item.category ?? ''));
      expect(findHandoff(yield* inspect, releaseUri)?.category).toBe('handoff-completion-unverified');
      published = true;
      const inventory = yield* inspect;
      const candidate = findHandoff(inventory, releaseUri)!;
      expect(candidate).toMatchObject({category: 'completed-handoff', releaseProof: {tag: 'v1.2.3', commit: head}});
      expect(findHandoff(inventory, `${f.root}/handoffs/active/test/unverified.md`)?.category).toBe(
        'handoff-completion-unverified',
      );
      expect(findHandoff(inventory, `${f.root}/handoffs/active/test/paused.md`)?.category).toBe(
        'handoff-completion-unverified',
      );
      expect(findHandoff(inventory, `${f.root}/handoffs/active/test/unfinished.md`)?.category).toBe(
        'handoff-completion-unverified',
      );
      expect(findHandoff(inventory, `${f.root}/handoffs/active/test/release-continuation.md`)?.category).toBe(
        'handoff-completion-unverified',
      );
      expect(findHandoff(inventory, `${f.root}/handoffs/active/test/nested-continuation.md`)?.category).toBe(
        'handoff-completion-unverified',
      );
      for (const name of ['final', 'old', 'protected', 'terminal-continuation'])
        expect(findHandoff(inventory, `${f.root}/handoffs/active/test/${name}.md`)).toBeUndefined();
      const decision = {
        caseId: candidate.id,
        evidenceRevision: candidate.revision,
        action: 'archive' as const,
        targetUri: releaseUri,
        preservation,
        support: [],
        rationale: 'Exact release proof.',
      };
      const apply = applyCorpusDecision(f.config, {
        runId: 'release-case',
        case: candidate,
        decision,
        inventory,
        scope,
        callerCwd: repo,
        evidence: [],
      }).pipe(Effect.provideService(CommandExecutor, mocked));
      hostedCommit = EffectString.repeat(head.length)('f');
      expect(yield* apply.pipe(Effect.flip)).toMatchObject({message: expect.stringContaining('completion proof')});
      hostedCommit = head;
      const inboundPath = 'durable/projects/other/inbound.md';
      const inbound = (link: string) =>
        formatMemoryDocument(
          'MEMORY',
          {
            kind: 'durable',
            status: 'active',
            visibility: 'personal',
            project: 'other',
            sourceAgentClient: 'test',
            timestamp: '2025-10-03T15:00:00.000Z',
            references: [link],
          },
          'An out-of-scope memory references the release.',
        );
      const expectInboundHold = Effect.gen(function* () {
        yield* loadRecallIndex(f.config, {forceRefresh: true, includeInactive: false});
        expect(yield* apply.pipe(Effect.flip)).toMatchObject({
          message: expect.stringContaining('links to this handoff'),
          staleBeforeWrite: true,
        });
        expect(yield* readCorpusResource(f.config, releaseUri)).toBe(release);
        const archived = f.path.join(
          f.home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'handoffs',
          'archived',
          'test',
        );
        expect(yield* f.fs.exists(archived)).toBe(false);
      });
      yield* f.save(inboundPath, inbound('viking://memory/tn_release#section'));
      yield* expectInboundHold;
      yield* f.store.remove(f.location, `${f.root}/${inboundPath}`);
      const oldUri = `${f.root}/handoffs/active/test/old-release.md`;
      yield* recordMemoryRelocation(f.config, {
        fromUri: oldUri,
        toUri: releaseUri,
        fromContent: release,
        toContent: release,
      });
      yield* f.save(inboundPath, inbound(oldUri));
      yield* expectInboundHold;
      expect(yield* readCorpusResource(f.config, releaseUri)).toBe(release);
      yield* f.store.remove(f.location, `${f.root}/${inboundPath}`);
      yield* loadRecallIndex(f.config, {forceRefresh: true, includeInactive: false});
      const result = yield* apply;
      expect(result.status).toBe('applied');
      expect(yield* readCorpusResource(f.config, releaseUri)).toBeUndefined();
      const archive = yield* readCorpusResource(f.config, result.uris[0]);
      const archived = archive ? parseMemoryDocument(result.uris[0], archive) : undefined;
      expect(archived?.metadata).toMatchObject({
        memoryId: 'tn_release',
        status: 'archived',
        archivedFrom: releaseUri,
      });
      expect(archived?.body).toBe(memoryArchiveBody(releaseBody));
      const original = yield* readCorpusWorkflowHistoryLink(f.config, releaseUri, sha256HexSync(release));
      if (!original) return yield* Effect.die('Expected a verified original on disk.');
      const originalBytes = yield* f.fs.readFile(original.path);
      expect(new Uint8Array(originalBytes)).toEqual(new TextEncoder().encode(release));
      expect((yield* apply).status).toBe('applied');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('keeps long-text summaries within the journal budget for 8,000 active records', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const project = 'desktop-assistant-application';
      const topic = 'background-synchronization-and-recovery-for-an-active-workspace';
      const terms =
        'background synchronization permission verification request worker runtime transaction ' +
        'workspace credential status network connection response recovery interruption retry process ' +
        'service document application browser incremental checkpoint local remote activity progress ' +
        'memory control channel ownership release storage migration history details';
      const body = `# Workspace recovery after a background request fails\n\n${EffectString.repeat(100)(`${terms}\n`)}`;
      yield* f.save(`durable/projects/${project}/${topic}.md`, f.content(topic, project, body, {topic}));
      const report = yield* buildCorpusInventory(f.config, {callerCwd: f.home, scope});
      const record = report.records[0];
      if (record === undefined) return yield* Effect.die('Expected a stored summary.');
      expect(record.overlapKeys).toHaveLength(24);
      for (const key of record.overlapKeys ?? []) expect(key).toMatch(/^[a-f0-9]{24}$/u);
      for (const digest of [record.contentHash, record.bodyHash, record.evidenceHash, report.revision]) {
        expect(digest).toMatch(/^[a-f0-9]{64}$/u);
      }
      const summaryBytes = new TextEncoder().encode(JSON.stringify(record)).byteLength;
      expect(8_000 * (summaryBytes + 1)).toBeLessThan(12 * 1024 * 1024);
    }).pipe(TestClock.withLive, provide),
  );

  effectIt.effect('verifies exact owner pins in a legacy envelope without accepting invalid owner semantics', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const runId = 'old-native-history';
      const bindingId = EffectString.repeat(64)('a');
      const revision = EffectString.repeat(64)('b');
      const inputUri = `${f.root}/durable/projects/test/ordinary-input.md`;
      const rootUri = `${f.root}/durable/projects/test/ordinary-root.md`;
      const input = f.content('ordinary_input', 'test');
      const root = f.content('ordinary_root', 'test');
      yield* f.save('durable/projects/test/ordinary-input.md', input);
      yield* f.save('durable/projects/test/ordinary-root.md', root);
      const intent: NativeWorkflowState['operations'][number]['intent'] = {
        bindingId,
        sourceRunId: runId,
        operationId: 'prepare',
        artifactKey: 'plan',
        role: 'plan',
        body: 'Pending native work.',
        expectedRevision: null,
        evidenceRefs: [{uri: inputUri, memoryId: 'tn_ordinary_input', revision}],
      };
      const plan = {
        project: 'test',
        featureId: 'old-fixture',
        source: {root: {uri: rootUri, memoryId: 'tn_ordinary_root', revision}},
      };
      const state = {
        format: 'threadnote-native-workflow',
        stateVersion: 1,
        executorVersion: 1,
        runId,
        bindingId,
        generation: 'legacy',
        project: 'test',
        featureId: 'old-fixture',
        profile: 'desktop',
        operations: [{status: 'prepared', intent, intentDigest: nativeWorkflowIntentDigest(intent)}],
        cycle: {
          state: {plan},
          plans: [plan],
          snapshots: [{legacyReviewMetadata: EffectString.repeat(1_050_000)('x')}],
        },
      };
      const directory = f.path.join(f.home, 'workflow-automations', 'native-v1');
      yield* f.fs.makeDirectory(directory, {recursive: true});
      const file = f.path.join(directory, `${runId}.json`);
      const save = (value: unknown) =>
        f.fs.writeFileString(
          file,
          encodeBoundedWorkflowJson(JSON.stringify(value), 'threadnote-native-workflow-state-gzip-v1'),
        );
      yield* save(state);
      const strict = yield* readNativeWorkflowState(f.config, runId).pipe(Effect.result);
      expect(Result.isFailure(strict)).toBe(true);
      const inputRecord = parseMemoryDocument(inputUri, input);
      const planRecord = parseMemoryDocument(rootUri, root);
      if (inputRecord === undefined || planRecord === undefined) return yield* Effect.die('Invalid unit fixture.');
      const subjects = [inputRecord, planRecord];
      expect(yield* checkCorpusWorkflowProtection(f.config, subjects)).toEqual(new Set([inputUri, rootUri]));
      yield* save({...state, operations: [{status: 'prepared', intent, intentDigest: revision}]});
      const rejected = yield* checkCorpusWorkflowProtection(f.config, subjects).pipe(Effect.result);
      expect(Result.isFailure(rejected) && rejected.failure.message).toContain('native-state-unreadable');
      const reservation = {
        intentDigest: revision,
        rootUri,
        operationStart: 2,
        operationLimit: 3,
        prefixDigest: nativeAuthoringPrefixDigest([
          ...state.operations,
          {intentDigest: nativeWorkflowIntentDigest({...intent, operationId: 'second'})},
        ]),
        journalBytesAtStart: 0,
        stateBytesAtStart: 0,
        reservedBytes: 1_024,
      };
      // The remaining operation is authentic, but it is only a prefix of the admitted state.
      yield* save({...state, authoringSave: reservation});
      const truncated = yield* checkCorpusWorkflowProtection(f.config, subjects).pipe(Effect.result);
      expect(Result.isFailure(truncated) && truncated.failure.message).toContain('native-state-unreadable');
    }).pipe(TestClock.withLive, provide),
  );

  effectIt.effect('groups three differently labeled records across pages for judgment', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const samples = [
        [
          'bootstrap',
          '# Early check\n\nPolygon rendering worker validates a texture transform. Bootstrap pins the canvas settings.',
        ],
        [
          'viewpoint',
          '# Frame limits\n\nPolygon rendering worker validates a texture transform. Viewpoint keeps the clipping tolerance.',
        ],
        [
          'migration',
          '# Stable offsets\n\nPolygon rendering worker validates a texture transform. Migration records the historic rotation.',
        ],
        ['unrelated', '# Backup schedule\n\nAn archive service checks database volumes and disk usage.'],
      ] as const;
      for (const [topic, body] of samples) {
        yield* f.save(`durable/projects/test/${topic}.md`, f.content(topic, 'test', body, {topic}));
      }
      const pages: CorpusInventory[] = [];
      let continuation: string | undefined;
      do {
        const page = yield* buildCorpusInventory(f.config, {
          callerCwd: f.home,
          scope,
          pageSize: 1,
          ...(continuation === undefined ? {} : {continuation}),
          priorRecords: EffectArray.flatMap(pages, item => item.records),
        });
        pages.push(page);
        continuation = page.continuation;
      } while (continuation !== undefined && pages.length < 10);
      const cases = EffectArray.filter(
        EffectArray.flatMap(pages, page => page.cases),
        item => item.kind === 'overlap',
      );
      expect(cases).toHaveLength(1);
      expect(cases[0]?.uris).toEqual(
        EffectArray.map(
          ['bootstrap', 'migration', 'viewpoint'],
          topic => `${f.root}/durable/projects/test/${topic}.md`,
        ),
      );
      expect(cases[0]?.details?.[0]).toContain('Review each source');
      expect(
        EffectArray.filter(
          EffectArray.flatMap(pages, page => page.cases),
          item => item.kind === 'duplicate',
        ),
      ).toEqual([]);
    }).pipe(TestClock.withLive, provide),
  );

  effectIt.effect(
    'fences late registry evidence, dependency links, and portable records and refuses incomplete proof',
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        const path = (topic: string) => `${f.root}/durable/projects/test/${topic}.md`;
        const evidence = f.content('evidence', 'test');
        const dependency = f.content('dependency', 'test');
        const portable = f.content('portable', 'test', '# Imported plan evidence', {
          topic: 'portable-evidence-fixture',
          visibility: 'external',
          sourceAgentClient: 'threadnote-portable-plan',
        });
        yield* f.save('durable/projects/test/evidence.md', evidence);
        yield* f.save('durable/projects/test/dependency.md', dependency);
        yield* f.save('durable/projects/test/portable.md', portable);
        const base = {
          format: 'threadnote-native-workflow',
          stateVersion: 2,
          executorVersion: 1,
          project: 'test',
          featureId: 'fixture',
          generation: 'test',
          profile: 'desktop',
          bindingId: EffectString.repeat(64)('a'),
          operations: [],
        } satisfies Omit<NativeWorkflowState, 'runId'>;
        for (let index = 0; index < 35; index++) {
          yield* writeNativeWorkflowState(f.config, {...base, runId: `a-fixture-${index}`}, null);
        }
        const runId = 'z-with-inputs';
        const intent: NativeWorkflowState['operations'][number]['intent'] = {
          operationId: 'prepare',
          artifactKey: 'draft',
          role: 'spec',
          bindingId: base.bindingId,
          sourceRunId: runId,
          body: 'A pending workflow.',
          expectedRevision: null,
          evidenceRefs: [
            {uri: path('past-evidence-location'), memoryId: 'tn_evidence', revision: EffectString.repeat(64)('b')},
          ],
          relations: [{type: 'depends_on', uri: path('dependency')}],
        };
        yield* writeNativeWorkflowState(
          f.config,
          {
            ...base,
            runId,
            operations: [{status: 'prepared', intent, intentDigest: nativeWorkflowIntentDigest(intent)}],
          },
          null,
        );
        const report = yield* buildCorpusInventory(f.config, {callerCwd: f.home, scope});
        expect(
          EffectArray.map(
            EffectArray.filter(report.records, record => record.protected),
            record => record.uri,
          ),
        ).toEqual([path('dependency'), path('evidence'), path('portable')]);
        const subject = parseMemoryDocument(path('evidence'), evidence);
        if (subject === undefined) return yield* Effect.die('Invalid fixture record.');
        expect((yield* checkCorpusWorkflowProtection(f.config, [subject])).has(subject.uri)).toBe(true);
        yield* f.fs.writeFileString(
          f.path.join(f.home, 'workflow-automations', 'native-v1', `${runId}.json`),
          'Invalid fixture state.',
        );
        const guard = yield* checkCorpusWorkflowProtection(f.config, [subject]).pipe(Effect.result);
        expect(Result.isFailure(guard) && guard.failure.message).toContain('native-state-unreadable');
      }).pipe(TestClock.withLive, provide),
  );

  effectIt.effect('protects active and pending owners when an incomplete closeout claims completion', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const digest = EffectString.repeat(64)('a');
      const base = {
        format: 'threadnote-native-workflow',
        stateVersion: 2,
        executorVersion: 1,
        generation: 'test',
        project: 'test',
        profile: 'desktop',
        bindingId: digest,
      } as const;
      const uri = (name: string) => `${f.root}/durable/projects/test/${name}.md`;
      for (const name of ['old', 'live', 'pending', 'delivery', 'legacy']) {
        yield* f.save(
          `durable/projects/test/${name}.md`,
          f.content(name, 'test', undefined, {topic: `workflow-${name}`, visibility: 'personal'}),
        );
      }
      const operation = (
        run: string,
        name: string,
        status: 'prepared' | 'verified',
        role = 'spec',
      ): NativeWorkflowState['operations'][number] => {
        const intent = {
          operationId: name,
          artifactKey: name,
          role,
          bindingId: digest,
          sourceRunId: run,
          body: 'Workflow receipt.',
          expectedRevision: null,
          evidenceRefs: [{uri: uri(name), memoryId: `tn_${name}`, revision: digest}],
        };
        return {
          status,
          intent,
          intentDigest: nativeWorkflowIntentDigest(intent),
          ...(status === 'verified'
            ? {
                artifact: {
                  uri: uri(name),
                  memoryId: `tn_${name}`,
                  revision: digest,
                  body: intent.body,
                  storageKind: 'durable',
                  state: 'active',
                },
              }
            : {}),
        };
      };
      const older = {
        ...base,
        runId: 'older',
        featureId: 'previous',
        operations: [
          operation('older', 'old', 'verified'),
          operation('older', 'delivery', 'verified', 'closeout-summary'),
        ],
      };
      const stored = yield* writeNativeWorkflowState(f.config, older, null);
      yield* writeNativeWorkflowState(
        f.config,
        {
          ...base,
          runId: 'active',
          featureId: 'current',
          operations: [operation('active', 'live', 'verified')],
        },
        null,
      );
      yield* writeNativeWorkflowState(
        f.config,
        {
          ...base,
          runId: 'pending',
          featureId: 'older-pending',
          operations: [operation('pending', 'pending', 'prepared')],
        },
        null,
      );
      const activeFeatures = ['test/current'];
      const owners = yield* readNativeCorpusWorkflowOwners(f.config, {activeFeatures});
      expect(owners.workflows).toEqual({closed: 0, main: 0, protected: 3});
      const selected = {...scope, activeFeatures, activeRunIds: [...owners.activeRunIds]};
      const receipt = f.path.join(f.home, 'workflow-automations', 'native-v1', 'older.json.closeout.json');
      yield* f.fs.writeFileString(
        receipt,
        JSON.stringify({
          format: 'threadnote-native-closeout',
          version: 1,
          runId: 'older',
          bindingId: digest,
          generation: base.generation,
          status: 'complete',
          outputs: {summary: {uri: uri('delivery'), memoryId: 'tn_delivery', revision: digest}},
        }),
      );
      const scanned = yield* buildCorpusInventory(f.config, {callerCwd: f.home, scope: selected});
      expect(scanned.workflows).toEqual({closed: 0, main: 0, protected: 3});
      expect(EffectArray.every(scanned.records, row => row.protected)).toBe(true);
      const subject = parseMemoryDocument(
        uri('old'),
        f.content('old', 'test', undefined, {
          topic: 'workflow-old',
          visibility: 'personal',
        }),
      )!;
      expect(
        (yield* checkCorpusWorkflowProtection(f.config, [subject], {...scope, activeFeatures: ['test/previous']})).has(
          subject.uri,
        ),
      ).toBe(true);
      expect((yield* checkCorpusWorkflowProtection(f.config, [subject], selected)).has(subject.uri)).toBe(true);
      yield* writeNativeWorkflowState(
        f.config,
        {
          ...older,
          operations: [...older.operations, operation('older', 'legacy', 'verified', 'authoring-root')],
        },
        stored.revision,
      );
      expect((yield* checkCorpusWorkflowProtection(f.config, [subject], selected)).has(subject.uri)).toBe(true);
    }).pipe(TestClock.withLive, provide),
  );

  effectIt.effect('groups completed workflow records by exact feature and protects specification records', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const repo = f.path.join(f.home, 'test');
      yield* f.fs.makeDirectory(repo);
      yield* initialize(repo);
      yield* git(repo, ['remote', 'add', 'origin', 'https://github.com/team/test.git']);
      yield* f.fs.writeFileString(f.path.join(repo, 'baseline.ts'), 'export const baseline = 1;\n');
      yield* git(repo, ['add', '.']);
      yield* git(repo, ['commit', '-qm', 'Main baseline']);
      yield* git(repo, ['checkout', '-qb', 'feature']);
      yield* f.fs.writeFileString(f.path.join(repo, 'work.ts'), 'export const feature = 1;\n');
      yield* git(repo, ['add', '.']);
      yield* git(repo, ['commit', '-qm', 'Finish feature']);
      const head = EffectString.trim((yield* git(repo, ['rev-parse', 'HEAD'])).stdout);
      const tree = EffectString.trim((yield* git(repo, ['rev-parse', 'HEAD^{tree}'])).stdout);
      const childUri = `${f.root}/durable/projects/test/child.md`;
      const childDocument = f.content('child', 'test', 'Authoring child.', {
        topic: 'runtime-behavior',
        visibility: 'personal',
        sourceAgentClient: 'threadnote',
        sourceSessionId: 'native-v1-example',
      });
      const child = {uri: childUri, memoryId: 'tn_child', revision: sha256HexSync(childDocument)};
      const document = f.content('plan', 'test', undefined, {
        topic: 'workflow-example-plan',
        visibility: 'personal',
        sourceAgentClient: 'threadnote',
        sourceSessionId: 'native-v1-example',
        relations: [{type: 'depends_on', uri: childUri}],
      });
      const uri = `${f.root}/durable/projects/test/plan.md`;
      const root = {uri, memoryId: 'tn_plan', revision: sha256HexSync(document)};
      yield* f.save('durable/projects/test/plan.md', document);
      yield* f.save('durable/projects/test/child.md', childDocument);
      const featureUri = `${f.root}/durable/projects/test/example.md`;
      yield* f.save(
        'durable/projects/test/duplicate-child.md',
        f.content('duplicate_child', 'test', 'Authoring child.', {
          topic: 'runtime-behavior',
          visibility: 'personal',
          sourceAgentClient: 'threadnote',
          sourceSessionId: 'native-v1-example',
        }),
      );
      const task = {
        runId: 'example',
        bindingId: EffectString.repeat(64)('a'),
        generation: 'main-test',
        profile: 'desktop',
      } as const;
      const plan = {
        format: 'threadnote-native-cycle-plan',
        version: 1,
        featureId: 'example',
        project: 'test',
        objective: 'Deliver the feature.',
        delivery: 'pr',
        source: {root, binding: task, documentHash: root.revision},
        completion: {},
        phases: [
          {
            id: 'implementation',
            definitionHash: root.revision,
            title: 'Implementation',
            dependsOn: [],
            allowedPaths: ['work.ts'],
            acceptanceCriteria: ['Works'],
            safeToMergeReason: 'Adds one module.',
            branch: 'feature',
            baseBranch: 'main',
            status: 'pending',
            acceptanceRefs: [{id: 'works', criterion: 'Works', requirements: ['requirement'], specScenarios: []}],
          },
        ],
      } as const;
      const validated = validateNativeCyclePhase(
        initializeNativeCycle(plan),
        'implementation',
        {head, tree, files: ['work.ts']},
        {
          snapshotTree: tree,
          status: 'passed',
          productState: 'working',
          checks: [{command: 'check', result: 'passed', evidence: 'No errors.'}],
          acceptance: [{criterion: 'Works', result: 'passed', evidence: 'Works.'}],
        },
      );
      const cycle = recordNativeCycleDelivery(validated, 'implementation', {
        phaseId: 'implementation',
        phaseHash: validated.phases.implementation.phaseHash,
        delivery: 'pr',
        headSha: head,
        validatedTree: tree,
        commitEvidence: 'Exact phase commit.',
        pr: {
          url: 'https://github.com/team/test/pull/42',
          headSha: head,
          branch: 'feature',
          baseBranch: 'main',
          state: 'merged',
        },
      });
      const intent = {
        operationId: 'plan',
        artifactKey: 'author-root-plan',
        sourceRunId: task.runId,
        bindingId: task.bindingId,
        expectedRevision: null,
        role: 'authoring-root',
        body: 'Plan.',
      };
      const childIntent = {
        ...intent,
        operationId: 'child',
        artifactKey: 'author-child',
        role: 'authoring-child',
        body: 'Authoring child.',
      };
      const createArtifact = Effect.fn('test.corpusAuthoringArtifact')(function* (
        name: string,
        body: string,
        options: {topic?: string; nameHint?: string; role?: string; artifactKey?: string} = {},
      ) {
        const path = `durable/projects/test/${name}.md`;
        const artifactDocument = f.content(name, 'test', body, {
          sourceAgentClient: 'threadnote',
          sourceSessionId: 'native-v1-example',
          visibility: 'personal',
          topic: options.topic ?? name,
        });
        yield* f.save(path, artifactDocument);
        const artifactIntent = {
          ...childIntent,
          operationId: name,
          artifactKey: options.artifactKey ?? `author-${name}`,
          role: options.role ?? 'authoring-child',
          ...(options.nameHint ? {nameHint: options.nameHint} : {}),
          body,
        };
        const artifact = {
          uri: `${f.root}/${path}`,
          memoryId: `tn_${name}`,
          revision: sha256HexSync(artifactDocument),
        };
        return {
          document: artifactDocument,
          artifact,
          operation: {
            status: 'verified',
            intent: artifactIntent,
            intentDigest: nativeWorkflowIntentDigest(artifactIntent),
            artifact: {...artifact, body, state: 'active', storageKind: 'durable'},
          },
        };
      });
      // The data and index have no spec title, topic or marker. Their exact root references establish ownership.
      const specData = yield* createArtifact('source', 'Exact specification data.');
      const specIndex = yield* createArtifact(
        'index',
        encodeAuthoringArtifact('Data index', 'Exact retained data.', {
          format: 'threadnote-native-authoring-index',
          version: 1,
          depth: 1,
          children: [specData.artifact],
        }),
        {nameHint: 'index'},
      );
      const specBody = {
        format: 'threadnote-native-authoring-root',
        version: 1,
        kind: 'spec',
        featureId: task.runId,
        binding: task,
        documentHash: root.revision,
        intentHash: root.revision,
        baseRevision: null,
        readiness: 'ready',
        data: specIndex.artifact,
        dataHash: root.revision,
        documents: [],
      };
      const specHistory = yield* createArtifact(
        'history',
        encodeAuthoringArtifact('Earlier requirements', 'Approved scope.', specBody),
        {role: 'authoring-history'},
      );
      const specRoot = yield* createArtifact(
        'requirements',
        encodeAuthoringArtifact('Requirements', 'Current scope.', {...specBody, previous: specHistory.artifact}),
        {role: 'authoring-root', artifactKey: 'author-root-spec'},
      );
      const featureDocument = f.content(
        'feature_summary',
        'test',
        '# Observable request recovery\n\nThe implementation preserves complete request data during recovery.',
        {
          topic: 'example',
          visibility: 'personal',
          relations: [{type: 'references', uri: specRoot.artifact.uri}],
        },
      );
      yield* f.save('durable/projects/test/example.md', featureDocument);
      const legacySpec = yield* createArtifact('legacy', 'Original requirements.', {
        topic: 'workflow-example-spec-overview-v4',
      });
      const directory = f.path.join(f.home, 'workflow-automations', 'native-v1');
      yield* f.fs.makeDirectory(directory, {recursive: true});
      yield* f.fs.writeFileString(
        f.path.join(directory, 'example.json'),
        JSON.stringify({
          ...task,
          format: 'threadnote-native-workflow',
          stateVersion: 1,
          executorVersion: 1,
          project: 'test',
          featureId: 'example',
          cycle: {state: cycle, plans: [plan]},
          operations: [
            specData.operation,
            specIndex.operation,
            specHistory.operation,
            specRoot.operation,
            legacySpec.operation,
            {
              status: 'verified',
              intent: childIntent,
              intentDigest: nativeWorkflowIntentDigest(childIntent),
              artifact: {...child, body: childIntent.body, state: 'active', storageKind: 'durable'},
            },
            {
              status: 'verified',
              intent,
              intentDigest: nativeWorkflowIntentDigest(intent),
              artifact: {...root, body: intent.body, state: 'active', storageKind: 'durable'},
            },
          ],
        }),
      );
      const inspect = (selected: CorpusScope = scope) =>
        buildCorpusInventory(f.config, {callerCwd: repo, scope: selected});
      const inspectChild = (inventory: CorpusInventory) => find(inventory.records, record => record.uri === childUri);
      expect(inspectChild(yield* inspect())?.protected).toBe(true);
      yield* git(repo, ['checkout', 'main']);
      yield* git(repo, ['merge', '-s', 'ours', '--no-edit', '--no-ff', 'feature']);
      expect(inspectChild(yield* inspect())?.protected).toBe(true);
      yield* git(repo, ['cherry-pick', head]);
      const other = {runId: 'additional', featureId: 'additional'};
      const otherDocument = f.content('additional_plan', 'test', 'Second completed plan.', {
        topic: 'workflow-additional-plan',
        visibility: 'personal',
        sourceAgentClient: 'threadnote',
        sourceSessionId: 'native-v1-additional',
      });
      const otherRoot = {
        uri: `${f.root}/durable/projects/test/additional-plan.md`,
        memoryId: 'tn_additional_plan',
        revision: sha256HexSync(otherDocument),
      };
      const otherPlan = {
        ...plan,
        featureId: other.featureId,
        source: {...plan.source, root: otherRoot, binding: {...task, runId: other.runId}},
      };
      const otherValidated = validateNativeCyclePhase(
        initializeNativeCycle(otherPlan),
        'implementation',
        {head, tree, files: ['work.ts']},
        validated.phases.implementation.validation!,
      );
      const otherCycle = recordNativeCycleDelivery(otherValidated, 'implementation', {
        ...cycle.phases.implementation.delivery!,
        phaseHash: otherValidated.phases.implementation.phaseHash,
      });
      const otherIntent = {...intent, sourceRunId: other.runId, body: 'Second completed plan.'};
      yield* f.save('durable/projects/test/additional-plan.md', otherDocument);
      yield* f.fs.writeFileString(
        f.path.join(directory, 'additional.json'),
        JSON.stringify({
          ...task,
          ...other,
          format: 'threadnote-native-workflow',
          stateVersion: 1,
          executorVersion: 1,
          project: 'test',
          cycle: {state: otherCycle, plans: [otherPlan]},
          operations: [
            {
              status: 'verified',
              intent: otherIntent,
              intentDigest: nativeWorkflowIntentDigest(otherIntent),
              artifact: {...otherRoot, body: otherIntent.body, state: 'active', storageKind: 'durable'},
            },
          ],
        }),
      );
      const pinned = yield* inspect();
      expect(pinned.workflows).toEqual({main: 2, closed: 0, protected: 0});
      expect(inspectChild(pinned)).toMatchObject({
        protected: false,
        historicalWorkflow: true,
        historicalFeature: 'test/example',
      });
      const active = yield* inspect({...scope, activeFeatures: ['test/example']});
      expect(inspectChild(active)?.protected).toBe(true);
      const completedCases = (inventory: CorpusInventory) =>
        EffectArray.filter(inventory.cases, item => item.category === 'completed-workflow-scaffolding');
      expect(completedCases(active)).toMatchObject([{feature: 'test/additional', uris: [otherRoot.uri]}]);
      expect(completedCases(pinned)).toMatchObject([
        {feature: 'test/additional', uris: [otherRoot.uri]},
        {
          feature: 'test/example',
          uris: [uri, childUri],
          specifications: [{uri: specRoot.artifact.uri, revision: specRoot.artifact.revision}],
        },
      ]);
      expect(find(pinned.cases, item => item.kind === 'duplicate' && item.uris.includes(childUri))).toBeUndefined();
      expect(find(pinned.records, record => record.uri === featureUri)?.protected).toBe(true);
      const specifications = [specRoot, specHistory, specIndex, specData, legacySpec];
      const specRecords = EffectArray.map(specifications, item =>
        parseMemoryDocument(item.artifact.uri, item.document)!,
      );
      const protectedSpecs = yield* checkCorpusWorkflowProtection(f.config, specRecords, scope, pinned.sources);
      for (const item of specifications) {
        expect(find(pinned.records, record => record.uri === item.artifact.uri)).toMatchObject({protected: true});
        expect(protectedSpecs.has(item.artifact.uri)).toBe(true);
        expect(yield* readCorpusResource(f.config, item.artifact.uri)).toBe(item.document);
      }
      const record = parseMemoryDocument(uri, document)!;
      expect(
        (yield* checkCorpusWorkflowProtection(f.config, [record], scope, pinned.sources, new Set())).has(uri),
      ).toBe(true);
      const mismatched = {...record, metadata: {...record.metadata, sourceSessionId: 'native-v1-other'}};
      const requiredScaffolding = new Map([[uri, root.revision]]);
      const protectedUris = yield* checkCorpusWorkflowProtection(
        f.config,
        [mismatched],
        scope,
        pinned.sources,
        new Set([uri]),
        undefined,
        requiredScaffolding,
      );
      expect(protectedUris.has(uri)).toBe(true);
      expect(
        yield* checkCorpusWorkflowProtection(
          f.config,
          [record],
          scope,
          pinned.sources,
          new Set([uri]),
          undefined,
          requiredScaffolding,
          {feature: 'test/additional'},
        ),
      ).toEqual(new Set([uri]));
      const archiveCase = find(completedCases(pinned), item => item.feature === 'test/example')!;
      const requiredSpecs = archiveCase.specifications;
      expect(
        yield* checkCorpusWorkflowProtection(
          f.config,
          [record],
          scope,
          pinned.sources,
          new Set([uri]),
          undefined,
          requiredScaffolding,
          {feature: 'test/example', specifications: requiredSpecs},
        ),
      ).toEqual(new Set());
      yield* f.store.remove(f.location, specData.artifact.uri);
      expect(
        yield* checkCorpusWorkflowProtection(
          f.config,
          [record, parseMemoryDocument(featureUri, featureDocument)!],
          scope,
          pinned.sources,
          new Set([uri]),
          undefined,
          requiredScaffolding,
          {feature: 'test/example', specifications: requiredSpecs},
        ),
      ).toEqual(new Set([uri, featureUri]));
      expect(completedCases(yield* inspect())).toMatchObject([{feature: 'test/additional', uris: [otherRoot.uri]}]);
      yield* f.save('durable/projects/test/source.md', specData.document);
      yield* loadRecallIndex(f.config, {forceRefresh: true, includeInactive: false});
      const archived = yield* applyCorpusDecision(f.config, {
        runId: 'native-feature-archive',
        scope,
        callerCwd: repo,
        case: archiveCase,
        inventory: pinned,
        decision: {
          caseId: archiveCase.id,
          evidenceRevision: archiveCase.revision,
          action: 'archive',
          rationale: 'Preserve the feature behavior and its linked specification.',
          support: [],
          preservation: {
            uri: featureUri,
            revision: sha256HexSync(featureDocument),
            query: 'observable request recovery',
          },
        },
      });
      expect(archived).toMatchObject({status: 'applied'});
      expect(archived.uris).toHaveLength(2);
      expect(yield* readCorpusArchivedWorkflowOriginal(f.config, root)).toBe(document);
      expect(yield* readCorpusArchivedWorkflowOriginal(f.config, child)).toBe(childDocument);
      expect(yield* readCorpusResource(f.config, uri)).toBeUndefined();
      expect(yield* readCorpusResource(f.config, childUri)).toBeUndefined();
      expect(yield* readCorpusResource(f.config, featureUri)).toBe(featureDocument);
      for (const item of specifications)
        expect(yield* readCorpusResource(f.config, item.artifact.uri)).toBe(item.document);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('resumes exact discovery, counts invalid documents, and protects uncertain workflow records', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const first = 'durable/projects/uncatalogued/01.md';
      const second = 'durable/projects/uncatalogued/02.md';
      const ordinary = {sourceAgentClient: 'threadnote'};
      yield* f.save(first, f.content('one', 'uncatalogued', undefined, ordinary));
      yield* f.save(second, f.content('two', 'uncatalogued', undefined, ordinary));
      yield* f.save(
        'durable/projects/uncatalogued/03.md',
        f.content('workflow', 'uncatalogued', '# Live plan', {topic: 'workflow-live-plan'}),
      );
      yield* f.save('durable/projects/uncatalogued/04.md', 'Invalid memory header.');
      yield* f.save('durable/projects/global/05.md', f.content('projectless'));
      yield* f.save(
        'durable/archived/uncatalogued/06.md',
        f.content('history', 'uncatalogued', '# History', {status: 'archived'}),
      );
      yield* f.save(
        'durable/projects/uncatalogued/07.md',
        f.content('authoring', 'uncatalogued', '# Live artifact\n\n<!-- threadnote-authoring:v1 {} -->'),
      );
      yield* f.save(
        'durable/projects/uncatalogued/08.md',
        f.content('portable_plan', 'uncatalogued', '# Portable plan', {topic: 'portable-plan-pinned-root'}),
      );
      const pages: CorpusInventory[] = [];
      let continuation: string | undefined;
      do {
        const page = yield* buildCorpusInventory(f.config, {
          callerCwd: f.home,
          scope,
          pageSize: 2,
          ...(continuation === undefined ? {} : {continuation}),
          priorRecords: EffectArray.flatMap(pages, item => item.records),
        });
        expect(page.records.length).toBeLessThanOrEqual(2);
        pages.push(page);
        continuation = page.continuation;
      } while (continuation !== undefined && pages.length < 10);
      expect(continuation).toBeUndefined();
      expect(new Set(EffectArray.map(pages, page => page.revision)).size).toBe(1);
      const records = EffectArray.flatMap(pages, page => page.records);
      expect(records).toHaveLength(7);
      expect(find(records, record => record.memoryId === 'tn_projectless')?.project).toBe('');
      expect(find(records, record => record.memoryId === 'tn_history')?.status).toBe('archived');
      expect(find(records, record => record.memoryId === 'tn_workflow')?.protected).toBe(true);
      expect(find(records, record => record.memoryId === 'tn_authoring')?.protected).toBe(true);
      expect(find(records, record => record.memoryId === 'tn_portable_plan')?.protected).toBe(true);
      expect(find(records, record => record.memoryId === 'tn_one')?.protected).toBe(false);
      expect(find(records, record => record.memoryId === 'tn_one')?.title).toBe('Reviewed facts');
      expect(EffectArray.flatMap(pages, page => page.gaps)).toContain(
        'invalid-memory-record:durable/projects/uncatalogued/04.md',
      );
      expect(
        find(
          EffectArray.flatMap(pages, page => page.cases),
          item => item.kind === 'duplicate',
        )?.uris,
      ).toEqual([`${f.root}/${first}`, `${f.root}/${second}`]);
      expect(yield* f.store.read(f.location, `${f.root}/${first}`)).toBe(
        f.content('one', 'uncatalogued', undefined, ordinary),
      );
    }).pipe(TestClock.withLive, provide),
  );

  effectIt.effect('rejects a continuation issued before a canonical change', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.save('durable/projects/test/01.md', f.content('one', 'test'));
      yield* f.save('durable/projects/test/02.md', f.content('two', 'test'));
      const args = {callerCwd: f.home, scope, pageSize: 1};
      const first = yield* buildCorpusInventory(f.config, args);
      if (first.continuation === undefined) return yield* Effect.die('Expected continuation.');
      yield* f.fs.writeFileString(
        f.path.join(f.home, 'data', 'local', 'user', 'tester', 'memories', 'durable', 'projects', 'test', '.transient'),
        'Ignored by the inventory.',
      );
      const second = yield* buildCorpusInventory(f.config, {...args, continuation: first.continuation});
      expect(second.records[0]?.memoryId).toBe('tn_two');
      yield* f.save('durable/projects/test/03.md', f.content('three', 'test'));
      const stale = yield* buildCorpusInventory(f.config, {...args, continuation: first.continuation}).pipe(
        Effect.result,
      );
      expect(Result.isFailure(stale)).toBe(true);
    }).pipe(TestClock.withLive, provide),
  );

  effectIt.effect('keeps incoming links valid after a verified relocation', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const from = `${f.root}/durable/projects/global/old.md`;
      const to = `${f.root}/durable/projects/global/new.md`;
      const missing = `${f.root}/durable/projects/global/missing.md`;
      const record = f.content('moved_subject');
      yield* f.save('durable/projects/global/new.md', record);
      yield* recordMemoryRelocation(f.config, {fromUri: from, toUri: to, fromContent: record, toContent: record});
      yield* f.save(
        'durable/projects/global/incoming.md',
        f.content('incoming', undefined, '# References', {
          relations: [
            {type: 'depends_on', uri: from},
            {type: 'depends_on', uri: missing},
          ],
        }),
      );
      const report = yield* buildCorpusInventory(f.config, {callerCwd: f.home, scope});
      expect(EffectArray.filter(report.cases, item => item.category === 'relation-target-missing')).toHaveLength(1);
    }).pipe(TestClock.withLive, provide),
  );

  effectIt.effect('moves a registered worktree alias while preserving the old URI and avoiding collisions', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const primary = f.path.join(f.home, 'primary');
      const alias = f.path.join(f.home, 'unconfigured-alias');
      yield* f.fs.makeDirectory(primary);
      yield* initialize(primary);
      yield* f.fs.writeFileString(f.path.join(primary, 'evidence.md'), 'Verified main bytes.');
      const head = yield* commit(primary);
      yield* git(primary, ['worktree', 'add', '--quiet', '--detach', alias, head]);
      yield* git(primary, ['switch', '--quiet', '-c', 'feature']);
      yield* f.fs.writeFileString(f.path.join(primary, 'evidence.md'), 'Uncommitted topic bytes.');
      yield* f.fs.writeFileString(
        f.config.manifestPath,
        `version: 1\nprojects:\n  - name: canonical\n    path: ${primary}\n    uri: threadnote://resources/repos/canonical\n    seed: []\n`,
      );
      const sourcePath = 'durable/projects/unconfigured-alias/01.md';
      const targetPath = 'durable/projects/canonical/01.md';
      const blockedPath = 'durable/projects/unconfigured-alias/collision.md';
      const occupiedPath = 'durable/projects/canonical/collision.md';
      const moved = f.content('alias', 'unconfigured-alias', undefined, {visibility: 'personal', topic: 'verified'});
      const blocked = f.content('blocked', 'unconfigured-alias', 'The existing move source.', {
        visibility: 'personal',
        topic: 'blocked',
      });
      const occupant = f.content('occupant', 'canonical', 'The original destination.', {
        visibility: 'personal',
        topic: 'occupied',
      });
      yield* f.save(sourcePath, moved);
      yield* f.save(blockedPath, blocked);
      yield* f.save(occupiedPath, occupant);
      yield* f.save('durable/projects/missing/02.md', f.content('missing', 'missing'));
      const report = yield* buildCorpusInventory(f.config, {callerCwd: alias, scope});
      const source = report.sources[0];
      if (source === undefined) return yield* Effect.die('Expected configured source.');
      expect(report.sources).toHaveLength(1);
      expect(source).toMatchObject({project: 'canonical', root: primary, ref: 'refs/heads/main', commit: head});
      expect(yield* readCorpusSourceFile(source, 'evidence.md')).toBe('Verified main bytes.');
      expect(report.gaps).toContain('source-authority-unavailable:missing');
      const enterMove = (relative: string) =>
        Effect.gen(function* () {
          const candidate = find(
            report.cases,
            item => item.kind === 'move' && item.uris[0] === `${f.root}/${relative}`,
          );
          if (candidate === undefined) return yield* Effect.die('Expected a project move case.');
          expect(candidate.destination).toBe('canonical');
          return yield* applyCorpusDecision(f.config, {
            runId: 'project-move',
            case: candidate,
            inventory: report,
            scope,
            callerCwd: alias,
            decision: {
              action: 'move',
              caseId: candidate.id,
              evidenceRevision: candidate.revision,
              destination: 'canonical',
              support: [],
              rationale: 'The registered worktree uses the canonical project.',
            },
          });
        });
      const conflict = yield* Effect.flip(enterMove(blockedPath));
      expect(conflict).toMatchObject({message: expect.stringContaining('destination was already occupied')});
      expect(yield* readCorpusResource(f.config, `${f.root}/${blockedPath}`)).toBe(blocked);
      expect(yield* readCorpusResource(f.config, `${f.root}/${occupiedPath}`)).toBe(occupant);
      const oldUri = `${f.root}/${sourcePath}`;
      const targetUri = `${f.root}/${targetPath}`;
      const oldLink = yield* resolveCorpusMemoryLink(f.config, oldUri);
      if (!('path' in oldLink)) return yield* Effect.die('Expected the original Markdown link.');
      const result = yield* enterMove(sourcePath);
      expect(result).toMatchObject({status: 'applied', uris: [targetUri]});
      expect(yield* readCorpusResource(f.config, oldUri)).toBeUndefined();
      const relocated = yield* readMemoryWithRelocations(f.config, oldUri);
      expect(relocated).toMatchObject({
        canonicalUri: targetUri,
        requestedUri: oldUri,
        memoryId: 'tn_alias',
        relocationDepth: 1,
      });
      expect(parseMemoryDocument(targetUri, relocated.content)?.metadata).toMatchObject({
        project: 'canonical',
        memoryId: 'tn_alias',
      });
      expect(parseMemoryDocument(targetUri, relocated.content)?.body).toBe(parseMemoryDocument(oldUri, moved)?.body);
      const targetLink = yield* resolveCorpusMemoryLink(f.config, targetUri);
      const localFile = f.path.join(f.home, 'data', 'local', 'user', 'tester', 'memories', targetPath);
      expect(targetLink).toMatchObject({path: localFile});
      expect(renderCorpusMemoryLink(targetLink)).toBe(`[01](<${localFile}>)`);
      expect(yield* f.fs.readFileString(localFile)).toBe(relocated.content);
      expect(yield* f.fs.exists(oldLink.path)).toBe(false);
      yield* commit(primary);
      yield* git(primary, ['branch', '-f', 'main', 'HEAD']);
      expect(yield* verifyCorpusSource(source)).toBe(false);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('distinguishes confirmed path absence from an unverified repository for each citation', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const primary = f.path.join(f.home, 'primary');
      yield* f.fs.makeDirectory(primary);
      yield* initialize(primary);
      const relative = 'removed.ts';
      const file = f.path.join(primary, relative);
      const capture = 'export const old = true;\n';
      yield* f.fs.writeFileString(file, capture);
      const previous = yield* commit(primary);
      const identity = yield* resolveRepositoryIdentity(primary);
      yield* f.fs.remove(file);
      const expectedMain = yield* commit(primary);
      yield* git(primary, ['switch', '--quiet', '-c', 'feature']);
      yield* git(primary, ['update-ref', 'refs/remotes/origin/main', expectedMain]);
      yield* git(primary, ['branch', '-f', 'main', previous]);
      yield* f.fs.writeFileString(file, 'export const onlyInFeature = true;\n');
      yield* f.fs.writeFileString(
        f.config.manifestPath,
        `version: 1\nprojects:\n  - name: canonical\n    path: ${primary}\n    uri: threadnote://resources/repos/canonical\n    seed: []\n`,
      );
      const makeCitation = (repositoryId: string) =>
        createMemoryCodeCitation({
          extractorSet: 'test',
          fileContentHash: {algorithm: 'sha256', value: sha256HexSync(capture)},
          path: relative,
          repositoryId,
          repositoryIdentityKind: 'local',
          sourceCommit: previous,
          sourceDirty: false,
          sourceSnapshotId: `cgsn_${EffectString.repeat(40)('a')}`,
          target: {kind: 'file'},
          version: 1,
        });
      const missing = makeCitation(identity.repositoryId);
      const unverified = makeCitation(EffectString.repeat(64)('b'));
      const memory = formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          schemaVersion: 5,
          memoryId: 'tn_citation_evidence',
          topic: 'cited',
          project: 'canonical',
          status: 'active',
          sourceAgentClient: 'test',
          timestamp: '2026-10-03T15:00:00.000Z',
          codeCitations: [missing, unverified],
        },
        '# Verified fixture\n\nThe old file held the original fact.',
      );
      yield* f.save('durable/projects/canonical/cited.md', memory);
      const protectedPath = 'durable/projects/canonical/protected.md';
      const cited = parseMemoryDocument(`${f.root}/durable/projects/canonical/cited.md`, memory);
      if (cited === undefined) return yield* Effect.die('Expected a citation fixture.');
      yield* f.save(
        protectedPath,
        formatMemoryDocument(
          'MEMORY',
          {...cited.metadata, memoryId: 'tn_workflow_citation', topic: 'workflow-cited-plan'},
          cited.body,
        ),
      );
      const report = yield* buildCorpusInventory(f.config, {callerCwd: primary, scope});
      expect(report.sources[0]).toMatchObject({commit: expectedMain, ref: 'refs/remotes/origin/main'});
      expect(find(report.records, row => EffectString.endsWith(protectedPath)(row.uri))?.protected).toBe(true);
      expect(EffectArray.some(report.cases, row => row.uris.includes(`${f.root}/${protectedPath}`))).toBe(false);
      const missingCase = find(report.cases, item => item.category === 'citation-missing');
      const unknownCase = find(report.cases, item => item.category === 'citation-unknown');
      expect(missingCase?.citationId).toBe(missing.id);
      expect(missingCase?.details?.[0]).toContain(expectedMain);
      expect(missingCase?.details?.[0]).toContain(relative);
      expect(missingCase?.sourcePath).toBeUndefined();
      expect(unknownCase?.citationId).toBe(unverified.id);
      expect(unknownCase?.details?.[0]).toContain('does not match the citation repository');
      expect(unknownCase?.sourcePath).toBeUndefined();
      expect(report.gaps).toContain('citation-coverage:canonical');

      const selected = report.sources[0];
      if (selected === undefined) return yield* Effect.die('Expected the tracked primary tip.');
      yield* git(primary, ['branch', '-f', 'main', expectedMain]);
      expect(yield* verifyCorpusSource(selected)).toBe(true);
      yield* f.fs.remove(file);
      yield* git(primary, ['switch', '--quiet', '--detach', previous]);
      yield* f.fs.writeFileString(file, 'export const localOnly = true;\n');
      const divergent = yield* commit(primary);
      yield* git(primary, ['branch', '-f', 'main', divergent]);
      expect(yield* verifyCorpusSource(selected)).toBe(false);
      const refreshed = yield* buildCorpusInventory(f.config, {callerCwd: primary, scope});
      expect(refreshed.sources).toHaveLength(0);
      yield* git(primary, ['branch', '-f', 'main', expectedMain]);
      yield* f.fs.writeFileString(f.path.join(primary, '.git', 'refs', 'remotes', 'origin', 'main'), 'malformed\n');
      expect(yield* verifyCorpusSource(selected)).toBe(false);
    }).pipe(TestClock.withLive, provide),
  );

  effectIt.effect('reads a selected team from the committed snapshot without a local mirror', () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const team = f.path.join(f.home, 'team');
      const directory = f.path.join(team, 'durable', 'projects', 'test');
      yield* f.fs.makeDirectory(directory, {recursive: true});
      yield* initialize(team);
      const content = f.content('shared', 'test');
      const file = f.path.join(directory, 'memory.md');
      yield* f.fs.writeFileString(file, content);
      const head = yield* commit(team);
      yield* f.fs.writeFileString(file, 'Uncommitted dirt.');
      const share = f.path.join(f.home, 'share');
      yield* f.fs.makeDirectory(share);
      yield* f.fs.writeFileString(
        f.path.join(share, 'teams.json'),
        JSON.stringify({version: 1, teams: {team: {remote: 'local-only', worktree: team}}}),
      );
      const report = yield* buildCorpusInventory(f.config, {callerCwd: f.home, scope: {projects: [], teams: ['team']}});
      expect(report.teamRevisions).toEqual({team: head});
      expect(report.records).toHaveLength(1);
      const record = report.records[0];
      expect(record.sharedTeam).toBe('team');
      expect(record.contentHash).toMatch(/^[0-9a-f]{64}$/u);
      expect(find(report.cases, item => item.kind === 'publish')?.destination).toBe('team');
      expect(yield* readCorpusTeamRecord(f.config, 'team', head, record.uri)).toBe(content);
      yield* commit(team);
      expect(yield* readCorpusTeamRecord(f.config, 'team', head, record.uri)).toBeUndefined();
    }).pipe(TestClock.withLive, provide),
  );
});
