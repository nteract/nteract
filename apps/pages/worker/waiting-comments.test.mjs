import assert from "node:assert/strict";
import { test } from "node:test";
import { handleMcp } from "../mcp.ts";
import { catalogFixture, id, owner } from "./catalog-fixture.mjs";
import { COUNT_WAITING_OPERATION, INBOX_LANE } from "./catalog-lanes.ts";
import { gatewayFixture } from "./gateway-fixture.mjs";
import worker from "./gateway.ts";
import {
  WaitingCommentsStore,
  waitingBounds,
  waitingCount,
  waitingLine,
} from "./waiting-comments.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A store on a clock the test moves, and `open`, a call that asks and is counted. */
function fixture(count = { threads: 0, newest: 0 }) {
  const f = { now: 0, asks: 0, count };
  const store = new WaitingCommentsStore(() => f.now);
  f.open = (session = "s1", { principal = "ana", ask } = {}) => {
    void store.refresh(principal, ask ?? (async () => (f.asks++, f.count)));
    return store.view(principal, session);
  };
  /** One call whose answer came after the count. */
  f.call = async (session, options) => {
    const waiting = f.open(session, options);
    await tick();
    const line = waiting.line();
    if (line) waiting.said();
    return line;
  };
  return f;
}

test("a client is told once per arrival, and others are told themselves", async () => {
  const f = fixture({ threads: 2, newest: 7 });
  assert.equal(await f.call("s1"), waitingLine(2));
  assert.equal(await f.call("s1"), null);
  assert.equal(await f.call("s2"), waitingLine(2));
  f.now += waitingBounds.freshMs;
  assert.equal(await f.call("s1"), null, "a new count of the same threads");
  f.count = { threads: 1, newest: 7 };
  f.now += waitingBounds.freshMs;
  assert.equal(await f.call("s1"), null, "a thread that left is no news");
  f.count = { threads: 2, newest: 9 };
  f.now += waitingBounds.freshMs;
  assert.equal(await f.call("s1"), waitingLine(2));
});

test("the same threads are said again after a while", async () => {
  const f = fixture({ threads: 1, newest: 3 });
  assert.equal(await f.call(), waitingLine(1));
  f.now += waitingBounds.againMs - 1;
  assert.equal(await f.call(), null);
  f.now += 1;
  assert.equal(await f.call(), waitingLine(1));
});

test("an empty queue says nothing, and a recent count is not asked for again", async () => {
  const f = fixture();
  assert.equal(await f.call(), null);
  assert.equal(await f.call(), null);
  assert.equal(f.asks, 1);
  assert.equal(await f.call("s1", { principal: "ben" }), null);
  assert.equal(f.asks, 2, "each account has its own count");
});

test("a count that comes late serves the next call", async () => {
  const f = fixture({ threads: 1, newest: 4 });
  const first = f.open();
  assert.equal(first.line(), null, "the answer did not wait");
  await tick();
  assert.equal(await f.call(), waitingLine(1));
  assert.equal(f.asks, 1);
});

test("a line that was not said is offered again", async () => {
  const f = fixture({ threads: 1, newest: 4 });
  const waiting = f.open();
  await tick();
  assert.equal(waiting.line(), waitingLine(1));
  assert.equal(await f.call(), waitingLine(1));
});

test("reading the queue is being told, up to its cursor", async () => {
  const f = fixture({ threads: 1, newest: 4 });
  f.open().queueRead(4);
  await tick();
  assert.equal(await f.call(), null);
  f.count = { threads: 2, newest: 5 };
  f.now += waitingBounds.freshMs;
  assert.equal(await f.call(), waitingLine(2));
});

test("a changed thread drops the count, and one still on its way", async () => {
  const f = fixture({ threads: 1, newest: 4 });
  let answer;
  const replying = f.open("s1", { ask: () => new Promise((resolve) => (answer = resolve)) });
  replying.changed();
  f.count = { threads: 0, newest: 0 };
  assert.equal(await f.call(), null);
  answer({ threads: 1, newest: 4 });
  await tick();
  assert.equal(await f.call(), null, "the earlier answer is not used");
});

test("a failed count is not repeated at once", async () => {
  const f = fixture();
  let failures = 0;
  const ask = async () => {
    failures++;
    throw Error("Catalog away");
  };
  assert.equal(await f.call("s1", { ask }), null);
  assert.equal(await f.call("s1", { ask }), null);
  assert.equal(failures, 1);
  f.count = { threads: 1, newest: 1 };
  f.now += waitingBounds.freshMs;
  assert.equal(await f.call(), waitingLine(1));
});

test("the store holds a bounded number of accounts", async () => {
  const f = fixture();
  for (let n = 0; n <= waitingBounds.entries; n++) f.open("s", { principal: `p${n}` });
  await tick();
  const { asks } = f;
  f.open("s", { principal: `p${waitingBounds.entries}` });
  assert.equal(f.asks, asks, "the newest is remembered");
  f.open("s", { principal: "p0" });
  assert.equal(f.asks, asks + 1, "the oldest is not");
});

test("only a count is a count", () => {
  assert.deepEqual(waitingCount({ threads: 2, newest: 7, more: 1 }), { threads: 2, newest: 7 });
  for (const body of [null, {}, { threads: "2", newest: 7 }, { threads: -1, newest: 0 }])
    assert.equal(waitingCount(body), null);
});

test("a Catalog counts the open threads a person spoke last in", async (t) => {
  const f = await catalogFixture(t, { sql: true });
  f.env.PAGES_SEARCH_INDEX = "false";
  const count = async () => {
    const response = await f.ask(owner, COUNT_WAITING_OPERATION, {}, INBOX_LANE);
    assert.equal(response.status, 200);
    return await response.json();
  };
  assert.deepEqual(await count(), { threads: 0, newest: 0 });
  const thread = (thread_id, { status = "open", driver = "Browser" } = {}) => {
    const author = { principal: "user:fixture:guest", displayName: "Gus", driver };
    return {
      thread_id,
      status,
      quote: "",
      opening: "Hello",
      message_count: 1,
      participating: false,
      actors: [author],
      last: {
        message_id: `m-${thread_id}`,
        created_at: "2026-12-26T12:00:00.000Z",
        author,
        preview: "Hello",
      },
    };
  };
  const pushed = await f.catalog(owner).fetch(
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
            thread("t1"),
            thread("t2"),
            thread("t3", { status: "resolved" }),
            thread("t4", { driver: "MCP" }),
          ],
        },
      }),
    }),
  );
  assert.equal(pushed.status, 200);
  const listed = await (
    await f.ask(owner, "list_comment_inbox", { view: "agents" }, INBOX_LANE)
  ).json();
  const counted = await count();
  assert.equal(counted.threads, listed.threads.length, "the count is the queue's");
  assert.equal(counted.threads, 2);
  assert.equal(counted.newest, Math.max(...listed.threads.map((row) => row.activity_seq)));
  f.env.PAGES_COMMENT_INBOX = "false";
  assert.deepEqual(await count(), { threads: 0, newest: 0 });
});

const rpc = (body, headers = {}) =>
  new Request("https://pages.example/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });
const toolCall = (name, args = {}) => ({ method: "tools/call", params: { name, arguments: args } });

/** The gateway over a Catalog with three waiting threads. `lanes` holds the
 * lane of each count. */
async function gateway(t) {
  const f = await gatewayFixture(t);
  const lanes = [];
  f.env.CATALOGS = {
    getByName: () => ({
      async fetch(request) {
        const { operation } = await request.json();
        if (operation !== COUNT_WAITING_OPERATION)
          return Response.json({ pages: [], next_cursor: null });
        lanes.push(request.headers.get("x-pages-catalog-lane"));
        return Response.json({ threads: 3, newest: 12 });
      },
    }),
  };
  const call = async (name, args) => {
    const response = await worker.fetch(
      rpc(toolCall(name, args), { authorization: f.bearer }),
      f.env,
    );
    return (await response.json()).result;
  };
  return { f, lanes, call };
}

test("the gateway counts beside an MCP call and says it once", async (t) => {
  const { lanes, call } = await gateway(t);
  const answers = [];
  for (let n = 0; n < 4; n++) {
    answers.push(await call("list_pages"));
    await tick();
  }
  const said = answers.filter((answer) => answer.structuredContent.comments_waiting);
  assert.equal(said.length, 1);
  assert.equal(said[0].structuredContent.comments_waiting, waitingLine(3));
  assert.deepEqual(JSON.parse(said[0].content[0].text), said[0].structuredContent);
  assert.deepEqual(lanes, [INBOX_LANE]);
});

test("a refused call and a queue read ask for no count", async (t) => {
  const { lanes, call } = await gateway(t);
  assert.equal((await call("list_pages", { nope: 1 })).isError, true);
  await call("list_page_comments");
  assert.deepEqual(lanes, []);
});

test("no caller can name the count, and with the inbox off nothing is asked", async (t) => {
  const { f, lanes, call } = await gateway(t);
  f.env.PAGES_COMMENT_INBOX = "false";
  assert.equal((await call(COUNT_WAITING_OPERATION)).isError, true);
  const direct = await worker.fetch(
    new Request("https://pages.example/api/tools", {
      method: "POST",
      headers: { authorization: f.bearer, "content-type": "application/json" },
      body: JSON.stringify({ operation: COUNT_WAITING_OPERATION, arguments: {} }),
    }),
    f.env,
  );
  assert.equal(direct.ok, false);
  for (let n = 0; n < 2; n++)
    assert.equal((await call("list_pages")).structuredContent.comments_waiting, undefined);
  assert.deepEqual(lanes, []);
});

/** One call at the MCP edge, with what it did to the queue's view. */
async function edge(name, args, answer, { status = 200 } = {}) {
  const did = [];
  const response = await handleMcp(
    rpc(toolCall(name, args)),
    async () => Response.json(answer, { status }),
    { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example" },
    {
      waitingComments: async () => ({
        line: () => waitingLine(1),
        said: () => did.push("said"),
        queueRead: (cursor) => did.push(`read ${cursor}`),
        changed: () => did.push("changed"),
      }),
    },
  );
  const { result } = await response.json();
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return { did, line: result.structuredContent.comments_waiting, result };
}

test("which answers carry the line", async () => {
  const listed = await edge("list_pages", {}, { pages: [] });
  assert.deepEqual([listed.line, listed.did], [waitingLine(1), ["said"]]);

  const refused = await edge("list_pages", {}, { error: "No", code: "no" }, { status: 403 });
  assert.deepEqual([refused.line, refused.did], [undefined, []]);

  const queue = await edge("list_page_comments", {}, { threads: [], cursor: 9, partial: false });
  assert.deepEqual([queue.line, queue.did], [undefined, ["read 9"]]);

  const partial = await edge("list_page_comments", {}, { threads: [], cursor: 9, partial: true });
  assert.deepEqual([partial.line, partial.did], [undefined, []]);
});

test("the line never takes an answer past its max_bytes", async () => {
  const page = { page_id: id(1), revision: "r1", nodes: [], pad: "x".repeat(200) };
  const plain = JSON.stringify(
    (await edge("read_page", { page_id: id(1) }, page)).result.structuredContent,
  );
  const room = await edge("read_page", { page_id: id(1), max_bytes: plain.length }, page);
  assert.deepEqual([room.line, room.did], [waitingLine(1), ["said"]]);
  const tight = await edge("read_page", { page_id: id(1), max_bytes: plain.length - 1 }, page);
  assert.deepEqual([tight.line, tight.did], [undefined, []]);

  const changes = { page_id: id(1), revision: "r2", comment_revision: "c1", changes: [] };
  const fits = await edge("read_page_changes", { page_id: id(1), max_bytes: 4096 }, changes);
  assert.deepEqual([fits.line, fits.did], [waitingLine(1), ["said"]]);
  const full = { ...changes, pad: "x".repeat(1800) };
  const crowded = await edge("read_page_changes", { page_id: id(1), max_bytes: 4096 }, full);
  assert.equal(crowded.result.isError, undefined, "the delta itself still arrives");
  assert.deepEqual([crowded.line, crowded.did], [undefined, []]);
});
