// @ts-check
/**
 * One account's comment inbox, in the SQLite storage of that account's
 * Catalog Durable Object: the threads that concern the account, across
 * every Page, and which of them its person has read. Every function is
 * synchronous and takes the object's `ctx.storage`. The Page host's side is
 * worker/comment-inbox-push.mjs, and docs/memos/pages-comment-notifications.md
 * has the design.
 *
 * A Page host pushes every row this account should hold for the Page
 * (inboxPush), and applyInboxPush replaces the Page's rows with them. The
 * rows are a projection of the Page's comments document. Two things about
 * them are decided here and nowhere else:
 *
 * - Order. `comment_inbox_state` holds a counter. A row takes the next
 *   number as its `activity_seq` when it is new, its newest message
 *   changed, or the account began taking part in it (`participating` went
 *   from false to true), so the inbox sorts by arrival and a reader's
 *   cursor is one number for every Page. A row that joins the `waiting`
 *   view always arrives after any cursor a listing returned before it
 *   joined. A message's `created_at` is its author's clock
 *   and orders nothing.
 * - Read marks. `comment_inbox_reads` holds, per thread, the ids of the
 *   last few messages the account's person was shown as its newest
 *   (INBOX_MARKS_PER_THREAD). A mark may arrive before the push that
 *   describes its message, and a late request from another tab may name an
 *   older message; keeping a few means neither undoes a newer mark. The
 *   mark that names a row's current newest message is always kept. Marks
 *   outlive a removal, so a Page that leaves Trash notifies no one again.
 *
 * Unread. A row is unread for the account's person when its newest message
 * was written by anyone else, their own agent included
 * (model/comment-actor.mjs), and the person has not read far enough:
 *
 * - A thread the account takes part in (`participating`) notifies on every
 *   reply: it is unread until a read mark names its newest message.
 * - A thread the account only holds, as the Page's owner does, notifies
 *   once: it is unread until it has any read mark. Later replies between
 *   other people move the row up and are not counted.
 *
 * So the person's own comment is never unread, and replying to a thread
 * reads it.
 *
 * The write fence. Each push and removal carries the Page host's
 * `acl_revision`, `lifecycle_revision` and comment push `revision`. The
 * host is single-threaded and none of the three ever decreases, so a
 * delivery with any one lower than the stored value is stale and changes
 * nothing. A removal deletes the Page's rows and leaves a tombstone holding
 * the three revisions; a tombstoned Page takes a push only when one of the
 * three is higher. The push revision is part of that because an account
 * can stop being a recipient with no access change, by deleting its only
 * message, and its next comment raises only the push revision.
 *
 * A permanently deleted Page's removal says `purged`, and that is the last
 * state the Page has here. It applies whatever the fence holds, drops the
 * Page's read marks, and from then on the Page takes no push and no read
 * mark: a deleted Page's host never pushes again, so a mark that arrived
 * late would have nothing to remove it.
 *
 * `shared` rows can outlive the access that put them here. A reader that
 * shows one confirms the account's access with the Page host first, as
 * search does for a shared hit. This module confirms nothing.
 */
import { WRITER_LIMITS } from "../model/author.mjs";
import { isAgentAuthor } from "../model/comment-actor.mjs";
import { MAX_PAGE_TITLE } from "../shared/page-title.mjs";
import { COMMENT_INBOX_BOUNDS, COMMENT_INBOX_SOURCES } from "./comment-inbox-push.mjs";
import { migrateObjectSchema } from "./object-sql-schema.mjs";

/**
 * @typedef {import("./comment-inbox-push.mjs").InboxAuthor} InboxAuthor
 * @typedef {import("./comment-inbox-push.mjs").InboxWireThread} InboxWireThread
 * @typedef {import("./comment-inbox-push.mjs").InboxPush} InboxPush
 * @typedef {import("./comment-inbox-push.mjs").InboxRemoval} InboxRemoval
 * @typedef {import("./comment-inbox-push.mjs").InboxSource} InboxSource
 *
 * @typedef {{ toArray(): any[], one(): any }} SqlCursor
 * @typedef {{ exec(query: string, ...bindings: unknown[]): SqlCursor }} Sql
 * @typedef {{ sql: Sql, transactionSync: <T>(work: () => T) => T }} InboxStorage
 *   The part of a Durable Object's `ctx.storage` the inbox uses.
 *
 * @typedef {{ acl_revision: number, lifecycle_revision: number, revision: number }} Revisions
 * @typedef {Revisions & { removed: number, purged: number }} Fence
 *   A `comment_inbox_pages` row's fence columns.
 * @typedef {"unread" | "waiting" | "open" | "resolved" | "agents"} InboxView
 * @typedef {"unread" | "waiting"} InboxReadScope
 *   The rows a Mark all read (markInboxReadThrough) covers.
 */

export class CommentInboxError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code = "invalid_comment_inbox") {
    super(message);
    this.code = code;
  }
}
/** @param {string} message */
const invalid = (message) => new CommentInboxError(message);

export const COMMENT_INBOX_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "comment_inbox",
    statements: Object.freeze([
      // Normative: one row per Page a host has pushed or removed, the write
      // fence. `removed` marks a tombstone: no title, no source, no thread
      // rows, only the three revisions. `purged` marks the tombstone of a
      // permanently deleted Page, which nothing reopens. No host can
      // regenerate a removal it already delivered, so nothing clears this
      // table.
      `CREATE TABLE IF NOT EXISTS comment_inbox_pages (
        page_id TEXT PRIMARY KEY,
        source TEXT CHECK (source IN ('owned', 'shared')),
        title TEXT NOT NULL DEFAULT '',
        acl_revision INTEGER NOT NULL DEFAULT 0,
        lifecycle_revision INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 0,
        truncated INTEGER NOT NULL DEFAULT 0,
        removed INTEGER NOT NULL DEFAULT 0,
        purged INTEGER NOT NULL DEFAULT 0,
        applied_at INTEGER NOT NULL
      )`,
      // Projection of a Page's comments document: one row per thread, as
      // the host's last applied push named it. `last_principal` and
      // `last_agent` repeat `last_author` for the unread test. `activity_seq`
      // is assigned here on arrival, so a rebuild from the hosts orders the
      // rows by the rebuild.
      `CREATE TABLE IF NOT EXISTS comment_inbox_threads (
        page_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
        quote TEXT NOT NULL,
        opening TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        participating INTEGER NOT NULL,
        actors TEXT NOT NULL,
        last_message_id TEXT NOT NULL,
        last_created_at TEXT NOT NULL,
        last_author TEXT NOT NULL,
        last_principal TEXT NOT NULL,
        last_agent INTEGER NOT NULL,
        last_preview TEXT NOT NULL,
        activity_seq INTEGER NOT NULL,
        PRIMARY KEY (page_id, thread_id)
      )`,
      `CREATE INDEX IF NOT EXISTS comment_inbox_threads_activity
        ON comment_inbox_threads (activity_seq)`,
      // Normative, the only copy: messages this account's person was shown
      // as the newest of a thread, the latest INBOX_MARKS_PER_THREAD per
      // thread and the one naming the row's newest message. No removal or
      // rebuild of the projection clears it; a push
      // drops the marks of threads it no longer names, and a purged Page's
      // removal drops the Page's.
      `CREATE TABLE IF NOT EXISTS comment_inbox_reads (
        page_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        read_at INTEGER NOT NULL,
        PRIMARY KEY (page_id, thread_id, message_id)
      )`,
      // Normative: the arrival counter. It never decreases, so a cursor a
      // reader kept stays meaningful after rows are deleted.
      `CREATE TABLE IF NOT EXISTS comment_inbox_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        activity_seq INTEGER NOT NULL
      )`,
      `INSERT OR IGNORE INTO comment_inbox_state (id, activity_seq) VALUES (1, 0)`,
    ]),
  }),
]);

/**
 * Whether this object has inbox tables: the inbox was on for it at some
 * time. A deployment that turned the inbox off still honors a purged
 * Page's removal for an object that has them.
 *
 * @param {InboxStorage} storage
 */
export function commentInboxExists(storage) {
  return (
    storage.sql
      .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'comment_inbox_schema'")
      .toArray().length > 0
  );
}

/**
 * Create or upgrade the inbox tables. Returns the schema version.
 *
 * @param {InboxStorage} storage
 * @param {() => string} [now] The time a migration is recorded at, ISO.
 */
export function migrateCommentInbox(storage, now) {
  return migrateObjectSchema(storage, {
    table: "comment_inbox_schema",
    migrations: COMMENT_INBOX_MIGRATIONS,
    ...(now && { now }),
  });
}

/** The most characters of a thread id or a message id (model/comments.mjs
 * bounds one at 256 UTF-8 bytes). */
const ID_MAX = 256;
const PRINCIPAL_MAX = 1024;
/** The most read marks one markInboxRead call takes. */
export const INBOX_READ_MARKS_MAX = COMMENT_INBOX_BOUNDS.threads;
/** The read marks kept per thread, latest received first, beside the mark
 * that names the row's newest message. */
export const INBOX_MARKS_PER_THREAD = 4;
export const INBOX_DEFAULT_LIMIT = 50;
export const INBOX_MAX_LIMIT = 100;

/**
 * What listInbox can ask for:
 *
 * - `unread`: rows unread for the account's person, open or resolved.
 * - `waiting`: the `unread` rows of threads the account takes part in
 *   (`participating`). They wait on the account's person.
 * - `open`, `resolved`: every row with that status.
 * - `agents`: open rows whose newest message a person wrote, this account's
 *   or anyone's. They wait on an agent.
 *
 * @type {readonly InboxView[]}
 */
export const INBOX_VIEWS = Object.freeze(["unread", "waiting", "open", "resolved", "agents"]);

/** The rows a Mark all read can cover: the views whose rows are unread rows.
 * @type {readonly InboxReadScope[]} */
export const INBOX_READ_SCOPES = Object.freeze(["unread", "waiting"]);

/** @type {(value: unknown) => value is number} */
const isCount = (value) => Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0;
/** @type {(value: unknown, max: number) => value is string} */
const isText = (value, max) => typeof value === "string" && value.length <= max;
/** @type {(value: unknown) => value is string} */
const isId = (value) => isText(value, ID_MAX) && value.length > 0;

/** @param {any} value A push or a removal, as received. */
function validateRevisions(value) {
  if (!isCount(value?.acl_revision) || !isCount(value?.lifecycle_revision))
    throw invalid("acl_revision and lifecycle_revision must be non-negative integers");
  if (!isCount(value.revision)) throw invalid("revision must be a non-negative integer");
}

/**
 * `author` holding exactly an author's fields, or a refusal.
 *
 * @param {any} author As received.
 * @returns {InboxAuthor}
 */
function validAuthor(author) {
  const agent = author?.agent;
  if (
    !isText(author?.principal, PRINCIPAL_MAX) ||
    !isText(author.displayName, WRITER_LIMITS.displayName) ||
    !isText(author.driver, WRITER_LIMITS.driver) ||
    (agent !== undefined &&
      (agent === null ||
        typeof agent !== "object" ||
        (agent.name !== undefined && !isText(agent.name, WRITER_LIMITS.agentName)) ||
        (agent.model !== undefined && !isText(agent.model, WRITER_LIMITS.agentModel))))
  )
    throw invalid("An author needs principal, displayName and driver within their bounds");
  return {
    principal: author.principal,
    displayName: author.displayName,
    driver: author.driver,
    ...(agent && {
      agent: {
        ...(agent.name !== undefined && { name: agent.name }),
        ...(agent.model !== undefined && { model: agent.model }),
      },
    }),
  };
}

/**
 * `thread` as a stored row's values, or a refusal.
 *
 * @param {any} thread As received.
 * @returns {InboxWireThread}
 */
function validThread(thread) {
  const { text, actors } = COMMENT_INBOX_BOUNDS;
  if (!isId(thread?.thread_id)) throw invalid("thread_id is required");
  if (thread.status !== "open" && thread.status !== "resolved")
    throw invalid("status must be 'open' or 'resolved'");
  if (!isText(thread.quote, text) || !isText(thread.opening, text))
    throw invalid(`quote and opening must be strings of at most ${text} characters`);
  if (!isCount(thread.message_count) || !thread.message_count)
    throw invalid("message_count must be a positive integer");
  if (typeof thread.participating !== "boolean") throw invalid("participating must be a boolean");
  if (!Array.isArray(thread.actors) || thread.actors.length > actors)
    throw invalid(`actors must list at most ${actors} authors`);
  const last = thread.last;
  if (!isId(last?.message_id) || !isText(last.created_at, 64) || !isText(last.preview, text))
    throw invalid("last needs message_id, created_at and a preview within its bound");
  return {
    thread_id: thread.thread_id,
    status: thread.status,
    quote: thread.quote,
    opening: thread.opening,
    message_count: thread.message_count,
    participating: thread.participating,
    actors: thread.actors.map(validAuthor),
    last: {
      message_id: last.message_id,
      created_at: last.created_at,
      author: validAuthor(last.author),
      preview: last.preview,
    },
  };
}

/**
 * The threads of `push`, validated, or a refusal.
 *
 * @param {any} push As received.
 * @param {unknown} source
 * @returns {InboxWireThread[]}
 */
function validatePush(push, source) {
  if (!COMMENT_INBOX_SOURCES.includes(/** @type {InboxSource} */ (source)))
    throw invalid("source must be 'owned' or 'shared'");
  if (!isId(push?.page_id)) throw invalid("page_id is required");
  if (!isText(push.title, MAX_PAGE_TITLE))
    throw invalid(`title must be a string of at most ${MAX_PAGE_TITLE} characters`);
  validateRevisions(push);
  if (typeof push.truncated !== "boolean") throw invalid("truncated must be a boolean");
  if (!Array.isArray(push.threads) || push.threads.length > COMMENT_INBOX_BOUNDS.threads)
    throw invalid(`threads must list at most ${COMMENT_INBOX_BOUNDS.threads} rows`);
  /** @type {InboxWireThread[]} */
  const threads = push.threads.map(validThread);
  if (new Set(threads.map((thread) => thread.thread_id)).size !== threads.length)
    throw invalid("A push names each thread once");
  return threads;
}

/** @type {(sql: Sql, pageId: string) => Fence | undefined} */
const fenceOf = (sql, pageId) =>
  sql
    .exec(
      `SELECT acl_revision, lifecycle_revision, revision, removed, purged
      FROM comment_inbox_pages WHERE page_id = ?`,
      pageId,
    )
    .toArray()[0];

/**
 * Whether `delivery` is below the `stored` fence in any revision.
 *
 * @type {(stored: Revisions, delivery: Revisions) => boolean}
 */
const stale = (stored, delivery) =>
  delivery.acl_revision < stored.acl_revision ||
  delivery.lifecycle_revision < stored.lifecycle_revision ||
  delivery.revision < stored.revision;

/**
 * Whether `delivery` is above the `stored` fence in any revision.
 *
 * @type {(stored: Revisions, delivery: Revisions) => boolean}
 */
const newer = (stored, delivery) =>
  delivery.acl_revision > stored.acl_revision ||
  delivery.lifecycle_revision > stored.lifecycle_revision ||
  delivery.revision > stored.revision;

/**
 * Take the next `count` arrival numbers; returns the first.
 *
 * @param {Sql} sql
 * @param {number} count
 * @returns {number}
 */
function reserveActivity(sql, count) {
  const { activity_seq } = sql
    .exec(
      `UPDATE comment_inbox_state SET activity_seq = activity_seq + ? WHERE id = 1
      RETURNING activity_seq`,
      count,
    )
    .one();
  return activity_seq - count + 1;
}

/**
 * Apply one Page's push (comment-inbox-push.mjs inboxPush) from a host that
 * reaches this account as `source`: the Page's rows become exactly the
 * push's. Returns `{ applied }`; false for a stale push, for one over a
 * tombstone that no revision passes, or for a purged Page.
 *
 * A row keeps its `activity_seq` while its newest message is the one
 * stored and the account's taking part is unchanged. A new row, a row whose
 * newest message changed, and a row the account began taking part in take
 * the next numbers, the push's newest row the highest. The last keeps a
 * Mark all read of the `waiting` view (markInboxReadThrough) from marking a
 * row that joined that view after the listing whose cursor it sends. Unless the push is
 * `truncated`, a thread the inbox held and the push does not name loses its
 * read marks: the thread is gone, or this account no longer takes part in
 * it. Marks for a thread the inbox never held stay, because the person's
 * view of the Page can be ahead of a push still on its way.
 *
 * @param {InboxStorage} storage
 * @param {InboxPush} push As received; refused unless it holds this shape.
 * @param {{ source: InboxSource, now?: number }} options
 * @returns {{ applied: boolean }}
 */
export function applyInboxPush(storage, push, { source, now = Date.now() }) {
  const threads = validatePush(push, source);
  const { sql } = storage;
  return storage.transactionSync(() => {
    const stored = fenceOf(sql, push.page_id);
    if (
      stored &&
      (stored.purged || stale(stored, push) || (stored.removed && !newer(stored, push)))
    )
      return { applied: false };
    const held = new Map(
      sql
        .exec(
          `SELECT thread_id, last_message_id, participating, activity_seq
          FROM comment_inbox_threads WHERE page_id = ?`,
          push.page_id,
        )
        .toArray()
        .map((row) => [row.thread_id, row]),
    );
    const moved = threads.filter((thread) => {
      const stored = held.get(thread.thread_id);
      return (
        stored?.last_message_id !== thread.last.message_id ||
        (!stored.participating && thread.participating)
      );
    });
    // The push lists newest activity first, so its last moved row arrived
    // earliest.
    let next = moved.length ? reserveActivity(sql, moved.length) : 0;
    const arrival = new Map([...moved].reverse().map((thread) => [thread.thread_id, next++]));
    sql.exec("DELETE FROM comment_inbox_threads WHERE page_id = ?", push.page_id);
    for (const thread of threads)
      sql.exec(
        `INSERT INTO comment_inbox_threads (page_id, thread_id, status, quote, opening,
          message_count, participating, actors, last_message_id, last_created_at,
          last_author, last_principal, last_agent, last_preview, activity_seq)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        push.page_id,
        thread.thread_id,
        thread.status,
        thread.quote,
        thread.opening,
        thread.message_count,
        thread.participating ? 1 : 0,
        JSON.stringify(thread.actors),
        thread.last.message_id,
        thread.last.created_at,
        JSON.stringify(thread.last.author),
        thread.last.author.principal,
        isAgentAuthor(thread.last.author) ? 1 : 0,
        thread.last.preview,
        arrival.get(thread.thread_id) ?? held.get(thread.thread_id).activity_seq,
      );
    if (!push.truncated) {
      const named = new Set(threads.map((thread) => thread.thread_id));
      for (const thread_id of held.keys())
        if (!named.has(thread_id))
          sql.exec(
            "DELETE FROM comment_inbox_reads WHERE page_id = ? AND thread_id = ?",
            push.page_id,
            thread_id,
          );
    }
    sql.exec(
      `INSERT INTO comment_inbox_pages (page_id, source, title, acl_revision,
        lifecycle_revision, revision, truncated, removed, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT (page_id) DO UPDATE SET
        source = excluded.source, title = excluded.title,
        acl_revision = excluded.acl_revision,
        lifecycle_revision = excluded.lifecycle_revision, revision = excluded.revision,
        truncated = excluded.truncated, removed = 0, applied_at = excluded.applied_at`,
      push.page_id,
      source,
      push.title,
      push.acl_revision,
      push.lifecycle_revision,
      push.revision,
      push.truncated ? 1 : 0,
      now,
    );
    return { applied: true };
  });
}

/**
 * Remove one Page from this inbox (comment-inbox-push.mjs inboxRemoval):
 * the account is no longer a recipient, or the Page left the active state.
 * Its rows go and its `comment_inbox_pages` row stays as a tombstone
 * holding the three revisions, so a delayed or replayed push can't bring
 * the rows back. A removal for a Page the inbox never held writes the
 * tombstone too. Read marks stay unless the removal says `purged`.
 *
 * Refused when any revision is lower than the stored one, unless the
 * removal says `purged`: a permanent deletion applies at any revisions,
 * because the host that sends it deletes its own record of this inbox on
 * the answer. Any removal of an already purged Page changes nothing and is
 * applied. Returns `{ applied }`.
 *
 * @param {InboxStorage} storage
 * @param {InboxRemoval} removal As received; refused unless it holds this shape.
 * @param {{ now?: number }} [options]
 * @returns {{ applied: boolean }}
 */
export function applyInboxRemoval(storage, removal, { now = Date.now() } = {}) {
  if (!isId(removal?.page_id)) throw invalid("page_id is required");
  validateRevisions(removal);
  if (removal.purged !== undefined && typeof removal.purged !== "boolean")
    throw invalid("purged must be a boolean");
  const { sql } = storage;
  return storage.transactionSync(() => {
    const purged = removal.purged === true;
    const stored = fenceOf(sql, removal.page_id);
    if (stored?.purged) return { applied: true };
    if (stored && !purged && stale(stored, removal)) return { applied: false };
    sql.exec("DELETE FROM comment_inbox_threads WHERE page_id = ?", removal.page_id);
    if (purged) sql.exec("DELETE FROM comment_inbox_reads WHERE page_id = ?", removal.page_id);
    // A purge can arrive below the stored fence, so each revision keeps the
    // higher value.
    sql.exec(
      `INSERT INTO comment_inbox_pages (page_id, acl_revision, lifecycle_revision, revision,
        removed, purged, applied_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT (page_id) DO UPDATE SET
        source = NULL, title = '',
        acl_revision = max(acl_revision, excluded.acl_revision),
        lifecycle_revision = max(lifecycle_revision, excluded.lifecycle_revision),
        revision = max(revision, excluded.revision),
        truncated = 0, removed = 1, purged = excluded.purged,
        applied_at = excluded.applied_at`,
      removal.page_id,
      removal.acl_revision,
      removal.lifecycle_revision,
      removal.revision,
      purged ? 1 : 0,
      now,
    );
    return { applied: true };
  });
}

/**
 * Bound each thread's marks, of one Page or of every Page: the mark naming
 * the row's newest message stays, and of the others the latest
 * INBOX_MARKS_PER_THREAD received. The inbox cannot order two message ids,
 * so arrival is the only order it has for the rest; the mark that makes the
 * row read must not depend on it, or late marks for older messages would
 * make a read thread unread.
 *
 * @param {Sql} sql
 * @param {string | null} [pageId]
 */
function pruneMarks(sql, pageId = null) {
  sql.exec(
    `DELETE FROM comment_inbox_reads WHERE rowid IN (
      SELECT rowid FROM (
        SELECT r.rowid AS rowid, row_number() OVER (
          PARTITION BY r.page_id, r.thread_id ORDER BY r.read_at DESC, r.rowid DESC
        ) AS place
        FROM comment_inbox_reads r
        WHERE (? IS NULL OR r.page_id = ?) AND NOT EXISTS (
          SELECT 1 FROM comment_inbox_threads t
          WHERE t.page_id = r.page_id AND t.thread_id = r.thread_id
            AND t.last_message_id = r.message_id
        )
      ) WHERE place > ?
    )`,
    pageId,
    pageId,
    INBOX_MARKS_PER_THREAD,
  );
}

/**
 * Refuse a markInboxRead request that does not hold its shape, before
 * anything is asked of a Page host or written.
 *
 * @param {{ pageId: unknown, marks: unknown }} read As received.
 */
export function checkInboxMarks({ pageId, marks }) {
  if (!isId(pageId)) throw invalid("page_id is required");
  if (!Array.isArray(marks) || !marks.length || marks.length > INBOX_READ_MARKS_MAX)
    throw invalid(`marks must list 1 to ${INBOX_READ_MARKS_MAX} threads`);
  for (const mark of marks)
    if (!isId(mark?.thread_id) || !isId(mark.message_id))
      throw invalid("Each mark needs thread_id and message_id");
}

/**
 * Whether the inbox holds rows for `pageId`: a host pushed the Page to this
 * account and has not removed it since.
 *
 * @param {InboxStorage} storage
 * @param {string} pageId
 */
export function inboxHolds(storage, pageId) {
  return (
    storage.sql
      .exec("SELECT 1 FROM comment_inbox_pages WHERE page_id = ? AND removed = 0", pageId)
      .toArray().length > 0
  );
}

/**
 * Record that this account's person has seen `marks`, `[{ thread_id,
 * message_id }]`, on one Page: for each thread, the newest message their
 * view displayed (model/comment-order.mjs). A mark joins the thread's
 * earlier ones and never replaces them, so a late request that names an
 * older message leaves the thread read.
 *
 * Marks are kept only for a Page the inbox holds (inboxHolds), and the
 * answer says whether they were. A Page's permanent deletion reaches the
 * inboxes the Page pushed to and no others, so a mark for any other Page
 * would have nothing to remove it; a purged Page is one of those. Within a
 * held Page nothing checks that the inbox holds the thread, because the
 * person's view of the Page can be ahead of the host's push. Marks for
 * threads the inbox does not hold are kept for the INBOX_READ_MARKS_MAX
 * threads of the Page marked last, so a caller that names made-up threads
 * cannot grow the table.
 *
 * @param {InboxStorage} storage
 * @param {{
 *   pageId: string,
 *   marks: { thread_id: string, message_id: string }[],
 *   now?: number,
 * }} read As received; refused unless it holds this shape.
 * @returns {boolean} Whether the inbox holds the Page and kept the marks.
 */
export function markInboxRead(storage, { pageId, marks, now = Date.now() }) {
  checkInboxMarks({ pageId, marks });
  const { sql } = storage;
  return storage.transactionSync(() => {
    if (!inboxHolds(storage, pageId)) return false;
    for (const { thread_id, message_id } of marks)
      sql.exec(
        `INSERT INTO comment_inbox_reads (page_id, thread_id, message_id, read_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (page_id, thread_id, message_id) DO UPDATE SET
          read_at = max(read_at, excluded.read_at)`,
        pageId,
        thread_id,
        message_id,
        now,
      );
    pruneMarks(sql, pageId);
    sql.exec(
      `DELETE FROM comment_inbox_reads WHERE page_id = ? AND thread_id IN (
        SELECT thread_id FROM (
          SELECT r.thread_id AS thread_id, row_number() OVER (
            ORDER BY max(r.read_at) DESC, max(r.rowid) DESC
          ) AS place
          FROM comment_inbox_reads r
          WHERE r.page_id = ? AND NOT EXISTS (
            SELECT 1 FROM comment_inbox_threads t
            WHERE t.page_id = r.page_id AND t.thread_id = r.thread_id
          )
          GROUP BY r.thread_id
        ) WHERE place > ?
      )`,
      pageId,
      pageId,
      INBOX_READ_MARKS_MAX,
    );
    return true;
  });
}

/**
 * Mark every row of `view` read as it stood at `through`, an `activity_seq`
 * a listing returned as its `cursor`. A row that took a later number stays
 * unread, so a reply that arrives while the person looks at the list is not
 * lost. A `through` ahead of the inbox's counter is refused: sent again
 * after a lost answer, it would read rows that arrived in between.
 *
 * `view` is one of INBOX_READ_SCOPES. `unread` marks every row; `waiting`
 * marks only rows of threads the account takes part in, so an unread thread
 * on a Page the account only holds stays unread. Each covered row gets a
 * mark naming its newest message, which leaves a row that was already read
 * read.
 *
 * @param {InboxStorage} storage
 * @param {{ through: number, view?: InboxReadScope, now?: number }} read
 */
export function markInboxReadThrough(storage, { through, view = "unread", now = Date.now() }) {
  if (!isCount(through)) throw invalid("through must be a cursor a listing returned");
  if (!INBOX_READ_SCOPES.includes(view))
    throw invalid(`view must be one of ${INBOX_READ_SCOPES.join(", ")}`);
  const { sql } = storage;
  storage.transactionSync(() => {
    const state = sql.exec("SELECT activity_seq FROM comment_inbox_state WHERE id = 1").one();
    if (through > Number(state.activity_seq))
      throw invalid("through must be a cursor a listing returned");
    sql.exec(
      `INSERT INTO comment_inbox_reads (page_id, thread_id, message_id, read_at)
      SELECT page_id, thread_id, last_message_id, ? FROM comment_inbox_threads
      WHERE activity_seq <= ? AND (? = 'unread' OR participating = 1)
      ON CONFLICT (page_id, thread_id, message_id) DO UPDATE SET
        read_at = max(read_at, excluded.read_at)`,
      now,
      through,
      view,
    );
    pruneMarks(sql);
  });
}

/** SQL for "row `t` is unread for the person of the account bound next":
 * someone else wrote its newest message, and no read mark covers it. A mark
 * covers a thread the account takes part in when it names the newest
 * message, and a thread the account only holds when there is one at all. */
const UNREAD = `NOT (t.last_principal = ? AND t.last_agent = 0)
  AND NOT EXISTS (SELECT 1 FROM comment_inbox_reads r
    WHERE r.page_id = t.page_id AND r.thread_id = t.thread_id
      AND (t.participating = 0 OR r.message_id = t.last_message_id))`;

/** @type {Readonly<Record<InboxView, string>>} */
const VIEW_FILTER = Object.freeze({
  unread: UNREAD,
  waiting: `${UNREAD} AND t.participating = 1`,
  open: "t.status = 'open'",
  resolved: "t.status = 'resolved'",
  agents: "t.status = 'open' AND t.last_agent = 0",
});

/**
 * One page of this account's inbox, newest arrival first:
 *
 * ```
 * {
 *   threads: [{ page_id, title, source, page_truncated, thread_id, status,
 *     quote, opening, message_count, participating, actors, last: {
 *     message_id, created_at, author, preview }, activity_seq, unread }],
 *   cursor,  // the inbox's arrival counter now
 *   more,    // whether older rows match
 * }
 * ```
 *
 * `page_truncated` is true when the Page's last push held only its newest
 * threads, so the Page has threads this account would hold that the inbox
 * does not. `principal` is this account, for the unread test. `view` is one of
 * INBOX_VIEWS. `after` keeps rows that arrived after that cursor, for a
 * reader that kept the last `cursor` it was given; `before` keeps rows that
 * arrived before an `activity_seq`, for the next page. A row whose newest
 * message changes takes a new number, so a row that moves up between two
 * `before` pages is in neither. A complete read is the `before` pages, then
 * a catch-up: a listing with `after` set to the first page's `cursor`, and
 * its own `before` pages with that same `after`. The reader keeps a new
 * cursor only once a catch-up ends. Rows are candidates: see the module
 * header for `shared` ones.
 *
 * @param {InboxStorage} storage
 * @param {{
 *   principal: string,
 *   view?: InboxView,
 *   after?: number,
 *   before?: number | null,
 *   limit?: number,
 * }} query
 */
export function listInbox(
  storage,
  { principal, view = "unread", after = 0, before = null, limit = INBOX_DEFAULT_LIMIT },
) {
  if (!isText(principal, PRINCIPAL_MAX) || !principal) throw invalid("principal is required");
  if (!INBOX_VIEWS.includes(view)) throw invalid(`view must be one of ${INBOX_VIEWS.join(", ")}`);
  if (!isCount(after) || (before !== null && !isCount(before)))
    throw invalid("after and before must be cursors a listing returned");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > INBOX_MAX_LIMIT)
    throw invalid(`limit must be 1 to ${INBOX_MAX_LIMIT}`);
  const { sql } = storage;
  const rows = sql
    .exec(
      `SELECT t.*, p.title, p.source, p.truncated AS page_truncated, (${UNREAD}) AS unread
      FROM comment_inbox_threads t JOIN comment_inbox_pages p ON p.page_id = t.page_id
      WHERE (${VIEW_FILTER[view]}) AND t.activity_seq > ? AND t.activity_seq < ?
      ORDER BY t.activity_seq DESC LIMIT ?`,
      principal,
      ...(view === "unread" || view === "waiting" ? [principal] : []),
      after,
      before ?? Number.MAX_SAFE_INTEGER,
      limit + 1,
    )
    .toArray();
  const cursor = sql.exec("SELECT activity_seq FROM comment_inbox_state WHERE id = 1").one();
  return {
    threads: rows.slice(0, limit).map((row) => ({
      page_id: row.page_id,
      title: row.title,
      source: row.source,
      page_truncated: Boolean(row.page_truncated),
      thread_id: row.thread_id,
      status: row.status,
      quote: row.quote,
      opening: row.opening,
      message_count: row.message_count,
      participating: Boolean(row.participating),
      actors: JSON.parse(row.actors),
      last: {
        message_id: row.last_message_id,
        created_at: row.last_created_at,
        author: JSON.parse(row.last_author),
        preview: row.last_preview,
      },
      activity_seq: row.activity_seq,
      unread: Boolean(row.unread),
    })),
    cursor: cursor.activity_seq,
    more: rows.length > limit,
  };
}

/**
 * How many rows are unread for this account's person: `{ total, shared,
 * waiting, pages }`. `pages` maps each Page with any to `{ source, unread }`,
 * `shared` is the part of `total` on Pages the account does not own, and
 * `waiting` is the part of `total` in threads the account takes part in:
 * the rows of the `waiting` view.
 * Nothing here confirms access, so `shared` can count rows a listing would
 * leave out, and a `shared` entry of `pages` names a Page the account may
 * no longer open: a caller returns such an entry only for a Page whose host
 * confirmed access. `total - shared` counts only the account's own Pages.
 *
 * @param {InboxStorage} storage
 * @param {{ principal: string }} query
 * @returns {{
 *   total: number,
 *   shared: number,
 *   waiting: number,
 *   pages: Map<string, { source: "owned" | "shared", unread: number }>,
 * }}
 */
export function inboxUnread(storage, { principal }) {
  if (!isText(principal, PRINCIPAL_MAX) || !principal) throw invalid("principal is required");
  const rows = storage.sql
    .exec(
      `SELECT t.page_id, p.source, count(*) AS unread, sum(t.participating) AS waiting
      FROM comment_inbox_threads t JOIN comment_inbox_pages p ON p.page_id = t.page_id
      WHERE ${UNREAD} GROUP BY t.page_id`,
      principal,
    )
    .toArray();
  let total = 0;
  let shared = 0;
  let waiting = 0;
  for (const row of rows) {
    total += row.unread;
    waiting += row.waiting;
    if (row.source === "shared") shared += row.unread;
  }
  return {
    total,
    shared,
    waiting,
    pages: new Map(
      rows.map((row) => [row.page_id, { source: row.source, unread: Number(row.unread) }]),
    ),
  };
}
