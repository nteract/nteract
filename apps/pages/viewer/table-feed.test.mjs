// The table-feed table through the pure machine, and its interpreter
// (table-feed.ts) on virtual time over scripted sockets.
import assert from "node:assert/strict";
import test from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import { loadTable, runTable } from "../shared/machine-test.ts";
import { TableFeed } from "./table-feed.ts";
import { CONNECT_MS, REFUSED_MS, RENEW_MS, tableFeedMachine } from "./table-feed-machine.ts";
import { TableReplicas } from "./table-replicas.ts";

const TABLE = new URL("../test/fixtures/machines/table-feed.json", import.meta.url);
const ID = `tbl_${"a".repeat(32)}`;
const PAGE = "11111111-1111-4111-8111-111111111111";

test("the table-feed table runs through the pure machine", async () => {
  const { pairs, unreachable } = await runTable(tableFeedMachine, loadTable(TABLE));
  assert.deepEqual([pairs, unreachable], [64, 0]);
});

const columns = [{ id: "name", name: "Name", type: "text", position: "a0" }];
function harness() {
  const scheduler = new VirtualTimeScheduler();
  const sockets = [];
  const h = { scheduler, sockets, hidden: false };
  h.feed = new TableFeed({
    tableId: ID,
    pageId: PAGE,
    scheduler,
    hidden: () => h.hidden,
    open: (path) => {
      const socket = { path, closed: false, close: () => (socket.closed = true) };
      sockets.push(socket);
      return socket;
    },
  });
  h.feed.table$.subscribe((projection) => (h.shown = projection));
  h.send = (...frames) => {
    for (const frame of frames) sockets.at(-1).onmessage({ data: JSON.stringify(frame) });
  };
  h.hello = (extra) =>
    h.send({
      t: "hello",
      seq: 1,
      can_write: true,
      can_share: true,
      placed: true,
      resumed: false,
      ...extra,
    });
  h.load = (seq = 1) => {
    h.hello();
    h.send(
      { t: "table", title: "T", columns },
      { t: "rows", rows: [["a", "a0", { name: "A" }]] },
      { t: "rows", rows: [["b", "a1", { name: "B" }]] },
      { t: "ready", seq },
    );
  };
  h.change = (seq, name) => h.send({ t: "change", seq, change: { rows: { a: { c: { name } } } } });
  /** Let virtual time run for `ms`. */
  h.pass = (ms) => {
    scheduler.maxFrames = scheduler.now() + ms;
    scheduler.flush();
    scheduler.frame = scheduler.maxFrames;
  };
  h.names = () => h.shown.table.rows.map(({ cells }) => cells.name);
  return h;
}

test("a table shows once whole, then takes each change in order", () => {
  const h = harness();
  h.feed.start();
  assert.equal(h.sockets[0].path, `/api/tables/${ID}/live?page=${PAGE}`);
  h.hello();
  h.send({ t: "table", title: "T", columns });
  assert.equal(h.shown.status, "pending", "half a table isn't shown");
  h.send({ t: "rows", rows: [["a", "a0", { name: "A" }]] }, { t: "ready", seq: 1 });
  assert.deepEqual(h.names(), ["A"]);
  h.change(2, "A2");
  assert.deepEqual(h.names(), ["A2"]);
  h.change(2, "old");
  assert.deepEqual(h.names(), ["A2"], "a change it holds is ignored");
  assert.equal(h.feed.access$.snapshot().canWrite, true);
});

test("a missed change asks for the rest instead of showing a gap", () => {
  const h = harness();
  h.feed.start();
  h.load();
  h.change(3, "skipped");
  assert.deepEqual(h.names(), ["A", "B"]);
  assert.equal(h.sockets.length, 2);
  assert.match(h.sockets[1].path, /since=1$/);
  h.hello({ resumed: true });
  h.send({ t: "missed", seq: 3, change: { rows: { a: { c: { name: "A3" } } } } });
  assert.deepEqual(h.names(), ["A", "B"], "shown together, once it has caught up");
  h.send({ t: "ready", seq: 3 });
  assert.deepEqual(h.names(), ["A3", "B"]);
});

test("the socket is renewed before its lease ends, and the table stays shown", () => {
  const h = harness();
  h.feed.start();
  h.load();
  h.pass(RENEW_MS);
  assert.equal(h.sockets.length, 2);
  assert.equal(h.sockets[0].closed, true);
  assert.deepEqual(h.names(), ["A", "B"]);
  // Too old to resume: the whole table replaces what was held.
  h.load(9);
  assert.equal(h.shown.table.seq, 9);
});

test("a dropped socket is retried further and further apart", () => {
  const h = harness();
  h.feed.start();
  const opened = [];
  for (let i = 0; i < 9; i++) {
    opened.push(h.scheduler.now());
    h.sockets.at(-1).onclose();
    while (h.feed.state === "waiting") h.pass(250);
  }
  const gaps = opened.slice(1).map((at, i) => at - opened[i]);
  assert.deepEqual(gaps, [250, 500, 1000, 2000, 4000, 8000, 15_000, 15_000]);
  h.pass(CONNECT_MS);
  assert.equal(h.feed.state, "waiting", "a socket that says nothing is given up on");
});

test("a refusal hides the table, and access given later shows it", () => {
  const h = harness();
  h.feed.start();
  h.load();
  h.feed.wake();
  h.send({ t: "refused", status: 404, code: "table_not_found", message: "No" });
  assert.equal(h.shown.status, "unavailable");
  assert.equal(h.feed.access$.snapshot().canWrite, false);
  h.pass(REFUSED_MS);
  assert.doesNotMatch(h.sockets.at(-1).path, /since/, "nothing is held to resume from");
  h.load(4);
  assert.deepEqual(h.names(), ["A", "B"]);
});

test("a lapsed sign-in or a busy host keeps the table shown and tries again", () => {
  for (const status of [401, 429, 503]) {
    const h = harness();
    h.feed.start();
    h.load();
    h.feed.wake();
    h.send({ t: "refused", status, code: null, message: "Later" });
    assert.equal(h.shown.status, "ready");
    assert.equal(h.feed.state, "waiting");
  }
});

test("a hidden tab stops asking until it is shown", () => {
  const h = harness();
  h.feed.start();
  h.load();
  h.hidden = true;
  h.pass(RENEW_MS);
  assert.equal(h.feed.state, "parked");
  h.pass(600_000);
  assert.equal(h.sockets.length, 1);
  h.feed.wake();
  assert.equal(h.sockets.length, 2);
  h.feed.close();
  assert.equal(h.sockets[1].closed, true);
});

test("a saved edit the feed never shows is asked for", async () => {
  const h = harness();
  const drafts = { watchDrafts: () => ({ set() {}, stop() {} }) };
  const tables = new TableReplicas(
    {
      pageId: PAGE,
      scheduler: h.scheduler,
      feed: () => h.feed,
      save: async () => ({ status: "ok", seq: 2 }),
    },
    drafts,
  );
  const held = tables.hold(ID);
  assert.equal(tables.hold(ID), held);
  assert.equal(tables.hold("nope"), null);
  h.load();
  held.edits.step("a", "name", { type: "commit", value: "A2", base: "A" });
  await new Promise((done) => setImmediate(done));
  h.pass(5_000);
  assert.equal(h.sockets.length, 2, "the echo is late, so the tab asks");
  h.hello({ resumed: true });
  h.change(2, "A2");
  h.send({ t: "ready", seq: 2 });
  assert.deepEqual(h.names(), ["A2", "B"]);
  tables.close();
  assert.equal(h.feed.state, "closed");
});

test("a deleted table is said to be gone, is never asked for again, and hands typed text back", async () => {
  for (const frame of [
    { t: "deleted" },
    { t: "refused", status: 410, code: "table_deleted", message: "Gone" },
  ]) {
    const h = harness();
    const tables = new TableReplicas(
      {
        pageId: PAGE,
        save: async () => ({ status: "retryable", message: "" }),
        feed: () => h.feed,
      },
      { watchDrafts: () => ({ set() {}, stop() {} }) },
    );
    const held = tables.hold(ID);
    h.load();
    held.edits.step("a", "name", { type: "commit", value: "Typed", base: "A" });
    assert.equal(tables.unsaved, true);
    if (frame.t === "refused") h.feed.wake();
    h.send(frame);
    assert.deepEqual(h.shown, { status: "deleted" });
    assert.equal(h.feed.access$.snapshot().canWrite, false);
    assert.deepEqual(held.edits.lost$.snapshot(), ["Typed"]);
    assert.equal(tables.unsaved, false, "nothing holds the tab open");
    const asked = h.sockets.length;
    assert.equal(h.sockets.at(-1).closed, true);
    h.pass(10 * REFUSED_MS);
    tables.connected();
    assert.equal(h.sockets.length, asked);
    tables.close();
  }
});
