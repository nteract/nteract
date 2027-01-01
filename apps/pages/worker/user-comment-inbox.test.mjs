import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { COMMENT_INBOX_BOUNDS } from "./comment-inbox-push.ts";
import {
  COMMENT_INBOX_MIGRATIONS,
  CommentInboxError,
  INBOX_MARKS_PER_THREAD,
  INBOX_MAX_LIMIT,
  INBOX_READ_MARKS_MAX,
  applyInboxPush,
  commentInboxExists,
  inboxArrivals,
  inboxHolds,
  applyInboxRemoval,
  inboxUnread,
  listInbox,
  markInboxRead,
  markInboxReadThrough,
  migrateCommentInbox,
} from "./user-comment-inbox.ts";
import { migrateObjectSchema } from "./object-sql-schema.ts";

const ME = "user:fixture:me";
const OTHER = "user:fixture:other";
const PAGE = "00000001-0000-4000-8000-000000000000";
const SECOND = "00000002-0000-4000-8000-000000000000";

const person = (principal) => ({ principal, displayName: "Person", driver: "Browser" });
const agent = (principal, name = "Claude") => ({
  principal,
  displayName: "Person",
  driver: "Claude Code",
  agent: { name },
});

/** A thread row the account takes part in, whose newest message is
 * `message_id`, written by `author`. */
const thread = (thread_id, message_id, author, extra = {}) => ({
  thread_id,
  status: "open",
  quote: "",
  opening: "Opening",
  message_count: 1,
  participating: true,
  actors: [author],
  last: { message_id, created_at: "2026-11-30T12:00:00.000Z", author, preview: "Preview" },
  ...extra,
});

const push = (page_id, revision, threads, extra = {}) => ({
  page_id,
  title: "Plan",
  acl_revision: 1,
  lifecycle_revision: 1,
  revision,
  truncated: false,
  threads,
  ...extra,
});

function inbox(t) {
  const storage = sqliteObject(t);
  assert.equal(commentInboxExists(storage), false);
  migrateCommentInbox(storage);
  assert.equal(commentInboxExists(storage), true);
  const apply = (body, source = "owned") => applyInboxPush(storage, body, { source });
  const list = (options = {}) => listInbox(storage, { principal: ME, ...options });
  const ids = (options) => list(options).threads.map((row) => row.thread_id);
  return { storage, apply, list, ids };
}

test("a pushed thread lists with its Page, and is unread by who spoke last", (t) => {
  const { apply, list } = inbox(t);
  assert.deepEqual(
    apply(
      push(PAGE, 1, [
        thread("by-me", "m1", person(ME)),
        thread("by-my-agent", "m2", agent(ME)),
        thread("by-another", "m3", person(OTHER), { quote: "the 14th", message_count: 4 }),
      ]),
    ),
    { applied: true },
  );
  const { threads, cursor, more } = list({ view: "open" });
  assert.deepEqual(
    threads.map((row) => [row.thread_id, row.unread]),
    [
      ["by-me", false],
      ["by-my-agent", true],
      ["by-another", true],
    ],
  );
  assert.deepEqual(threads[2], {
    page_id: PAGE,
    title: "Plan",
    source: "owned",
    page_truncated: false,
    thread_id: "by-another",
    status: "open",
    quote: "the 14th",
    opening: "Opening",
    message_count: 4,
    participating: true,
    actors: [person(OTHER)],
    last: {
      message_id: "m3",
      created_at: "2026-11-30T12:00:00.000Z",
      author: person(OTHER),
      preview: "Preview",
    },
    activity_seq: 1,
    unread: true,
  });
  assert.equal(cursor, 3);
  assert.equal(more, false);
});

test("reading a message clears its thread until a newer one arrives", (t) => {
  const { storage, apply, ids } = inbox(t);
  apply(push(PAGE, 1, [thread("a", "m1", person(OTHER))]));
  assert.deepEqual(ids(), ["a"]);
  markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "a", message_id: "m1" }] });
  assert.deepEqual(ids(), []);
  apply(push(PAGE, 2, [thread("a", "m2", agent(ME), { message_count: 2 })]));
  assert.deepEqual(ids(), ["a"]);
  apply(push(PAGE, 3, [thread("a", "m3", person(ME), { message_count: 3 })]));
  assert.deepEqual(ids(), [], "replying reads the thread");
});

test("a thread the account only holds notifies once, until the account takes part", (t) => {
  const { storage, apply, ids } = inbox(t);
  const held = { participating: false };
  apply(push(PAGE, 1, [thread("a", "m1", person(OTHER), held)]));
  assert.deepEqual(ids(), ["a"], "a new thread on a Page the account owns");
  markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "a", message_id: "m1" }] });
  apply(push(PAGE, 2, [thread("a", "m2", agent(OTHER), { ...held, message_count: 2 })]));
  assert.deepEqual(ids(), [], "a later reply between other people is not counted");
  assert.deepEqual(ids({ view: "open" }), ["a"], "and is still listed");
  apply(push(PAGE, 3, [thread("a", "m3", person(ME), { message_count: 3 })]));
  apply(push(PAGE, 4, [thread("a", "m4", person(OTHER), { message_count: 4 })]));
  assert.deepEqual(ids(), ["a"], "a reply after the account wrote in it");
});

test("a mark is kept only for a Page the inbox holds", (t) => {
  const { storage, apply, ids } = inbox(t);
  const mark = () =>
    markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "a", message_id: "m1" }] });
  const kept = () => storage.sql.exec("SELECT count(*) AS n FROM comment_inbox_reads").one().n;
  // No push has named the Page, so its deletion would not reach this inbox.
  assert.equal(mark(), false);
  assert.equal(kept(), 0);
  apply(push(PAGE, 1, [thread("a", "m1", person(OTHER))]));
  assert.deepEqual(ids(), ["a"]);
  assert.equal(mark(), true);
  assert.deepEqual(ids(), []);
  applyInboxRemoval(storage, {
    page_id: PAGE,
    acl_revision: 1,
    lifecycle_revision: 2,
    revision: 1,
  });
  assert.equal(mark(), false, "a Page in Trash takes no new mark");
  assert.equal(kept(), 1, "and keeps the ones it had, for its return");
});

test("rows order by arrival, and a row moves only when its newest message changes", (t) => {
  const { apply, list, ids } = inbox(t);
  apply(push(PAGE, 1, [thread("new", "m2", person(OTHER)), thread("old", "m1", person(OTHER))]));
  apply(push(SECOND, 1, [thread("elsewhere", "m3", person(OTHER))]));
  assert.deepEqual(ids(), ["elsewhere", "new", "old"]);
  const seen = list().cursor;
  // A resolve changes the row and not its place.
  apply(
    push(PAGE, 2, [
      thread("new", "m2", person(OTHER), { status: "resolved" }),
      thread("old", "m1", person(OTHER)),
    ]),
  );
  assert.deepEqual(ids(), ["elsewhere", "new", "old"]);
  assert.deepEqual(ids({ after: seen }), []);
  apply(
    push(PAGE, 3, [
      thread("old", "m4", person(OTHER), { message_count: 2 }),
      thread("new", "m2", person(OTHER), { status: "resolved" }),
    ]),
  );
  assert.deepEqual(ids(), ["old", "elsewhere", "new"]);
  assert.deepEqual(ids({ after: seen }), ["old"]);
  const first = list({ limit: 2 });
  assert.equal(first.more, true);
  assert.deepEqual(ids({ before: first.threads.at(-1).activity_seq }), ["new"]);
});

test("views filter by status, and agents see open threads a person spoke last in", (t) => {
  const { apply, ids } = inbox(t);
  apply(
    push(PAGE, 1, [
      thread("mine-open", "m1", person(ME)),
      thread("agent-open", "m2", agent(OTHER)),
      thread("theirs-resolved", "m3", person(OTHER), { status: "resolved" }),
    ]),
  );
  assert.deepEqual(ids({ view: "open" }), ["mine-open", "agent-open"]);
  assert.deepEqual(ids({ view: "resolved" }), ["theirs-resolved"]);
  assert.deepEqual(ids({ view: "agents" }), ["mine-open"]);
  assert.deepEqual(ids({ view: "unread" }), ["agent-open", "theirs-resolved"]);
});

test("a push replaces the Page's rows and drops the marks of threads it held and no longer names", (t) => {
  const { storage, apply, ids, list } = inbox(t);
  const marks = () =>
    storage.sql
      .exec("SELECT thread_id FROM comment_inbox_reads ORDER BY thread_id")
      .toArray()
      .map((row) => row.thread_id);
  const rows = [thread("a", "m1", person(OTHER)), thread("b", "m2", person(OTHER))];
  apply(push(PAGE, 1, rows));
  markInboxRead(storage, {
    pageId: PAGE,
    marks: [
      { thread_id: "a", message_id: "m1" },
      { thread_id: "b", message_id: "m2" },
    ],
  });
  apply(push(PAGE, 2, rows.slice(0, 1), { truncated: true }));
  assert.deepEqual(ids({ view: "open" }), ["a"]);
  assert.equal(list({ view: "open" }).threads[0].page_truncated, true);
  assert.deepEqual(marks(), ["a", "b"], "a truncated push says nothing about absent threads");
  apply(push(PAGE, 3, rows));
  assert.equal(list({ view: "open" }).threads[0].page_truncated, false);
  apply(push(PAGE, 4, rows.slice(0, 1)));
  assert.deepEqual(marks(), ["a"]);
});

test("a mark for a thread the inbox has not received yet survives an older push", (t) => {
  const { storage, apply, ids } = inbox(t);
  apply(push(PAGE, 1, [thread("a", "m1", person(ME))]));
  // The person reads a new thread while the push before it is still on its way.
  markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "b", message_id: "m2" }] });
  apply(push(PAGE, 2, [thread("a", "m1", person(ME), { status: "resolved" })]));
  apply(
    push(PAGE, 3, [
      thread("b", "m2", person(OTHER)),
      thread("a", "m1", person(ME), { status: "resolved" }),
    ]),
  );
  assert.deepEqual(ids(), []);
});

test("a late mark for an older message leaves the thread read", (t) => {
  const { storage, apply, ids } = inbox(t);
  const mark = (message_id) =>
    markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "a", message_id }] });
  apply(push(PAGE, 1, [thread("a", "m2", person(OTHER), { message_count: 2 })]));
  mark("m2");
  mark("m1");
  assert.deepEqual(ids(), [], "another tab's delayed request named the message before");
  // The same when the newer mark was ahead of its push.
  mark("m3");
  mark("m2");
  apply(push(PAGE, 2, [thread("a", "m3", person(OTHER), { message_count: 3 })]));
  assert.deepEqual(ids(), []);
  markInboxReadThrough(storage, { through: 0 });
  assert.deepEqual(ids(), [], "mark-all at an old cursor undoes nothing");
});

test("a thread keeps its latest few marks", (t) => {
  const { storage, apply } = inbox(t);
  for (const pageId of [PAGE, SECOND]) apply(push(pageId, 1, [thread("held", "x", person(ME))]));
  for (let n = 1; n <= INBOX_MARKS_PER_THREAD + 3; n++)
    markInboxRead(storage, {
      pageId: PAGE,
      marks: [{ thread_id: "a", message_id: `m${n}` }],
      now: n,
    });
  markInboxRead(storage, { pageId: SECOND, marks: [{ thread_id: "a", message_id: "m1" }] });
  assert.deepEqual(
    storage.sql
      .exec("SELECT message_id FROM comment_inbox_reads WHERE page_id = ? ORDER BY read_at", PAGE)
      .toArray()
      .map((row) => row.message_id),
    ["m4", "m5", "m6", "m7"],
  );
});

test("late marks for older messages never evict the mark that reads the row", (t) => {
  const { storage, apply, ids, list } = inbox(t);
  const mark = (message_id) =>
    markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "a", message_id }] });
  const last = INBOX_MARKS_PER_THREAD + 1;
  apply(push(PAGE, 1, [thread("a", `m${last}`, person(OTHER), { message_count: last })]));
  mark(`m${last}`);
  assert.deepEqual(ids(), []);
  for (let n = 1; n <= INBOX_MARKS_PER_THREAD; n++) mark(`m${n}`);
  assert.deepEqual(ids(), [], "a full set of delayed marks arrived after the newest");
  // The same through mark-all, which prunes every Page.
  apply(push(SECOND, 1, [thread("b", "n1", person(OTHER))]));
  markInboxReadThrough(storage, { through: list().cursor });
  assert.deepEqual(ids(), []);
  assert.equal(
    storage.sql.exec("SELECT count(*) AS n FROM comment_inbox_reads WHERE page_id = ?", PAGE).one()
      .n,
    INBOX_MARKS_PER_THREAD + 1,
    "the row's mark and the latest few others",
  );
});

test("marks for threads the inbox does not hold are bounded per Page", (t) => {
  const { storage, apply } = inbox(t);
  apply(push(PAGE, 1, [thread("held", "m1", person(OTHER))]));
  markInboxRead(storage, {
    pageId: PAGE,
    marks: [{ thread_id: "held", message_id: "m1" }],
    now: 1,
  });
  const batch = (prefix, now) =>
    markInboxRead(storage, {
      pageId: PAGE,
      marks: Array.from({ length: INBOX_READ_MARKS_MAX }, (_, n) => ({
        thread_id: `${prefix}${n}`,
        message_id: "m1",
      })),
      now,
    });
  batch("early-", 2);
  batch("late-", 3);
  const threads = storage.sql
    .exec("SELECT DISTINCT thread_id FROM comment_inbox_reads WHERE page_id = ?", PAGE)
    .toArray()
    .map((row) => row.thread_id);
  assert.equal(threads.length, INBOX_READ_MARKS_MAX + 1);
  assert.ok(threads.includes("held"), "a held thread's mark is not counted");
  assert.ok(
    threads.every((id) => id === "held" || id.startsWith("late-")),
    "the threads marked last stay",
  );
});

test("a stale push changes nothing, and a replay applies", (t) => {
  const { apply, list } = inbox(t);
  const current = push(PAGE, 5, [thread("a", "m2", person(OTHER))], { acl_revision: 4 });
  apply(current);
  for (const older of [
    { revision: 4 },
    { acl_revision: 3, revision: 9 },
    { lifecycle_revision: 0, revision: 9 },
  ])
    assert.deepEqual(apply({ ...current, threads: [], ...older }), { applied: false });
  assert.deepEqual(apply(current), { applied: true });
  const { threads, cursor } = list();
  assert.equal(threads.length, 1);
  assert.equal(cursor, 1, "a replay moves no row");
});

test("a removal leaves a tombstone only a higher revision passes", (t) => {
  const { storage, apply, ids } = inbox(t);
  const first = push(PAGE, 2, [thread("a", "m1", person(OTHER))], { acl_revision: 4 });
  apply(first, "shared");
  markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "a", message_id: "m1" }] });
  const removal = { page_id: PAGE, acl_revision: 4, lifecycle_revision: 1, revision: 3 };
  assert.deepEqual(applyInboxRemoval(storage, { ...removal, revision: 1 }), { applied: false });
  assert.deepEqual(applyInboxRemoval(storage, removal), { applied: true });
  assert.deepEqual(ids({ view: "open" }), []);
  assert.deepEqual(apply(first, "shared"), { applied: false }, "the push it replaced");
  assert.deepEqual(apply({ ...first, revision: 3 }, "shared"), { applied: false }, "a replay");
  // The account comments again: only the push revision rises.
  assert.deepEqual(apply({ ...first, revision: 4 }, "shared"), { applied: true });
  assert.deepEqual(ids({ view: "open" }), ["a"]);
  assert.deepEqual(ids(), [], "the read mark outlived the removal");
  // Access returns after a revocation: only the ACL revision rises.
  applyInboxRemoval(storage, { ...removal, acl_revision: 5, revision: 4 });
  assert.deepEqual(apply({ ...first, acl_revision: 6, revision: 4 }, "shared"), { applied: true });
});

test("a removal for a Page never held fences it", (t) => {
  const { storage, apply } = inbox(t);
  const removal = { page_id: PAGE, acl_revision: 2, lifecycle_revision: 2, revision: 2 };
  assert.deepEqual(applyInboxRemoval(storage, removal), { applied: true });
  assert.deepEqual(apply(push(PAGE, 2, [thread("a", "m1", person(OTHER))])), { applied: false });
});

test("a purge is the last state a Page has", (t) => {
  const { storage, apply, ids } = inbox(t);
  const marks = () =>
    storage.sql.exec("SELECT message_id FROM comment_inbox_reads WHERE page_id = ?", PAGE).toArray()
      .length;
  const mark = () =>
    markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "a", message_id: "m1" }] });
  apply(push(PAGE, 5, [thread("a", "m1", person(OTHER))], { acl_revision: 4 }));
  mark();
  assert.equal(marks(), 1);
  // Below the stored fence in every revision: a purge applies anyway.
  const purge = {
    page_id: PAGE,
    acl_revision: 1,
    lifecycle_revision: 0,
    revision: 1,
    purged: true,
  };
  assert.deepEqual(applyInboxRemoval(storage, purge), { applied: true });
  assert.deepEqual(ids({ view: "open" }), []);
  assert.equal(marks(), 0, "the purge dropped the read marks");
  // A request admitted before the deletion arrives after it.
  mark();
  assert.equal(marks(), 0, "a purged Page takes no read mark");
  assert.deepEqual(
    apply(
      push(PAGE, 9, [thread("a", "m1", person(OTHER))], { acl_revision: 9, lifecycle_revision: 9 }),
    ),
    { applied: false },
    "no revision reopens a purged Page",
  );
  assert.deepEqual(applyInboxRemoval(storage, purge), { applied: true }, "a replay");
  assert.deepEqual(
    applyInboxRemoval(storage, { ...purge, purged: false, revision: 0 }),
    { applied: true },
    "a removal of a purged Page has nothing left to remove",
  );
  assert.deepEqual(
    storage.sql
      .exec(
        `SELECT acl_revision, lifecycle_revision, revision, removed, purged
        FROM comment_inbox_pages WHERE page_id = ?`,
        PAGE,
      )
      .one(),
    { acl_revision: 4, lifecycle_revision: 1, revision: 5, removed: 1, purged: 1 },
    "the tombstone keeps the highest revisions",
  );
});

test("the unread count is per Page, and mark-all reads only what the person saw", (t) => {
  const { storage, apply, list } = inbox(t);
  apply(push(PAGE, 1, [thread("a", "m1", person(OTHER)), thread("b", "m2", person(ME))]));
  apply(
    push(SECOND, 1, [thread("c", "m3", agent(ME)), thread("d", "m4", person(OTHER))]),
    "shared",
  );
  assert.deepEqual(inboxUnread(storage, { principal: ME }), {
    total: 3,
    shared: 2,
    waiting: 3,
    pages: new Map([
      [PAGE, { source: "owned", unread: 1 }],
      [SECOND, { source: "shared", unread: 2 }],
    ]),
  });
  const { cursor } = list();
  // A cursor no listing returned yet: sent again after a lost answer, it
  // would read the rows that arrived in between.
  assert.throws(
    () => markInboxReadThrough(storage, { through: cursor + 1 }),
    (error) => error instanceof CommentInboxError,
  );
  assert.equal(inboxUnread(storage, { principal: ME }).total, 3);
  apply(push(PAGE, 2, [thread("a", "m5", person(OTHER)), thread("b", "m2", person(ME))]));
  markInboxReadThrough(storage, { through: cursor });
  assert.deepEqual(inboxUnread(storage, { principal: ME }), {
    total: 1,
    shared: 0,
    waiting: 1,
    pages: new Map([[PAGE, { source: "owned", unread: 1 }]]),
  });
});

test("waiting counts and lists the unread threads the account takes part in", (t) => {
  const { storage, apply, ids } = inbox(t);
  const held = { participating: false };
  apply(
    push(PAGE, 1, [
      thread("joined", "m1", person(OTHER)),
      thread("owned-only", "m2", person(OTHER), held),
      thread("read", "m3", person(ME)),
    ]),
  );
  const counts = () => {
    const { total, waiting } = inboxUnread(storage, { principal: ME });
    return { total, waiting };
  };
  assert.deepEqual(counts(), { total: 2, waiting: 1 }, "a thread the account never joined");
  assert.deepEqual(ids({ view: "waiting" }), ["joined"], "the waiting view lists what it counts");
  assert.deepEqual(ids({ view: "unread" }), ["joined", "owned-only"]);
  // The account replies in the thread, and then someone answers it.
  apply(
    push(PAGE, 2, [
      thread("joined", "m1", person(OTHER)),
      thread("owned-only", "m4", person(OTHER), { message_count: 3 }),
      thread("read", "m3", person(ME)),
    ]),
  );
  assert.deepEqual(counts(), { total: 2, waiting: 2 }, "joining moves a thread into waiting");
  assert.deepEqual(ids({ view: "waiting" }), ["owned-only", "joined"]);
});

test("a thread the account joins without a new message arrives after an older cursor", (t) => {
  const { storage, apply, list, ids } = inbox(t);
  apply(push(PAGE, 1, [thread("a", "m1", person(OTHER), { participating: false })]));
  const { cursor } = list({ view: "waiting" });
  assert.deepEqual(ids({ view: "waiting" }), []);
  // The account's offline reply merges before the newest message: the
  // newest message is the same, and the account now takes part.
  apply(push(PAGE, 2, [thread("a", "m1", person(OTHER), { message_count: 2 })]));
  const [row] = list({ view: "waiting" }).threads;
  assert.ok(row.activity_seq > cursor, "joining takes a new arrival number");
  assert.deepEqual(ids({ view: "waiting", after: cursor }), ["a"], "a catch-up finds it");
  markInboxReadThrough(storage, { through: cursor, view: "waiting" });
  assert.deepEqual(ids({ view: "waiting" }), ["a"], "a Mark all read from before it joined");
  assert.equal(list({ view: "waiting" }).threads[0].unread, true);
  // A push that changes nothing keeps the number.
  apply(push(PAGE, 3, [thread("a", "m1", person(OTHER), { message_count: 2 })]));
  assert.equal(list({ view: "waiting" }).threads[0].activity_seq, row.activity_seq);
});

test("mark-all for waiting leaves unread threads the account never joined unread", (t) => {
  const { storage, apply, list, ids } = inbox(t);
  apply(
    push(PAGE, 1, [
      thread("joined", "m1", person(OTHER)),
      thread("owned-only", "m2", person(OTHER), { participating: false }),
    ]),
  );
  markInboxReadThrough(storage, { through: list({ view: "waiting" }).cursor, view: "waiting" });
  assert.deepEqual(ids({ view: "waiting" }), []);
  assert.deepEqual(ids({ view: "unread" }), ["owned-only"]);
  const { total, waiting } = inboxUnread(storage, { principal: ME });
  assert.deepEqual([total, waiting], [1, 0]);
  markInboxReadThrough(storage, { through: list().cursor, view: "unread" });
  assert.deepEqual(ids({ view: "unread" }), []);
  assert.throws(
    () => markInboxReadThrough(storage, { through: list().cursor, view: "open" }),
    CommentInboxError,
  );
});

test("a catch-up after a cursor pages with the same after", (t) => {
  const { apply, list } = inbox(t);
  apply(push(PAGE, 1, [thread("old", "m1", person(OTHER))]));
  const { cursor } = list();
  apply(
    push(PAGE, 2, [
      thread("old", "m1", person(OTHER)),
      thread("first", "m2", person(OTHER)),
      thread("second", "m3", person(OTHER)),
    ]),
  );
  const newest = list({ after: cursor, limit: 1 });
  assert.equal(newest.threads.length, 1);
  assert.equal(newest.more, true, "one listing is not the whole catch-up");
  const rest = list({ after: cursor, before: newest.threads[0].activity_seq, limit: 1 });
  assert.equal(rest.more, false);
  assert.deepEqual(
    [newest.threads[0].thread_id, rest.threads[0].thread_id].sort(),
    ["first", "second"],
    "the rows that arrived after the cursor, and not the one before it",
  );
});

test("the inbox holds a Page a host pushed, until a removal", (t) => {
  const { storage, apply } = inbox(t);
  assert.equal(inboxHolds(storage, PAGE), false);
  apply(push(PAGE, 1, [thread("a", "m1", person(OTHER))]));
  assert.equal(inboxHolds(storage, PAGE), true);
  applyInboxRemoval(storage, {
    page_id: PAGE,
    acl_revision: 1,
    lifecycle_revision: 2,
    revision: 1,
  });
  assert.equal(inboxHolds(storage, PAGE), false);
});

test("malformed pushes, removals, marks and listings are refused", (t) => {
  const { storage, apply, list } = inbox(t);
  const row = thread("a", "m1", person(OTHER));
  const refused = (run) => assert.throws(run, CommentInboxError);
  refused(() => apply(push(PAGE, 1, [row]), "project"));
  refused(() => apply(push("", 1, [row])));
  refused(() => apply(push(PAGE, -1, [row])));
  refused(() => apply(push(PAGE, 1, [row, row])));
  refused(() => apply(push(PAGE, 1, [row], { truncated: undefined })));
  refused(() => apply(push(PAGE, 1, [{ ...row, status: "closed" }])));
  refused(() => apply(push(PAGE, 1, [{ ...row, message_count: 0 }])));
  refused(() => apply(push(PAGE, 1, [{ ...row, participating: 1 }])));
  refused(() => apply(push(PAGE, 1, [{ ...row, opening: "x".repeat(161) }])));
  refused(() => apply(push(PAGE, 1, [{ ...row, last: { ...row.last, author: {} } }])));
  refused(() =>
    apply(
      push(
        PAGE,
        1,
        Array.from({ length: COMMENT_INBOX_BOUNDS.threads + 1 }, (_, n) => ({
          ...row,
          thread_id: `t${n}`,
        })),
      ),
    ),
  );
  refused(() => applyInboxRemoval(storage, { page_id: PAGE, acl_revision: 1 }));
  refused(() => markInboxRead(storage, { pageId: PAGE, marks: [] }));
  refused(() => markInboxRead(storage, { pageId: PAGE, marks: [{ thread_id: "a" }] }));
  refused(() => list({ view: "everything" }));
  refused(() => list({ limit: INBOX_MAX_LIMIT + 1 }));
  refused(() => list({ principal: "" }));
  assert.deepEqual(list({ view: "open" }).threads, [], "a refused push stores nothing");
});

test("an author keeps only an author's fields", (t) => {
  const { apply, list } = inbox(t);
  const author = { ...agent(OTHER), agent: { name: "Claude", model: "m", secret: "x" }, extra: 1 };
  apply(push(PAGE, 1, [thread("a", "m1", author)]));
  assert.deepEqual(list().threads[0].last.author, {
    principal: OTHER,
    displayName: "Person",
    driver: "Claude Code",
    agent: { name: "Claude", model: "m" },
  });
  // Canonical agent icon survives an inbox push; unknown or non-canonical icons are refused.
  apply(
    push(PAGE, 2, [
      thread("t-icon", "m-icon", {
        ...agent(OTHER),
        agent: { name: "Voice Scribe", icon: "mic" },
      }),
    ]),
  );
  const withIcon = list().threads.find((row) => row.thread_id === "t-icon");
  assert.deepEqual(withIcon.last.author.agent, { name: "Voice Scribe", icon: "mic" });
  for (const badIcon of ["not-in-catalog", "microphone"]) {
    assert.throws(
      () =>
        apply(
          push(PAGE, 3, [
            thread("t-bad-icon", "m-bad", {
              ...agent(OTHER),
              agent: { name: "Voice Scribe", icon: badIcon },
            }),
          ]),
        ),
      /bounds/,
    );
  }
});

test("mention and agent filters match newest mentions and prior agent actors", (t) => {
  const { storage, apply, list } = inbox(t);
  const laptop = agent(ME, "Laptop Bot");
  const reviewer = agent(ME, "Reviewer");
  apply(
    push(PAGE, 1, [
      thread("t-mentioned", "m-1", person(ME), {
        last: {
          message_id: "m-1",
          created_at: "2026-11-30T12:00:00.000Z",
          author: person(ME),
          preview: "@laptop-bot check this",
          mentions: ["laptop-bot"],
        },
      }),
      thread("t-bound", "m-2", person(ME), {
        actors: [person(ME), laptop],
        last: {
          message_id: "m-2",
          created_at: "2026-11-30T12:01:00.000Z",
          author: person(ME),
          preview: "Follow-up without explicit mention",
        },
      }),
      thread("t-other-agent", "m-3", person(ME), {
        actors: [person(ME), reviewer],
        last: {
          message_id: "m-3",
          created_at: "2026-11-30T12:02:00.000Z",
          author: person(ME),
          preview: "@reviewer please check",
          mentions: ["reviewer"],
        },
      }),
      thread("t-plain", "m-4", person(ME)),
    ]),
  );

  // `mention` matches only threads whose newest message mentions the handle.
  assert.deepEqual(
    list({ view: "agents", mention: "@Laptop-Bot" }).threads.map((r) => r.thread_id),
    ["t-mentioned"],
  );
  assert.deepEqual(list({ view: "agents", mention: "laptop-bot" }).threads[0].last.mentions, [
    "laptop-bot",
  ]);
  assert.equal(
    "mentions" in
      list({ view: "agents", agent: "laptop-bot" }).threads.find((r) => r.thread_id === "t-bound")
        .last,
    false,
  );

  // `agent` matches both explicit mentions and threads where that agent already wrote.
  assert.deepEqual(
    list({ view: "agents", agent: "Laptop Bot" })
      .threads.map((r) => r.thread_id)
      .sort(),
    ["t-bound", "t-mentioned"],
  );
  assert.deepEqual(
    inboxArrivals(storage, { after: 0, people: true, mention: "reviewer", limit: 10 }).map(
      (r) => r.thread_id,
    ),
    ["t-other-agent"],
  );
  assert.deepEqual(
    inboxArrivals(storage, { after: 0, people: true, agent: "@laptop-bot", limit: 10 })
      .map((r) => r.thread_id)
      .sort(),
    ["t-bound", "t-mentioned"],
  );

  // Refusals: both together, invalid handles, or malformed wire mentions.
  assert.throws(() => list({ mention: "laptop-bot", agent: "laptop-bot" }), /not both/);
  assert.throws(() => list({ mention: "@@bad" }), /mention/);
  assert.throws(() => list({ agent: "bad/slug" }), /agent/);
  assert.throws(
    () =>
      apply(
        push(PAGE, 2, [
          thread("t-bad-m", "m-bad", person(ME), {
            last: {
              message_id: "m-bad",
              created_at: "2026-11-30T12:03:00.000Z",
              author: person(ME),
              preview: "bad",
              mentions: ["NotCanonical"],
            },
          }),
        ]),
      ),
    CommentInboxError,
  );
  assert.throws(
    () =>
      apply(
        push(PAGE, 2, [
          thread("t-dup-m", "m-dup", person(ME), {
            last: {
              message_id: "m-dup",
              created_at: "2026-11-30T12:03:00.000Z",
              author: person(ME),
              preview: "dup",
              mentions: ["laptop", "laptop"],
            },
          }),
        ]),
      ),
    CommentInboxError,
  );
});

test("upgrading a v1 comment inbox to v2 backfills agent_actors for pre-existing threads", (t) => {
  const storage = sqliteObject(t);
  migrateObjectSchema(storage, {
    table: "comment_inbox_schema",
    migrations: COMMENT_INBOX_MIGRATIONS.filter((m) => m.version === 1),
  });
  storage.sql.exec(
    `INSERT INTO comment_inbox_pages (page_id, source, title, acl_revision, lifecycle_revision, revision, truncated, removed, purged, applied_at)
     VALUES (?, 'owned', 'Plan', 1, 1, 1, 0, 0, 0, 1)`,
    PAGE,
  );
  storage.sql.exec(
    `INSERT INTO comment_inbox_threads (page_id, thread_id, status, quote, opening, message_count, participating, actors, last_message_id, last_created_at, last_author, last_principal, last_agent, last_preview, activity_seq)
     VALUES (?, 't-old', 'open', '', 'Opening', 2, 1, ?, 'm-2', '2026-11-30T12:00:00.000Z', ?, ?, 0, 'Follow-up', 1)`,
    PAGE,
    JSON.stringify([person(ME), agent(ME, "Kilo Code")]),
    JSON.stringify(person(ME)),
    ME,
  );
  storage.sql.exec("UPDATE comment_inbox_state SET activity_seq = 1 WHERE id = 1");

  assert.equal(migrateCommentInbox(storage), 2);
  assert.deepEqual(
    listInbox(storage, { principal: ME, view: "agents", agent: "kilo-code" }).threads.map(
      (r) => r.thread_id,
    ),
    ["t-old"],
  );
});
