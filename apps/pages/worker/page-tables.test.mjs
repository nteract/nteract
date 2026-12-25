// Live tables through the Page host: the edit_table and read_table tools, the
// browser's /internal/table, restarts, and purge, over real PlainSync and an
// in-memory Durable Object store.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { TABLE_LIMITS } from "../shared/tables.ts";
import { Storage, pageId } from "./trash-fixture.mjs";
import { Page } from "./index.ts";

const columns = [
  { column_id: "name", name: "Name", type: "text" },
  { column_id: "score", name: "Score", type: "number" },
  { column_id: "notes", name: "Notes", type: "markdown" },
];

async function tableHost(t) {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  t.mock.method(console, "error", () => {});
  const storage = new Storage();
  storage.sync = async () => {};
  const env = {
    ...auth.env,
    CATALOGS: { getByName: () => ({ fetch: async () => Response.json({ ok: true }) }) },
  };
  const tokens = { owner: auth.apiKey(), reader: auth.apiKey({ scopes: ["cloud:read"] }) };
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.plain?.close();
  });
  const boot = () => {
    const host = new Page(
      { id: { name: pageId }, storage, blockConcurrencyWhile: (fn) => fn(), waitUntil() {} },
      env,
    );
    hosts.push(host);
    return host;
  };
  const h = { host: boot(), storage, tokens };
  const call = async (path, body, token = tokens.owner) => {
    const response = await h.host.fetch(
      new Request(`https://pages.invalid${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-pages-driver": "ChatGPT",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  let nonces = 0;
  Object.assign(h, {
    call,
    restart: async () => {
      await h.host.plain?.close();
      h.host = boot();
    },
    tool: (operation, args = {}, token) =>
      call("/internal/tool", { operation, arguments: { page_id: pageId, ...args } }, token),
    /** An agent's edit_table. */
    agent: (args, token) =>
      h.tool("edit_table", { table_id: "evals", nonce: `table-${++nonces}`, ...args }, token),
    /** A person's edit, as the viewer sends it. */
    person: (args, token) => call("/internal/table", { table_id: "evals", ...args }, token),
    rows: async (args = {}) => {
      const read = await h.tool("read_table", { table_id: "evals", ...args });
      assert.equal(read.status, 200, JSON.stringify(read.body));
      return Object.fromEntries(read.body.rows.map(({ row_id, cells }) => [row_id, cells]));
    },
  });
  const created = await call("/internal/create", {
    page_id: pageId,
    title: "Evals plan",
    markdown: "Body",
    nonce: "create-table-page",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return h;
}
const ok = (answer) => {
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
};
const create = (h, rows = []) => h.agent({ title: "Evals", columns, upsert_rows: rows }).then(ok);

test("an agent creates a table, places it, and reads its rows back after a restart", async (t) => {
  const h = await tableHost(t);
  assert.deepEqual(ok(await h.tool("read_table")).tables, []);
  const receipt = await create(h, [{ row_id: "run-1", cells: { name: "Baseline", score: 0.7 } }]);
  assert.deepEqual(receipt.result.rows, { inserted: 1, updated: 0, unchanged: 0, deleted: 0 });

  const read = ok(await h.tool("read_page", { include_content: false }));
  const place = (table_id, nonce) =>
    h.tool("edit_page", {
      revision: read.revision,
      nonce,
      operations: [{ op: "insert_node", type: "live-table", attrs: { table_id } }],
    });
  const unknown = await place("eval", "place-0");
  assert.deepEqual([unknown.status, unknown.body.code], [400, "unknown_table"]);
  ok(await place("evals", "place-1"));
  assert.match(JSON.stringify(ok(await h.tool("read_page"))), /Live table: evals/);

  const connect = ok(await h.call("/api/connect"));
  assert.equal(typeof connect.documents.tables.evals, "string");
  // An older host reads the Page record alone, and it never names the type.
  assert.equal(Object.hasOwn(h.host.metadata.documentFormats, "pages.table"), false);

  await h.restart();
  assert.deepEqual(await h.rows(), { "run-1": { name: "Baseline", score: 0.7 } });
  const listed = ok(await h.tool("read_table")).tables;
  assert.deepEqual(
    listed.map(({ table_id, title, row_count }) => [table_id, title, row_count]),
    [["evals", "Evals", 1]],
  );
});

test("an agent's upsert and a person's edit to another cell of the row both survive", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "run-1", cells: { name: "Baseline", score: 0.7 } }]);
  const page = A.getHeads(h.host.handle.doc());
  const [edited, upserted] = await Promise.all([
    h.person({
      patch_rows: [{ row_id: "run-1", cells: { notes: "Looks low" }, expected: { notes: null } }],
    }),
    h.agent({
      upsert_rows: [
        { row_id: "run-1", cells: { score: 0.9 } },
        { row_id: "run-2", cells: { name: "New" } },
      ],
    }),
  ]);
  assert.equal(ok(edited).changed, true);
  ok(upserted);
  assert.deepEqual(await h.rows(), {
    "run-1": { name: "Baseline", score: 0.9, notes: "Looks low" },
    "run-2": { name: "New" },
  });
  assert.deepEqual(A.getHeads(h.host.handle.doc()), page, "no table edit moves the Page");
});

test("a retry returns the receipt and writes once; another payload under the nonce is refused", async (t) => {
  const h = await tableHost(t);
  await create(h);
  const args = { nonce: "again", upsert_rows: [{ row_id: "a", cells: { name: "One" } }] };
  const first = ok(await h.agent(args));
  ok(await h.person({ patch_rows: [{ row_id: "a", cells: { name: "Two" } }] }));
  assert.deepEqual(ok(await h.agent(args)), first);
  await h.restart();
  assert.deepEqual(ok(await h.agent(args)), first);
  assert.deepEqual(await h.rows(), { a: { name: "Two" } });
  const other = await h.agent({ ...args, upsert_rows: [{ row_id: "b" }] });
  assert.deepEqual([other.status, other.body.code], [409, "nonce_conflict"]);
});

test("a write to a table the Page doesn't hold is refused and leaves no slot", async (t) => {
  const h = await tableHost(t);
  await create(h);
  for (const write of [h.agent, h.person]) {
    const typo = await write({ table_id: "eval", upsert_rows: [{ row_id: "a" }] });
    assert.deepEqual([typo.status, typo.body.code], [404, "table_not_found"]);
    assert.deepEqual(typo.body.table_ids, ["evals"]);
    const bad = await write({
      table_id: "other",
      title: "Other",
      columns: [{ column_id: "a", type: "money" }],
    });
    assert.deepEqual([bad.status, bad.body.code], [400, "invalid_table"]);
  }
  assert.deepEqual(
    [...h.storage.values.keys()].filter((key) => key.startsWith("host/table/")),
    ["host/table/evals"],
  );
});

test("people and agents hear the same refusals", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a", cells: { name: "One" } }]);
  for (const [request, status, code] of [
    [{ patch_rows: [{ row_id: "a", cells: { score: "high" } }] }, 400, "invalid_cell"],
    [{ patch_rows: [{ row_id: "gone", cells: { name: "x" } }] }, 404, "row_not_found"],
    [
      { patch_rows: [{ row_id: "a", cells: { name: "x" }, expected: { name: "Old" } }] },
      409,
      "cell_changed",
    ],
  ])
    for (const write of [h.agent, h.person]) {
      const refused = await write(request);
      assert.deepEqual([refused.status, refused.body.code], [status, code]);
    }
  for (const write of [h.agent, h.person]) {
    const reader = await write({ delete_rows: ["a"] }, h.tokens.reader);
    assert.equal(reader.status, 403);
  }
  assert.deepEqual(await h.rows(), { a: { name: "One" } });
});

test("a person's edit answers the count its synced copy will reach", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a", cells: { name: "One" } }]);
  const edit = { patch_rows: [{ row_id: "a", cells: { name: "Two" } }] };
  const first = ok(await h.person(edit));
  assert.deepEqual(first, { ok: true, changed: true, seq: h.host.tables.doc("evals").seq });
  assert.deepEqual(ok(await h.person(edit)), { ...first, changed: false });
});

test("a Page holds at most its limit of tables", async (t) => {
  const h = await tableHost(t);
  for (let i = 0; i < TABLE_LIMITS.tables; i++)
    ok(await h.agent({ table_id: `t${i}`, title: `T${i}`, columns }));
  const over = await h.agent({ table_id: "over", title: "Over", columns });
  assert.deepEqual([over.status, over.body.code], [400, "table_limit"]);
});

test("a table of the size agents rewrite each day writes in batches and then only its differences", async (t) => {
  const h = await tableHost(t);
  const rows = Array.from({ length: 1683 }, (_, i) => ({
    row_id: `item-${i}`,
    cells: { name: `Item ${i}`, score: i % 7 ? i / 10 : null, notes: i % 3 ? null : `Note ${i}` },
  }));
  await create(h, rows);
  rows[5].cells.name = "Renamed";
  const again = ok(await h.agent({ upsert_rows: rows }));
  assert.deepEqual(again.result.rows, { inserted: 0, updated: 1, unchanged: 1682, deleted: 0 });
  const read = ok(
    await h.tool("read_table", {
      table_id: "evals",
      where: [{ column_id: "score", op: "gt", value: "168.1" }],
      column_ids: ["score"],
    }),
  );
  assert.deepEqual([read.row_count, read.matched], [1683, 1]);
});
