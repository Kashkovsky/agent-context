import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Option, Path, Schema, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {JSON_SCHEMA, load} from 'js-yaml';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {TEAM_MEMORY_TOOL_NAMES} from '@threadnote/threadnote/mcp/toolset';
import {
  gitTokenFileAgeSeconds,
  makeTeamMemoryMetrics,
  TEAM_MEMORY_METRIC_LABELS,
} from '@threadnote/threadnote/team_memory_server/metrics';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeTeamMemoryFixture, TEAM_MEMORY_IDENTITY_TOOL} from '../helpers/team-memory-server.js';

const PRIVATE_MARKER = 'private-project-marker';

const decodeAlertRules = Schema.decodeUnknownSync(
  Schema.Struct({
    groups: Schema.Array(
      Schema.Struct({
        rules: Schema.Array(
          Schema.Struct({
            alert: Schema.String,
            expr: Schema.String,
            for: Schema.String,
            labels: Schema.Record(Schema.String, Schema.String),
          }),
        ),
      }),
    ),
  }),
);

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

  effectIt.effect('the writer exports the age of the configured Git token file from its modification time', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-token-age-'});
      const file = path.join(directory, 'token');
      yield* fs.writeFileString(file, 'example-installation-token\n');
      const modified = Date.parse('2026-12-01T00:00:00.000Z');
      // A number is in seconds, as in Node `utimes`.
      yield* fs.utimes(file, modified / 1000, modified / 1000);
      yield* TestClock.setTime(modified + 600_000);
      const metrics = makeTeamMemoryMetrics();
      const gauges = {recallQueued: 0, recallRunning: 0, sessions: 0};

      const age = yield* gitTokenFileAgeSeconds(file);
      expect(age).toBe(600);
      expect(yield* metrics.scrape({...gauges, gitTokenFileAgeSeconds: age})).toContain(
        'threadnote_git_token_file_age_seconds 600',
      );
      yield* fs.remove(file);
      const missing = yield* gitTokenFileAgeSeconds(file);
      expect(missing).toBe(-1);
      expect(yield* metrics.scrape({...gauges, gitTokenFileAgeSeconds: missing})).toContain(
        'threadnote_git_token_file_age_seconds -1',
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a scrape exports the token failure and rebase conflict counters of each share at 0', () =>
    Effect.gen(function* () {
      const text = yield* makeTeamMemoryMetrics().scrape({
        recallQueued: 0,
        recallRunning: 0,
        sessions: 0,
        shares: [{share: 'docs', state: 'healthy', unpushedCommits: 0}],
      });
      expect(text).toContain('threadnote_share_push_token_failures_total{share="docs"} 0');
      expect(text).toContain('threadnote_share_rebase_conflicts_total{share="docs"} 0');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('each alert rule parses and uses only exported metrics, with its for duration and severity', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      // Every metric of the registry, after one update of each.
      const metrics = makeTeamMemoryMetrics();
      yield* metrics.httpRequest('mcp', 200);
      yield* metrics.toolCall('recall_context', 'ok', 0.1);
      yield* metrics.recallRejected;
      yield* metrics.recallFallback;
      yield* metrics.sessionExpired;
      yield* metrics.sessionRejected('cap');
      yield* metrics.updateWithoutHash;
      yield* metrics.memoryConflict;
      yield* metrics.sharePush('docs', 'ok');
      yield* metrics.shareTokenFailure('docs');
      yield* metrics.shareRebaseConflict('docs');
      yield* metrics.changeFeedUpload('ok');
      yield* metrics.snapshotPublish('ok');
      const text = yield* metrics.scrape({
        gitTokenFileAgeSeconds: 0,
        recallQueued: 0,
        recallRunning: 0,
        sessions: 0,
        shares: [{share: 'docs', state: 'healthy', unpushedCommits: 0}],
      });
      const exported = new Set(
        EffectArray.flatMap(EffectString.split('\n')(text), line => {
          const name = /^# TYPE (\S+) /u.exec(line)?.[1];
          return name === undefined ? [] : [name];
        }),
      );
      expect(exported.size).toBeGreaterThan(10);

      const document = decodeAlertRules(
        load(yield* fs.readFileString('deploy/team-memory/alerts.yaml'), {schema: JSON_SCHEMA}),
      );
      const rules = EffectArray.flatMap(document.groups, group => group.rules);
      // PromQL functions, aggregations, and keywords that the rules may use besides metric names.
      const promql = new Set(['absent', 'and', 'increase', 'max', 'min', 'or', 'sum', 'unless']);
      for (const rule of rules) {
        // Label matchers, ranges, strings, and grouping label lists hold no metric name.
        const names = EffectArray.map(
          EffectArray.fromIterable(
            EffectString.matchAll(/[A-Za-z_:][A-Za-z0-9_:]*/gu)(
              EffectString.replace(/\{[^}]*\}|\[[^\]]*\]|"[^"]*"|\b(?:by|without)\s*\([^)]*\)/gu, ' ')(rule.expr),
            ),
          ),
          match => match[0],
        );
        const metricNames = EffectArray.filter(names, name => !promql.has(name));
        expect(metricNames.length, rule.alert).toBeGreaterThan(0);
        for (const name of metricNames) expect(exported, `${rule.alert}: ${name}`).toContain(name);
        expect(['page', 'ticket', 'notice'], rule.alert).toContain(rule.labels.severity);
      }
      const byAlert = (alert: string) =>
        Option.getOrUndefined(EffectArray.findFirst(rules, rule => rule.alert === alert));
      expect(byAlert('ThreadnoteTeamMemoryShareStuck')).toMatchObject({
        expr: expect.stringContaining('threadnote_share_stuck'),
        for: '1m',
        labels: {severity: 'page'},
      });
      expect(byAlert('ThreadnoteTeamMemoryWriterDown')).toMatchObject({
        expr: expect.stringContaining('absent('),
        for: '2m',
        labels: {severity: 'page'},
      });
      expect(byAlert('ThreadnoteTeamMemoryTokenFailure')).toMatchObject({
        expr: expect.stringContaining('threadnote_share_push_token_failures_total[15m]'),
        for: '0m',
        labels: {severity: 'ticket'},
      });
      expect(byAlert('ThreadnoteTeamMemoryTokenFileOld')).toMatchObject({
        expr: expect.stringContaining('threadnote_git_token_file_age_seconds) > 2700'),
        for: '0m',
        labels: {severity: 'ticket'},
      });
      expect(byAlert('ThreadnoteTeamMemoryShareConflict')).toMatchObject({
        expr: expect.stringContaining('threadnote_share_rebase_conflicts_total'),
        labels: {severity: 'notice'},
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
