// @ts-check
/**
 * The Page host's side of the comment inbox: which threads a Page's comments
 * document holds, who each one concerns, and what one push carries. Pure; no
 * I/O. The Catalog side is worker/user-comment-inbox.mjs, and
 * docs/memos/pages-comment-notifications.md has the design.
 *
 * A row is one thread, read from the comments document
 * (model/comments-doc.mjs): its status, the passage it quotes, its first
 * message, who wrote in it and its newest message. A push is every row one
 * recipient should hold for one Page, each marked with whether the
 * recipient takes part in it, newest activity first, and the
 * recipient's Catalog replaces the Page's rows with it. A thread that is
 * deleted, or that a recipient no longer takes part in, is absent from the
 * next push; nothing sends a removal for one thread.
 *
 * Every push carries the host's ACL and lifecycle revisions and its comment
 * push `revision`, which rises each time the rows or the title change
 * (inboxSnapshot names them). The recipient's inbox fences on all three.
 *
 * The host's record of what each Catalog acknowledged
 * (`COMMENT_INBOX_PUSH_KEY`) has the search push record's shape, and
 * search-push.mjs's nextPushState, planSync, aheadRecord, settledRecord and
 * syncPending plan a pass over it. `heads` there are the comments
 * document's, and `contentUpdatedAt` is always null. The revision is one
 * number for the Page, so a change to any thread sends each recipient its
 * rows again, changed or not.
 */
import { WRITER_LIMITS } from "../model/author.mjs";
import { actorKey } from "../model/comment-actor.mjs";
import { byCreated, createdOrder } from "../model/comment-order.mjs";
import { commentBodyProjection } from "../model/comment-read.mjs";
import { commentThreads } from "../model/comments-doc.mjs";
import { memberRow, pageState } from "./authz.mjs";

/**
 * The comment push record, normative in the Page host's storage: `{
 * revision, snapshot, contentUpdatedAt: null, heads, held }`, as
 * search-push.mjs describes for `SEARCH_PUSH_KEY`. Nothing can regenerate
 * it: a lower revision would be refused by every inbox, and a lost `held`
 * entry would leave a removed reader's rows in place.
 *
 * The comment inbox writer adds `reached`, every principal a push was ever
 * sent to. It only grows until the Page is permanently deleted: a pass
 * reaches at most BOUNDS.recipients, and nothing bounds the accounts that
 * write on one Page over its life. The record is one storage value, so its
 * ceiling is that value's size, some thousands of principals. A Page that
 * could pass it needs `reached` in keys of its own.
 */
export const COMMENT_INBOX_PUSH_KEY = "host/comment-inbox-push";

/** Bumped when inboxThreads changes what a row holds, so every host takes a
 * new push revision and every inbox takes the new rows. */
export const COMMENT_INBOX_BUILDER_VERSION = 1;

/**
 * - `threads`: the most rows one push carries.
 * - `bytes`: the most UTF-8 bytes of rows one push carries, well inside the
 *   1 MiB a Catalog reads from a host call (worker/auth.mjs readJson).
 * - `text`: the most UTF-16 code units of a quote, an opening or a preview,
 *   the unit the Catalog measures them in.
 * - `actors`: the most writers a row names.
 * - `recipients`: the most Catalogs one Page pushes to, the owner included.
 */
export const COMMENT_INBOX_BOUNDS = Object.freeze({
  threads: 200,
  bytes: 512 * 1024,
  text: 160,
  actors: 8,
  recipients: 64,
});

/** @type {readonly InboxSource[]} */
export const COMMENT_INBOX_SOURCES = Object.freeze(["owned", "shared"]);

/**
 * What crosses from a Page host to a Catalog, and the host's own row.
 *
 * @typedef {"owned" | "shared"} InboxSource
 * @typedef {{ principal: string, source: InboxSource }} InboxRecipient
 * @typedef {{ name?: string, model?: string }} InboxAgent
 * @typedef {{ principal: string, displayName: string, driver: string, agent?: InboxAgent }} InboxAuthor
 * @typedef {{ message_id: string, created_at: string, author: InboxAuthor, preview: string }} InboxLast
 * @typedef {{
 *   thread_id: string,
 *   status: "open" | "resolved",
 *   quote: string,
 *   opening: string,
 *   message_count: number,
 *   actors: InboxAuthor[],
 *   last: InboxLast,
 * }} InboxRow
 * @typedef {InboxRow & {
 *   participants: string[],
 *   newest: { counter: number, actor: string },
 * }} InboxThread A row as the host builds it (inboxThreads).
 * @typedef {InboxRow & { participating: boolean }} InboxWireThread A row as one recipient is sent it.
 * @typedef {{
 *   page_id: string,
 *   title: string,
 *   acl_revision: number,
 *   lifecycle_revision: number,
 *   revision: number,
 *   truncated: boolean,
 *   threads: InboxWireThread[],
 * }} InboxPush The body's `push` of `/internal/comment-inbox-push`.
 * @typedef {{
 *   page_id: string,
 *   acl_revision: number,
 *   lifecycle_revision: number,
 *   revision: number,
 *   purged?: true,
 * }} InboxRemoval The body of `/internal/comment-inbox-remove`.
 */

const READER_ROLES = new Set(["viewer", "commenter", "editor"]);

/**
 * `value` on one line, cut to `max` UTF-16 code units, the unit `length`
 * counts and the Catalog checks. The cut never leaves half a surrogate
 * pair.
 *
 * @param {unknown} value
 * @param {number} max
 */
function line(value, max) {
  const text = value === null || value === undefined ? "" : String(value);
  const cut = text.replace(/\s+/gu, " ").trim().slice(0, max);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * A message's author within WRITER_LIMITS, holding only the fields an
 * author has (model/author.mjs). Its labels are what the writer supplied.
 *
 * @param {any} author
 * @returns {InboxAuthor}
 */
function rowAuthor(author) {
  const name = line(author?.agent?.name, WRITER_LIMITS.agentName);
  const model = line(author?.agent?.model, WRITER_LIMITS.agentModel);
  return {
    principal: typeof author?.principal === "string" ? author.principal : "",
    displayName: line(author?.displayName, WRITER_LIMITS.displayName),
    driver: line(author?.driver, WRITER_LIMITS.driver),
    ...((name || model) && { agent: { ...(name && { name }), ...(model && { model }) } }),
  };
}

/** @param {any} message */
const preview = (message) => line(commentBodyProjection(message).body, COMMENT_INBOX_BOUNDS.text);

/**
 * One row per thread of `commentsDoc` that has a message not deleted, newest
 * activity first:
 *
 * ```
 * {
 *   thread_id,
 *   status: "open" | "resolved",
 *   quote,          // the passage a selection thread points at, or ""
 *   opening,        // the first message's text
 *   message_count,  // messages not deleted
 *   actors,         // each writer once, oldest first, at most BOUNDS.actors
 *   last: { message_id, created_at, author, preview },
 *   participants,   // every writing account; for inboxRecipients, never sent
 *   newest,         // `last`'s createdOrder; orders the rows, never sent
 * }
 * ```
 *
 * Text is on one line and cut to BOUNDS.text. A thread's first and newest
 * messages, and the rows themselves, are in the order the messages were
 * written (model/comment-order.mjs), so a reply is the newest message even
 * when its author's clock runs behind. `created_at` is that clock, for
 * display.
 *
 * @param {unknown} commentsDoc The comments document, or nothing.
 * @returns {InboxThread[]}
 */
export function inboxThreads(commentsDoc) {
  /** @type {InboxThread[]} */
  const rows = [];
  for (const [thread_id, thread] of Object.entries(commentThreads(commentsDoc))) {
    const messages = Object.entries(thread?.messages ?? {})
      .filter(([, message]) => message && !message.deletedAt)
      .map(([message_id, message]) => ({
        message_id,
        created_at: String(message.createdAt ?? ""),
        author: rowAuthor(message.author),
        order: createdOrder(message),
        message,
      }))
      .sort((a, b) => byCreated(a.order, b.order));
    const last = messages.at(-1);
    if (!last) continue;
    const actors = new Map();
    const participants = new Set();
    for (const { author } of messages) {
      if (author.principal) participants.add(author.principal);
      const key = actorKey(author);
      if (!actors.has(key)) actors.set(key, author);
    }
    rows.push({
      thread_id,
      status: String(thread.status?.value) === "resolved" ? "resolved" : "open",
      quote: line(thread.target?.quote, COMMENT_INBOX_BOUNDS.text),
      opening: preview(messages[0].message),
      message_count: messages.length,
      actors: [...actors.values()].slice(0, COMMENT_INBOX_BOUNDS.actors),
      last: {
        message_id: last.message_id,
        created_at: last.created_at,
        author: last.author,
        preview: preview(last.message),
      },
      participants: [...participants].sort(),
      newest: last.order,
    });
  }
  return rows.sort((a, b) => byCreated(b.newest, a.newest));
}

/**
 * The accounts whose inbox holds this Page, `[{ principal, source }]`: the
 * owner as `owned`, then as `shared` each account that wrote in a thread of
 * `threads` (inboxThreads), most recent activity first.
 *
 * A participant whose member row is not a reading role is left out, as
 * searchRecipients leaves one out: the row is a revocation this record
 * holds. A Project can still admit that person (a removal row blocks the
 * organization and domain grants, never Project membership), and then they
 * read the thread on the Page and not in their inbox. Telling the two apart
 * needs the Project's access list, which the host holds only as a lease
 * that lapses and is absent after a restart; recipients read from it would
 * come and go with the lease. A participant with no member row was admitted
 * another way (a Project, an organization or a domain grant) when they
 * wrote, and the host cannot see that access lapse, so a reader of `shared`
 * rows confirms access with this host before it shows one.
 *
 * At most BOUNDS.recipients. None while the Page is not active (trashed or
 * deleted), as for searchRecipients, and none for a Page with no thread: an
 * inbox holds threads, so a Page without one reaches no Catalog.
 *
 * @param {any} metadata The Page's host record.
 * @param {InboxThread[]} threads
 * @returns {InboxRecipient[]}
 */
export function inboxRecipients(metadata, threads) {
  if (pageState(metadata) !== "active" || !threads.length) return [];
  const members = metadata.acl?.members;
  /** @type {InboxRecipient[]} */
  const recipients = [{ principal: metadata.owner, source: "owned" }];
  const seen = new Set([metadata.owner]);
  for (const thread of threads)
    for (const principal of thread.participants) {
      if (recipients.length >= COMMENT_INBOX_BOUNDS.recipients) return recipients;
      if (seen.has(principal)) continue;
      seen.add(principal);
      const role = memberRow(members, principal)?.role;
      const revoked =
        Boolean(members && Object.hasOwn(members, principal)) && (!role || !READER_ROLES.has(role));
      if (!revoked) recipients.push({ principal, source: "shared" });
    }
  return recipients;
}

/**
 * The snapshot naming a Page's rows: SHA-256 hex of the builder's version,
 * the title and every row, participants included. It identifies a replay;
 * nextPushState orders two of them.
 *
 * @param {{ title: string, threads: InboxThread[] }} built
 */
export async function inboxSnapshot({ title, threads }) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([COMMENT_INBOX_BUILDER_VERSION, title, threads])),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The push for one recipient of one Page. `title` is the title as listings
 * store it (catalogTitle in worker/catalog.mjs), `threads` is inboxThreads'
 * output, the revisions are search-push.mjs's pushRevisions, and `state` is
 * the host's nextPushState for inboxSnapshot.
 *
 * The owner takes every thread; any other recipient takes the threads they
 * wrote in. Each row says whether the recipient is `participating`: their
 * account wrote in the thread, as its person or as its agent. An inbox
 * notifies on every reply to a thread its account takes part in, and once
 * for a thread it only holds (user-comment-inbox.mjs). Past BOUNDS.threads
 * or BOUNDS.bytes the push carries the rows with the newest activity that
 * fit and says `truncated`.
 *
 * @param {{
 *   pageId: string,
 *   title: string,
 *   threads: InboxThread[],
 *   aclRevision: number,
 *   lifecycleRevision: number,
 *   state: { revision: number },
 * }} inputs
 * @param {InboxRecipient} recipient
 * @returns {InboxPush}
 */
export function inboxPush(
  { pageId, title, threads, aclRevision, lifecycleRevision, state },
  { principal, source },
) {
  const rows =
    source === "owned"
      ? threads
      : threads.filter((thread) => thread.participants.includes(principal));
  const encoder = new TextEncoder();
  /** @type {InboxWireThread[]} */
  const sent = [];
  let bytes = 0;
  for (const { participants, newest: _newest, ...row } of rows) {
    if (sent.length === COMMENT_INBOX_BOUNDS.threads) break;
    const wire = { ...row, participating: participants.includes(principal) };
    bytes += encoder.encode(JSON.stringify(wire)).length;
    if (bytes > COMMENT_INBOX_BOUNDS.bytes) break;
    sent.push(wire);
  }
  return {
    page_id: pageId,
    title,
    acl_revision: aclRevision,
    lifecycle_revision: lifecycleRevision,
    revision: state.revision,
    truncated: sent.length < rows.length,
    threads: sent,
  };
}

/**
 * The removal for an account that held this Page and is no longer a
 * recipient, at the host's three revisions. `purged` says the Page is
 * permanently deleted, so the inbox drops its read marks too.
 *
 * @param {{
 *   pageId: string,
 *   aclRevision: number,
 *   lifecycleRevision: number,
 *   revision: number,
 *   purged?: boolean,
 * }} inputs
 * @returns {InboxRemoval}
 */
export function inboxRemoval({ pageId, aclRevision, lifecycleRevision, revision, purged = false }) {
  return {
    page_id: pageId,
    acl_revision: aclRevision,
    lifecycle_revision: lifecycleRevision,
    revision,
    ...(purged && { purged: /** @type {const} */ (true) }),
  };
}
