import {Array as EffectArray, Effect, Result, Schema} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {decodeNativeAuthoringDocument} from '@threadnote/workflow-automations/authoring';
import {captureConsole} from '../../src/effect/console.js';
import {runRecall} from '../../src/memory/commands.js';
import {runWorkflowLineageRepair} from '../../src/workflow_automation/lineage_repair.js';
import {AuthoringRootSchema, decodeAuthoringArtifact} from '../../src/workflow_automation/authoring_artifacts.js';
import {nativeFixture, provideNative} from './native-automation-fixture.js';
import * as EffectString from 'effect/String';

type Fixture = Effect.Success<ReturnType<typeof nativeFixture>>;
const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(TestClock.withLive, provideNative);
const Reference = Schema.Struct({uri: Schema.String, memoryId: Schema.String, revision: Schema.String});
const SaveResult = Schema.Struct({authoring: Schema.Struct({root: Reference})});

const specDocument = (objective: string) =>
  decodeNativeAuthoringDocument({
    format: 'threadnote-native-authoring',
    schemaVersion: 1,
    kind: 'spec',
    id: 'feature',
    project: 'fixture',
    title: 'Lifecycle feature',
    objective,
    requirements: [{id: 'req-read', behavior: 'A reader receives the saved document.'}],
    context: {codeRefs: [], evidenceRefs: [], note: 'Source-free fixture with no external evidence.'},
    source: null,
    sourceFreeReason: 'This lineage test exercises authoring without inspected source.',
    actors: ['author'],
    inScope: ['Save and reload the native document.'],
    outOfScope: [],
    constraints: ['Retain complete UTF-8 content.'],
    observations: [],
    scenarios: [
      {
        id: 'scenario-read',
        requirementIds: ['req-read'],
        given: 'A native document was saved.',
        when: 'The author loads its root.',
        then: 'The complete document is returned.',
      },
    ],
    assumptions: [],
    questions: [],
    artifacts: [],
    review: {required: true, reason: 'A behavior change requires acceptance review.'},
  });

const directory = 'threadnote://user/tester/memories/durable/projects/fixture';
const save = (f: Fixture, objective: string, expectedRevision: string | null) =>
  f
    .call({...f.base('authoring'), command: 'save', document: specDocument(objective), ready: false, expectedRevision})
    .pipe(Effect.map(result => Schema.decodeUnknownSync(SaveResult)(result).authoring.root));

/** Active memories of the fixture project, keyed by file name without extension. */
const corpus = (f: Fixture) =>
  Effect.gen(function* () {
    const entries = yield* f.store.list(f.location, directory);
    const records = yield* Effect.forEach(entries, entry =>
      f.store.read(f.location, entry.uri).pipe(Effect.map(content => parseMemoryDocument(entry.uri, content)!)),
    );
    return new Map(
      EffectArray.map(records, record => [EffectString.replace(/^.*\/|\.md$/gu, '')(record.uri), record] as const),
    );
  });

/** Native runs in progress protect their families; moving the run file aside ends that protection. */
const parkRun = (f: Fixture, parked: boolean) =>
  parked
    ? f.fs.rename(f.statePath(), f.statePath() + '.parked')
    : f.fs.rename(f.statePath() + '.parked', f.statePath());

const recalled = (f: Fixture) =>
  captureConsole(
    runRecall(f.config, {inferScope: false, project: 'fixture', query: 'Lifecycle feature', threshold: '0'}),
  ).pipe(Effect.map(result => EffectArray.map(result.value.ranked, hit => hit.uri)));

const legacyPage = (name: string, index: number, updatedAt: string) =>
  EffectArray.join(
    [
      'MEMORY',
      'kind: durable',
      'status: active',
      'project: fixture',
      `topic: ${name}`,
      'source_agent_client: threadnote',
      `timestamp: ${updatedAt}`,
      `memory_id: tn_legacy${index}`,
      `updated_at: ${updatedAt}`,
      'visibility: personal',
      '',
      '# Authoring data',
      '',
      '## Summary',
      '',
      `Legacy page ${index} of the lifecycle feature.`,
      '',
      '<!-- threadnote-authoring:v1 {"format":"threadnote-native-authoring-data","version":1} -->',
      '',
    ],
    '\n',
  );

describe('workflow lineage repair', () => {
  effectIt.effect('previews, applies and chains lineage memories that hide superseded workflow versions', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* f.init();
      const first = yield* save(f, 'Keep a verified lifecycle behavior available.', null);
      const second = yield* save(f, 'Keep a verified and revised lifecycle behavior available.', first.revision);
      // Legacy saves without supersedes links: twenty old data pages, and one page newer than the root.
      for (let index = 0; index < 20; index++)
        yield* f.store.write(
          f.location,
          `${directory}/workflow-feature-source-v${100 + index}.md`,
          legacyPage(`workflow-feature-source-v${100 + index}`, index, '2020-01-01T00:00:00.000Z'),
          {mode: 'create'},
        );
      yield* f.store.write(
        f.location,
        `${directory}/workflow-feature-source-v200.md`,
        legacyPage('workflow-feature-source-v200', 99, '2999-01-01T00:00:00.000Z'),
        {mode: 'create'},
      );

      const active = yield* runWorkflowLineageRepair(f.config, {project: 'fixture'});
      expect(active.families).toEqual([]);
      expect(active.skipped).toEqual([{project: 'fixture', family: 'workflow-feature', reason: 'active-native-run'}]);

      yield* parkRun(f, true);
      const before = yield* corpus(f);
      const root = decodeAuthoringArtifact(
        EffectString.trimEnd(before.get('workflow-feature-spec')!.body) + '\n',
        AuthoringRootSchema,
      );
      const currentIds = new Set([
        root.data.memoryId,
        ...EffectArray.map(root.documents, item => item.reference.memoryId),
      ]);
      const preview = yield* runWorkflowLineageRepair(f.config, {project: 'fixture'});
      expect(preview.status).toBe('preview');
      expect(yield* corpus(f)).toEqual(before);
      const [family] = preview.families;
      expect(family).toMatchObject({family: 'workflow-feature', featureId: 'feature', previousHead: null});
      expect(EffectArray.map(family.lineages, lineage => lineage.name)).toEqual([
        'workflow-feature-lineage-v1',
        'workflow-feature-lineage-v2',
      ]);
      const members = EffectArray.flatMap(family.lineages, lineage => lineage.members);
      const memberNames = EffectArray.map(members, uri => EffectString.replace(/^.*\/|\.md$/gu, '')(uri));
      // Old children, the old history and old data pages; never the root, its current set or newer pages.
      expect(memberNames).toContain('workflow-feature-history');
      expect(memberNames).toContain('workflow-feature-source');
      expect(memberNames).toContain('workflow-feature-source-v100');
      expect(memberNames).not.toContain('workflow-feature-spec');
      expect(memberNames).not.toContain('workflow-feature-source-v200');
      expect(memberNames).toContain('workflow-feature-spec-overview');
      for (const name of memberNames) expect(currentIds.has(before.get(name)!.metadata.memoryId!)).toBe(false);
      expect(second.uri).toBe(before.get('workflow-feature-spec')!.uri);

      // Before the repair, recall still returns legacy versions that nothing supersedes.
      expect(EffectArray.some(yield* recalled(f), uri => members.includes(uri))).toBe(true);

      const stale = yield* runWorkflowLineageRepair(f.config, {apply: true, intent: EffectString.repeat(64)('0')}).pipe(
        Effect.result,
      );
      expect(Result.isFailure(stale)).toBe(true);
      expect(yield* corpus(f)).toEqual(before);

      const applied = yield* runWorkflowLineageRepair(f.config, {
        project: 'fixture',
        apply: true,
        intent: preview.intentHash,
      });
      expect(applied.status).toBe('applied');
      const after = yield* corpus(f);
      const [v1, v2] = [after.get('workflow-feature-lineage-v1')!, after.get('workflow-feature-lineage-v2')!];
      const superseded = (name: string) =>
        EffectArray.flatMap(after.get(name)!.metadata.relations ?? [], relation =>
          relation.type === 'supersedes' ? [memoryIdFromIdentityAlias(relation.uri)] : [],
        );
      expect(superseded('workflow-feature-lineage-v1')).toHaveLength(16);
      expect(superseded('workflow-feature-lineage-v2')[0]).toBe(v1.metadata.memoryId);
      expect(superseded('workflow-feature-lineage-v2').length).toBeLessThanOrEqual(16);
      for (const [name, record] of before) expect(after.get(name)).toEqual(record);
      expect((yield* runWorkflowLineageRepair(f.config, {project: 'fixture'})).families).toEqual([]);

      const recalledAfter = yield* recalled(f);
      expect(recalledAfter).toContain(root.documents[0].reference.uri);
      for (const uri of members) expect(recalledAfter).not.toContain(uri);

      // A third save leaves more old versions; the next lineage memory supersedes the previous head first.
      yield* parkRun(f, false);
      yield* save(f, 'Keep a verified, revised and extended lifecycle behavior available.', second.revision);
      yield* parkRun(f, true);
      const next = yield* runWorkflowLineageRepair(f.config, {project: 'fixture'});
      expect(next.families[0].previousHead).toEqual({memoryId: v2.metadata.memoryId, uri: v2.uri});
      yield* runWorkflowLineageRepair(f.config, {apply: true, intent: next.intentHash});
      const v3 = (yield* corpus(f)).get('workflow-feature-lineage-v3')!;
      expect(memoryIdFromIdentityAlias(v3.metadata.relations![0].uri)).toBe(v2.metadata.memoryId);
    }).pipe(run),
  );
});
