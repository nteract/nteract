// @ts-check
/**
 * @typedef {{ page_id: string; title?: string | null; [key: string]: unknown }} ListedPage
 * @typedef {{
 *   principal?: string;
 *   pages?: readonly ListedPage[];
 *   next_cursor?: string | null;
 *   [key: string]: unknown;
 * }} ListPagesResult
 * @typedef {(
 *   toolName: string,
 *   args: { limit: number; cursor?: string },
 *   options: { signal?: AbortSignal },
 * ) => Promise<ListPagesResult>} ListPagesCall
 */

/** Keep catalog order and identity intact while filtering display titles.
 * @template {{ title?: string | null }} T
 * @param {readonly T[]} pages
 * @param {string} query
 * @returns {T[]}
 */
export function matchingPages(pages, query) {
  const needle = query.trim().toLocaleLowerCase();
  return pages.filter((page) => (page.title || "Untitled").toLocaleLowerCase().includes(needle));
}

/** The code of the error a walk rejects with when its pages name different
 * accounts: another window signed in partway. */
export const ACCOUNT_CHANGED = "ACCOUNT_CHANGED";

/** Follow list_pages cursors for the switcher. A Page moved by an edit during
 * pagination can appear twice; the first (newest) occurrence wins. `signal`
 * goes with each request (request.mjs `tool`), so cancelling aborts the one
 * in flight; no further page is asked for and the walk rejects with its
 * reason. Every page must name the same `principal` as the first; a walk that
 * changes account partway rejects with an ACCOUNT_CHANGED error.
 * @param {ListPagesCall} call
 * @param {{ limit?: number; maxRequests?: number; signal?: AbortSignal }} [options]
 * @returns {Promise<ListPagesResult & { pages: ListedPage[] }>}
 */
export async function listAllPages(call, { limit = 100, maxRequests = 10, signal } = {}) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {ListedPage[]} */
  const pages = [];
  /** @type {ListPagesResult | undefined} */
  let first;
  /** @type {string | null | undefined} */
  let cursor;
  for (let request = 0; request < maxRequests; request++) {
    signal?.throwIfAborted();
    const result = await call("list_pages", { limit, ...(cursor ? { cursor } : {}) }, { signal });
    signal?.throwIfAborted();
    if (first && result.principal !== first.principal)
      throw Object.assign(Error("The account changed while Pages were listed. Try again."), {
        code: ACCOUNT_CHANGED,
      });
    first ??= result;
    for (const page of result.pages ?? []) {
      if (seen.has(page.page_id)) continue;
      seen.add(page.page_id);
      pages.push(page);
    }
    cursor = result.next_cursor;
    if (typeof cursor !== "string") break;
  }
  return { ...first, pages };
}
