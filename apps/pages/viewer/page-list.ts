export type ListedPage = { page_id: string; title?: string | null; [key: string]: unknown };
export type ListPagesResult = {
  principal?: string;
  pages?: readonly ListedPage[];
  next_cursor?: string | null;
  [key: string]: unknown;
};
export type ListPagesCall = (
  toolName: "list_pages",
  args: { limit: number; cursor?: string; project_id?: string },
  options: { signal?: AbortSignal },
) => Promise<ListPagesResult>;

/**
 * Keep catalog order and identity intact while filtering display titles.
 */
export function matchingPages<T extends { title?: string | null }>(
  pages: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLocaleLowerCase();
  return pages.filter((page) => (page.title || "Untitled").toLocaleLowerCase().includes(needle));
}

/** The code of the error a walk rejects with when its pages name different
 * accounts: another window signed in partway. */
export const ACCOUNT_CHANGED = "ACCOUNT_CHANGED";

/**
 * Follow list_pages cursors for the switcher. A Page moved by an edit during
 * pagination can appear twice; the first (newest) occurrence wins. `signal`
 * goes with each request (request.ts `tool`), so cancelling aborts the one
 * in flight; no further page is asked for and the walk rejects with its
 * reason. Every page must name the same `principal` as the first; a walk that
 * changes account partway rejects with an ACCOUNT_CHANGED error.
 *
 * `projectId` lists one Project's Pages. `progress` hears the Pages listed so
 * far, with the first response's fields, after each response that another
 * request follows; the last one is the walk's own answer.
 */
export async function listAllPages(
  call: ListPagesCall,
  {
    limit = 100,
    maxRequests = 10,
    signal,
    projectId,
    progress,
  }: {
    limit?: number;
    maxRequests?: number;
    signal?: AbortSignal;
    projectId?: string | null;
    progress?: (sofar: ListPagesResult & { pages: ListedPage[] }) => void;
  } = {},
): Promise<ListPagesResult & { pages: ListedPage[] }> {
  const seen: Set<string> = new Set();

  const pages: ListedPage[] = [];

  let first: ListPagesResult | undefined;

  let cursor: string | null | undefined;
  for (let request = 0; request < maxRequests; request++) {
    signal?.throwIfAborted();
    const result = await call(
      "list_pages",
      { limit, ...(projectId ? { project_id: projectId } : {}), ...(cursor ? { cursor } : {}) },
      { signal },
    );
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
    if (request + 1 < maxRequests) progress?.({ ...first, pages: [...pages] });
  }
  return { ...first, pages };
}
