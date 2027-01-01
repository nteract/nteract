/**
 * The person-facing side of the comment inbox, in the account's own
 * Catalog: the listing a viewer shows and the read marks it sends back.
 * The store is worker/user-comment-inbox.ts and the design is
 * docs/memos/pages-comment-notifications.md.
 *
 * `/api/tools` carries both operations (`list_comment_inbox`,
 * `mark_comment_inbox_read`); no MCP tool describes either. They run in the
 * Catalog's `inbox` lane (catalog-lanes.ts).
 *
 * A `shared` row can outlive the access that put it in the inbox: the Page
 * host cannot see a Project, organization or domain grant lapse, so it
 * keeps pushing. Nothing of such a row is returned before the Page host
 * confirms, with the caller's own credentials, that the account can open
 * the Page. `owned` rows are the account's own Pages and need no check.
 *
 * `confirm(pageId)` is that check, given by the Catalog: `"ok"`,
 * `"denied"`, or `"unavailable"` for a host that did not answer in time.
 *
 * The unread counts make no such check. `total`, `shared` and `waiting` are
 * sums over every row, so `shared` can count rows a listing leaves out. The per-Page
 * counts name Pages, so they carry a `shared` Page only when its host
 * confirmed access in the same request.
 */
import { HttpError } from "./auth.ts";
import {
  CommentInboxError,
  inboxUnread,
  listInbox,
  markInboxRead,
  markInboxReadThrough,
} from "./user-comment-inbox.ts";

export type InboxStorage = import("./user-comment-inbox.ts").InboxStorage;
export type Confirmation = "ok" | "denied" | "unavailable";
export type Confirm = (pageId: string) => Promise<Confirmation>;
export type BoundedMap = <T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
) => Promise<R[]>;
export type UnreadCounts = {
  total: number;
  shared: number;
  waiting: number;
  pages: Record<string, number>;
};

/** Either operation while the comment inbox gate (comment-inbox-gate.ts)
 * is off. */
export const commentInboxUnavailable = () =>
  new HttpError(404, "The comment inbox is not available", "comment_inbox_unavailable");

/** A mark whose `expected_principal` names another account than the one
 * signed in: the browser read another account's rows. */
export const inboxOtherAccount = () =>
  new HttpError(403, "Sign in with the inbox's account to mark it read", "inbox_other_account");

/** The codes these operations answer that errorResponse does not carry
 * (auth.ts CLIENT_ERROR_CODES). */
const INBOX_REFUSAL_CODES = Object.freeze(["comment_inbox_unavailable", "inbox_other_account"]);

/**
 * An inbox refusal as its JSON response, with its code: a CommentInboxError
 * (400), or an HttpError with a code in INBOX_REFUSAL_CODES. Null for any
 * other error, which errorResponse answers.
 */
export function inboxRefusal(error: unknown): Response | null {
  const status =
    error instanceof CommentInboxError
      ? 400
      : error instanceof HttpError &&
          typeof error.code === "string" &&
          INBOX_REFUSAL_CODES.includes(error.code)
        ? error.status
        : null;
  if (!status) return null;
  const { message, code } = error as CommentInboxError | HttpError;
  return Response.json({ error: message, code }, { status });
}

/**
 * inboxUnread's counts as JSON. `shared` is the part of `total` on Pages
 * the account does not own, counted without the access check a listing
 * makes, so it can exceed what `list_comment_inbox` returns. `waiting` is
 * the part of `total` in threads the account takes part in, the rows the
 * `waiting` view lists; the library's Inbox badge shows it. `pages` has the
 * account's own Pages and the `shared` Pages `confirmed` tests true for.
 */
function namedCounts(
  { total, shared, waiting, pages }: ReturnType<typeof inboxUnread>,
  confirmed: (pageId: string) => boolean = () => false,
): UnreadCounts {
  const named: Record<string, number> = {};
  for (const [pageId, { source, unread }] of pages)
    if (source === "owned" || confirmed(pageId)) named[pageId] = unread;
  return { total, shared, waiting, pages: named };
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
 *   unread: { total, shared, waiting, pages },
 * }
 * ```
 *
 * `args` are listInbox's: `view`, `after`, `before`, `limit` and `page_id`.
 * With `page_id` the rows are that Page's; the counts stay the account's. A row
 * whose Page the host denies is left out without a word, as a search hit
 * is. `next_before` is the last row the store returned, kept or not, so a
 * page that lost every row to the check still leads to the next one. A
 * complete read is every `next_before` page and then a catch-up with
 * `after` set to the first page's `cursor` (listInbox). `cursor` counts the
 * rows a `partial` answer left out, so a reader that keeps a cursor keeps
 * none from a read with a `partial` page and sends that page again.
 *
 * The rows and the counts are one reading of the inbox, taken before any
 * host is asked: a mark that lands while the hosts answer changes neither.
 */
export async function readInbox({
  storage,
  principal,
  args,
  confirm,
  map,
  concurrency,
}: {
  storage: InboxStorage;
  principal: string;
  args: Omit<Parameters<typeof listInbox>[1], "principal">;
  confirm: Confirm;
  map: BoundedMap;
  concurrency: number;
}) {
  const listing = listInbox(storage, {
    principal,
    view: args.view ?? undefined,
    after: args.after ?? undefined,
    before: args.before ?? undefined,
    limit: args.limit ?? undefined,
    page_id: args.page_id ?? undefined,
    mention: args.mention ?? undefined,
    agent: args.agent ?? undefined,
  });
  const counts = inboxUnread(storage, { principal });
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
    unread: namedCounts(counts, (pageId) => answered.get(pageId) === "ok"),
  };
}

/**
 * `mark_comment_inbox_read`: record what the account's person has seen.
 * `args` is one of:
 *
 * - `{ page_id, marks: [{ thread_id, message_id }] }`: for each thread of
 *   one Page, the newest message the person's view displayed. Answers
 *   `{ held, unread }`.
 * - `{ through, view? }`: every row of `view` as it stood at a `cursor` a
 *   listing returned. `view` is `unread` (the default, every row) or
 *   `waiting` (rows of threads the account takes part in), so a Mark all
 *   read covers only the rows the view it was sent from lists
 *   (markInboxReadThrough). Answers `{ unread }`.
 *
 * The Catalog takes `expected_principal` off before calling: it refuses a
 * mark for another account (inboxOtherAccount) before anything is written.
 *
 * `unread` is the counts as they stand afterwards, its `pages` the
 * account's own Pages only: a mark asks no Page host. `held` is whether the
 * inbox holds the Page and kept the marks (markInboxRead). A view of a Page
 * can be ahead of the Page's first push to this account, and the answer to
 * its mark is then `held: false`; the viewer sends the mark once more a
 * few seconds later (viewer/comment-inbox-marks-machine.ts).
 */
export function markInbox({
  storage,
  principal,
  args,
}: {
  storage: InboxStorage;
  principal: string;
  args: Record<string, unknown>;
}) {
  const unread = () => namedCounts(inboxUnread(storage, { principal }));
  if (args.through !== undefined && args.through !== null) {
    if (args.page_id !== undefined || args.marks !== undefined)
      throw new CommentInboxError("through doesn't combine with page_id or marks");
    // Only an omitted view takes the default; markInboxReadThrough refuses
    // null and every other value.
    markInboxReadThrough(storage, { through: args.through, view: args.view });
    return { unread: unread() };
  }
  if (args.view !== undefined) throw new CommentInboxError("view goes with through");
  const held = markInboxRead(storage, { pageId: args.page_id, marks: args.marks });
  return { held, unread: unread() };
}
