import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogFixture, id, owner } from "./catalog-fixture.mjs";
import { INBOX_LANE } from "./catalog-lanes.ts";
import { INBOX_WAITERS_MAX, InboxArrivals, inboxWaitMs } from "./inbox-wait.ts";

const some = (answer) => answer.length > 0;
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a wait ends at the first answer that is enough", async () => {
  const arrivals = new InboxArrivals();
  let rows = [];
  let reads = 0;
  const held = arrivals.until(async () => (reads++, rows), some, 60_000);
  await tick();
  arrivals.arrived();
  await tick();
  assert.equal(reads, 2, "a change with nothing to show keeps waiting");
  rows = ["thread"];
  arrivals.arrived();
  assert.deepEqual(await held, ["thread"]);
});

test("a change that lands during a read is not missed", async () => {
  const arrivals = new InboxArrivals();
  let reads = 0;
  const read = async () => {
    if (++reads > 1) return ["thread"];
    arrivals.arrived();
    return [];
  };
  assert.deepEqual(await arrivals.until(read, some, 60_000), ["thread"]);
});

test("a wait ends with its time, and past the limit nothing waits", async () => {
  const arrivals = new InboxArrivals();
  assert.deepEqual(await arrivals.until(async () => [], some, 20), []);
  const held = Array.from({ length: INBOX_WAITERS_MAX }, () =>
    arrivals.until(async () => [], some, 200),
  );
  await tick();
  const started = Date.now();
  await arrivals.until(async () => [], some, 60_000);
  assert.ok(Date.now() - started < 100);
  await Promise.all(held);
});

test("wait_seconds is a whole number of seconds up to 50", () => {
  assert.deepEqual([undefined, null, 0, 50].map(inboxWaitMs), [0, 0, 0, 50_000]);
  assert.deepEqual(["0", "8", "50"].map(inboxWaitMs), [0, 8_000, 50_000], "digits as text");
  for (const value of [-1, 51, 1.5, true, "", " 8", "-1", "51", "1.5", "1e1", "8s"])
    assert.throws(() => inboxWaitMs(value), {
      code: "invalid_comment_inbox",
      message: "wait_seconds must be a whole number from 0 to 50",
    });
});

/** The owner's Catalog: `list` reads its agent queue, `push` is a person's
 * comment arriving on Page `n`. */
async function queue(t) {
  const f = await catalogFixture(t, { sql: true });
  f.env.PAGES_SEARCH_INDEX = "false";
  const list = async (args) => {
    const response = await f.ask(
      owner,
      "list_comment_inbox",
      { view: "agents", ...args },
      INBOX_LANE,
    );
    return { status: response.status, body: await response.json() };
  };
  const author = { principal: "user:fixture:guest", displayName: "Gus", driver: "Browser" };
  const push = async (n) => {
    const response = await f.catalog(owner).fetch(
      new Request("https://pages.internal/internal/comment-inbox-push", {
        method: "POST",
        body: JSON.stringify({
          source: "owned",
          push: {
            page_id: id(n),
            title: "Plan",
            acl_revision: 1,
            lifecycle_revision: 1,
            revision: 1,
            truncated: false,
            threads: [
              {
                thread_id: `t${n}`,
                status: "open",
                quote: "",
                opening: "Hello",
                message_count: 1,
                participating: false,
                actors: [author],
                last: {
                  message_id: `m${n}`,
                  created_at: "2026-12-24T12:00:00.000Z",
                  author,
                  preview: "Hello",
                },
              },
            ],
          },
        }),
      }),
    );
    assert.equal(response.status, 200);
  };
  return { f, list, push };
}
const threads = ({ status, body }) => {
  assert.equal(status, 200, JSON.stringify(body));
  return body.threads.map((row) => row.thread_id);
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a held queue read answers when a Page host pushes a comment", async (t) => {
  const { list, push } = await queue(t);
  const { cursor } = (await list({})).body;
  const held = Promise.all([50, "50"].map((wait) => list({ after: cursor, wait_seconds: wait })));
  await pause(20);
  await push(1);
  for (const answer of await held) assert.deepEqual(threads(answer), ["t1"]);
  assert.equal((await list({ wait_seconds: 51 })).status, 400);
});

test("a read that watches one Page hears of no other", async (t) => {
  const { f, list, push } = await queue(t);
  for (const n of [1, 2])
    await f.catalog(owner).storage.put(`page/${id(n)}`, { page_id: id(n), title: "Plan" });
  let answered = false;
  const held = list({ page_id: id(1), wait_seconds: 50 }).then((answer) => {
    answered = true;
    return answer;
  });
  await pause(20);
  await push(2);
  await pause(20);
  assert.equal(answered, false, "a comment on another Page doesn't end the wait");
  assert.deepEqual(threads(await list({})), ["t2"], "the account's queue has it");
  await push(1);
  const answer = await held;
  assert.deepEqual(threads(answer), ["t1"]);
  // A cursor from any read of this account's queue works in a watch.
  assert.deepEqual(threads(await list({ page_id: id(1), after: answer.body.cursor })), []);
  assert.deepEqual(threads(await list({ page_id: id(2), after: 0 })), ["t2"]);
  for (const view of ["unread", "open"]) {
    const one = await list({ page_id: id(2), view });
    assert.deepEqual(threads(one), ["t2"], view);
    assert.equal(one.body.unread.total, 2, "the counts stay the account's");
  }
});

test("a Page the caller can't open is refused, not waited on", async (t) => {
  const { f, list } = await queue(t);
  const catalog = f.catalog(owner);
  const answers = { [id(7)]: "denied", [id(8)]: "ok", [id(9)]: "unavailable" };
  catalog.confirmInboxPage = async (_request, pageId) => answers[pageId];
  const refused = await list({ page_id: id(7), wait_seconds: 50 });
  assert.deepEqual([refused.status, refused.body.code], [404, "page_not_found"]);
  for (const n of [8, 9]) assert.deepEqual(threads(await list({ page_id: id(n), after: 0 })), []);
  assert.equal((await list({ page_id: "nope", wait_seconds: 50 })).status, 400);
});

test("a held read whose timer never fires gives its place up on time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const realSetTimeout = globalThis.setTimeout;
  const arrivals = new InboxArrivals();
  // The runtime dropped these callers' timers.
  globalThis.setTimeout = () => 0;
  for (let n = 0; n < INBOX_WAITERS_MAX; n++) void arrivals.until(async () => [], some, 50_000);
  await tick();
  globalThis.setTimeout = realSetTimeout;
  t.mock.timers.tick(50_000);
  let rows = [];
  const held = arrivals.until(async () => rows, some, 50_000);
  await tick();
  rows = ["thread"];
  arrivals.arrived();
  assert.deepEqual(await held, ["thread"], "it waited rather than answering at once");
});
