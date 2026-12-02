/**
 * Picks which message of an open Page thread a read mark names, using the
 * comments document's Automerge creation order (model/comment-order.mjs).
 * Kept separate from comment-inbox-marks.ts so the shell's InboxMarks sender
 * stays free of @automerge/automerge/slim on index routes.
 */
import { isAgentAuthor } from "../model/comment-actor.mjs";
import { byCreated, createdOrder } from "../model/comment-order.mjs";

export type Author = { principal?: string; driver?: string };
export type ThreadMessage = { id: string; deletedAt?: unknown; author?: Author };
export type Thread = { id: string; messages: ThreadMessage[] };

/**
 * The newest message of `thread` that is not deleted, as the Page host
 * picks it: by the operation that created it in the comments document
 * (model/comment-order.mjs), never by its author's clock. `sourceOf(id)` is
 * the stored message (session.commentMessage); one it can't find sorts
 * first.
 */
export function newestMessage(
  thread: Thread,
  sourceOf: (messageId: string) => unknown,
): ThreadMessage | null {
  let newest: ThreadMessage | null = null;
  let order = { counter: 0, actor: "" };
  for (const message of thread.messages) {
    if (message.deletedAt) continue;
    const at = createdOrder(sourceOf(message.id));
    if (!newest || byCreated(at, order) > 0) {
      newest = message;
      order = at;
    }
  }
  return newest;
}

/**
 * The mark for showing `thread` to `principal`'s person: its newest message,
 * or null when there is nothing to mark. A message the person wrote from the
 * browser never makes a row unread for them, so it needs no mark.
 */
export function threadMark(
  thread: Thread,
  sourceOf: (messageId: string) => unknown,
  principal: string | null,
): { thread_id: string; message_id: string } | null {
  const newest = newestMessage(thread, sourceOf);
  if (!newest) return null;
  if (principal && newest.author?.principal === principal && !isAgentAuthor(newest.author))
    return null;
  return { thread_id: thread.id, message_id: newest.id };
}
