// @ts-check
/** The label body-text search runs under when `PAGES_SEARCH_INDEX` is unset. */
export const DEFAULT_SEARCH_INDEX_EPOCH = "1";

/** An epoch label: 1 to 32 letters, digits, `.`, `_` or `-`. */
const EPOCH_LABEL = /^[A-Za-z0-9._-]{1,32}$/;

/** The values that turn search off, compared without case. They are never
 * labels: a deployment that writes `off` or `0` means off. */
const OFF_VALUES = new Set(["false", "0", "off", "no"]);

/**
 * The setting for body-text search: `PAGES_SEARCH_INDEX`.
 *
 * Search is on by default. Unset, or empty after trimming, is on under the
 * label DEFAULT_SEARCH_INDEX_EPOCH. `false` is off, and so are `0`, `off`
 * and `no`, in any letter case (OFF_VALUES). Any other valid label is on
 * under that label. Any value that is not a valid label is off: a mistyped
 * value never runs under the default label, where it would hide a
 * deployment's intent to change the label or to turn search off. A
 * non-string value (a wrangler `vars` boolean or number) reads as its
 * string form, so `false` and `0` are off and `2` is the label `2`.
 *
 * On, a Page host keeps a search push record (worker/search-push-writer.mjs)
 * and sends its content to its readers' Catalogs, each Catalog keeps index
 * tables and arms an alarm for its backfill, the search routes answer, and
 * `search_pages` is listed and runs. Off, a Page host reads and writes no
 * search push record, a Catalog creates no search table and arms no alarm,
 * the search routes answer as if they did not exist, and `search_pages` is
 * neither listed nor run.
 *
 * Each Catalog stores the label its index was last brought current under
 * (user-search-index.mjs `search_epoch`). A Catalog that finds another label
 * marks every live row incomplete and clears its backfill bookkeeping, so
 * its next backfill asks every Page's host again, and sweeps rows for Pages
 * its account no longer lists.
 *
 * The first deploy of a build with search starts from nothing: each Page
 * reaches its readers' indexes when its host next boots, and a Catalog's
 * first search starts its backfill. While search is off nothing reaches the
 * indexes: an edit, a revocation or a purge in that time leaves a reader's
 * rows as they were. An operator who turns search back on sets a label the
 * deployment has not used before (for example `2`), not the unset default,
 * so every index catches up.
 *
 * The Page hosts and the Catalogs read the same value, so one deployment is
 * all on or all off. A host with search on that pushes to a Catalog still
 * off (a deploy in progress) gets a refusal and retries later.
 */
/**
 * @param {{ PAGES_SEARCH_INDEX?: unknown } | null | undefined} env
 * @returns {string | null}
 */
export function searchIndexEpoch(env) {
  const raw = env?.PAGES_SEARCH_INDEX;
  const value = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!value) return DEFAULT_SEARCH_INDEX_EPOCH;
  if (OFF_VALUES.has(value.toLowerCase()) || !EPOCH_LABEL.test(value)) return null;
  return value;
}

/** Whether body-text search is on: searchIndexEpoch names a label.
 * @param {{ PAGES_SEARCH_INDEX?: unknown } | null | undefined} env
 * @returns {boolean}
 */
export function searchIndexEnabled(env) {
  return searchIndexEpoch(env) !== null;
}
