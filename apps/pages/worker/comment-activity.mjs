// @ts-check
import * as A from "@automerge/automerge";
import { commentBodyProjection } from "../model/comment-read.mjs";
import { commentThreads } from "../model/comments-doc.mjs";
import { HttpError, json } from "./auth.mjs";
import { boundedMap } from "./bounded-map.mjs";
import { parseRevision } from "./revisions.mjs";
import { readResponseJson, untilAborted, withinToolDeadline } from "./tool-deadline.mjs";
import { validPageId } from "./registration.mjs";

/**
 * @typedef {{ page_id: string; comment_revision?: string | null }} CommentWatchEntry
 * @typedef {{
 *   watch?: CommentWatchEntry[];
 *   cursor?: string;
 *   space_id?: string;
 *   access?: string;
 * }} CommentActivityArgs
 * @typedef {{
 *   listing?: { limit: number; cursor?: string; space_id?: string; access?: string };
 *   watch?: CommentWatchEntry[];
 * }} CommentActivitySelection
 * @typedef {{
 *   list: (listing: NonNullable<CommentActivitySelection["listing"]>) => Promise<Response>;
 *   fetchPage: (entry: CommentWatchEntry, signal: AbortSignal) => Promise<Response>;
 *   onError: (error: unknown) => void;
 *   pageTimeoutMs?: number;
 * }} ListCommentActivityDeps
 * @typedef {{
 *   heads: (kind: "comments", revision: string, field?: string) => Promise<string[]>;
 *   handle: (kind: "comments", heads: string[]) => Promise<string>;
 * }} CommentRevisions
 * @typedef {{
 *   deletedAt?: unknown;
 *   createdAt: string;
 *   author?: { displayName?: string; principal?: string };
 *   [key: string]: unknown;
 * }} CommentMessageLike
 * @typedef {{
 *   messages?: Record<string, CommentMessageLike>;
 * }} CommentThreadLike
 */

export const ACTIVITY_PAGES = 8;
const PREVIEW_MESSAGES = 8;
/**
 * @param {string} message
 * @returns {HttpError}
 */
const invalid = (message) => new HttpError(400, message, "invalid_arguments");

/**
 * With no watch, discover the next catalog page. A returned watch can be
 * polled separately, even after a Page moves in catalog order.
 * @param {CommentActivityArgs} args
 * @returns {CommentActivitySelection}
 */
export function activityRequest({ watch, cursor, space_id, access }) {
  if (watch === undefined) {
    if (cursor !== undefined && (typeof cursor !== "string" || cursor.length > 8192))
      throw invalid("Invalid catalog cursor");
    return { listing: { limit: ACTIVITY_PAGES, cursor, space_id, access } };
  }
  if (cursor !== undefined || space_id !== undefined || access !== undefined)
    throw invalid("Use watch alone, or discover Pages with catalog filters and cursor");
  if (!Array.isArray(watch) || !watch.length || watch.length > ACTIVITY_PAGES)
    throw invalid(`watch takes 1 to ${ACTIVITY_PAGES} Pages`);
  const ids = new Set();
  for (const entry of watch) {
    if (
      !entry ||
      !validPageId(entry.page_id) ||
      ids.has(entry.page_id) ||
      Object.keys(entry).some((key) => !["page_id", "comment_revision"].includes(key))
    )
      throw invalid("Each watch entry needs a unique page_id and optional comment_revision");
    if (entry.comment_revision != null)
      parseRevision(entry.comment_revision, "comments", "comment_revision");
    ids.add(entry.page_id);
  }
  return { watch };
}

/**
 * Discover in catalog order, or check a known working set. Cold or stalled
 * hosts get a budget of their own so another Page's reply can still arrive.
 * @param {CommentActivityArgs} args
 * @param {ListCommentActivityDeps} deps
 * @returns {Promise<Response>}
 */
export async function listCommentActivity(
  args,
  { list, fetchPage, onError, pageTimeoutMs = 8000 },
) {
  const selection = activityRequest(args);
  return withinToolDeadline(
    async (signal) => {
      let watch = selection.watch;
      /** @type {string | null} */
      let next_cursor = null;
      if (!watch) {
        const response = await untilAborted(
          list(/** @type {NonNullable<CommentActivitySelection["listing"]>} */ (selection.listing)),
          signal,
        );
        if (!response.ok) return response;
        const listed =
          /** @type {{ pages: Array<{ page_id: string }>; next_cursor: string | null }} */ (
            await readResponseJson(response, signal)
          );
        watch = listed.pages.map(({ page_id }) => ({ page_id }));
        next_cursor = listed.next_cursor;
      }
      const pages = await boundedMap(watch, 3, async (entry) => {
        const { page_id } = entry;
        const perPage = new AbortController();
        const cancel = () => perPage.abort(signal.reason);
        signal.throwIfAborted();
        signal.addEventListener("abort", cancel, { once: true });
        const timer = setTimeout(() => perPage.abort(), pageTimeoutMs);
        try {
          const response = await untilAborted(fetchPage(entry, perPage.signal), perPage.signal);
          if (response.ok) {
            const payload = /** @type {Record<string, unknown>} */ (
              await readResponseJson(response, perPage.signal)
            );
            return { page_id, ...payload };
          }
          if (response.status === 409) {
            const body = /** @type {{ code?: string }} */ (
              await readResponseJson(response, perPage.signal)
            );
            if (body.code === "resync_required") return { page_id, error: "resync_required" };
          } else {
            if (response.body) await untilAborted(response.body.cancel(), perPage.signal);
            if (response.status === 401) throw new HttpError(401, "Authentication required");
            if ([403, 404, 410].includes(response.status))
              return { page_id, error: "inaccessible" };
          }
        } catch (error) {
          if (
            signal.aborted ||
            /** @type {{ status?: number } | null | undefined} */ (error)?.status === 401
          )
            throw error;
          onError(error);
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
        }
        return { page_id, error: "unavailable" };
      });
      return json({ pages, next_cursor });
    },
    { safe: true },
  );
}

/**
 * Only new messages belong in the activity list. Existing messages edited,
 * resolved, or deleted never become new replies. Time orders their display;
 * the comments revision determines which messages arrived.
 * @param {A.Doc<Record<string, unknown>> | null | undefined} doc
 * @param {string | null | undefined} since
 * @param {CommentRevisions} revisions
 */
export async function readCommentActivity(doc, since, revisions) {
  const prior = since == null ? null : await revisions.heads("comments", since, "comment_revision");
  if (prior && (!doc || !A.hasHeads(doc, prior)))
    throw new HttpError(409, "The comments baseline is unavailable", "resync_required");
  if (!doc) return { comment_revision: null, messages: [] };
  const heads = A.getHeads(doc);
  const comment_revision = await revisions.handle("comments", heads);
  if (since === comment_revision) return { comment_revision, messages: [] };
  const baseline = /** @type {Record<string, CommentThreadLike> | null} */ (
    prior ? commentThreads(A.view(doc, prior)) : null
  );
  /** @type {Array<{ thread_id: string; message_id: string; created_at: string; message: CommentMessageLike }>} */
  const recent = [];
  let count = 0;
  const threads = /** @type {Record<string, CommentThreadLike>} */ (commentThreads(doc));
  for (const [thread_id, thread] of Object.entries(threads)) {
    for (const [message_id, message] of Object.entries(thread.messages ?? {})) {
      if (
        message.deletedAt ||
        (baseline && Object.hasOwn(baseline[thread_id]?.messages ?? {}, message_id))
      )
        continue;
      count++;
      recent.push({ thread_id, message_id, created_at: message.createdAt, message });
      recent.sort(
        (a, b) =>
          b.created_at.localeCompare(a.created_at) ||
          b.message_id.localeCompare(a.message_id) ||
          b.thread_id.localeCompare(a.thread_id),
      );
      if (recent.length > PREVIEW_MESSAGES) recent.pop();
    }
  }
  return {
    comment_revision,
    messages: recent.map(({ message, ...item }) => ({
      ...item,
      author: String(message.author?.displayName || message.author?.principal || "").slice(0, 100),
      preview: Array.from(commentBodyProjection(message).body ?? "")
        .slice(0, 160)
        .join(""),
    })),
    ...(count > recent.length && { omitted_messages: count - recent.length }),
  };
}
