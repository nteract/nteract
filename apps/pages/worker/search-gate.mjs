/**
 * The gate for body-text search: `PAGES_SEARCH_INDEX`.
 *
 * Unset, empty or `false` is off, and off is the default everywhere. With
 * the gate off a Page host reads and writes no search push record
 * (worker/search-push-writer.mjs), a Catalog creates no search table and
 * arms no alarm, the search routes answer as if they did not exist, and
 * `search_pages` is refused. Turning the gate on later starts from nothing:
 * each Page reaches its readers' indexes when its host next boots, and a
 * Catalog's first search starts its backfill.
 *
 * The Page hosts and the Catalogs read the same value, so one deployment is
 * all on or all off. A host with the gate on that pushes to a Catalog still
 * off (a deploy in progress) gets a refusal and retries later.
 */
export function searchIndexEnabled(env) {
  const value = typeof env?.PAGES_SEARCH_INDEX === "string" ? env.PAGES_SEARCH_INDEX.trim() : "";
  return value !== "" && value !== "false";
}
