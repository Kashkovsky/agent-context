import {it as effectIt} from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import * as BunHttpClient from '@effect/platform-bun/BunHttpClient';
import {
  Array as EffectArray,
  Clock,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Ref,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, it} from 'vitest';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {LocalModelRuntime} from '@threadnote/inference/engine/local-model-runtime';
import {SystemInfo} from '@threadnote/platform/system';
import {
  CORPUS_MAX_PACKET_BYTES,
  corpusWorkerGrammar,
  type CorpusEvidence,
} from '../../src/memory/context/corpus_contract.js';
import type {CorpusCase, CorpusRecord} from '../../src/memory/context/corpus_inventory.js';
import {
  corpusGrantAllows,
  corpusCodeGrantAllows,
  corpusJudgmentProvider,
  corpusWorkerPacket,
  interleaveCorpusReviewCases,
  judgeCorpusCase,
  runCorpusReviewJobs,
  splitCorpusEvidence,
  validateCorpusDecision,
  type CorpusJudgmentProvider,
  type CorpusCommittedSource,
} from '../../src/memory/context/corpus_judgment.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const revision = EffectString.repeat(64)('a');
const uri = 'threadnote://user/local/memories/durable/projects/demo/demo.md';
const record: CorpusRecord = {
  title: 'Demo',
  project: 'demo',
  topic: 'demo',
  uri,
  contentHash: revision,
  bodyHash: revision,
  evidenceHash: revision,
  kind: 'durable',
  status: 'active',
  protected: false,
  bodyBytes: 20,
  documentBytes: 160,
};
const fragment: CorpusEvidence = {id: 'e-one', uri, revision, content: 'The feature has one verified state.'};
const candidate: CorpusCase = {id: 'case-one', kind: 'size', revision, uris: [uri]};
const workerDecision = {
  action: 'keep',
  support: [],
  rationale: 'Retain the current text.',
};
const decision = (caseId: string) => ({
  ...workerDecision,
  caseId,
  evidenceRevision: revision,
});

const grant = {version: 1 as const, endpoint: 'https://example.test/v1', model: 'cheap', scopes: [{project: 'demo'}]};

describe('bounded corpus judgment', () => {
  it('gives each review case type a turn before a citation backlog consumes the budget', () => {
    const changed = Array.from({length: 20}, (_, index) => ({
      ...candidate,
      id: `citation-${index}`,
      kind: 'health' as const,
      category: 'citation-changed',
    }));
    const otherCases: CorpusCase[] = [
      {...candidate, id: 'size', kind: 'size'},
      {...candidate, id: 'overlap-first', kind: 'overlap'},
      {...candidate, id: 'overlap-second', kind: 'overlap'},
      {...candidate, id: 'contradiction', kind: 'health', category: 'semantic-contradiction'},
      {...candidate, id: 'publish', kind: 'publish'},
      {...candidate, id: 'duplicate', kind: 'duplicate'},
    ];
    const ordered = EffectArray.map([...interleaveCorpusReviewCases([...changed, ...otherCases])], item => item.id);
    expect(ordered.slice(0, 7)).toEqual([
      'overlap-first',
      'contradiction',
      'publish',
      'size',
      'citation-0',
      'overlap-second',
      'citation-1',
    ]);
    expect(ordered.slice(7)).toEqual(EffectArray.map(changed.slice(2), item => item.id));
  });

  it('allows publication proposals with or without edits in the local grammar', () => {
    const {oneOf} = corpusWorkerGrammar(['defer', 'propose-publication'], [fragment.id]);
    expect(oneOf).toHaveLength(2);
    expect(oneOf[0].properties.action.enum).toEqual(['defer', 'propose-publication']);
    expect(oneOf[0].required).not.toContain('sectionEdits');
    expect(oneOf[1].properties.action.enum).toEqual(['propose-publication']);
    expect(oneOf[1].required).toContain('sectionEdits');
  });

  it('accepts only grounded section operations from the selected revision', () => {
    const rewrite = {
      ...decision(candidate.id),
      action: 'rewrite',
      support: [fragment.id],
      sectionEdits: [
        {selector: 'State', markdown: '## State\n\nThe feature has one verified state.', support: [fragment.id]},
      ],
    };
    expect(validateCorpusDecision(candidate, [fragment], rewrite)).toEqual(rewrite);
    expect(validateCorpusDecision(candidate, [fragment], {...rewrite, extra: true})).toBeUndefined();
    expect(
      validateCorpusDecision(candidate, [fragment], {...rewrite, evidenceRevision: EffectString.repeat(64)('b')}),
    ).toBeUndefined();
    expect(
      validateCorpusDecision(candidate, [fragment], {
        ...rewrite,
        sectionEdits: [{...rewrite.sectionEdits[0], support: ['invented']}],
      }),
    ).toBeUndefined();
  });

  it('keeps evidence packets bounded and omits local resource identifiers', () => {
    const evidence = Array.from({length: 16}, (_, index) => ({
      ...fragment,
      id: `e-${index}`,
      content: EffectString.repeat(2_048)('é'),
    }));
    const {packet} = corpusWorkerPacket(candidate, evidence);
    const wire = JSON.stringify(packet);
    expect(Buffer.byteLength(wire)).toBeLessThan(CORPUS_MAX_PACKET_BYTES);
    expect(packet.evidence.length).toBeGreaterThan(0);
    expect(wire).not.toContain(uri);
    expect(wire).not.toContain(candidate.id);
    expect(wire).not.toContain(candidate.revision);
  });

  it('gives the worker a case category and groups excerpts by private packet ordinals', () => {
    const otherUri = 'threadnote://user/local/memories/durable/projects/demo/other.md';
    const {packet} = corpusWorkerPacket(
      {...candidate, kind: 'health', category: 'semantic-contradiction', uris: [uri, otherUri]},
      [fragment, {...fragment, id: 'e-two'}, {...fragment, id: 'e-three', uri: otherUri}],
    );
    expect(packet).toMatchObject({
      kind: 'health',
      category: 'semantic-contradiction',
      evidence: [
        {id: 'e-one', source: 1},
        {id: 'e-three', source: 2},
        {id: 'e-two', source: 1},
      ],
    });
    expect(JSON.stringify(packet)).not.toContain(otherUri);
  });

  effectIt.effect('makes zero requests when endpoint, model, or data scope lacks authority', () =>
    Effect.gen(function* () {
      const requests = yield* Ref.make(0);
      const routes = [
        {endpoint: 'https://example.test/v1', model: 'cheap', records: [record], grant: undefined},
        {endpoint: 'https://other.test/v1', model: 'cheap', records: [record], grant},
        {endpoint: 'https://example.test/elsewhere', model: 'cheap', records: [record], grant},
        {endpoint: 'https://example.test/v1', model: 'other', records: [record], grant},
        {endpoint: 'https://example.test/v1', model: 'cheap', records: [{...record, sharedTeam: 'team-a'}], grant},
      ];
      const now = yield* Clock.currentTimeMillis;
      for (const route of routes) {
        const provider: CorpusJudgmentProvider = {
          model: route.model,
          concurrency: 3,
          allowed: records => corpusGrantAllows(route.grant, route, records),
          judge: () => Ref.update(requests, n => n + 1).pipe(Effect.as({value: workerDecision})),
        };
        expect((yield* judgeCorpusCase(provider, candidate, route.records, [fragment], now + 1_000)).status).toBe(
          'failed',
        );
      }
      expect(yield* Ref.get(requests)).toBe(0);
      expect(corpusGrantAllows(grant, {endpoint: 'https://example.test/v1/', model: 'cheap'}, [record])).toBe(true);
    }),
  );

  effectIt.effect('runs independent decisions in three slots and does not dispatch after the deadline', () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const outcomes: string[] = [];
      const provider: CorpusJudgmentProvider = {
        model: 'fixture',
        concurrency: 3,
        allowed: () => true,
        judge: () =>
          Ref.update(calls, n => n + 1).pipe(Effect.andThen(Effect.sleep(25)), Effect.as({value: workerDecision})),
      };
      const now = yield* Clock.currentTimeMillis;
      const jobs = Array.from({length: 6}, (_, index) => ({provider, candidate: {...candidate, id: `case-${index}`}}));
      const work = runCorpusReviewJobs(jobs, job =>
        judgeCorpusCase(job.provider, job.candidate, [record], [fragment], now + 20).pipe(
          Effect.tap(result => Effect.sync(() => outcomes.push(result.status))),
          Effect.asVoid,
        ),
      );
      const task = yield* work.pipe(Effect.forkScoped);
      yield* TestClock.adjust(20);
      yield* Fiber.join(task);
      expect(yield* Ref.get(calls)).toBe(3);
      expect(outcomes).toEqual(Array.from({length: 6}, () => 'timed-out'));
    }),
  );

  effectIt.effect('keeps global slots available when local work waits for its serial slot', () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const started = yield* Ref.make({local: 0, remote: 0});
      const local: CorpusJudgmentProvider = {
        model: 'local',
        concurrency: 1,
        allowed: () => true,
        judge: () => Effect.die('unused'),
      };
      const remote: CorpusJudgmentProvider = {...local, model: 'remote', concurrency: 3};
      const jobs = [{provider: local}, {provider: local}, {provider: local}, {provider: remote}, {provider: remote}];
      const task = yield* runCorpusReviewJobs(jobs, job =>
        Ref.update(started, current =>
          job.provider === local ? {...current, local: current.local + 1} : {...current, remote: current.remote + 1},
        ).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(1);
      expect(yield* Ref.get(started)).toEqual({local: 1, remote: 2});
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(task);
      expect(yield* Ref.get(started)).toEqual({local: 3, remote: 2});
    }),
  );

  effectIt.effect('dispatches through the production provider only with a grant and refuses redirects', () =>
    Effect.gen(function* () {
      let calls = 0;
      let redirected = 0;
      let redirect = false;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: request => {
              const path = new URL(request.url).pathname;
              if (path === '/redirected') {
                redirected++;
                return new Response('Unexpected redirect target.', {status: 500});
              }
              calls++;
              expect(path).toBe('/v1/chat/completions');
              expect(request.headers.get('authorization')).toBe('Bearer local-test-key');
              if (redirect) return Response.redirect(new URL('/redirected', request.url), 307);
              return Response.json({
                id: 'chatcmpl-corpus-fixture',
                object: 'chat.completion',
                created: 1,
                model: 'cheap',
                choices: [
                  {
                    index: 0,
                    message: {role: 'assistant', content: JSON.stringify(workerDecision)},
                    finish_reason: 'stop',
                  },
                ],
                usage: {prompt_tokens: 17, completion_tokens: 19, total_tokens: 36},
              });
            },
          }),
        ),
        server => Effect.promise(() => server.stop(true)),
      );
      const fs = yield* FileSystem.FileSystem;
      const system = yield* SystemInfo;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-corpus-provider-'});
      const endpoint = `https://127.0.0.1:${server.port}/v1`;
      const config = {agentId: 'test', account: 'local', user: 'local', agentContextHome: home, manifestPath: ''};
      const testFetch: typeof fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(input instanceof Request ? input.url : input);
          expect(url.origin).toBe(new URL(endpoint).origin);
          // Keep the real fetch redirect behavior. Only change the fixture's transport scheme.
          url.protocol = 'http:';
          return fetch(url, init);
        },
        {preconnect: fetch.preconnect},
      );
      yield* Effect.gen(function* () {
        const noGrant = yield* corpusJudgmentProvider(config);
        expect(noGrant.remote).toBeUndefined();
        expect(calls).toBe(0);
        const selected = yield* corpusJudgmentProvider(config, {...grant, endpoint});
        expect(selected.remote).toBeDefined();
        if (!selected.remote) return yield* Effect.die('Expected the authorized production provider.');
        const now = yield* Clock.currentTimeMillis;
        expect(yield* judgeCorpusCase(selected.remote, candidate, [record], [fragment], now + 10_000)).toMatchObject({
          status: 'decided',
          inputTokens: 17,
          outputTokens: 19,
          decision: {caseId: candidate.id, evidenceRevision: candidate.revision},
        });
        redirect = true;
        expect((yield* judgeCorpusCase(selected.remote, candidate, [record], [fragment], now + 10_000)).status).toBe(
          'failed',
        );
        expect(calls).toBe(2);
        expect(redirected).toBe(0);
      }).pipe(
        Effect.provideService(BunHttpClient.Fetch, testFetch),
        Effect.provideService(SystemInfo, {
          ...system,
          environment: () => ({
            THREADNOTE_MODEL_SETUP: 'off',
            THREADNOTE_EFFECT_AI: '1',
            THREADNOTE_EFFECT_AI_API_URL: endpoint,
            THREADNOTE_EFFECT_AI_MODEL: 'cheap',
            THREADNOTE_EFFECT_AI_API_KEY: 'local-test-key',
          }),
        }),
      );
    }).pipe(
      TestClock.withLive,
      provideTestLayer(
        Layer.mergeAll(
          TestSystemInfoLayer,
          BunServices.layer,
          Layer.mock(LocalModelCatalog, {}),
          Layer.mock(LocalModelStore, {path: () => ''}),
          Layer.mock(LocalModelRuntime, {}),
        ),
      ),
    ),
  );
});

it('prefers complete sentences and preserves exact adjacent UTF-8 byte offsets', () => {
  const first = `The first claim ${EffectString.repeat(3_980)('a')} ends.`;
  const second = `The next verified claim includes ${EffectString.repeat(2_800)('é')} and ends.`;
  const input = `${first} ${second}`;
  const parts = splitCorpusEvidence(input, {uri, revision});
  expect(parts[0]).toMatchObject({fromByte: 0, content: first});
  expect(parts[1]?.fromByte).toBe(Buffer.byteLength(first));
  let offset = 0;
  let recovered = '';
  for (const part of parts) {
    expect(part.fromByte).toBe(offset);
    offset += Buffer.byteLength(part.content);
    recovered += part.content;
  }
  expect(recovered).toBe(input);
});

effectIt.effect('keeps local code out of team packets without a separate exact code grant', () =>
  Effect.gen(function* () {
    const requests = yield* Ref.make<readonly string[]>([]);
    const source: CorpusCommittedSource = {
      project: 'primary',
      repositoryId: 'repo-a',
      path: 'src/private-code.ts',
      commit: 'pinned-main',
      evidence: [{...fragment, id: 'e-code', kind: 'code', content: 'LOCAL-PRIMARY-CODE'}],
    };
    const route = {endpoint: grant.endpoint, model: grant.model};
    const teamRecord = {...record, sharedTeam: 'team-a'};
    const teamGrant = {...grant, scopes: [{project: 'demo', team: 'team-a'}]};
    const codeCase = {...candidate, sourcePath: source.path};
    const now = yield* Clock.currentTimeMillis;
    const provider = (
      permission: typeof teamGrant & {codeScopes?: readonly {project: string; repositoryId: string}[]},
    ): CorpusJudgmentProvider => ({
      model: route.model,
      concurrency: 3,
      allowed: records => corpusGrantAllows(permission, route, records),
      allowsCode: pinned => corpusCodeGrantAllows(permission, route, pinned),
      judge: packet =>
        Ref.update(requests, values => [...values, JSON.stringify(packet)]).pipe(Effect.as({value: workerDecision})),
    });
    for (const permission of [
      teamGrant,
      {...teamGrant, codeScopes: [{project: 'demo', repositoryId: source.repositoryId}]},
      {...teamGrant, codeScopes: [{project: source.project, repositoryId: 'repo-b'}]},
    ]) {
      const result = yield* judgeCorpusCase(
        provider(permission),
        codeCase,
        [teamRecord],
        [fragment],
        now + 1_000,
        source,
      );
      expect(result.status).toBe('failed');
    }
    expect(yield* Ref.get(requests)).toEqual([]);
    yield* judgeCorpusCase(
      provider(teamGrant),
      candidate,
      [teamRecord],
      [fragment, ...source.evidence],
      now + 1_000,
      source,
    );
    const captured = yield* Ref.get(requests);
    expect(captured[0]).not.toContain(source.path);
    expect(captured[0]).not.toContain(source.commit);
    expect(captured[0]).not.toContain('LOCAL-PRIMARY-CODE');
    const exact = {...teamGrant, codeScopes: [{project: source.project, repositoryId: source.repositoryId}]};
    expect(
      (yield* judgeCorpusCase(provider(exact), codeCase, [teamRecord], [fragment], now + 1_000, source)).status,
    ).toBe('decided');
    expect((yield* Ref.get(requests))[1]).toContain('LOCAL-PRIMARY-CODE');
  }),
);
