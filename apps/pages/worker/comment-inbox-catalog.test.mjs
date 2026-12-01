import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogFixture, id, owner } from "./catalog-fixture.mjs";
import { commentInboxExists, listInbox } from "./user-comment-inbox.mjs";

// The comment inbox routes on a real Catalog object with SQLite storage.

/** A Catalog world with search off. The comment inbox is on, as by
 * default, unless `gate: false` sets PAGES_COMMENT_INBOX to `false`. */
async function inboxWorld(t, { gate = true } = {}) {
  const f = await catalogFixture(t, { sql: true });
  f.env.PAGES_SEARCH_INDEX = "false";
  if (!gate) f.env.PAGES_COMMENT_INBOX = "false";
  /** A host-to-host request to `principal`'s Catalog. */
  const host = async (principal, path, body, headers = {}) => {
    const response = await f.catalog(principal).fetch(
      new Request(`https://pages.internal${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  return { ...f, host };
}

const author = { principal: "user:fixture:guest", displayName: "Gus", driver: "Browser" };

/** A push of one thread for Page `n`. */
const push = (n, { revision = 1 } = {}) => ({
  page_id: id(n),
  title: `Page ${n}`,
  acl_revision: 1,
  lifecycle_revision: 1,
  revision,
  truncated: false,
  threads: [
    {
      thread_id: "thread-1",
      status: "open",
      quote: "",
      opening: "Is this right?",
      message_count: 1,
      participating: true,
      actors: [author],
      last: {
        message_id: "message-1",
        created_at: "2026-11-30T12:00:00.000Z",
        author,
        preview: "Is this right?",
      },
    },
  ],
});

test("with the gate off the inbox routes are unknown and no SQL runs", async (t) => {
  const w = await inboxWorld(t, { gate: false });
  const pushed = await w.host(owner, "/internal/comment-inbox-push", {
    source: "owned",
    push: push(1),
  });
  assert.equal(pushed.status, 404);
  const removed = await w.host(owner, "/internal/comment-inbox-remove", {
    page_id: id(1),
    acl_revision: 1,
    lifecycle_revision: 1,
    revision: 1,
  });
  assert.equal(removed.status, 404);
  assert.equal(w.catalog(owner).ctx.storage.executed, 0);
});

test("inbox routes are host only", async (t) => {
  const w = await inboxWorld(t);
  const refused = await w.host(
    owner,
    "/internal/comment-inbox-push",
    { source: "owned", push: push(1) },
    { authorization: "Bearer token" },
  );
  assert.equal(refused.status, 403);
  const cookie = await w.host(
    owner,
    "/internal/comment-inbox-remove",
    { page_id: id(1), acl_revision: 1, lifecycle_revision: 1, revision: 1 },
    { cookie: "session=x" },
  );
  assert.equal(cookie.status, 403);
});

test("a valid push applies and lists; a malformed one is refused with its code", async (t) => {
  const w = await inboxWorld(t);
  const applied = await w.host(owner, "/internal/comment-inbox-push", {
    source: "owned",
    push: push(1),
  });
  assert.deepEqual(applied, { status: 200, body: { applied: true } });
  const { threads } = listInbox(w.catalog(owner).ctx.storage, { principal: owner });
  assert.deepEqual(
    threads.map((row) => [row.page_id, row.thread_id, row.title, row.unread]),
    [[id(1), "thread-1", "Page 1", true]],
  );

  const badSource = await w.host(owner, "/internal/comment-inbox-push", {
    source: "project",
    push: push(1, { revision: 2 }),
  });
  assert.equal(badSource.status, 400);
  assert.equal(badSource.body.code, "invalid_comment_inbox");
  const noPush = await w.host(owner, "/internal/comment-inbox-push", { source: "owned" });
  assert.equal(noPush.status, 400);
  assert.equal(noPush.body.code, "invalid_comment_inbox");
  const badRemoval = await w.host(owner, "/internal/comment-inbox-remove", { acl_revision: 1 });
  assert.equal(badRemoval.status, 400);
  assert.equal(badRemoval.body.code, "invalid_comment_inbox");

  const removed = await w.host(owner, "/internal/comment-inbox-remove", {
    page_id: id(1),
    acl_revision: 1,
    lifecycle_revision: 2,
    revision: 1,
  });
  assert.deepEqual(removed, { status: 200, body: { applied: true } });
  assert.deepEqual(listInbox(w.catalog(owner).ctx.storage, { principal: owner }).threads, []);
});

test("with the gate off a purged Page's removal still applies, and creates no table", async (t) => {
  const w = await inboxWorld(t);
  await w.host(owner, "/internal/comment-inbox-push", { source: "owned", push: push(1) });
  w.env.PAGES_COMMENT_INBOX = "false";
  const purge = (n) => ({
    page_id: id(n),
    acl_revision: 1,
    lifecycle_revision: 2,
    revision: 1,
    purged: true,
  });
  const storage = w.catalog(owner).ctx.storage;
  assert.deepEqual(await w.host(owner, "/internal/comment-inbox-remove", purge(1)), {
    status: 200,
    body: { applied: true },
  });
  assert.deepEqual(
    storage.sql.exec("SELECT page_id FROM comment_inbox_threads").toArray(),
    [],
    "the deleted Page's rows are gone",
  );
  // An account the inbox never reached holds nothing, and gets no tables.
  const other = "user:fixture:never-reached";
  assert.deepEqual(await w.host(other, "/internal/comment-inbox-remove", purge(1)), {
    status: 200,
    body: { applied: true },
  });
  assert.equal(commentInboxExists(w.catalog(other).ctx.storage), false);
});

test("an inbox delivery lands while the Catalog's queue is held", async (t) => {
  const w = await inboxWorld(t);
  // A purge this Catalog started holds its queue until the Page host
  // answers, and the host removes the Page from this inbox before it does.
  let release;
  const running = w.catalog(owner).queue(() => new Promise((resolve) => (release = resolve)));
  const delivered = w.host(owner, "/internal/comment-inbox-push", {
    source: "owned",
    push: push(1),
  });
  let timer;
  const answer = await Promise.race([
    delivered,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("the push waited for the queue")), 2000);
    }),
  ]).finally(() => clearTimeout(timer));
  assert.deepEqual(answer, { status: 200, body: { applied: true } });
  release();
  await running;
});
