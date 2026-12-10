import * as recallIndex from '@threadnote/recall/index';
import {Array as EffectArray, Clock, Effect, Option, Result, Schema} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {TestClock} from 'effect/testing';
import {describe, expect, it, vi} from 'vitest';
import {parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import {memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {decodeNativeAuthoringDocument} from '@threadnote/workflow-automations/authoring';
import {captureConsole} from '../../src/effect/console.js';
import {runRecall} from '../../src/memory/commands.js';
import {
  classifyLineageFamily,
  LINEAGE_WRITE_RETRIES,
  lineageIntentHash,
  planLineageProject,
  runWorkflowLineageRepair,
} from '../../src/workflow_automation/lineage_repair.js';
import {readAuthoringTrailerPayload} from '../../src/workflow_automation/authoring_trailer.js';
import {AuthoringRootSchema, decodeAuthoringArtifact} from '../../src/workflow_automation/authoring_artifacts.js';
import {nativeFixture, provideNative} from './native-automation-fixture.js';
import * as EffectString from 'effect/String';

type Fixture = Effect.Success<ReturnType<typeof nativeFixture>>;
const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(TestClock.withLive, provideNative);
const Reference = Schema.Struct({uri: Schema.String, memoryId: Schema.String, revision: Schema.String});
const Link = Schema.Struct({memoryId: Schema.String});
const TrailerLinks = Schema.Struct({
  data: Schema.optionalKey(Link),
  documents: Schema.optionalKey(Schema.Array(Schema.Struct({reference: Link}))),
  children: Schema.optionalKey(Schema.Array(Link)),
});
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

/** Independent oracle: every memory a root reaches by references and trailer links, without its history child. */
const currentClosure = (records: ReadonlyMap<string, MemoryRecord>, root: MemoryRecord, historyId: string) => {
  const byId = new Map(EffectArray.map([...records.values()], record => [record.metadata.memoryId, record] as const));
  const reached = new Set<string>();
  const pending = [root];
  while (pending.length > 0) {
    const next = pending.pop()!;
    const id = next.metadata.memoryId!;
    if (reached.has(id) || id === historyId) continue;
    reached.add(id);
    const payload = Schema.decodeUnknownOption(TrailerLinks)(readAuthoringTrailerPayload(next.body));
    const links = [
      ...EffectArray.flatMap(next.metadata.relations ?? [], relation =>
        relation.type === 'references' ? [memoryIdFromIdentityAlias(relation.uri)] : [],
      ),
      ...(Option.isSome(payload)
        ? [
            payload.value.data?.memoryId,
            ...EffectArray.map(payload.value.documents ?? [], item => item.reference.memoryId),
            ...EffectArray.map(payload.value.children ?? [], child => child.memoryId),
          ]
        : []),
    ];
    for (const link of links) {
      const target = link === undefined ? undefined : byId.get(link);
      if (target !== undefined) pending.push(target);
    }
  }
  return reached;
};

/** Date the run's recorded progress this many days back; without a live lock the run is idle that long. */
const idleRun = (f: Fixture, days: number) =>
  Effect.gen(function* () {
    // Numeric file times are seconds.
    const when = ((yield* Clock.currentTimeMillis) - days * 86_400_000 - 60_000) / 1000;
    for (const name of yield* f.fs.readDirectory(f.path.dirname(f.statePath())))
      if (EffectString.startsWith('native-run.json')(name))
        yield* f.fs.utimes(f.path.join(f.path.dirname(f.statePath()), name), when, when);
  });

/** Fail recall identity preparation with the transient superseded error whenever `fails` says so. */
const withSupersededRecall = <A, E, R>(fails: () => Effect.Effect<boolean>, use: Effect.Effect<A, E, R>) => {
  let failures = 0;
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const original = recallIndex.loadRecallMemoryIdentities;
      return vi.spyOn(recallIndex, 'loadRecallMemoryIdentities').mockImplementation((...args) =>
        Effect.gen(function* () {
          if (!(yield* fails())) return yield* original(...args);
          failures++;
          return yield* recallIndex.RecallIndexSourceChanged.make({
            message:
              'Lexical preparation was superseded by changed source or publication state; retain demand and retry.',
          });
        }),
      );
    }),
    () => Effect.map(use, value => ({value, failures})),
    spy => Effect.sync(() => spy.mockRestore()),
  );
};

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
      const {bindingId} = yield* f.init();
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

      const active = yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'});
      expect(active.families).toEqual([]);
      const activeStatus = {project: 'fixture', family: 'workflow-feature', status: 'skipped', reason: 'active'};
      expect(active.statuses).toEqual([{...activeStatus, memberCount: 0}]);

      // Recorded progress 13 days ago still counts as in progress; 20 days without progress is stale.
      yield* idleRun(f, 13);
      expect((yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'})).statuses).toEqual([
        {...activeStatus, memberCount: 0},
      ]);
      yield* idleRun(f, 20);
      // A heartbeating run, job or binding journal lock, or a fresh job file, keeps an idle run in progress.
      const reason = Effect.map(
        runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'}),
        plan => plan.statuses[0].reason,
      );
      const runLock = f.statePath() + '.lock';
      const jobs = f.path.join(f.path.dirname(f.statePath()), 'jobs', 'native-run');
      const journalLock = f.path.join(f.home, 'workflow-memory', `${bindingId}.json.lock`);
      yield* f.fs.makeDirectory(jobs, {recursive: true});
      for (const evidence of [runLock, f.path.join(jobs, 'job-1.json'), journalLock]) {
        yield* f.fs.writeFileString(evidence, '{}\n');
        expect(yield* reason).toBe('active');
        if (evidence === runLock) {
          // An abandoned lock is old evidence like any other file.
          yield* idleRun(f, 20);
          expect(yield* reason).toBe('stale-20-days');
        }
        yield* f.fs.remove(evidence);
      }
      expect(yield* reason).toBe('stale-20-days');
      const before = yield* corpus(f);
      const root = decodeAuthoringArtifact(
        EffectString.trimEnd(before.get('workflow-feature-spec')!.body) + '\n',
        AuthoringRootSchema,
      );
      const currentIds = currentClosure(before, before.get('workflow-feature-spec')!, root.previous!.memoryId);
      // The closure holds the data index, its source chunks and the document children, not just the root's links.
      expect(currentIds.size).toBeGreaterThan(2 + root.documents.length);
      const preview = yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'});
      expect(preview.status).toBe('preview');
      expect(yield* corpus(f)).toEqual(before);
      const [family] = preview.families;
      expect(family).toMatchObject({
        family: 'workflow-feature',
        featureId: 'feature',
        reason: 'stale-20-days',
        previousHead: null,
      });
      expect(preview.statuses).toEqual([
        {
          project: 'fixture',
          family: 'workflow-feature',
          status: 'eligible',
          reason: 'stale-20-days',
          memberCount: family.memberCount,
        },
      ]);
      // The reason is part of the intent: the same members idle for longer give another hash.
      yield* idleRun(f, 30);
      const older = yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'});
      expect(older.families[0]).toMatchObject({reason: 'stale-30-days', lineages: family.lineages});
      expect(older.intentHash).not.toBe(preview.intentHash);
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

      // One more old version after the preview makes the previewed plan stale: apply refuses and writes nothing.
      yield* f.store.write(
        f.location,
        `${directory}/workflow-feature-source-v120.md`,
        legacyPage('workflow-feature-source-v120', 20, '2020-01-01T00:00:00.000Z'),
        {mode: 'create'},
      );
      const changed = yield* corpus(f);
      const stale = yield* runWorkflowLineageRepair(f.config, {
        callerCwd: f.repo,
        apply: true,
        intent: preview.intentHash,
      }).pipe(Effect.result);
      expect(Result.isFailure(stale)).toBe(true);
      expect(yield* corpus(f)).toEqual(changed);

      const refreshed = yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'});
      expect(refreshed.intentHash).not.toBe(preview.intentHash);
      const apply = (intent: string) =>
        runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture', apply: true, intent});
      // Another writer creates the destination between attempts: the retry finds a foreign memory there and stops.
      const v1Uri = `${directory}/workflow-feature-lineage-v1.md`;
      let raced = false;
      const foreign = yield* withSupersededRecall(
        () =>
          raced
            ? Effect.succeed(false)
            : f.store
                .write(f.location, v1Uri, legacyPage('workflow-feature-lineage-v1', 77, '2020-01-01T00:00:00.000Z'), {
                  mode: 'create',
                })
                .pipe(Effect.andThen(Effect.sync(() => (raced = true))), Effect.orDie),
        apply(refreshed.intentHash).pipe(Effect.flip),
      );
      expect(foreign.value.message).toContain('stopped after 0 of 2 lineage memories were written');
      expect(foreign.value.message).toContain('already exists');
      expect((yield* corpus(f)).get('workflow-feature-lineage-v1')?.metadata.memoryId).toBe('tn_legacy77');
      expect((yield* corpus(f)).has('workflow-feature-lineage-v2')).toBe(false);
      yield* f.store.remove(f.location, v1Uri);
      expect(yield* corpus(f)).toEqual(changed);

      // Recall preparation superseded on every attempt once lineage-v1 exists: the second write stops after the bound.
      const v1Exists = f.store.read(f.location, `${directory}/workflow-feature-lineage-v1.md`).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      const stopped = yield* withSupersededRecall(() => v1Exists, apply(refreshed.intentHash).pipe(Effect.flip));
      expect(stopped.failures).toBe(LINEAGE_WRITE_RETRIES + 1);
      expect(stopped.value.message).toContain('stopped after 1 of 2 lineage memories were written');
      expect(stopped.value.message).toContain('a fresh preview continues from them');
      expect((yield* corpus(f)).has('workflow-feature-lineage-v2')).toBe(false);
      // A fresh preview continues from the written head; one superseded preparation is retried and the write completes.
      const resumed = yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'});
      expect(resumed.families[0].previousHead?.uri).toBe(`${directory}/workflow-feature-lineage-v1.md`);
      expect(EffectArray.map(resumed.families[0].lineages, lineage => lineage.name)).toEqual([
        'workflow-feature-lineage-v2',
      ]);
      let once = true;
      const retried = yield* withSupersededRecall(
        () => Effect.sync(() => (once ? !(once = false) : false)),
        apply(resumed.intentHash),
      );
      expect(retried.failures).toBe(1);
      const applied = retried.value;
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
      for (const [name, record] of changed) expect(after.get(name)).toEqual(record);
      expect((yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'})).families).toEqual([]);

      const recalledAfter = yield* recalled(f);
      expect(recalledAfter).toContain(root.documents[0].reference.uri);
      for (const uri of members) expect(recalledAfter).not.toContain(uri);
      expect(recalledAfter).not.toContain(v1.uri);

      // A third save leaves more old versions; the next lineage memory supersedes the previous head first.
      yield* save(f, 'Keep a verified, revised and extended lifecycle behavior available.', second.revision);
      expect(
        (yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'})).statuses[0].reason,
      ).toBe('active');
      yield* idleRun(f, 20);
      const next = yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, project: 'fixture'});
      expect(next.families[0].previousHead).toEqual({memoryId: v2.metadata.memoryId, uri: v2.uri});
      yield* runWorkflowLineageRepair(f.config, {callerCwd: f.repo, apply: true, intent: next.intentHash});
      const v3 = (yield* corpus(f)).get('workflow-feature-lineage-v3')!;
      expect(memoryIdFromIdentityAlias(v3.metadata.relations![0].uri)).toBe(v2.metadata.memoryId);
      const recalledLast = yield* recalled(f);
      expect(recalledLast).not.toContain(v1.uri);
      expect(recalledLast).not.toContain(v2.uri);
    }).pipe(run),
  );

  it('keeps every root history out of the current set, whatever the root order', () => {
    const record = (name: string, id: string, updatedAt: string, payload: object, references: readonly string[] = []) =>
      parseMemoryDocument(
        `${directory}/${name}.md`,
        EffectArray.join(
          [
            'MEMORY',
            'kind: durable',
            'status: active',
            'project: fixture',
            `topic: ${name}`,
            'source_agent_client: threadnote',
            `timestamp: ${updatedAt}`,
            `memory_id: ${id}`,
            `updated_at: ${updatedAt}`,
            ...EffectArray.map(references, target => `relation: references threadnote://memory/${target}`),
            'visibility: personal',
            '',
            `# ${name}`,
            '',
            `<!-- threadnote-authoring:v1 ${JSON.stringify(payload)} -->`,
            '',
          ],
          '\n',
        ),
      )!;
    const root = (kind: string, data: string, previous?: string) => ({
      format: 'threadnote-native-authoring-root',
      kind,
      featureId: 'x',
      data: {memoryId: data},
      documents: [],
      ...(previous === undefined ? {} : {previous: {memoryId: previous}}),
    });
    const data = {format: 'threadnote-native-authoring-data'};
    const old = '2026-01-01T00:00:00.000Z';
    // Like saved roots, each root references its own history child, and the plan root also references the spec root.
    const plan = record('workflow-x-plan', 'tn_plan', '2026-03-01T00:00:00.000Z', root('plan', 'tn_d2', 'tn_h2'), [
      'tn_spec',
      'tn_h2',
    ]);
    const others = [
      record('workflow-x-spec', 'tn_spec', '2026-02-01T00:00:00.000Z', root('spec', 'tn_d1', 'tn_h1'), ['tn_h1']),
      record('workflow-x-history', 'tn_h1', old, root('spec', 'tn_d0')),
      record('workflow-x-history-v2', 'tn_h2', old, root('plan', 'tn_d3')),
      record('workflow-x-source', 'tn_d0', old, data),
      record('workflow-x-source-v2', 'tn_d1', old, data),
      record('workflow-x-source-v3', 'tn_d2', old, data),
      record('workflow-x-source-v4', 'tn_d3', old, data),
    ];
    const plans = EffectArray.map(
      [
        [plan, ...others],
        [...others, plan],
      ],
      records =>
        planLineageProject('fixture', records, () => ({status: 'eligible', reason: 'closed'}), [
          'workflow-x-lineage-v4',
        ]),
    );
    expect(plans[0]).toEqual(plans[1]);
    const [family] = plans[0].families;
    expect(EffectArray.map(family.lineages, lineage => lineage.name)).toEqual(['workflow-x-lineage-v5']);
    expect(EffectArray.map(family.lineages[0].members, member => member.memoryId).sort()).toEqual([
      'tn_d0',
      'tn_d3',
      'tn_h1',
      'tn_h2',
    ]);

    // The intent hash covers only the write plan.
    const hash = (records: readonly MemoryRecord[], status = (_family: string) => 'closed') =>
      lineageIntentHash(
        planLineageProject('fixture', records, name => {
          const reason = status(name);
          return {status: reason === 'active' ? 'skipped' : 'eligible', reason};
        }).families,
      );
    const all = [plan, ...others];
    const memberless = record('workflow-y-spec', 'tn_y', old, root('spec', 'tn_d1'));
    const skippedMember = record('workflow-y-source', 'tn_y0', old, data);
    const base = hash(all);
    expect(hash([...all, memberless])).toBe(base);
    expect(hash([...all, memberless, skippedMember], name => (name === 'workflow-y' ? 'active' : 'closed'))).toBe(base);
    expect(hash(all, () => 'merged')).not.toBe(base);
    expect(hash(EffectArray.filter(all, item => item.metadata.memoryId !== 'tn_d3'))).not.toBe(base);
    // A family whose project name maps to another directory is never written.
    expect(planLineageProject('other', all, () => ({status: 'eligible', reason: 'closed'}))).toEqual({
      families: [],
      statuses: [
        {project: 'other', family: 'workflow-x', status: 'skipped', reason: 'project-name-mismatch', memberCount: 0},
      ],
    });
  });

  it('classifies every family by the activity and delivery of its native runs', () => {
    const now = Date.parse('2026-12-09T00:00:00.000Z');
    const daysAgo = (days: number) => now - days * 86_400_000;
    const run = (changes: Partial<Parameters<typeof classifyLineageFamily>[0][number]> = {}) => ({
      project: 'fixture',
      family: 'workflow-x',
      pending: false,
      closed: false,
      onPrimary: false,
      locked: false,
      lastProgressAt: daysAgo(30),
      ...changes,
    });
    const classify = (...runs: ReturnType<typeof run>[]) => classifyLineageFamily(runs, now);
    expect(classify()).toEqual({status: 'eligible', reason: 'no-native-run'});
    expect(classify(run({lastProgressAt: daysAgo(13)}))).toEqual({status: 'skipped', reason: 'active'});
    expect(classify(run({locked: true}))).toEqual({status: 'skipped', reason: 'active'});
    expect(classify(run())).toEqual({status: 'eligible', reason: 'stale-30-days'});
    expect(classify(run({lastProgressAt: daysAgo(14)}))).toEqual({status: 'eligible', reason: 'stale-14-days'});
    // A delivery proven on the primary branch ends the run, even with fresh progress or a held lock.
    expect(classify(run({onPrimary: true, locked: true, lastProgressAt: daysAgo(1)}))).toEqual({
      status: 'eligible',
      reason: 'merged',
    });
    expect(classify(run({closed: true, lastProgressAt: daysAgo(1)}))).toEqual({status: 'eligible', reason: 'closed'});
    // A run with a save in flight is never closed or merged; it is active only with recent activity.
    expect(classify(run({pending: true, closed: true, lastProgressAt: daysAgo(1)}))).toEqual({
      status: 'skipped',
      reason: 'active',
    });
    expect(classify(run({pending: true, onPrimary: true, lastProgressAt: daysAgo(1)}))).toEqual({
      status: 'skipped',
      reason: 'active',
    });
    expect(classify(run({pending: true, closed: true}))).toEqual({status: 'eligible', reason: 'stale-30-days'});
    expect(classify(run({unreadable: true}))).toEqual({status: 'skipped', reason: 'active'});
    expect(classify(run({onPrimary: true}), run({lastProgressAt: daysAgo(2)}))).toEqual({
      status: 'skipped',
      reason: 'active',
    });
  });
});
