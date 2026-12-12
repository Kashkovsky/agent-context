// Metrics and the task-clustered bootstrap of protocol sections 6 and 8. Pure functions, so they are unit-tested.
import {sha256Hex, type Arm} from './common.ts';

export interface RunRow {
  readonly taskId: string;
  readonly arm: Arm;
  readonly tokens: number;
  readonly wallMs: number;
  readonly costUsd: number | null;
  readonly verified: boolean;
}

export interface ArmTotals {
  runs: number;
  completions: number;
  tokens: number;
  wallMs: number;
  costUsd: number | null;
}

/** Sums the runs of one arm; each task counts `weights.get(task)` times (1 when no weights are given). */
export function armTotals(rows: readonly RunRow[], arm: Arm, weights?: ReadonlyMap<string, number>): ArmTotals {
  const totals: ArmTotals = {runs: 0, completions: 0, tokens: 0, wallMs: 0, costUsd: 0};
  for (const row of rows) {
    if (row.arm !== arm) continue;
    const weight = weights === undefined ? 1 : (weights.get(row.taskId) ?? 0);
    if (weight === 0) continue;
    totals.runs += weight;
    totals.completions += row.verified ? weight : 0;
    totals.tokens += row.tokens * weight;
    totals.wallMs += row.wallMs * weight;
    totals.costUsd = totals.costUsd === null || row.costUsd === null ? null : totals.costUsd + row.costUsd * weight;
  }
  return totals;
}

/** A total per verified completion (section 6.1); infinite when no run is verified. */
export function perCompletion(total: number, completions: number): number {
  return completions === 0 ? Number.POSITIVE_INFINITY : total / completions;
}

/** Threadnote over bare. Undefined (NaN) when both arms have no verified completion. */
export function ratio(threadnote: number, bare: number): number {
  if (!Number.isFinite(threadnote) && !Number.isFinite(bare)) return Number.NaN;
  if (bare === 0) return threadnote === 0 ? 1 : Number.POSITIVE_INFINITY;
  return threadnote / bare;
}

export interface Effects {
  readonly tokensRatio: number;
  readonly wallRatio: number;
  readonly costRatio: number | null;
  readonly rateDifference: number;
}

export function effects(rows: readonly RunRow[], weights?: ReadonlyMap<string, number>): Effects {
  const t = armTotals(rows, 'threadnote', weights);
  const b = armTotals(rows, 'bare', weights);
  const rate = (a: ArmTotals) => (a.runs === 0 ? Number.NaN : a.completions / a.runs);
  return {
    tokensRatio: ratio(perCompletion(t.tokens, t.completions), perCompletion(b.tokens, b.completions)),
    wallRatio: ratio(perCompletion(t.wallMs, t.completions), perCompletion(b.wallMs, b.completions)),
    costRatio:
      t.costUsd === null || b.costUsd === null
        ? null
        : ratio(perCompletion(t.costUsd, t.completions), perCompletion(b.costUsd, b.completions)),
    rateDifference: rate(t) - rate(b),
  };
}

/** A small seeded generator (sfc32), seeded from SHA-256 of a text seed, so the intervals are reproducible. */
export function generator(seed: string): () => number {
  const hex = sha256Hex(seed);
  let [a, b, c, d] = [0, 8, 16, 24].map(i => Number.parseInt(hex.slice(i, i + 8), 16) >>> 0);
  return () => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
}

/** Quantile with linear interpolation between order statistics (type 7). Infinite values sort to the end. */
export function quantile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const h = (sorted.length - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  if (lo === hi || sorted[lo] === sorted[hi]) return sorted[lo];
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

export interface Interval {
  readonly estimate: number;
  readonly lower: number;
  readonly upper: number;
  /** Resamples where the statistic was undefined (no completion in both arms); they are left out. */
  readonly undefinedResamples: number;
}

/**
 * Percentile bootstrap clustered by task (section 8): each resample draws tasks with replacement and keeps all runs
 * of both arms of a drawn task.
 */
export function clusteredBootstrap(
  rows: readonly RunRow[],
  statistic: (weights?: ReadonlyMap<string, number>) => number,
  options: {resamples: number; seed: string; level?: number},
): Interval {
  const tasks = [...new Set(rows.map(r => r.taskId))].sort();
  const random = generator(options.seed);
  const values: number[] = [];
  let undefinedResamples = 0;
  for (let i = 0; i < options.resamples; i += 1) {
    const weights = new Map<string, number>();
    for (let j = 0; j < tasks.length; j += 1) {
      const task = tasks[Math.floor(random() * tasks.length)];
      weights.set(task, (weights.get(task) ?? 0) + 1);
    }
    const value = statistic(weights);
    if (Number.isNaN(value)) undefinedResamples += 1;
    else values.push(value);
  }
  values.sort((x, y) => x - y);
  const alpha = (1 - (options.level ?? 0.95)) / 2;
  return {
    estimate: statistic(),
    lower: quantile(values, alpha),
    upper: quantile(values, 1 - alpha),
    undefinedResamples,
  };
}
