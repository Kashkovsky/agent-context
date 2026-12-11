import {describe, expect, it} from 'vitest';
import {completesWithinObservedWait} from '../../src/parser_worker_wait.js';

const stall = (milliseconds: number) => {
  const until = performance.now() + milliseconds;
  while (performance.now() < until);
};

describe('observed parser worker wait', () => {
  it('does not spend the budget while the event loop stalls', async () => {
    // The loop stalls for three budgets; the promise settles soon after the stall ends.
    setTimeout(() => stall(300), 1);
    const settled = new Promise(resolve => setTimeout(resolve, 320));
    expect(await completesWithinObservedWait(settled, 100)).toBe(true);
  });

  it('reports a promise that does not settle within the budget or rejects', async () => {
    expect(await completesWithinObservedWait(new Promise(() => undefined), 50)).toBe(false);
    expect(await completesWithinObservedWait(Promise.reject(new Error('failed')), 50)).toBe(false);
  });
});
