// The Insert menu's live table at the Page's table limit.
import assert from "node:assert/strict";
import test from "node:test";
import { createLiveTable } from "./live-table-create.ts";

const limit = Object.assign(new Error("full"), { code: "table_limit" });
const page = (tables) => async (operation, args) => {
  if (operation === "write_table") throw limit;
  if (args.table_id === undefined)
    return {
      tables: Object.entries(tables).map(([table_id, { title, rows }]) => ({
        table_id,
        title,
        rows: rows.length,
      })),
    };
  return { rows: tables[args.table_id].rows };
};

test("a new table is written once, under a fresh id", async () => {
  const calls = [];
  const id = await createLiveTable("page", new Set(), async (...call) => void calls.push(call));
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].table_id, id);
  assert.equal(calls[0][1].rows.length, 1);
});

test("at the limit a blank table outside the text is used again, and no other", async () => {
  const tables = {
    placed: { rows: [{ id: "a" }] },
    named: { title: "Papers", rows: [] },
    filled: { rows: [{ id: "a", name: "Kept" }] },
    many: { rows: [{ id: "a" }, { id: "b" }] },
  };
  const placed = new Set(["placed"]);
  await assert.rejects(createLiveTable("page", placed, page(tables)), /still counts/);
  assert.equal(
    await createLiveTable("page", placed, page({ ...tables, blank: { rows: [{ id: "a" }] } })),
    "blank",
  );
});

test("any other refusal is passed on", async () => {
  const refused = Object.assign(new Error("no"), { code: "access_denied" });
  await assert.rejects(
    createLiveTable("page", new Set(), async () => {
      throw refused;
    }),
    refused,
  );
});
