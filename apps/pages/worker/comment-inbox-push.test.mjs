import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { comment, newCommentsDoc, corruptComponentEmbed } from "../model/comments-test-support.mjs";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { applyInboxPush, migrateCommentInbox } from "./user-comment-inbox.ts";
import { createPageData, initializePage, orderedBlockIds } from "../model/page.ts";
import {
  COMMENT_INBOX_BOUNDS,
  inboxPush,
  inboxRecipients,
  inboxRemoval,
  inboxSnapshot,
  inboxThreads,
} from "./comment-inbox-push.ts";
import { aheadRecord, nextPushState, planSync, settledRecord } from "./search-push.ts";

const pageId = "00000001-0000-4000-8000-000000000000";
const OWNER = "user:fixture:owner";
const GUEST = "user:fixture:guest";
const owner = { principal: OWNER, displayName: "Olive Owner", driver: "Browser" };
const guest = { principal: GUEST, displayName: "Gus Guest", driver: "Browser" };
const ownersAgent = { principal: OWNER, displayName: "Olive Owner", driver: "Claude Code" };

const page = A.change(A.from(createPageData({ pageId, title: "Plan" })), (draft) =>
  initializePage(draft),
);
const block_id = orderedBlockIds(page)[0];

/** A comments document and a clock that moves one minute per message, so
 * the order of a thread's messages is the order they were written in. */
function conversation() {
  let comments = newCommentsDoc();
  let minute = 0;
  const write = (input, identity, options) => {
    const { comments: next, result } = comment(page, comments, input, identity, options);
    comments = next;
    if (input.action === undefined || input.action === "reply") {
      const at = new Date(Date.UTC(2026, 10, 30, 12, minute++)).toISOString();
      comments = A.change(comments, (draft) => {
        draft.threads[result.thread_id].messages[result.message_id].createdAt = at;
      });
    }
    return result;
  };
  return {
    get doc() {
      return comments;
    },
    start: (body, identity, options) => write({ block_id, body }, identity, options),
    reply: (thread_id, body, identity, options) =>
      write({ action: "reply", thread_id, body }, identity, options),
    act: (input, identity) => write(input, identity),
    change: (fn) => {
      comments = A.change(comments, fn);
    },
  };
}

const active = (members = {}) => ({
  pageId,
  owner: OWNER,
  acl: { revision: 3, members },
  lifecycleRevision: 1,
});

test("a row is a thread: its first message, its newest, and who wrote in it", () => {
  const c = conversation();
  const thread = c.start("Is the   date\nright?", guest);
  c.reply(thread.thread_id, "Checking.", ownersAgent, {
    agent: { name: "Claude", model: "claude-fable-5-2" },
  });
  const last = c.reply(thread.thread_id, "Yes, the 14th.", owner);
  c.change((draft) => {
    draft.threads[thread.thread_id].target.quote = "ships on the 14th";
  });
  const [{ newest, ...row }, ...rest] = inboxThreads(c.doc);
  assert.deepEqual(rest, []);
  assert.ok(newest.counter > 0 && newest.actor, "the newest message's place in creation order");
  assert.deepEqual(row, {
    thread_id: thread.thread_id,
    status: "open",
    quote: "ships on the 14th",
    opening: "Is the date right?",
    message_count: 3,
    actors: [
      guest,
      { ...ownersAgent, agent: { name: "Claude", model: "claude-fable-5-2" } },
      owner,
    ],
    last: {
      message_id: last.message_id,
      created_at: "2026-11-30T12:02:00.000Z",
      author: owner,
      preview: "Yes, the 14th.",
    },
    participants: [GUEST, OWNER].sort(),
  });
});

test("a reply is the newest message even when its author's clock runs behind", () => {
  const c = conversation();
  const thread = c.start("First", owner);
  const reply = c.reply(thread.thread_id, "Written second", guest);
  c.change((draft) => {
    draft.threads[thread.thread_id].messages[reply.message_id].createdAt =
      "2020-01-01T00:00:00.000Z";
  });
  const other = c.start("A thread written before the reply's clock time", owner);
  c.change((draft) => {
    draft.threads[other.thread_id].messages[other.message_id].createdAt =
      "2019-01-01T00:00:00.000Z";
  });
  const rows = inboxThreads(c.doc);
  assert.deepEqual(
    rows.map((row) => row.thread_id),
    [other.thread_id, thread.thread_id],
    "rows order by when their newest message was written",
  );
  assert.equal(rows[1].last.message_id, reply.message_id);
  assert.equal(rows[1].last.created_at, "2020-01-01T00:00:00.000Z", "the clock is still shown");
  assert.equal(rows[1].opening, "First");
});

test("text is cut in the unit the Catalog measures, never through a character", () => {
  const c = conversation();
  c.start("\u{1F600}".repeat(100), owner);
  c.start("x" + "\u{1F600}".repeat(100), owner);
  const [odd, even] = inboxThreads(c.doc).map((row) => row.opening);
  assert.equal(even.length, COMMENT_INBOX_BOUNDS.text);
  assert.equal(odd.length, COMMENT_INBOX_BOUNDS.text - 1, "the half pair at the cut is dropped");
  assert.equal(odd, "x" + "\u{1F600}".repeat(79));
});

test("deleted messages leave the row, and a thread with none left has no row", () => {
  const c = conversation();
  const kept = c.start("Keep this", owner);
  const reply = c.reply(kept.thread_id, "A reply I take back", guest);
  c.act({ action: "delete_message", thread_id: kept.thread_id, ...reply }, guest);
  const gone = c.start("Never mind", guest);
  c.act({ action: "delete_message", ...gone }, guest);
  const [row, ...rest] = inboxThreads(c.doc);
  assert.deepEqual(rest, []);
  assert.equal(row.message_count, 1);
  assert.equal(row.last.message_id, kept.message_id);
  assert.deepEqual(row.participants, [OWNER]);
});

test("rows come newest activity first, with status and bounded text", () => {
  const c = conversation();
  const older = c.start("x".repeat(500), owner);
  const newer = c.start("Second thread", guest);
  c.act({ action: "resolve", thread_id: newer.thread_id }, owner);
  c.reply(older.thread_id, "Bumped", guest);
  const rows = inboxThreads(c.doc);
  assert.deepEqual(
    rows.map((row) => [row.thread_id, row.status]),
    [
      [older.thread_id, "open"],
      [newer.thread_id, "resolved"],
    ],
  );
  assert.equal(rows[0].opening.length, COMMENT_INBOX_BOUNDS.text);
});

test("the owner and each participant are recipients; a removed member is not", () => {
  const c = conversation();
  const thread = c.start("From the owner's agent", ownersAgent);
  c.reply(thread.thread_id, "From a guest", guest);
  c.start("From someone revoked", { principal: "user:fixture:former", displayName: "Fay" });
  c.start("From a direct viewer", { principal: "user:fixture:viewer", displayName: "Vi" });
  const threads = inboxThreads(c.doc);
  const members = {
    "user:fixture:former": { role: "none", generation: 2 },
    "user:fixture:viewer": { role: "viewer", generation: 1 },
    "user:fixture:silent": { role: "editor", generation: 1 },
  };
  assert.deepEqual(inboxRecipients(active(members), threads), [
    { principal: OWNER, source: "owned" },
    { principal: "user:fixture:viewer", source: "shared" },
    { principal: GUEST, source: "shared" },
  ]);
  const trashed = { ...active(members), deleted: true, trash: { at: "2026-11-30T12:00:00.000Z" } };
  assert.deepEqual(inboxRecipients(trashed, threads), []);
  assert.deepEqual(inboxRecipients(active(members), []), [], "a Page with no thread");
});

test("a Page pushes to at most the bounded number of Catalogs", () => {
  const c = conversation();
  for (let n = 0; n < COMMENT_INBOX_BOUNDS.recipients + 5; n++)
    c.start(`From ${n}`, { principal: `user:fixture:${n}`, displayName: `Person ${n}` });
  const recipients = inboxRecipients(active(), inboxThreads(c.doc));
  assert.equal(recipients.length, COMMENT_INBOX_BOUNDS.recipients);
  assert.deepEqual(recipients[0], { principal: OWNER, source: "owned" });
  // The newest threads' writers keep their place.
  assert.equal(recipients[1].principal, `user:fixture:${COMMENT_INBOX_BOUNDS.recipients + 4}`);
});

test("the owner's push holds every thread; a participant's holds their own", async () => {
  const c = conversation();
  const mine = c.start("Owner only", owner);
  const theirs = c.start("Guest wrote here", guest);
  const threads = inboxThreads(c.doc);
  const state = nextPushState(null, await inboxSnapshot({ title: "Plan", threads }));
  const inputs = {
    pageId,
    title: "Plan",
    threads,
    aclRevision: 3,
    lifecycleRevision: 1,
    state,
  };
  const owned = inboxPush(inputs, { principal: OWNER, source: "owned" });
  assert.deepEqual(
    owned.threads.map((row) => row.thread_id),
    [theirs.thread_id, mine.thread_id],
  );
  assert.deepEqual(
    { ...owned, threads: null },
    {
      page_id: pageId,
      title: "Plan",
      acl_revision: 3,
      lifecycle_revision: 1,
      revision: 1,
      truncated: false,
      threads: null,
    },
  );
  assert.ok(owned.threads.every((row) => !Object.hasOwn(row, "participants")));
  assert.deepEqual(
    owned.threads.map((row) => row.participating),
    [false, true],
    "the owner holds the guest's thread and takes part in their own",
  );
  const shared = inboxPush(inputs, { principal: GUEST, source: "shared" });
  assert.deepEqual(
    shared.threads.map((row) => [row.thread_id, row.participating]),
    [[theirs.thread_id, true]],
  );
});

test("a push past the bound carries the newest rows and says it is truncated", () => {
  const threads = Array.from({ length: COMMENT_INBOX_BOUNDS.threads + 1 }, (_, n) => ({
    thread_id: `t${n}`,
    participants: [OWNER],
  }));
  const push = inboxPush(
    { pageId, title: "", threads, aclRevision: 0, lifecycleRevision: 0, state: { revision: 1 } },
    { principal: OWNER, source: "owned" },
  );
  assert.equal(push.truncated, true);
  assert.equal(push.threads.length, COMMENT_INBOX_BOUNDS.threads);
  assert.equal(push.threads[0].thread_id, "t0");
});

test("a push stays inside its byte budget whatever its rows hold", () => {
  const padding = "\u00e9".repeat(4000);
  const threads = Array.from({ length: COMMENT_INBOX_BOUNDS.threads }, (_, n) => ({
    thread_id: `t${n}`,
    padding,
    participants: [OWNER],
  }));
  const push = inboxPush(
    { pageId, title: "", threads, aclRevision: 0, lifecycleRevision: 0, state: { revision: 1 } },
    { principal: OWNER, source: "owned" },
  );
  assert.equal(push.truncated, true);
  assert.ok(push.threads.length > 0 && push.threads.length < COMMENT_INBOX_BOUNDS.threads);
  assert.equal(push.threads[0].thread_id, "t0", "the newest rows are the ones kept");
  assert.ok(
    new TextEncoder().encode(JSON.stringify(push.threads)).length <=
      COMMENT_INBOX_BOUNDS.bytes + push.threads.length,
  );
});

test("the push revision rises with a reply, a resolve, a deletion or a new title", async () => {
  const c = conversation();
  const thread = c.start("First", owner);
  let state = null;
  const next = async (title = "Plan") => {
    const before = state?.revision ?? 0;
    state = nextPushState(state, await inboxSnapshot({ title, threads: inboxThreads(c.doc) }));
    return state.revision - before;
  };
  assert.equal(await next(), 1);
  assert.equal(await next(), 0, "the same rows keep the revision");
  const reply = c.reply(thread.thread_id, "Second", guest);
  assert.equal(await next(), 1);
  c.act({ action: "resolve", thread_id: thread.thread_id }, owner);
  assert.equal(await next(), 1);
  c.act({ action: "delete_message", thread_id: thread.thread_id, ...reply }, guest);
  assert.equal(await next(), 1);
  assert.equal(await next("Plan B"), 1);
});

test("a participant who deletes their only message is sent a removal at a higher revision", async () => {
  const c = conversation();
  const thread = c.start("Owner's thread", owner);
  const reply = c.reply(thread.thread_id, "Guest was here", guest);
  const pass = async (record) => {
    const threads = inboxThreads(c.doc);
    const state = nextPushState(record, await inboxSnapshot({ title: "Plan", threads }));
    const recipients = inboxRecipients(active(), threads);
    const plan = planSync(record, { recipients, revision: state.revision, built: true });
    const ahead = aheadRecord(record, { state, heads: A.getHeads(c.doc), ...plan });
    return {
      plan,
      record: settledRecord(ahead, {
        pushed: plan.pushes.map((push) => push.principal),
        removed: plan.removals,
      }),
    };
  };
  const first = await pass(null);
  assert.deepEqual(first.record.held, { [OWNER]: 1, [GUEST]: 1 });
  c.act({ action: "delete_message", thread_id: thread.thread_id, ...reply }, guest);
  const second = await pass(first.record);
  assert.deepEqual(second.plan.removals, [GUEST]);
  assert.deepEqual(second.record.held, { [OWNER]: 2 });
  assert.deepEqual(
    inboxRemoval({
      pageId,
      aclRevision: 3,
      lifecycleRevision: 1,
      revision: second.record.revision,
    }),
    { page_id: pageId, acl_revision: 3, lifecycle_revision: 1, revision: 2 },
  );
});

test("inboxThreads extracts @-mentions from prose and skips code spans, code blocks and links", () => {
  const c = conversation();
  c.start("Plain note with alice@example.com and @nteract/pages", owner);
  const rich = c.start(
    "Hey **@Laptop** and @kilo_2 — ignore `@inline` and [@linked](https://example.com/@nope)\n\n```python\n@decorator\ndef f(): pass\n```\n\nAlso @laptop again.",
    owner,
    { body_format: "markdown" },
  );
  const many = c.start("@m1 @m2 @m3 @m4 @m5 @m6 @m7 @m8 @m9 @m10", owner);
  const byId = new Map(inboxThreads(c.doc).map((row) => [row.thread_id, row]));
  const plainRow = [...byId.values()].find(
    (row) => row.thread_id !== rich.thread_id && row.thread_id !== many.thread_id,
  );
  assert.equal("mentions" in plainRow.last, false);
  assert.deepEqual(byId.get(rich.thread_id).last.mentions, ["laptop", "kilo-2"]);
  assert.equal(byId.get(many.thread_id).last.mentions.length, COMMENT_INBOX_BOUNDS.mentions);
  assert.deepEqual(byId.get(many.thread_id).last.mentions, [
    "m1",
    "m2",
    "m3",
    "m4",
    "m5",
    "m6",
    "m7",
    "m8",
  ]);
});

test("<User /> comment mentions notify direct active members, fail closed on strangers, and keep previews readable", () => {
  const c = conversation();
  const member = "user:test:member";
  const revoked = "user:test:revoked";
  const stranger = "user:test:stranger";
  const mentioned = c.act(
    {
      block_id,
      body: `Assigned <User id="${member}" /> and <User id="${revoked}" /> and <User id="${stranger}" /> with <Agent slug="laptop" owner="${owner.principal}" /> and <Agent slug="other-bot" owner="${member}" />`,
      body_format: "markdown",
    },
    owner,
  );
  // A plain-text message that merely contains `<User ... />` must not notify anyone.
  c.act({ block_id, body: `Literal <User id="${member}" />`, body_format: "plain" }, owner);
  const threads = inboxThreads(c.doc);
  const row = threads.find((t) => t.thread_id === mentioned.thread_id);
  assert.equal(row.last.preview, "Assigned @user and @user and @user with @laptop and @other-bot");
  assert.equal(row.opening, "Assigned @user and @user and @user with @laptop and @other-bot");
  // Structured `<Agent />` feeds `last.mentions` only for the author's own agent.
  assert.deepEqual(row.last.mentions, ["laptop"]);

  const meta = active({
    [member]: { role: "commenter", generation: 1 },
    [revoked]: { role: "none", generation: 2 },
  });
  const recipients = inboxRecipients(meta, threads);
  assert.deepEqual(recipients, [
    { principal: owner.principal, source: "owned" },
    { principal: member, source: "shared" },
  ]);

  const memberPush = inboxPush(
    {
      pageId,
      title: "Plan",
      threads,
      aclRevision: 1,
      lifecycleRevision: 1,
      state: { revision: 1 },
    },
    { principal: member, source: "shared" },
  );
  // Member receives only the structured mention thread (not the plain literal one), with participating: true and no mentionedUsers leaked on the wire.
  assert.deepEqual(
    memberPush.threads.map((t) => t.thread_id),
    [mentioned.thread_id],
  );
  assert.equal(memberPush.threads[0].participating, true);
  assert.equal("mentionedUsers" in memberPush.threads[0], false);
});

test("a raw-synced invalid <Agent /> mention cannot stall inbox delivery", async (t) => {
  const c = conversation();
  const thread = c.start('Ping <Agent slug="laptop" owner="user:fixture:owner" />', owner, {
    body_format: "markdown",
  });
  const corrupt = corruptComponentEmbed(c.doc, thread, {
    name: "Agent",
    owner: OWNER,
    slug: "Bad_Slug!",
  });
  const threads = inboxThreads(corrupt);
  const row = threads.find((entry) => entry.thread_id === thread.thread_id);
  // The invalid handle never reaches the wire...
  assert.equal("mentions" in row.last, false);
  // ...so the recipient accepts the push instead of refusing it with a 400
  // and stalling delivery for every thread on the Page.
  const storage = sqliteObject(t);
  migrateCommentInbox(storage);
  const body = inboxPush(
    {
      pageId,
      title: "Plan",
      threads,
      aclRevision: 1,
      lifecycleRevision: 1,
      state: { revision: 1 },
    },
    { principal: OWNER, source: "owned" },
  );
  assert.deepEqual(applyInboxPush(storage, body, { source: "owned" }), { applied: true });
});
