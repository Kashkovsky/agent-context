import {Effect, Fiber, Option} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {describe, expect, it} from 'vitest';
import {TestClock} from 'effect/testing';
import {
  countProgress,
  formatCodeGraphIndexProgressLine,
  makeCodeGraphHumanProgressSession,
  withCodeGraphProgressHeartbeat,
} from '@threadnote/graph/cli/progress';
import {makeCodeGraphEtaTracker, observeCodeGraphEta} from '@threadnote/graph/progress/eta';
import {renderCodeGraphBuildOwner} from '@threadnote/graph/status/render';
import type {CodeGraphProgress} from '@threadnote/graph/types';

type Scanning = Extract<CodeGraphProgress, {readonly phase: 'scanning'}>;

function scanning(overrides: Partial<Scanning>): CodeGraphProgress {
  const base: Scanning = {
    accepted: 0,
    completed: 0,
    excluded: 0,
    phase: 'scanning',
    skipped: 0,
    total: 0,
    unit: 'files',
  };
  return {...base, ...overrides};
}

describe('code graph index progress lines', () => {
  it('does not report an unknown total as complete', () => {
    expect(formatCodeGraphIndexProgressLine(scanning({}))).not.toContain('100%');
    expect(countProgress(0, 0)).not.toContain('%');
    expect(countProgress(5, 10)).toContain('(50%)');
  });

  it('names the files the scan set aside so later phase totals reconcile', () => {
    const line = formatCodeGraphIndexProgressLine(scanning({completed: 10, excluded: 3, skipped: 2, total: 100}));
    expect(line).toContain('2 skipped');
    expect(line).toContain('3 excluded');
  });
});

describe('code graph ETA stability', () => {
  it('keeps the displayed ETA within a factor of two between consecutive lines when throughput drops', () => {
    let tracker = makeCodeGraphEtaTracker();
    let completed = 0;
    const shown: Array<number | undefined> = [];
    for (let second = 1; second <= 160; second += 1) {
      completed += second <= 40 ? 100 : second <= 80 ? 3 : 100;
      const observed = observeCodeGraphEta(
        tracker,
        Option.some({basis: 'files', completed, phase: 'scanning', total: 20_000}),
        second * 1_000,
      );
      tracker = observed.tracker;
      shown.push(Option.getOrUndefined(observed.estimate)?.remainingMilliseconds);
    }
    let pairs = 0;
    for (let index = 1; index < shown.length; index += 1) {
      const previous = shown[index - 1];
      const current = shown[index];
      if (previous === undefined || current === undefined) continue;
      pairs += 1;
      expect(current).toBeLessThanOrEqual(previous * 2);
      expect(current).toBeGreaterThanOrEqual(previous / 2 - 1_000);
    }
    expect(pairs).toBeGreaterThan(20);
  });
});

describe('code graph silent-phase heartbeat', () => {
  effectIt.effect('repeats the last line while a phase is silent and stays quiet once progress resumes', () =>
    Effect.gen(function* () {
      const session = yield* makeCodeGraphHumanProgressSession();
      yield* session.format({completed: 100, phase: 'materializing', reused: 0, total: 100, unit: 'files'});
      expect(yield* session.heartbeat(30_000)).toBeUndefined();
      yield* TestClock.adjust(31_000);
      const line = yield* session.heartbeat(30_000);
      expect(line).toContain('Materializing');
      expect(line).toContain('still working');
      yield* session.format({phase: 'resolving', subphase: 'references'});
      expect(yield* session.heartbeat(30_000)).toBeUndefined();
    }),
  );

  effectIt.effect('emits heartbeat lines during a long silent effect and returns its result', () =>
    Effect.gen(function* () {
      const session = yield* makeCodeGraphHumanProgressSession();
      yield* session.format({completed: 100, phase: 'materializing', reused: 0, total: 100, unit: 'files'});
      const lines: string[] = [];
      const fiber = yield* withCodeGraphProgressHeartbeat(
        session,
        line => Effect.sync(() => void lines.push(line)),
        Effect.sleep(100_000).pipe(Effect.as('done')),
        30_000,
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(100_000);
      expect(yield* Fiber.join(fiber)).toBe('done');
      expect(lines.length).toBeGreaterThanOrEqual(2);
    }),
  );
});

describe('code graph status owner line', () => {
  function status(liveness: string) {
    return {
      observation: {heartbeatAgeMilliseconds: 13_000, liveness},
      owner: {processId: 36_778, runtimeVersion: '1.3.14'},
    };
  }

  it('names the owner only while the build can still be running', () => {
    expect(renderCodeGraphBuildOwner(status('active'))).toContain('PID 36778');
    expect(renderCodeGraphBuildOwner(status('stalled'))).toContain('PID 36778');
    for (const finished of ['completed', 'failed', 'abandoned']) {
      expect(renderCodeGraphBuildOwner(status(finished))).toBeUndefined();
    }
  });
});
