const OBSERVED_WAIT_STEP_MILLISECONDS = 10;
const OBSERVED_WAIT_WALL_LIMIT_FACTOR = 6;

/**
 * Whether `promise` resolves within `milliseconds` of wait that this event loop actually observed. Each step counts
 * its real length, but at most two steps, so a stalled loop on a loaded host does not use up the budget before the
 * callbacks that settle the promise can run, and an unstalled wait matches the wall clock. Repeated stalls still end
 * at six times the budget of wall time. A rejected promise, or a budget that is not positive, counts as not completed.
 */
export async function completesWithinObservedWait(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
  const settled = promise.then(
    () => true,
    () => false,
  );
  const wallLimit = performance.now() + OBSERVED_WAIT_WALL_LIMIT_FACTOR * milliseconds;
  let waited = 0;
  while (waited < milliseconds && performance.now() < wallLimit) {
    const stepStart = performance.now();
    const step = Promise.withResolvers<undefined>();
    const timer = setTimeout(
      () => step.resolve(undefined),
      Math.min(OBSERVED_WAIT_STEP_MILLISECONDS, milliseconds - waited),
    );
    // `settled` always resolves to a boolean, so `undefined` means that the step ended first.
    const outcome = await Promise.race([settled, step.promise]);
    clearTimeout(timer);
    if (outcome !== undefined) return outcome;
    waited += Math.min(performance.now() - stepStart, 2 * OBSERVED_WAIT_STEP_MILLISECONDS);
  }
  return false;
}
