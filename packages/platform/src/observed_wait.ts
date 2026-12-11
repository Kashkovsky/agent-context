const OBSERVED_WAIT_STEP_MILLISECONDS = 10;
const OBSERVED_WAIT_WALL_LIMIT_FACTOR = 6;

/**
 * Whether `promise` resolves within `milliseconds` of wait that this event loop actually observed. Each step counts
 * its nominal length, so a stalled loop on a loaded host does not use up the budget before the callbacks that settle
 * the promise can run. Repeated stalls still end at six times the budget of wall time. A rejected promise counts as
 * not completed.
 */
export async function completesWithinObservedWait(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
  const settled = promise.then(
    () => true,
    () => false,
  );
  const wallLimit = performance.now() + OBSERVED_WAIT_WALL_LIMIT_FACTOR * milliseconds;
  for (
    let waited = 0;
    waited < milliseconds && performance.now() < wallLimit;
    waited += OBSERVED_WAIT_STEP_MILLISECONDS
  ) {
    const step = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => step.resolve(undefined), OBSERVED_WAIT_STEP_MILLISECONDS);
    const outcome = await Promise.race([settled, step.promise]);
    clearTimeout(timer);
    if (outcome !== undefined) return outcome;
  }
  return false;
}
