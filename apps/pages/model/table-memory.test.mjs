// What a rewrite of a loaded table costs in memory (table-doc.ts spreadRows).
// Automerge's memory only grows, so each measurement has a process of its own.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { loadStored } from "../sync/load-stored.ts";
import {
  applyTableMutation,
  readTable,
  spreadRows,
  tableGenesis,
  tableReader,
} from "./table-doc.ts";
import { prepareTableMutation } from "../shared/tables.ts";

const ROWS = 1683;
const write = (doc, request) => {
  const prepared = prepareTableMutation(tableReader(doc), { table_id: "t", ...request });
  return A.change(doc, (draft) => applyTableMutation(draft, prepared));
};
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
  return write(tableGenesis("00000000-0000-4000-8000-000000000001"), {
    title: "T",
    columns: [
      { column_id: "score", type: "number" },
      { column_id: "notes", type: "markdown" },
    ],
    upsert_rows: Array.from({ length: ROWS }, (_, i) => ({
      row_id: `r${i}`,
      cells: { score: i, notes: noise(1000).trim() },
    })),
  });
}
const rewrite = {
  upsert_rows: Array.from({ length: ROWS }, (_, i) => ({ row_id: `r${i}`, cells: { score: -i } })),
};

if (process.env.TABLE_MEMORY) {
  // The child: load, apply, and report how much that took.
  const [snapshot, chunk] = await new Promise((resolve) => process.once("message", resolve));
  const before = process.memoryUsage().rss;
  const ready = process.env.TABLE_MEMORY === "spread" ? spreadRows : undefined;
  const doc = loadStored({ snapshot, chunks: [chunk] }, ready);
  process.send({ grew: (process.memoryUsage().rss - before) / 2 ** 20, seq: readTable(doc).seq });
  process.disconnect();
} else {
  test("spreading a table's rows changes nothing it holds", () => {
    const saved = A.save(table());
    const doc = A.load(saved);
    const heads = A.getHeads(doc);
    const rows = readTable(doc);
    spreadRows(doc);
    assert.deepEqual(A.getHeads(doc), heads);
    assert.deepEqual(readTable(doc), rows);
    assert.deepEqual(A.save(doc), saved);
    // And it takes edits as before.
    assert.equal(readTable(write(doc, rewrite)).rows[5].cells.score, -5);
    // Other documents, and small tables, are left alone.
    spreadRows(A.from({ rows: { a: { b: 1 } } }));
    spreadRows(A.init());
    // A table it can't cut still loads.
    const odd = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`r${i}`, i]));
    spreadRows(A.from({ format: 1, seq: 1, rows: odd }));
  });

  test("rewriting every row of a loaded table takes a small multiple of its size", async () => {
    const doc = table();
    const snapshot = A.save(doc);
    const heads = A.getHeads(doc);
    const chunk = A.getChangesSince(write(doc, rewrite), heads)[0];
    const { grew, seq } = await measure("spread", snapshot, chunk);
    assert.equal(seq, 2);
    // About 360 MB more without it.
    assert.ok(grew < 200, `${Math.round(grew)} MB`);
    if (process.env.TABLE_MEMORY_COMPARE)
      console.log("spread", grew, "as loaded", (await measure("plain", snapshot, chunk)).grew);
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
