// A live table's life as a pure machine (table-lifecycle.ts). What its effects do
// is in table-safety.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTable, runTable } from "../shared/machine-test.ts";
import { tableLifecycle } from "./table-lifecycle.ts";

const TABLE = new URL("../test/fixtures/machines/table-lifecycle.json", import.meta.url);

test("the table-lifecycle table runs through the pure machine", async () => {
  const { pairs, unreachable } = await runTable(tableLifecycle, loadTable(TABLE));
  assert.deepEqual([pairs, unreachable], [45, 0]);
});
