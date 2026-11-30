import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import {CodeGraphStore} from '@threadnote/graph/store';
import {createMemoryCodeCitation} from '@threadnote/memory/code/citation';
import {
  memoryCodeCitationContentSharingBlocker,
  memoryHasPrivateEvidenceProvenance,
} from '@threadnote/memory/code/citation-policy';
import {corpusProvenanceBodyHash} from '@threadnote/memory/consolidation';
import {
  formatMemoryDocument,
  memoryArchiveBody,
  memoryArchiveMetadata,
  parseMemoryDocument,
  type MemoryMetadata,
} from '@threadnote/memory/document';
import {selectMemoryMarkdownSection} from '@threadnote/memory/read/projection';
import {CommandExecutor} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {ResourceRecallInvalidation} from '@threadnote/store/resource/recall-invalidation';
import {ResourceStore} from '@threadnote/store/resource-store';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  applyCorpusDecision,
  hasPendingCorpusMutation,
  isCorpusPreservationCandidate,
} from '../../src/memory/context/corpus_changes.js';
import {validateCorpusDraft} from '../../src/memory/context/corpus_draft.js';
import {
  corpusChangeError,
  corpusPrivateUri,
  persistCorpusResource,
  persistCorpusWorkflowHistoryIndex,
  readCorpusCitationProvenance,
  readCorpusResource,
  readReusableWorkflowArchive,
  readCorpusWorkflowHistoryIndex,
  readCorpusWorkflowHistoryLink,
  replayCorpusChange,
  retainCorpusOriginal,
} from '../../src/memory/context/corpus_change_journal.js';
import type {CorpusCase, CorpusInventory, CorpusRecord} from '../../src/memory/context/corpus_inventory.js';
import {stableJson} from '../../src/workflow_memory/protocol.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const dependencies = Layer.mergeAll(
  BunServices.layer,
  TestSystemInfoLayer,
  Layer.succeed(ResourceRecallInvalidation, {expire: () => Effect.void}),
);
const testLayer = Layer.mergeAll(
  dependencies,
  ResourceStore.layer.pipe(Layer.provide(dependencies)),
  Layer.mock(CommandExecutor, {}),
  CodeGraphLanguagePackRegistry.layer,
  Layer.mock(CodeGraphQueryService, {}),
  Layer.mock(CodeGraphStore, {}),
);
const provide = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(provideTestLayer(testLayer), TestClock.withLive);
const revision = EffectString.repeat(64)('a');

const fixture = Effect.fn('test.corpusChangeFixture')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* ResourceStore;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-corpus-change-'});
  const config: RuntimeConfig = {
    account: 'local',
    user: 'tester',
    agentId: 'test',
    agentContextHome: home,
    manifestPath: path.join(home, 'seed-manifest.yaml'),
  };
  const location = {account: config.account, user: config.user, home};
  const seed = (topic: string, body: string, override: Partial<MemoryMetadata> = {}) =>
    Effect.gen(function* () {
      const uri = `threadnote://user/tester/memories/durable/projects/repo/${topic}.md`;
      const memoryId = `tn_${topic}`;
      const raw = formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          status: 'active',
          schemaVersion: 11,
          project: 'repo',
          topic,
          memoryId,
          sourceAgentClient: 'test',
          timestamp: '2026-01-01T00:00:00.000Z',
          visibility: 'personal',
          ...override,
        },
        body,
      );
      yield* store.write(location, uri, raw, {mode: 'create'});
      const entry: CorpusRecord = {
        uri,
        memoryId,
        contentHash: sha256HexSync(raw),
        bodyHash: sha256HexSync(body),
        evidenceHash: revision,
        project: 'repo',
        topic,
        title: topic,
        kind: 'durable',
        status: 'active',
        protected: false,
        bodyBytes: Buffer.byteLength(body),
        documentBytes: Buffer.byteLength(raw),
      };
      return entry;
    });
  const createInput = (kind: CorpusCase['kind'], entries: readonly CorpusRecord[]) => {
    const candidate = {
      id: `case-${kind}`,
      kind,
      uris: EffectArray.map(entries, entry => entry.uri),
      revision,
      project: 'repo',
    };
    const inventory: CorpusInventory = {
      revision,
      records: entries,
      cases: [candidate],
      sources: [],
      teamRevisions: {},
      complete: true,
      gaps: [],
    };
    return {
      runId: 'synthetic-run',
      case: candidate,
      inventory,
      scope: {projects: ['repo'], teams: []},
      callerCwd: home,
    };
  };
  return {config, location, store, seed, createInput};
});

effectIt.effect('archives duplicate sources independently and replays the exact archive', () =>
  Effect.gen(function* () {
    const fixtureState = yield* fixture();
    const [first, second, third] = yield* Effect.forEach(['first', 'second', 'third'], topic =>
      fixtureState.seed(topic, 'The same verified detail.'),
    );
    const input = fixtureState.createInput('duplicate', [first, {...second, historicalWorkflow: true}, third]);
    const original = yield* readCorpusResource(fixtureState.config, second.uri);
    const archive = (targetUri: string) =>
      applyCorpusDecision(fixtureState.config, {
        ...input,
        decision: {
          caseId: input.case.id,
          evidenceRevision: revision,
          action: 'archive',
          targetUri,
          support: [],
          rationale: 'The sources match the surviving record.',
        },
      });
    const one = yield* archive(second.uri);
    const two = yield* archive(third.uri);
    expect((yield* archive(second.uri)).uris).toEqual(one.uris);
    expect(one.uris).not.toEqual(two.uris);
    expect(yield* readCorpusResource(fixtureState.config, first.uri)).toContain('The same verified detail.');
    expect(yield* readCorpusResource(fixtureState.config, second.uri)).toBeUndefined();
    const history = (yield* readCorpusWorkflowHistoryLink(fixtureState.config, second.uri, second.contentHash))!;
    const fs = yield* FileSystem.FileSystem;
    expect(yield* fs.readFileString(history.path)).toBe(original);
    expect(yield* readCorpusWorkflowHistoryLink(fixtureState.config, third.uri, third.contentHash)).toBeUndefined();
    yield* fs.writeFileString(history.path, 'Changed history.');
    const rejected = yield* Effect.flip(archive(second.uri));
    expect(rejected).toMatchObject({message: 'The exact workflow history is unavailable.'});
    const archived = (yield* readCorpusResource(fixtureState.config, one.uris[0]))!;
    expect(parseMemoryDocument(one.uris[0], archived)?.metadata).toMatchObject({
      memoryId: second.memoryId,
      status: 'archived',
    });
  }).pipe(provide),
);

effectIt.effect('accepts only the original native feature topic location as a preservation candidate', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const source = yield* f.seed('scaffolding', 'The completed work followed the archive design.');
    const survivor = yield* f.seed('feature', 'The feature preserves exact history.');
    const {case: selected} = f.createInput('health', [source]);
    const candidate = {...selected, category: 'completed-workflow-scaffolding', feature: 'repo/feature'};
    expect(isCorpusPreservationCandidate(f.config, candidate, survivor)).toBe(true);
    expect(isCorpusPreservationCandidate(f.config, candidate, {...survivor, topic: 'feature-v2'})).toBe(false);
    const parallelUri = `${survivor.uri}.copy.md`;
    expect(isCorpusPreservationCandidate(f.config, candidate, {...survivor, uri: parallelUri})).toBe(false);
    expect(isCorpusPreservationCandidate(f.config, candidate, {...survivor, status: 'archived'})).toBe(false);
  }).pipe(provide),
);

effectIt.effect('keeps live originals when a legacy workflow archive has only copied its destinations', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const source = yield* f.seed('scaffolding', 'The workflow completed its plan.');
    const selected = {...source, historicalWorkflow: true, historicalScaffolding: true};
    const input = f.createInput('health', [selected]);
    const candidate = {...input.case, category: 'completed-workflow-scaffolding'};
    const decision = {
      caseId: candidate.id,
      evidenceRevision: candidate.revision,
      action: 'archive' as const,
      support: [],
      rationale: 'Exact inventory evidence.',
    };
    const original = (yield* readCorpusResource(f.config, source.uri))!;
    const record = parseMemoryDocument(source.uri, original)!;
    const id = sha256HexSync(stableJson([input.runId, candidate.id, candidate.revision, decision]));
    const archiveName = EffectString.slice(0, 24)(sha256HexSync(id + source.uri));
    const archivedUri = `threadnote://user/tester/memories/durable/archived/repo/corpus-${archiveName}.md`;
    const metadata = memoryArchiveMetadata(record.metadata, {
      archivedFrom: source.uri,
      sourceAgentClient: 'threadnote',
      timestamp: '2026-01-02T00:00:00.000Z',
    });
    const content = formatMemoryDocument('MEMORY', metadata, memoryArchiveBody(record.body));
    const subject = {uri: source.uri, hash: source.contentHash, memoryId: source.memoryId};
    const proofName = `workflow-archive-${sha256HexSync(JSON.stringify([source.uri, source.contentHash]))}`;
    yield* retainCorpusOriginal(f.config, source.uri, original);
    yield* f.store.write(f.location, archivedUri, content, {mode: 'create'});
    yield* persistCorpusResource(f.config, proofName, id);
    yield* persistCorpusResource(
      f.config,
      `operation-${id}`,
      stableJson({
        version: 1,
        id,
        inputs: [subject],
        writes: [{uri: archivedUri, before: null, content}],
        removes: [subject],
      }),
    );
    const apply = applyCorpusDecision(f.config, {...input, case: candidate, decision});
    expect(yield* Effect.flip(apply)).toMatchObject({
      message: expect.stringContaining('live sources and no preservation proof'),
    });
    expect(yield* readCorpusResource(f.config, source.uri)).toBe(original);
    const retained = yield* readReusableWorkflowArchive(f.config, subject);
    expect(retained?.uri).toBe(archivedUri);
    yield* replayCorpusChange(
      f.config,
      {
        version: 1,
        id: sha256HexSync('fresh reviewed operation'),
        inputs: [subject],
        writes: [retained!],
        removes: [subject],
      },
      () => Effect.void,
      true,
      true,
    );
    expect(yield* readCorpusResource(f.config, archivedUri)).toBe(content);
    expect(yield* readCorpusResource(f.config, corpusPrivateUri(f.config, proofName))).toBe(id);
    expect(yield* apply).toMatchObject({status: 'applied', uris: [archivedUri]});
  }).pipe(provide),
);

effectIt.effect('rechecks the linked specification inside the canonical archive fence', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const source = yield* f.seed('scaffolding', 'The workflow completed its plan.');
    const spec = yield* f.seed('specification', 'The approved specification keeps the full user contract.');
    const wrong = yield* f.seed('other', 'The feature describes the retry mechanism.');
    const survivor = yield* f.seed('feature', 'The feature describes the retry mechanism.', {references: [spec.uri]});
    const selected = {...source, historicalWorkflow: true, historicalScaffolding: true};
    const base = f.createInput('health', [selected]);
    const candidate = {
      ...base.case,
      category: 'completed-workflow-scaffolding',
      feature: 'repo/feature',
      specifications: [{uri: spec.uri, revision: spec.contentHash}],
    };
    const input = {
      ...base,
      case: candidate,
      inventory: {...base.inventory, records: [selected, spec, survivor, wrong]},
    };
    const decisionFor = (record: CorpusRecord) => ({
      caseId: candidate.id,
      evidenceRevision: candidate.revision,
      action: 'archive' as const,
      support: [],
      rationale: 'Preserve the approved specification and the durable design.',
      preservation: {uri: record.uri, revision: record.contentHash, query: 'retry mechanism'},
    });
    const withoutLink = {...candidate, specifications: [{uri: wrong.uri, revision: wrong.contentHash}]};
    const decision = decisionFor(survivor);
    expect(yield* Effect.flip(applyCorpusDecision(f.config, {...input, case: withoutLink, decision}))).toMatchObject({
      message: expect.stringContaining('must link each pinned specification'),
    });
    const original = (yield* readCorpusResource(f.config, source.uri))!;
    const record = parseMemoryDocument(source.uri, original)!;
    const id = sha256HexSync(stableJson([input.runId, candidate.id, candidate.revision, decision]));
    const archiveName = EffectString.slice(0, 24)(sha256HexSync(id + source.uri));
    const archivedUri = `threadnote://user/tester/memories/durable/archived/repo/corpus-${archiveName}.md`;
    const metadata = memoryArchiveMetadata(record.metadata, {
      archivedFrom: source.uri,
      sourceAgentClient: 'threadnote',
      timestamp: '2026-01-02T00:00:00.000Z',
    });
    const content = formatMemoryDocument('MEMORY', metadata, memoryArchiveBody(record.body));
    const subject = {uri: source.uri, hash: source.contentHash, memoryId: source.memoryId};
    yield* retainCorpusOriginal(f.config, source.uri, original);
    yield* persistCorpusResource(
      f.config,
      `operation-${id}`,
      stableJson({
        version: 1,
        id,
        inputs: [subject],
        writes: [{uri: archivedUri, before: null, content}],
        removes: [subject],
      }),
    );
    const failure = yield* Effect.flip(
      applyCorpusDecision(f.config, {...input, decision}).pipe(
        Effect.provideService(ResourceStore, {
          ...f.store,
          mutateChecked: (location, changes, check) =>
            f.store
              .remove(location, spec.uri, {expectedFingerprint: spec.contentHash})
              .pipe(Effect.andThen(f.store.mutateChecked(location, changes, check))),
        }),
      ),
    );
    expect(failure).toMatchObject({
      message: expect.stringContaining('exact active specification changed'),
      staleBeforeWrite: true,
    });
    expect(yield* readCorpusResource(f.config, source.uri)).toBe(original);
    expect(yield* readCorpusResource(f.config, archivedUri)).toBeUndefined();
  }).pipe(provide),
);

effectIt.effect('preserves an exact native workflow preimage and refuses sensitive variants', () =>
  Effect.gen(function* () {
    const {config, seed} = yield* fixture();
    const sessionId = 'native-v1-task-0123456789abcdef0123456789abcdef0123456789abcdef';
    const body = 'The workflow finished with verified evidence.';
    const row = yield* seed('completed-workflow', body, {
      sourceAgentClient: 'threadnote',
      sourceSessionId: sessionId,
    });
    const raw = (yield* readCorpusResource(config, row.uri))!;
    const fs = yield* FileSystem.FileSystem;
    const message = 'The preimage cannot be copied safely. Preserve the original memory.';
    expect(yield* Effect.flip(retainCorpusOriginal(config, row.uri, raw))).toMatchObject({message});
    expect(yield* Effect.flip(retainCorpusOriginal(config, row.uri, raw, 'native-v1-other-run'))).toMatchObject({
      message,
    });

    for (const original of [raw, EffectString.replace(/\n/gu, '\r\n')(raw)]) {
      yield* retainCorpusOriginal(config, row.uri, original, sessionId);
      const link = (yield* readCorpusWorkflowHistoryLink(config, row.uri, sha256HexSync(original)))!;
      expect(yield* fs.readFileString(link.path)).toBe(original);
    }

    const sessionHeader = `source_session_id: ${sessionId}`;
    for (const variant of [
      EffectString.replace(sessionHeader, `${sessionHeader}\nsource_session_id: fake-value`)(raw),
      EffectString.replace(sessionHeader, `source_session_id:  ${sessionId}`)(raw),
      EffectString.replace(sessionId, 'arbitrary-session-value')(raw),
      EffectString.replace(sessionId, 'native-v1-ghp_aaaaaaaaaaaaaaaaaaaa')(raw),
      EffectString.replace('source_agent_client: threadnote', 'source_agent_client: other')(raw),
      EffectString.replace(sessionHeader, `${sessionHeader}\nunknown: api_token=example-credential`)(raw),
      EffectString.replace(body, `source_session_id: ${sessionId}\n${body}`)(raw),
      EffectString.replace(body, `password=example-credential\n${body}`)(raw),
      EffectString.replace(body, `Reference /home/example/private-file.\n${body}`)(raw),
    ]) {
      expect(yield* Effect.flip(retainCorpusOriginal(config, row.uri, variant, sessionId))).toMatchObject({message});
      expect(yield* readCorpusWorkflowHistoryLink(config, row.uri, sha256HexSync(variant))).toBeUndefined();
    }
  }).pipe(provide),
);

effectIt.effect('keeps a large consolidated record and refuses a changed provenance receipt on replay', () =>
  Effect.gen(function* () {
    const fixtureState = yield* fixture();
    const first = yield* fixtureState.seed('first', '## First fact\n\nThe first verified fact.');
    const second = yield* fixtureState.seed('second', '## Second fact\n\nThe second verified fact. Supported details.');
    const input = fixtureState.createInput('overlap', [first, second]);
    const evidence = [
      {id: 'alpha', uri: first.uri, revision: first.contentHash, content: 'The first verified fact.'},
      {
        id: 'beta',
        uri: second.uri,
        revision: second.contentHash,
        content: 'The second verified fact. Supported details.',
      },
    ];
    const sections = Array.from({length: 8}, (_, index) => ({
      selector: `Details ${index + 1}`,
      markdown: `## Details ${index + 1}\n\n${EffectString.repeat(550)('Supported details. ')}`,
      support: ['alpha', 'beta'],
    }));
    const decision = {
      caseId: input.case.id,
      evidenceRevision: revision,
      action: 'consolidate' as const,
      targetUri: first.uri,
      support: ['alpha', 'beta'],
      rationale: 'Preserve the related evidence.',
      sectionEdits: [
        {
          selector: 'Overview',
          markdown: '## Overview\n\nThe first verified fact. The second verified fact.',
          support: ['alpha', 'beta'],
        },
        ...sections,
      ],
    };
    const apply = applyCorpusDecision(fixtureState.config, {...input, decision, evidence});
    const interrupted = yield* Effect.flip(
      apply.pipe(
        Effect.provideService(ResourceStore, {
          ...fixtureState.store,
          mutateChecked: (location, changes, check) =>
            EffectArray.some(changes, change => change.type === 'remove')
              ? Effect.fail(corpusChangeError('Simulated interruption before source cleanup.'))
              : fixtureState.store.mutateChecked(location, changes, check),
        }),
      ),
    );
    expect(interrupted).toMatchObject({message: 'Simulated interruption before source cleanup.'});
    const raw = (yield* readCorpusResource(fixtureState.config, first.uri))!;
    const merged = parseMemoryDocument(first.uri, raw)!;
    const provenance = merged.metadata.corpusProvenance!;
    expect(merged.body.length).toBeGreaterThan(80 * 1024);
    expect(selectMemoryMarkdownSection(merged.body, 'Details 7')).toContain('Supported details.');
    expect(provenance.receiptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(yield* hasPendingCorpusMutation(fixtureState.config, {...input, decision})).toBe(true);
    const receipt = corpusPrivateUri(fixtureState.config, `provenance-${provenance.receiptHash}`);
    const exactReceipt = (yield* readCorpusResource(fixtureState.config, receipt))!;
    yield* fixtureState.store.write(fixtureState.location, receipt, 'corrupted', {mode: 'replace'});
    const error = yield* Effect.flip(applyCorpusDecision(fixtureState.config, {...input, decision}));
    expect(error).toMatchObject({message: 'The private provenance receipt is missing or changed.'});
    expect(yield* readCorpusResource(fixtureState.config, second.uri)).toContain('The second verified fact.');
    yield* fixtureState.store.write(fixtureState.location, receipt, exactReceipt, {mode: 'replace'});
    const applied = yield* applyCorpusDecision(fixtureState.config, {...input, decision});
    expect((yield* applyCorpusDecision(fixtureState.config, {...input, decision})).uris).toEqual(applied.uris);
    expect(yield* readCorpusResource(fixtureState.config, second.uri)).toBeUndefined();
  }).pipe(provide),
);

effectIt.effect('preserves distinct citations and byte-exact originals across consolidations', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const capture = (index: number, evidenceRetention?: 'capsule-retained') =>
      createMemoryCodeCitation({
        version: 1,
        extractorSet: 'test',
        fileContentHash: {algorithm: 'sha256', value: sha256HexSync(`Original source ${index}`)},
        path: `src/file-${index}.ts`,
        repositoryId: EffectString.repeat(64)('b'),
        repositoryIdentityKind: index === 8 ? 'local' : 'remote',
        sourceCommit: EffectString.repeat(40)('c'),
        sourceSnapshotId: `cgsn_${EffectString.repeat(40)('d')}`,
        sourceDirty: index === 9,
        target: {kind: 'file'},
        ...(evidenceRetention ? {evidenceRetention} : {}),
      });
    const firstCitations = Array.from({length: 6}, (_, index) => capture(index));
    const alternate = capture(5, 'capsule-retained');
    expect(alternate.id).toBe(capture(5).id);
    const secondCitations = [capture(6), capture(7), capture(8), capture(9), capture(4), alternate];
    const thirdCitations = Array.from({length: 8}, (_, index) => capture(index + 10));
    const firstBody = '## Overview\n\nThe first source contains a fact.';
    const secondBody = 'The second source contains a fact.';
    const thirdBody = 'The third source contains a fact.';
    const first = yield* f.seed('first', firstBody, {project: undefined, codeCitations: firstCitations});
    const second = yield* f.seed('second', secondBody, {project: undefined, codeCitations: secondCitations});
    const third = yield* f.seed('third', thirdBody, {project: undefined, codeCitations: thirdCitations});
    const firstOriginal = yield* readCorpusResource(f.config, first.uri);
    const secondOriginal = yield* readCorpusResource(f.config, second.uri);
    const apply = (
      runId: string,
      targetUri: string,
      sources: readonly {record: CorpusRecord; body: string}[],
      markdown: string,
    ) => {
      const input = f.createInput(
        'overlap',
        EffectArray.map(sources, source => source.record),
      );
      const evidence = EffectArray.map(sources, ({record, body}) => ({
        id: record.topic,
        uri: record.uri,
        revision: record.contentHash,
        content: body,
      }));
      const support = EffectArray.map(evidence, fragment => fragment.id);
      return applyCorpusDecision(f.config, {
        ...input,
        runId,
        decision: {
          caseId: input.case.id,
          evidenceRevision: revision,
          action: 'consolidate',
          targetUri,
          support,
          rationale: 'Preserve the source claims.',
          sectionEdits: [{selector: 'Overview', markdown, support}],
        },
        evidence,
      });
    };
    const mergedBody = `${firstBody}\n\n${secondBody}`;
    const firstApply = apply(
      'first-consolidation',
      first.uri,
      [
        {record: first, body: firstBody},
        {record: second, body: secondBody},
      ],
      mergedBody,
    );
    const fs = yield* FileSystem.FileSystem;
    let firstLinkPath: string | undefined;
    const failure = {message: 'A private provenance original is missing, invalid, or changed.'};
    const interrupted = firstApply.pipe(
      Effect.provideService(ResourceStore, {
        ...f.store,
        mutateChecked: (location, changes, check) =>
          Effect.gen(function* () {
            const link = (yield* readCorpusWorkflowHistoryLink(f.config, first.uri, first.contentHash))!;
            firstLinkPath = link.path;
            yield* fs.writeFileString(link.path, 'Changed original.');
            return yield* f.store.mutateChecked(location, changes, check);
          }),
      }),
    );
    expect(yield* Effect.flip(interrupted)).toMatchObject(failure);
    expect(yield* readCorpusResource(f.config, first.uri)).toBe(firstOriginal);
    expect(yield* readCorpusResource(f.config, second.uri)).toBe(secondOriginal);
    yield* fs.writeFileString(firstLinkPath!, firstOriginal!);
    const firstResult = yield* firstApply;
    expect(firstResult.status).toBe('applied');
    if (!('operationId' in firstResult) || !firstResult.operationId) return yield* Effect.die('Expected an operation.');
    yield* persistCorpusWorkflowHistoryIndex(f.config, firstResult.operationId, [first]);
    expect(yield* readCorpusWorkflowHistoryIndex(f.config, firstResult.operationId)).toHaveLength(2);
    const firstMerged = (yield* readCorpusResource(f.config, first.uri))!;
    expect(parseMemoryDocument(first.uri, firstMerged)?.metadata.codeCitations).toEqual([
      ...firstCitations,
      capture(6),
      capture(7),
    ]);
    expect(memoryCodeCitationContentSharingBlocker(first.uri, firstMerged)).toBe('private-corpus-citation-evidence');
    expect(memoryHasPrivateEvidenceProvenance(first.uri, firstMerged)).toBe(true);
    const history = (yield* readCorpusCitationProvenance(f.config, first.uri))!;
    expect(history.citations).toEqual([...firstCitations, ...secondCitations.slice(0, 4), alternate]);
    expect(history.citationSources[4]).toEqual([
      {uri: first.uri, revision: first.contentHash},
      {uri: second.uri, revision: second.contentHash},
    ]);
    expect(history.citationSources[10]).toEqual([{uri: second.uri, revision: second.contentHash}]);
    const firstLink = (yield* readCorpusWorkflowHistoryLink(f.config, first.uri, first.contentHash))!;
    const secondLink = (yield* readCorpusWorkflowHistoryLink(f.config, second.uri, second.contentHash))!;
    expect(yield* fs.readFileString(firstLink.path)).toBe(firstOriginal);
    expect(yield* fs.readFileString(secondLink.path)).toBe(secondOriginal);
    const firstRevision = sha256HexSync(firstMerged);
    const again = apply(
      'second-consolidation',
      third.uri,
      [
        {record: {...first, contentHash: firstRevision}, body: mergedBody},
        {record: third, body: thirdBody},
      ],
      `${mergedBody}\n\n${thirdBody}`,
    );
    expect((yield* again).status).toBe('applied');
    const final = (yield* readCorpusResource(f.config, third.uri))!;
    expect(parseMemoryDocument(third.uri, final)?.metadata.codeCitations).toEqual(thirdCitations);
    const transitive = (yield* readCorpusCitationProvenance(f.config, third.uri))!;
    expect(transitive.citations).toEqual([...history.citations, ...thirdCitations]);
    expect(transitive.citationSources[10]).toEqual([{uri: second.uri, revision: second.contentHash}]);
    expect(transitive.sources).toEqual([
      {uri: first.uri, revision: firstRevision},
      {uri: third.uri, revision: third.contentHash},
      {uri: first.uri, revision: first.contentHash},
      {uri: second.uri, revision: second.contentHash},
    ]);
    expect((yield* again).status).toBe('applied');
    yield* fs.writeFileString(firstLink.path, 'Changed original.');
    expect(yield* Effect.flip(readCorpusCitationProvenance(f.config, third.uri))).toMatchObject(failure);
    expect(yield* Effect.flip(again)).toMatchObject(failure);
    expect(yield* readCorpusResource(f.config, third.uri)).toBe(final);
    yield* fs.writeFileString(firstLink.path, firstOriginal!);
    const consolidatedBody = `${mergedBody}\n\n${thirdBody}`;
    const current = {...third, contentHash: sha256HexSync(final)};
    const rewrite = f.createInput('size', [current]);
    expect(
      (yield* applyCorpusDecision(f.config, {
        ...rewrite,
        decision: {
          caseId: rewrite.case.id,
          evidenceRevision: revision,
          action: 'rewrite',
          support: ['source'],
          rationale: 'Preserve the source claims under a new heading.',
          sectionEdits: [
            {
              selector: 'Overview',
              markdown: EffectString.replace('Overview', 'Summary')(consolidatedBody),
              support: ['source'],
            },
          ],
        },
        evidence: [{id: 'source', uri: current.uri, revision: current.contentHash, content: consolidatedBody}],
      })).status,
    ).toBe('applied');
    const rewritten = (yield* readCorpusCitationProvenance(f.config, third.uri))!;
    expect(rewritten.citations).toEqual(thirdCitations.concat(history.citations));
    expect(rewritten.sources).toEqual([{uri: third.uri, revision: current.contentHash}, ...transitive.sources]);
    expect(rewritten.citationSources[17]).toEqual([{uri: second.uri, revision: second.contentHash}]);
    const rawRewritten = (yield* readCorpusResource(f.config, third.uri))!;
    const parsed = parseMemoryDocument(third.uri, rawRewritten)!;
    const withoutInline = formatMemoryDocument('MEMORY', {...parsed.metadata, codeCitations: []}, parsed.body);
    expect(memoryCodeCitationContentSharingBlocker(third.uri, withoutInline)).toBe('private-corpus-citation-evidence');
  }).pipe(provide),
);

effectIt.effect('preserves the source if a replay destination disappears before the batch lock', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const source = yield* f.seed('source', 'An original fact.');
    const destination = yield* f.seed('destination', 'An exact copy.');
    const original = yield* readCorpusResource(f.config, source.uri);
    const content = (yield* readCorpusResource(f.config, destination.uri))!;
    const replay = replayCorpusChange(
      f.config,
      {
        version: 1,
        id: sha256HexSync('interrupted archive'),
        inputs: [{uri: source.uri, hash: source.contentHash}],
        writes: [{uri: destination.uri, before: null, content}],
        removes: [{uri: source.uri, hash: source.contentHash}],
      },
      () => Effect.void,
      true,
    );
    const failure = yield* Effect.flip(
      replay.pipe(
        Effect.provideService(ResourceStore, {
          ...f.store,
          mutateChecked: (location, changes, check) =>
            f.store
              .remove(location, destination.uri, {})
              .pipe(Effect.andThen(f.store.mutateChecked(location, changes, check))),
        }),
      ),
    );
    expect(failure).toMatchObject({message: 'The exact canonical destination could not be verified.'});
    expect(yield* readCorpusResource(f.config, source.uri)).toBe(original);
  }).pipe(provide),
);

effectIt.effect('replays a legacy provenance receipt without retained originals', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const source = yield* f.seed('legacy', 'An original fact.');
    const original = (yield* readCorpusResource(f.config, source.uri))!;
    const body = '## Overview\n\nAn original fact.';
    const bodyHash = corpusProvenanceBodyHash(body);
    const operationId = sha256HexSync('legacy operation');
    const receipt = JSON.stringify({
      version: 1,
      operationId,
      bodyHash,
      sources: [{uri: source.uri, hash: source.contentHash}],
      decision: {action: 'rewrite'},
      evidence: [],
    });
    const receiptHash = sha256HexSync(receipt);
    yield* f.store.write(f.location, corpusPrivateUri(f.config, `provenance-${receiptHash}`), receipt, {
      mode: 'create',
    });
    const metadata = parseMemoryDocument(source.uri, original)!.metadata;
    const content = formatMemoryDocument(
      'MEMORY',
      {...metadata, corpusProvenance: {version: 1, receiptHash, bodyHash}},
      body,
    );
    const replay = replayCorpusChange(
      f.config,
      {
        version: 1,
        id: operationId,
        inputs: [{uri: source.uri, hash: source.contentHash, memoryId: source.memoryId}],
        writes: [{uri: source.uri, before: source.contentHash, content}],
        removes: [],
        provenanceHash: receiptHash,
      },
      () => Effect.void,
    );
    yield* replay;
    yield* replay;
    expect(yield* readCorpusResource(f.config, source.uri)).toBe(content);
    expect(yield* readCorpusCitationProvenance(f.config, source.uri)).toBeUndefined();
    expect(yield* readCorpusWorkflowHistoryLink(f.config, source.uri, source.contentHash)).toBeUndefined();
  }).pipe(provide),
);

effectIt('rejects a large draft with ambiguous headings', () => {
  const body = EffectArray.join(
    [
      '## Overview',
      'Intro',
      '## Details',
      EffectString.repeat(30_000)('a'),
      '## Details',
      EffectString.repeat(30_000)('b'),
    ],
    '\n\n',
  );
  expect(() => validateCorpusDraft(body, Buffer.byteLength(body))).toThrow('ambiguous heading selectors');
});

effectIt('requires a justified size exception and keeps every selectable detail within 16 KiB', () => {
  const details = (size: number) =>
    EffectArray.join(
      Array.from({length: 8}, (_, index) => `## Detail ${index + 1}\n\n${EffectString.repeat(size)('a')}`),
      '\n\n',
    );
  const body = '## Overview\n\nA short overview.\n\n' + details(13_000);
  const bytes = Buffer.byteLength(body);
  expect(bytes).toBeGreaterThan(96 * 1024);
  expect(() => validateCorpusDraft(body, bytes)).toThrow('justified size exception');
  const justification = 'Retain the supporting details for every measured result.';
  expect(() => validateCorpusDraft(body, bytes, justification)).not.toThrow();
  const longSection = `${body}\n\n## Extra details\n\n${EffectString.repeat(17_000)('b')}`;
  expect(() => validateCorpusDraft(longSection, Buffer.byteLength(longSection), justification)).toThrow(
    'exceeds 16 KiB',
  );
});

effectIt.effect('rejects a claim that reverses its exact supporting sentence', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const record = yield* f.seed('deploy', '## Deployment\n\nDo not deploy without review.');
    const input = f.createInput('size', [record]);
    const outcome = yield* Effect.flip(
      applyCorpusDecision(f.config, {
        ...input,
        decision: {
          caseId: input.case.id,
          evidenceRevision: revision,
          action: 'rewrite',
          support: ['first'],
          rationale: 'Revise deployment advice.',
          sectionEdits: [
            {selector: 'Deployment', markdown: '## Deployment\n\nDeploy without review.', support: ['first']},
          ],
        },
        evidence: [
          {id: 'first', uri: record.uri, revision: record.contentHash, content: 'Do not deploy without review.'},
        ],
      }),
    );
    expect(outcome).toMatchObject({message: expect.stringContaining('lacks direct support')});
    expect(yield* readCorpusResource(f.config, record.uri)).toContain('Do not deploy without review.');
  }).pipe(provide),
);

effectIt.effect('archives a superseded record and retains the exact active successor', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const stale = yield* f.seed('stale', 'An obsolete version.');
    const current = yield* f.seed('current', 'A verified replacement.', {
      relations: [{type: 'supersedes', uri: stale.uri}],
    });
    const input = f.createInput('health', [stale, current]);
    const archived = yield* applyCorpusDecision(f.config, {
      ...input,
      decision: {
        caseId: input.case.id,
        evidenceRevision: revision,
        action: 'archive',
        support: [],
        rationale: 'The active replacement has an exact supersedes relation.',
      },
    });
    expect(yield* readCorpusResource(f.config, stale.uri)).toBeUndefined();
    expect(yield* readCorpusResource(f.config, current.uri)).toContain('A verified replacement.');
    const archivedUri = archived.uris[0];
    const archivedRaw = (yield* readCorpusResource(f.config, archivedUri))!;
    expect(parseMemoryDocument(archivedUri, archivedRaw)?.metadata).toMatchObject({
      status: 'archived',
      memoryId: stale.memoryId,
      references: [current.uri],
    });
  }).pipe(provide),
);

effectIt.effect('resumes an expired archive from its exact repair receipt after source removal', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const stale = yield* f.seed('expired', 'An expired record.', {validTo: '2000-01-01T00:00:00.000Z'});
    const input = f.createInput('health', [stale]);
    const exact = {
      ...input,
      case: {...input.case, category: 'validity-expired'},
      decision: {
        caseId: input.case.id,
        evidenceRevision: revision,
        action: 'repair' as const,
        support: [],
        rationale: 'The record expired.',
      },
    };
    const apply = applyCorpusDecision(f.config, exact);
    const interrupted = yield* Effect.flip(
      apply.pipe(
        Effect.provideService(ResourceStore, {
          ...f.store,
          mutateChecked: (location, changes, check) =>
            f.store
              .mutateChecked(location, changes, check)
              .pipe(
                Effect.andThen(
                  EffectArray.some(changes, change => change.type === 'remove')
                    ? Effect.fail(corpusChangeError('Simulated interruption after source removal.'))
                    : Effect.void,
                ),
              ),
        }),
      ),
    );
    expect(interrupted).toMatchObject({message: 'Simulated interruption after source removal.'});
    expect(yield* readCorpusResource(f.config, stale.uri)).toBeUndefined();
    expect(yield* hasPendingCorpusMutation(f.config, exact)).toBe(true);
    const applied = yield* apply;
    const archivedUri = applied.uris[0];
    const readback = yield* readCorpusResource(f.config, archivedUri);
    expect(readback).toContain('An expired record.');
    expect(parseMemoryDocument(archivedUri, readback!)?.metadata.memoryId).toBe(stale.memoryId);
    expect((yield* apply).uris).toEqual([archivedUri]);
  }).pipe(provide),
);

effectIt.effect('reassembles an exact claim across adjacent fragments and rejects a new unsupported heading', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const prefix = '## Deployment\n\n';
    const left = 'Deployment requires ';
    const right = 'a verified review.';
    const source = yield* f.seed('deploy', prefix + left + right);
    const input = f.createInput('size', [source]);
    const evidence = [
      {id: 'left', uri: source.uri, revision: source.contentHash, content: left, fromByte: Buffer.byteLength(prefix)},
      {
        id: 'right',
        uri: source.uri,
        revision: source.contentHash,
        content: right,
        fromByte: Buffer.byteLength(prefix + left),
      },
    ];
    const run = (heading: string) =>
      applyCorpusDecision(f.config, {
        ...input,
        evidence,
        decision: {
          caseId: input.case.id,
          evidenceRevision: revision,
          action: 'rewrite',
          support: ['left', 'right'],
          rationale: 'Reorganize exact supporting content.',
          sectionEdits: [
            {selector: 'Deployment', markdown: heading + '\n\n' + left + right, support: ['left', 'right']},
          ],
        },
      });
    const unsupported = yield* Effect.flip(run('## Deployment requires no review'));
    expect(unsupported).toMatchObject({message: expect.stringContaining('new heading')});
    expect((yield* run('## Overview')).status).toBe('applied');
    expect(yield* readCorpusResource(f.config, source.uri)).toContain('## Overview');
    expect(yield* readCorpusCitationProvenance(f.config, source.uri)).toBeUndefined();
    expect(yield* readCorpusWorkflowHistoryLink(f.config, source.uri, source.contentHash)).toBeUndefined();
  }).pipe(provide),
);

effectIt.effect('requires exact support for hash-prefixed fenced text', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const prefix = '## Deployment\n\n~~~~sh\n';
    const command = '# Deployment requires review.';
    const original = prefix + command + '\n~~~~';
    const source = yield* f.seed('deploy-code', original);
    const input = f.createInput('size', [source]);
    const evidence = [
      {
        id: 'comment',
        uri: source.uri,
        revision: source.contentHash,
        content: command,
        fromByte: Buffer.byteLength(prefix),
      },
    ];
    const run = (line: string) =>
      applyCorpusDecision(f.config, {
        ...input,
        evidence,
        decision: {
          caseId: input.case.id,
          evidenceRevision: revision,
          action: 'rewrite',
          support: ['comment'],
          rationale: 'Preserve the deployment comment.',
          sectionEdits: [
            {selector: 'Deployment', markdown: '## Overview\n\n~~~~sh\n' + line + '\n~~~~', support: ['comment']},
          ],
        },
      });
    const unsupported = yield* Effect.flip(run('# Deployment requires no review.'));
    expect(unsupported).toMatchObject({message: expect.stringContaining('lacks direct support')});
    expect(yield* readCorpusResource(f.config, source.uri)).toContain(original);
    expect((yield* run(command)).status).toBe('applied');
  }).pipe(provide),
);

effectIt.effect('refuses private writes on a record with nonpersonal visibility', () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const first = yield* f.seed('first', 'Equivalent note.');
    const other = yield* f.seed('other', 'Equivalent note.', {visibility: 'external'});
    const input = f.createInput('duplicate', [first, other]);
    const result = yield* Effect.flip(
      applyCorpusDecision(f.config, {
        ...input,
        decision: {
          caseId: input.case.id,
          evidenceRevision: revision,
          action: 'archive',
          rationale: 'Archive an equivalent note.',
          support: [],
          targetUri: other.uri,
        },
      }),
    );
    expect(result).toMatchObject({message: expect.stringContaining('explicit personal visibility')});
    expect(yield* readCorpusResource(f.config, other.uri)).toContain('Equivalent note.');
  }).pipe(provide),
);
