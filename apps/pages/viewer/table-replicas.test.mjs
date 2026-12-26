// The Page's live table replicas: each opens on first hold and stays open,
// finds its document by the derived id on each connection, and tracks which
// edits the host has acknowledged for the session's save receipts.
import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { VirtualTimeScheduler } from "rxjs";
import { applyTableOps, tableGenesis } from "../model/table-doc.ts";
import { TABLE_FULL, TABLE_REFUSED, TableReplicas } from "./table-replicas.ts";

const PAGE = "0b9f2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const tick = () => new Promise((resolve) => setImmediate(resolve));

function tableHandle(id) {
  let doc = A.change(A.clone(tableGenesis("11111111-1111-5111-8111-111111111111")), (d) => {
    applyTableOps(d, [
      { op: "set_column", id: "name", name: "Name" },
      { op: "upsert_row", id: "a", cells: { name: "A" } },
    ]);
  });
  const listeners = new Set();
  return {
    documentId: id,
    doc: () => doc,
    on: (_event, fn) => listeners.add(fn),
    off: (_event, fn) => listeners.delete(fn),
    change(name) {
      doc = A.change(doc, (d) => {
        applyTableOps(d, [{ op: "upsert_row", id: "a", cells: { name } }]);
      });
      for (const fn of listeners) fn();
    },
  };
}

function fixture({ linked = true } = {}) {
  const calls = [];
  const forgotten = [];
  let connected = linked;
  let changes = 0;
  const tables = new TableReplicas({
    pageId: PAGE,
    tableDocumentId: async (pageId, tableId) => `${pageId}/${tableId}`,
    find: (id, { signal, onMissing }) =>
      new Promise((resolve, reject) => {
        const call = { id, open: () => (resolve((call.handle = tableHandle(id))), call.handle) };
        call.miss = onMissing;
        calls.push(call);
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
    forget: async (id) => void forgotten.push(id),
    changed: () => changes++,
    linked: () => connected,
    scheduler: new VirtualTimeScheduler(),
  });
  return {
    tables,
    calls,
    forgotten,
    changes: () => changes,
    connect() {
      connected = true;
      tables.connected();
    },
    follow(tableId) {
      const seen = [];
      tables.hold(tableId).subscribe((shown) => seen.push(shown));
      return () => seen.at(-1);
    },
  };
}

test("a table waits, opens once for every holder, and follows its document", async () => {
  const f = fixture({ linked: false });
  const shown = f.follow("papers");
  assert.equal(shown().status, "loading");
  assert.equal(f.calls.length, 0, "nothing is looked up before a connection");
  f.connect();
  await tick();
  f.calls[0].miss();
  assert.deepEqual([shown().status, shown().reason], ["unavailable", "missing"]);
  const handle = f.calls[0].open();
  await tick();
  assert.equal(shown().table.rows[0].cells.name, "A");
  const second = f.follow("papers");
  assert.equal(second().status, "ready");
  assert.equal(f.calls.length, 1);
  handle.change("B");
  assert.equal(shown().table.rows[0].cells.name, "B");
  assert.equal(f.follow("Not valid")().reason, "missing");
});

test("only a table edited here joins the receipts, until the host has its heads", async () => {
  const f = fixture();
  f.follow("papers");
  f.follow("other");
  await tick();
  const handle = f.calls[0].open();
  f.calls[1].open();
  await tick();
  handle.change("Theirs");
  assert.deepEqual([f.tables.heads(), f.tables.unsaved, f.changes()], [{}, [], 0]);

  f.tables.edit("papers");
  assert.deepEqual(f.tables.unsaved, [], "nothing is written yet");
  handle.change("Mine");
  assert.equal(f.changes(), 1);
  const heads = f.tables.heads();
  assert.deepEqual(heads, { papers: A.getHeads(handle.doc()) });
  assert.deepEqual(f.tables.unsaved, ["papers"]);
  handle.change("Mine again");
  f.tables.acknowledged(heads);
  assert.deepEqual(f.tables.unsaved, ["papers"], "an older answer covers older heads");
  f.tables.acknowledged(f.tables.heads());
  assert.deepEqual(f.tables.unsaved, []);
});

test("edits an earlier tab left unsent open on the next connection and stay unsaved until acknowledged", async () => {
  const f = fixture({ linked: false });
  f.tables.resume(["papers", 3, "Not valid"]);
  f.tables.resume(undefined);
  assert.deepEqual(f.tables.unsaved, ["papers"]);
  f.connect();
  await tick();
  assert.deepEqual(
    f.calls.map(({ id }) => id),
    [`${PAGE}/papers`],
  );
  f.calls[0].open();
  await tick();
  assert.equal(f.changes(), 1, "opening it asks for a receipt");
  assert.deepEqual(f.tables.unsaved, ["papers"]);
  f.tables.acknowledged(f.tables.heads());
  assert.deepEqual(f.tables.unsaved, []);
});

test("a change the host will never take is dropped, and the table reads the host's again", async () => {
  const f = fixture();
  const shown = f.follow("papers");
  await tick();
  const handle = f.calls[0].open();
  await tick();
  f.tables.edit("papers");
  handle.change("Refused");
  const treeOf = (id) => `tree:${id}`;
  const doc = treeOf(handle.documentId);
  assert.equal(await f.tables.refused({ code: "rate_limited", doc }, treeOf), false);
  assert.equal(await f.tables.refused({ code: "invalid_table", doc: "tree:page" }, treeOf), false);
  assert.equal(await f.tables.refused({ code: "invalid_table", doc }, treeOf), true);
  assert.deepEqual(f.forgotten, [`${PAGE}/papers`]);
  assert.deepEqual([f.tables.heads(), f.tables.unsaved], [{}, []]);
  await tick();
  assert.equal(f.calls.length, 2);
  f.calls[1].open();
  await tick();
  assert.equal(shown().table.rows[0].cells.name, "A");
  assert.equal(shown().notice, TABLE_REFUSED);
  f.tables.edit("papers");
  assert.equal(shown().notice, "", "the next edit clears the notice");
});

test("edits refused for want of room say so", async () => {
  const f = fixture();
  const shown = f.follow("papers");
  await tick();
  const handle = f.calls[0].open();
  await tick();
  f.tables.edit("papers");
  handle.change("Refused");
  const treeOf = (id) => `tree:${id}`;
  const doc = treeOf(handle.documentId);
  assert.equal(await f.tables.refused({ code: "history_capacity", doc }, treeOf), true);
  await tick();
  f.calls[1].open();
  await tick();
  assert.deepEqual([shown().table.rows[0].cells.name, shown().notice], ["A", TABLE_FULL]);
});

test("retirement closes every table, and nothing opens again", async () => {
  const f = fixture();
  const shown = f.follow("papers");
  await tick();
  f.calls[0].open();
  await tick();
  f.tables.retire();
  assert.equal(shown().status, "unavailable");
  assert.equal(f.tables.handle("papers"), undefined);
  assert.equal(f.follow("other")().reason, "closed");
  assert.equal(f.calls.length, 1);
});

test("a replaced replica looks its open tables up again", async () => {
  const f = fixture();
  const shown = f.follow("papers");
  await tick();
  f.calls[0].open();
  await tick();
  f.tables.close();
  assert.equal(shown().status, "loading");
  f.connect();
  await tick();
  f.calls[1].open();
  await tick();
  assert.equal(shown().status, "ready");
});
