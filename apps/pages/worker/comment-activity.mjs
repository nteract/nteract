import * as A from "@automerge/automerge";
import { commentBodyProjection } from "../model/comment-read.mjs";
import { commentThreads } from "../model/comments-doc.mjs";
import { HttpError, json } from "./auth.mjs";
import { boundedMap } from "./bounded-map.mjs";
import { parseRevision } from "./revisions.mjs";
import { readResponseJson, untilAborted, withinToolDeadline } from "./tool-deadline.mjs";
import { validPageId } from "./registration.mjs";

export const ACTIVITY_PAGES = 8;
const PREVIEW_MESSAGES = 8;
const invalid = (message) => new HttpError(400, message, "invalid_arguments");

/** With no watch, discover the next catalog page. A returned watch can be
 * polled separately, even after a Page moves in catalog order. */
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

/** Discover in catalog order, or check a known working set. Cold or stalled
 * hosts get a budget of their own so another Page's reply can still arrive. */
export async function listCommentActivity(
  args,
  { list, fetchPage, onError, pageTimeoutMs = 8000 },
) {
  const selection = activityRequest(args);
  return withinToolDeadline(
    async (signal) => {
      let watch = selection.watch;
      let next_cursor = null;
      if (!watch) {
        const response = await untilAborted(list(selection.listing), signal);
        if (!response.ok) return response;
        const listed = await readResponseJson(response, signal);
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
          if (response.ok)
            return { page_id, ...(await readResponseJson(response, perPage.signal)) };
          if (response.status === 409) {
            const body = await readResponseJson(response, perPage.signal);
            if (body.code === "resync_required") return { page_id, error: "resync_required" };
          } else {
            if (response.body) await untilAborted(response.body.cancel(), perPage.signal);
            if (response.status === 401) throw new HttpError(401, "Authentication required");
            if ([403, 404, 410].includes(response.status))
              return { page_id, error: "inaccessible" };
          }
        } catch (error) {
          if (signal.aborted || error.status === 401) throw error;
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

/** Only new messages belong in the activity list. Existing messages edited,
 * resolved, or deleted never become new replies. Time orders their display;
 * the comments revision determines which messages arrived. */
export async function readCommentActivity(doc, since, revisions) {
  const prior = since == null ? null : await revisions.heads("comments", since, "comment_revision");
  if (prior && (!doc || !A.hasHeads(doc, prior)))
    throw new HttpError(409, "The comments baseline is unavailable", "resync_required");
  if (!doc) return { comment_revision: null, messages: [] };
  const heads = A.getHeads(doc);
  const comment_revision = await revisions.handle("comments", heads);
  if (since === comment_revision) return { comment_revision, messages: [] };
  const baseline = prior && commentThreads(A.view(doc, prior));
  const recent = [];
  let count = 0;
  for (const [thread_id, thread] of Object.entries(commentThreads(doc))) {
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
