import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Option, Schema} from 'effect';
import {McpProtocol, McpTest} from 'effect/ai';
import {describe, expect, vi} from 'vitest';
import {NativePlanBusinessContentSchema} from '@threadnote/workflow-automations/authoring';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {EffectMcpServerAdapter} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {registerWorkflowTaskTool} from '../../src/mcp/server/workflow.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const mocks = vi.hoisted(() => ({runNativeTaskAction: vi.fn()}));
vi.mock('../../src/workflow_automation/task_actions.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/workflow_automation/task_actions.js')>()),
  runNativeTaskAction: mocks.runNativeTaskAction,
}));

const config = {
  account: 'local',
  agentContextHome: '/private',
  agentId: 'threadnote',
  manifestPath: '/manifest',
  user: 'tester',
} as RuntimeConfig;
const architecture = {summary: 'The cache keeps entries.', components: ['Cache store'], contracts: ['Fresh reads']};
const businessPlan = {
  title: 'Refresh cache entries',
  objective: 'Keep fresh cache entries available.',
  context: {
    codeRefs: ['src/cache.ts'],
    evidenceRefs: ['threadnote://user/tester/memories/durable/projects/threadnote/cache.md'],
    note: 'Reviewed in the current source.',
  },
  current: architecture,
  target: {...architecture, diagram: 'reader -> cache'},
  phases: [
    {
      id: 'refresh',
      title: 'Refresh entries',
      outcome: 'Fresh entries stay available.',
      dependsOn: [],
      affectedPaths: ['src/cache.ts'],
      newPaths: [],
      contracts: [],
      acceptance: [
        {id: 'fresh', criterion: 'A read returns the fresh entry.', verification: 'Unit test.', requirementIds: ['r1']},
      ],
      safeBoundary: 'Only the cache module changes.',
    },
  ],
  decisions: [
    {
      id: 'refresh-mode',
      question: 'How are entries refreshed?',
      selection: 'no-better-alternative',
      selected: 'Refresh on read.',
      alternatives: [],
      rationale: 'Reads already own the entry lifetime.',
      affectedPhases: ['refresh'],
      authority: 'orchestrator',
    },
  ],
  openQuestions: [],
  review: {required: true, reason: 'The read path changes.'},
};
const strictRuntimeDecode = Schema.decodeUnknownExit(NativePlanBusinessContentSchema, {onExcessProperty: 'error'});
const record = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));

const server = new EffectMcpServerAdapter('threadnote-test', '0.0.0', '');
registerWorkflowTaskTool(server, config);
const client = McpTest.makeClient(server.registrationLayer(), {protocols: [McpProtocol.v2025_11_25]});

describe('workflow_task_compact_expand input contract', () => {
  effectIt.effect('advertises the strict plan business document that the runtime decodes', () =>
    Effect.gen(function* () {
      const tool = Option.getOrUndefined(
        EffectArray.findFirst(
          (yield* (yield* client).listTools()).tools,
          candidate => candidate.name === 'workflow_task_compact_expand',
        ),
      );
      const document = record(record(tool?.inputSchema.properties).document);
      expect(document.additionalProperties).toBe(false);
      expect(document.required).toEqual([
        'title',
        'objective',
        'context',
        'current',
        'target',
        'phases',
        'decisions',
        'openQuestions',
        'review',
      ]);
      const properties = record(document.properties);
      expect(properties.kind).toBeUndefined();
      expect(record(record(properties.context).properties).codeRefs).toMatchObject({maxItems: 8});
      const current = record(properties.current);
      expect(current).toMatchObject({additionalProperties: false, required: ['summary', 'components', 'contracts']});
      expect(record(record(current.properties).components).items).toMatchObject({type: 'string', pattern: '\\S'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('passes an accepted business plan through unchanged', () =>
    Effect.gen(function* () {
      mocks.runNativeTaskAction.mockReset();
      mocks.runNativeTaskAction.mockImplementation((_config, request) => Effect.succeed({status: 'stub', request}));
      expect(strictRuntimeDecode(businessPlan)._tag).toBe('Success');
      const result = yield* (yield* client).callTool({
        name: 'workflow_task_compact_expand',
        arguments: {runId: 'run-1', callerCwd: '/repo', document: businessPlan},
      });
      expect(result.isError).not.toBe(true);
      expect(mocks.runNativeTaskAction).toHaveBeenCalledWith(config, {
        command: 'compact-expand',
        runId: 'run-1',
        callerCwd: '/repo',
        document: businessPlan,
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('reports every refused field in one response before the runtime runs', () =>
    Effect.gen(function* () {
      mocks.runNativeTaskAction.mockReset();
      const {title: _title, ...untitled} = businessPlan;
      const refused = {
        ...untitled,
        kind: 'plan',
        context: {...businessPlan.context, codeRefs: Array.from({length: 9}, (_, index) => `src/file-${index}.ts`)},
        current: {...architecture, components: ['  ']},
      };
      expect(strictRuntimeDecode(refused)._tag).toBe('Failure');
      const result = yield* (yield* client).callTool({
        name: 'workflow_task_compact_expand',
        arguments: {runId: 'run-1', callerCwd: '/repo', document: refused},
      });
      expect(result.isError).toBe(true);
      const {text} = yield* Schema.decodeUnknownEffect(Schema.Struct({text: Schema.String}))(result.content[0]);
      for (const path of [
        '["document"]["kind"]',
        '["document"]["title"]',
        '["document"]["context"]["codeRefs"]',
        '["document"]["current"]["components"][0]',
      ])
        expect(text).toContain(path);
      expect(mocks.runNativeTaskAction).not.toHaveBeenCalled();
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
