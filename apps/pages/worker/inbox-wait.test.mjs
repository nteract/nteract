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

test("a held queue read answers when a Page host pushes a comment", async (t) => {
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
  const { cursor } = (await list({})).body;
  const held = Promise.all([50, "50"].map((wait) => list({ after: cursor, wait_seconds: wait })));
  await new Promise((resolve) => setTimeout(resolve, 20));
  const author = { principal: "user:fixture:guest", displayName: "Gus", driver: "Browser" };
  await f.catalog(owner).fetch(
    new Request("https://pages.internal/internal/comment-inbox-push", {
      method: "POST",
      body: JSON.stringify({
        source: "owned",
        push: {
          page_id: id(1),
          title: "Plan",
          acl_revision: 1,
          lifecycle_revision: 1,
          revision: 1,
          truncated: false,
          threads: [
            {
              thread_id: "t1",
              status: "open",
              quote: "",
              opening: "Hello",
              message_count: 1,
              participating: false,
              actors: [author],
              last: {
                message_id: "m1",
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
  for (const { status, body } of await held) {
    assert.equal(status, 200);
    assert.deepEqual(
      body.threads.map((row) => row.thread_id),
      ["t1"],
    );
  }
  assert.equal((await list({ wait_seconds: 51 })).status, 400);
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
