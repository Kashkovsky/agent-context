import {describe, expect, test} from 'bun:test';
import {armTotals, clusteredBootstrap, effects, generator, quantile, ratio, type RunRow} from '../lib/stats.ts';

const row = (taskId: string, arm: 'bare' | 'threadnote', tokens: number, verified: boolean, wallMs = 1000): RunRow => ({
  taskId,
  arm,
  tokens,
  wallMs,
  costUsd: tokens / 1e6,
  verified,
});

describe('metrics (protocol 6.1 and 8)', () => {
  const rows = [
    row('a', 'bare', 100, true),
    row('a', 'bare', 300, false),
    row('a', 'threadnote', 100, true),
    row('a', 'threadnote', 100, true),
    row('b', 'bare', 200, true),
    row('b', 'threadnote', 50, false),
  ];

  test('failed runs count in the numerator of tokens per completion', () => {
    expect(armTotals(rows, 'bare')).toMatchObject({runs: 3, completions: 2, tokens: 600});
    const e = effects(rows);
    // Threadnote: 250 tokens / 2 completions = 125; bare: 600 / 2 = 300.
    expect(e.tokensRatio).toBeCloseTo(125 / 300);
    expect(e.rateDifference).toBeCloseTo(2 / 3 - 2 / 3);
  });

  test('task weights repeat all runs of a drawn task', () => {
    const weights = new Map([['b', 2]]);
    expect(armTotals(rows, 'bare', weights)).toMatchObject({runs: 2, completions: 2, tokens: 400});
    expect(effects(rows, weights).tokensRatio).toBe(Number.POSITIVE_INFINITY);
  });

  test('a ratio is undefined when neither arm completes', () => {
    expect(ratio(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBeNaN();
    expect(ratio(Number.POSITIVE_INFINITY, 10)).toBe(Number.POSITIVE_INFINITY);
  });

  test('quantiles interpolate between order statistics', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.025)).toBeCloseTo(1.075);
    expect(quantile([1, Number.POSITIVE_INFINITY], 1)).toBe(Number.POSITIVE_INFINITY);
  });

  test('the bootstrap is reproducible from its seed and collapses when tasks are identical', () => {
    const same = ['a', 'b', 'c'].flatMap(t => [row(t, 'bare', 200, true), row(t, 'threadnote', 100, true)]);
    const i = clusteredBootstrap(same, w => effects(same, w).tokensRatio, {resamples: 500, seed: 's'});
    expect(i).toEqual({estimate: 0.5, lower: 0.5, upper: 0.5, undefinedResamples: 0});
    const varied = [...rows, row('c', 'bare', 400, true), row('c', 'threadnote', 100, true)];
    const statistic = (w?: ReadonlyMap<string, number>) => effects(varied, w).tokensRatio;
    const first = clusteredBootstrap(varied, statistic, {resamples: 1000, seed: 'x'});
    expect(clusteredBootstrap(varied, statistic, {resamples: 1000, seed: 'x'})).toEqual(first);
    expect(first.lower).toBeLessThanOrEqual(first.estimate);
    expect(first.upper).toBeGreaterThanOrEqual(first.estimate);
  });

  test('the generator is uniform enough for resampling', () => {
    const random = generator('seed');
    const draws = Array.from({length: 20000}, random);
    const mean = draws.reduce((s, x) => s + x, 0) / draws.length;
    expect(mean).toBeGreaterThan(0.48);
    expect(mean).toBeLessThan(0.52);
    expect(Math.min(...draws)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...draws)).toBeLessThan(1);
  });
});
