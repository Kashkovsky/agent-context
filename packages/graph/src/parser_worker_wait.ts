const OBSERVED_WAIT_STEP_MILLISECONDS = 10;

/**
 * Whether `promise` resolves within `milliseconds` of wait that this event loop actually observed. Each step counts
 * its nominal length, so a stalled loop on a loaded host does not use up the budget before the polls that settle the
 * promise can run. Repeated stalls still end at six times the budget of wall time. A rejected promise counts as not
 * completed.
 */
export async function completesWithinObservedWait(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
  let outcome: boolean | undefined;
  void promise.then(
    () => {
      outcome = true;
    },
    () => {
      outcome = false;
    },
  );
  const wallLimit = performance.now() + 6 * milliseconds;
  for (
    let waited = 0;
    outcome === undefined && waited < milliseconds && performance.now() < wallLimit;
    waited += OBSERVED_WAIT_STEP_MILLISECONDS
  ) {
    const step = Promise.withResolvers<void>();
    setTimeout(step.resolve, OBSERVED_WAIT_STEP_MILLISECONDS);
    await step.promise;
  }
  return outcome === true;
}
