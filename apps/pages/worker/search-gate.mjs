/**
 * The gate for body-text search: `PAGES_SEARCH_INDEX`.
 *
 * Its value is an epoch label: 1 to 32 letters, digits, `.`, `_` or `-`.
 * Unset, empty, `false` or any other value is off, and off is the default
 * everywhere. With the gate off a Page host reads and writes no search push
 * record (worker/search-push-writer.mjs), a Catalog creates no search table
 * and arms no alarm, the search routes answer as if they did not exist, and
 * `search_pages` is refused.
 *
 * Each Catalog stores the label its index was last brought current under
 * (user-search-index.mjs `search_epoch`). A Catalog that finds another label
 * marks every live row incomplete and clears its backfill bookkeeping, so
 * its next backfill asks every Page's host again, and sweeps rows for Pages
 * its account no longer lists. While the gate is off nothing reaches the
 * indexes: an edit, a revocation or a purge in that time leaves a reader's
 * rows as they were. An operator who
 * turns search back on after it was off sets a new label, so every index
 * catches up. Turning the gate on for the first time starts from nothing:
 * each Page reaches its readers' indexes when its host next boots, and a
 * Catalog's first search starts its backfill.
 *
 * The Page hosts and the Catalogs read the same value, so one deployment is
 * all on or all off. A host with the gate on that pushes to a Catalog still
 * off (a deploy in progress) gets a refusal and retries later.
 */
export function searchIndexEpoch(env) {
  const value = typeof env?.PAGES_SEARCH_INDEX === "string" ? env.PAGES_SEARCH_INDEX.trim() : "";
  if (!value || value === "false" || !/^[A-Za-z0-9._-]{1,32}$/.test(value)) return null;
  return value;
}

/** Whether the search gate is on: searchIndexEpoch names a label. */
export function searchIndexEnabled(env) {
  return searchIndexEpoch(env) !== null;
}
