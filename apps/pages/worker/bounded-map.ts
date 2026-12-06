/**
 * `task` over `items` with at most `limit` running at once, results in item
 * order. Each finished task starts the next, so one slow task holds one slot
 * rather than a whole wave.
 *
 * The first failure stops new tasks. The ones already running settle before
 * the failure is rethrown, so the call returns only once every task it
 * started has settled. A task that times out settles then, though the work
 * it waited on may still be running elsewhere (a shared-Page check's timeout
 * doesn't cancel the Page host's request).
 */
export async function boundedMap<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R> | R,
): Promise<R[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("limit must be at least 1");

  const results: R[] = Array.from({ length: items.length });
  let next = 0;

  let failure: { error: unknown } | undefined;
  const lane = async () => {
    while (!failure && next < items.length) {
      const index = next++;
      try {
        results[index] = await task(items[index], index);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw failure.error;
  return results;
}
