// @ts-check
import { useEffect, useMemo, useState } from "react";
import { isAgentAuthor } from "../model/comment-actor.mjs";
import { request } from "./request.mjs";

/**
 * @param {Array<{messages?: Array<{deletedAt?: unknown, author?: {principal?: string, driver?: string}}>}>} threads
 * @param {string | undefined} reader
 */
function otherAuthors(threads, reader) {
  const principals = new Set();
  for (const thread of threads) {
    for (const { author, deletedAt } of thread.messages ?? []) {
      if (!deletedAt && author?.principal && author.principal !== reader && !isAgentAuthor(author))
        principals.add(author.principal);
    }
  }
  return JSON.stringify([...principals].sort());
}

/** The open Page and this reader own the lookup. Nothing is stored in the replica.
 * @param {string | undefined} pageId
 * @param {string | undefined} reader
 * @param {Parameters<typeof otherAuthors>[0]} threads
 */
export function useCommentAuthorPictures(pageId, reader, threads) {
  const authors = useMemo(
    () => (pageId && reader ? otherAuthors(threads, reader) : "[]"),
    [pageId, reader, threads],
  );
  const [result, setResult] = useState(
    /** @type {{pageId: string, reader: string, pictures: Map<string,string>} | null} */ (null),
  );
  useEffect(() => {
    setResult(null);
    if (!pageId || !reader || authors === "[]") return;
    const endpoint = `/api/pages/${encodeURIComponent(pageId)}/comment-author-pictures`;
    const scope = { pageId, reader };
    const controller = new AbortController();
    async function load() {
      const principals = JSON.parse(authors);
      const pictures = new Map();
      for (let i = 0; i < principals.length; i += 50) {
        const batch = principals.slice(i, i + 50);
        const response = await request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ principals: batch }),
          signal: controller.signal,
        });
        for (const principal of batch) {
          const url = response.pictures?.[principal];
          if (typeof url === "string") pictures.set(principal, url);
        }
      }
      if (!controller.signal.aborted) setResult({ ...scope, pictures });
    }
    // Pictures are optional. Initials also work offline or after access changes.
    void load().catch(() => {});
    return () => controller.abort();
  }, [pageId, reader, authors]);
  return pageId && reader && result?.pageId === pageId && result.reader === reader
    ? result.pictures
    : null;
}
