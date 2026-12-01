// @ts-check
/**
 * The person-facing side of the comment inbox, in the account's own
 * Catalog: the listing a viewer shows and the read marks it sends back.
 * The store is worker/user-comment-inbox.mjs and the design is
 * docs/memos/pages-comment-notifications.md.
 *
 * `/api/tools` carries both operations (`list_comment_inbox`,
 * `mark_comment_inbox_read`); no MCP tool describes either. They run in the
 * Catalog's `inbox` lane (catalog-lanes.mjs).
 *
 * A `shared` row can outlive the access that put it in the inbox: the Page
 * host cannot see a Project, organization or domain grant lapse, so it
 * keeps pushing. Nothing of such a row is returned before the Page host
 * confirms, with the caller's own credentials, that the account can open
 * the Page. `owned` rows are the account's own Pages and need no check.
 *
 * `confirm(pageId)` is that check, given by the Catalog: `"ok"`,
 * `"denied"`, or `"unavailable"` for a host that did not answer in time.
 */
import { HttpError } from "./auth.mjs";
import {
  CommentInboxError,
  checkInboxMarks,
  inboxHolds,
  inboxUnread,
  listInbox,
  markInboxRead,
  markInboxReadThrough,
} from "./user-comment-inbox.mjs";

/**
 * @typedef {import("./user-comment-inbox.mjs").InboxStorage} InboxStorage
 * @typedef {"ok" | "denied" | "unavailable"} Confirmation
 * @typedef {(pageId: string) => Promise<Confirmation>} Confirm
 * @typedef {<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>) => Promise<R[]>} BoundedMap
 * @typedef {{ total: number, shared: number, pages: Record<string, number> }} UnreadCounts
 */

/** Either operation while the comment inbox gate (comment-inbox-gate.mjs)
 * is off. */
export const commentInboxUnavailable = () =>
  new HttpError(404, "The comment inbox is not available", "comment_inbox_unavailable");

/** The codes these operations answer that errorResponse does not carry
 * (auth.mjs CLIENT_ERROR_CODES). */
const INBOX_REFUSAL_CODES = Object.freeze(["comment_inbox_unavailable", "page_unavailable"]);

/**
 * An inbox refusal as its JSON response, with its code: a CommentInboxError
 * (400), or an HttpError with a code in INBOX_REFUSAL_CODES. Null for any
 * other error, which errorResponse answers.
 *
 * @param {unknown} error
 * @returns {Response | null}
 */
export function inboxRefusal(error) {
  const status =
    error instanceof CommentInboxError
      ? 400
      : error instanceof HttpError && INBOX_REFUSAL_CODES.includes(error.code)
        ? error.status
        : null;
  if (!status) return null;
  const { message, code } = /** @type {CommentInboxError | HttpError} */ (error);
  return Response.json({ error: message, code }, { status });
}

/**
 * The unread counts as JSON. `shared` is the part of `total` on Pages the
 * account does not own, counted without the access check a listing makes,
 * so it can exceed what `list_comment_inbox` returns.
 *
 * @param {InboxStorage} storage
 * @param {string} principal
 * @returns {UnreadCounts}
 */
function unreadCounts(storage, principal) {
  const { total, shared, pages } = inboxUnread(storage, { principal });
  return { total, shared, pages: Object.fromEntries(pages) };
}

/**
 * `list_comment_inbox`: one page of the account's inbox, newest arrival
 * first, with its unread counts.
 *
 * ```
 * {
 *   threads,      // listInbox's rows, less the `shared` ones not confirmed
 *   cursor,       // the inbox's arrival counter now
 *   next_before,  // `before` for the next page, or null when this is the last
 *   partial,      // a Page host did not answer; its rows are left out
 *   unread: { total, shared, pages },
 * }
 * ```
 *
 * `args` are listInbox's: `view`, `after`, `before` and `limit`. A row
 * whose Page the host denies is left out without a word, as a search hit
 * is. `next_before` is the last row the store returned, kept or not, so a
 * page that lost every row to the check still leads to the next one. A
 * complete read is every `next_before` page and then one listing with
 * `after` set to the first page's `cursor`.
 *
 * @param {{
 *   storage: InboxStorage,
 *   principal: string,
 *   args: Record<string, any>,
 *   confirm: Confirm,
 *   map: BoundedMap,
 *   concurrency: number,
 * }} read
 */
export async function readInbox({ storage, principal, args, confirm, map, concurrency }) {
  const listing = listInbox(storage, {
    principal,
    view: args.view ?? undefined,
    after: args.after ?? undefined,
    before: args.before ?? undefined,
    limit: args.limit ?? undefined,
  });
  const shared = [
    ...new Set(listing.threads.filter((row) => row.source === "shared").map((row) => row.page_id)),
  ];
  const answers = await map(shared, concurrency, confirm);
  const answered = new Map(shared.map((pageId, index) => [pageId, answers[index]]));
  const last = listing.threads.at(-1);
  return {
    threads: listing.threads.filter(
      (row) => row.source === "owned" || answered.get(row.page_id) === "ok",
    ),
    cursor: listing.cursor,
    next_before: listing.more && last ? last.activity_seq : null,
    partial: answers.includes("unavailable"),
    unread: unreadCounts(storage, principal),
  };
}

/**
 * `mark_comment_inbox_read`: record what the account's person has seen, and
 * answer `{ unread }` as it stands afterwards. `args` is one of:
 *
 * - `{ page_id, marks: [{ thread_id, message_id }] }`: for each thread of
 *   one Page, the newest message the person's view displayed.
 * - `{ through }`: every row as it stood at a `cursor` a listing returned.
 *
 * Marks are kept for a Page the inbox holds, or one the Page host confirms
 * the account can open: a view of the Page can be ahead of the host's push,
 * and a mark for a Page nobody can name would only grow the table. A Page
 * the host denies is `page_not_found`; a host that does not answer is a 503
 * `page_unavailable`, and the viewer sends the mark again.
 *
 * @param {{
 *   storage: InboxStorage,
 *   principal: string,
 *   args: Record<string, any>,
 *   confirm: Confirm,
 * }} write
 */
export async function markInbox({ storage, principal, args, confirm }) {
  if (args.through !== undefined && args.through !== null) {
    if (args.page_id !== undefined || args.marks !== undefined)
      throw new CommentInboxError("through doesn't combine with page_id or marks");
    markInboxReadThrough(storage, { through: args.through });
    return { unread: unreadCounts(storage, principal) };
  }
  const read = { pageId: args.page_id, marks: args.marks };
  checkInboxMarks(read);
  if (!inboxHolds(storage, read.pageId)) {
    const answer = await confirm(read.pageId);
    if (answer === "unavailable")
      throw new HttpError(503, "The Page did not answer; send the mark again", "page_unavailable");
    if (answer !== "ok") throw new HttpError(404, "Page not found", "page_not_found");
  }
  markInboxRead(storage, read);
  return { unread: unreadCounts(storage, principal) };
}
