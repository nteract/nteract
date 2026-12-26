// What a rewrite of a loaded table costs in memory (table-doc.ts spreadRows).
// Automerge's memory only grows, so each measurement has a process of its own.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { loadStored } from "../sync/load-stored.ts";
import { applyTableOps, readTable, spreadRows, tableGenesis } from "./table-doc.ts";

const ROWS = 1683;
const write = (doc, ops) => A.change(doc, (draft) => void applyTableOps(draft, ops));
function table() {
  let seed = 1;
  const noise = (length) => {
    let text = "";
    while (text.length < length) {
      seed = (seed * 48271) % 2147483647;
      text += `${seed.toString(36)} `;
    }
    return text.slice(0, length);
  };
  return write(A.clone(tableGenesis("00000000-0000-4000-8000-000000000001")), [
    { op: "set_column", id: "score", name: "Score", type: "number" },
    { op: "set_column", id: "notes", name: "Notes" },
    ...Array.from({ length: ROWS }, (_, i) => ({
      op: "upsert_row",
      id: `r${i}`,
      cells: { score: i, notes: noise(1000) },
    })),
  ]);
}
const rewrite = Array.from({ length: ROWS }, (_, i) => ({
  op: "upsert_row",
  id: `r${i}`,
  cells: { score: -i },
}));

if (process.env.TABLE_MEMORY) {
  // The child: load, apply, and report how much that took.
  const [snapshot, chunk] = await new Promise((resolve) => process.once("message", resolve));
  const before = process.memoryUsage().rss;
  const ready = process.env.TABLE_MEMORY === "spread" ? spreadRows : undefined;
  const doc = loadStored({ snapshot, chunks: [chunk] }, ready);
  process.send({
    grew: (process.memoryUsage().rss - before) / 2 ** 20,
    score: readTable(doc).rows[5].cells.score,
  });
  process.disconnect();
} else {
  test("spreading a table's rows changes nothing it holds", () => {
    const saved = A.save(table());
    const doc = A.load(saved);
    const heads = A.getHeads(doc);
    const rows = structuredClone(readTable(doc));
    spreadRows(doc);
    assert.deepEqual(A.getHeads(doc), heads);
    assert.deepEqual(readTable(doc), rows);
    assert.deepEqual(A.save(doc), saved);
    assert.equal(readTable(write(doc, rewrite)).rows[5].cells.score, -5);
    // Other documents, and small tables, are left alone.
    for (const other of [A.from({ rows: { a: { b: 1 } } }), A.init()]) {
      const before = A.getHeads(other);
      spreadRows(other);
      assert.deepEqual(A.getHeads(other), before);
    }
  });

  test("rewriting every row of a loaded table takes a small multiple of its size", async () => {
    const doc = table();
    const snapshot = A.save(doc);
    const heads = A.getHeads(doc);
    const chunk = A.getChangesSince(write(doc, rewrite), heads)[0];
    const [spread, plain] = await Promise.all(
      ["spread", "plain"].map((mode) => measure(mode, snapshot, chunk)),
    );
    assert.equal(spread.score, -5);
    assert.ok(spread.grew < 200, `${Math.round(spread.grew)} MB`);
    // When Automerge stops copying, spreadRows can go.
    assert.ok(plain.grew > spread.grew + 100, `${Math.round(plain.grew)} MB without it`);
  });
}

async function measure(mode, snapshot, chunk) {
  const child = fork(new URL(import.meta.url).pathname, {
    env: { ...process.env, TABLE_MEMORY: mode },
    serialization: "advanced",
    execArgv: process.execArgv.filter((arg) => !arg.startsWith("--test")),
  });
  const answer = new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(Error(`exited ${code}`)));
  });
  child.send([snapshot, chunk]);
  return answer;
}
