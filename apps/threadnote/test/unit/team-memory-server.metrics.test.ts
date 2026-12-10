import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, String as EffectString} from 'effect';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {TEAM_MEMORY_TOOL_NAMES} from '@threadnote/threadnote/mcp/toolset';
import {TEAM_MEMORY_METRIC_LABELS} from '@threadnote/threadnote/team_memory_server/metrics';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeTeamMemoryFixture, TEAM_MEMORY_IDENTITY_TOOL} from '../helpers/team-memory-server.js';

const PRIVATE_MARKER = 'private-project-marker';

const ALLOWED_VALUES: Readonly<Record<string, (value: string) => boolean>> = {
  le: value => value === '+Inf' || Number.isFinite(Number(value)),
  reason: value => ['cap', 'queue-full'].includes(value),
  result: value => ['busy', 'deadline', 'error', 'ok'].includes(value),
  route: value => ['health', 'mcp', 'metrics', 'other'].includes(value),
  status_class: value => /^[1-5]xx$/u.test(value),
  tool: value => [...TEAM_MEMORY_TOOL_NAMES, 'other'].includes(value),
};

describe('team memory server metrics', () => {
  effectIt.effect('exposes request, recall and resource metrics with only allowlisted labels', () =>
    Effect.gen(function* () {
      const fixture = yield* makeTeamMemoryFixture();
      yield* fixture.request({path: '/healthz', token: null});
      yield* fixture.request({path: `/mcp?project=${PRIVATE_MARKER}`, token: null});
      yield* fixture.request({path: `/memories/shared/docs/${PRIVATE_MARKER}.md`});
      yield* fixture.initialize();
      yield* fixture.stateless(
        'tools/call',
        {arguments: {}, name: TEAM_MEMORY_IDENTITY_TOOL},
        TEAM_MEMORY_IDENTITY_TOOL,
      );

      const scraped = yield* fixture.request({path: '/metrics'});
      expect(scraped.status).toBe(200);
      expect(scraped.headers.get('content-type')).toContain('text/plain');
      const text = scraped.body;
      for (const name of [
        'threadnote_http_requests_total',
        'threadnote_tool_calls_total',
        'threadnote_tool_call_duration_seconds',
        'threadnote_recall_running',
        'threadnote_recall_queued',
        'threadnote_mcp_sessions',
        'threadnote_process_resident_memory_bytes',
        'threadnote_process_heap_used_bytes',
      ])
        expect(text).toContain(`# TYPE ${name} `);
      expect(text).toContain('threadnote_mcp_sessions 1');
      expect(text).toContain('threadnote_tool_calls_total{result="ok",tool="other"} 1');
      expect(text).not.toContain(PRIVATE_MARKER);
      expect(text).not.toContain('memories/');

      const series = EffectArray.filter(
        EffectString.split('\n')(text),
        line => line.length > 0 && !EffectString.startsWith('#')(line),
      );
      expect(series.length).toBeGreaterThan(0);
      for (const line of series) {
        const labels = /\{(?<labels>[^}]*)\}/u.exec(line)?.groups?.labels;
        if (labels === undefined) continue;
        for (const pair of EffectString.split(',')(labels)) {
          const [name, quoted = ''] = EffectString.split('=')(pair);
          const value = EffectString.slice(1, -1)(quoted);
          expect(TEAM_MEMORY_METRIC_LABELS, line).toContain(name);
          expect(ALLOWED_VALUES[name]?.(value), line).toBe(true);
        }
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
