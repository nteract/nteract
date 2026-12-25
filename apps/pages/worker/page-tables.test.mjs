// Live tables through the Page host: the edit_table and read_table tools, the
// browser's /internal/table, restarts, and purge, over real PlainSync and an
// in-memory Durable Object store.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { tableDocUuid } from "../shared/document-ids.ts";
import { TABLE_LIMITS } from "../shared/tables.ts";
import { HostHandle } from "../sync/host-handle.ts";
import { Refusal } from "../sync/host.ts";
import { PlainSync } from "./plain-sync.ts";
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

/** Make the storage write `test` matches fail once, before or after it lands,
 * as a host that dies there leaves it. */
function dies(t, storage, test, landed) {
  const put = storage.put.bind(storage);
  let left = 1;
  t.mock.method(storage, "put", async (key, value) => {
    const entries = typeof key === "object" ? Object.entries(key) : [[key, value]];
    if (left && entries.some((entry) => test(...entry))) {
      left = 0;
      if (landed) await put(key, value);
      throw Error("the host died");
    }
    return put(key, value);
  });
  return () => left === 0;
}

for (const [step, at, landed] of [
  ["before the table's key is stored", (key) => key === "host/table/evals", false],
  ["after the table's key is stored", (key) => key === "host/table/evals", true],
  [
    "after the edit is journaled",
    (key, value) => key.startsWith("host/operation/") && value?.pending === true,
    true,
  ],
  [
    "before the receipt is stored",
    (key, value) => key.startsWith("host/operation/") && !!value && !value.pending,
    false,
  ],
])
  test(`a create cut off ${step} finishes once when it is sent again`, async (t) => {
    const h = await tableHost(t);
    const died = dies(t, h.storage, at, landed);
    const request = {
      nonce: "create",
      title: "Evals",
      columns,
      upsert_rows: [{ row_id: "a", cells: { name: "One" } }],
    };
    const cut = await h.agent(request);
    assert.equal(died(), true, "the failure ran");
    assert.ok(cut.status >= 500, JSON.stringify(cut.body));
    await h.restart();
    assert.equal((await h.tool("read_page")).status, 200, "the Page opens");
    const again = ok(await h.agent(request));
    assert.equal(again.result.rows.inserted, 1);
    assert.deepEqual(await h.rows(), { a: { name: "One" } });
    await h.restart();
    assert.deepEqual(ok(await h.agent(request)), again);
    assert.equal(h.host.tables.doc("evals").seq, 1, "written once");
  });

test("an agent's journaled edit lands at the next boot, on top of what people wrote", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a", cells: { name: "One" } }]);
  const died = dies(
    t,
    h.storage,
    (key, value) => key.startsWith("host/operation/") && value?.pending === true,
    true,
  );
  await h.agent({ nonce: "cut", patch_rows: [{ row_id: "a", cells: { score: 3 } }] });
  assert.equal(died(), true);
  ok(await h.person({ patch_rows: [{ row_id: "a", cells: { notes: "Mine" } }] }));
  await h.restart();
  assert.deepEqual(await h.rows(), { a: { name: "One", score: 3, notes: "Mine" } });
});

test("a table takes no edit in the Trash, and comes back with its Page", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a", cells: { name: "One" } }]);
  const active = h.host.metadata;
  h.host.metadata = { ...active, deleted: true, trash: { at: "2026-12-25T00:00:00.000Z" } };
  for (const write of [h.agent, h.person]) {
    const refused = await write({ delete_rows: ["a"] });
    assert.ok(refused.status >= 400 && refused.status < 500, JSON.stringify(refused.body));
  }
  h.host.metadata = active;
  assert.deepEqual(await h.rows(), { a: { name: "One" } });
});

test("a table that can't be opened leaves its Page open, keeps its rows, and opens once it can", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a", cells: { name: "One" } }]);
  ok(await h.agent({ table_id: "other", title: "Other", columns }));
  const uuid = await tableDocUuid(pageId, "evals");
  let broken = true;
  const load = Page.prototype.importDerived;
  t.mock.method(Page.prototype, "importDerived", function (module, id) {
    if (broken && id === uuid) throw Error("unreadable");
    return load.call(this, module, id);
  });
  await h.restart();
  assert.equal((await h.tool("read_page")).status, 200);
  assert.deepEqual(
    ok(await h.tool("read_table")).tables.map(({ table_id }) => table_id),
    ["other"],
  );
  // Not taken for a missing table, which a create would start over.
  for (const answer of [
    await h.tool("read_table", { table_id: "evals" }),
    await h.person({ delete_rows: ["a"] }),
    await h.agent({ title: "Evals", columns }),
  ])
    assert.deepEqual(
      [answer.status, answer.body.code, answer.body.retryable],
      [503, "table_unavailable", true],
    );
  broken = false;
  assert.deepEqual(await h.rows(), { a: { name: "One" } });
});

test("people's edits build on an agent's journaled one, never beside it", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a", cells: { name: "One" } }]);
  const journaled = (key, value) => key.startsWith("host/operation/") && value?.pending === true;
  dies(t, h.storage, journaled, true);
  await h.agent({ nonce: "cut", upsert_rows: [{ row_id: "agent", cells: { name: "Agent" } }] });
  const { seq } = ok(await h.person({ upsert_rows: [{ row_id: "mine", cells: { name: "Row" } }] }));
  assert.equal(seq, 3, "the agent's edit, then the person's");
  await h.restart();
  await h.tool("read_page");
  assert.equal(h.host.tables.doc("evals").seq, 3);
  assert.deepEqual(Object.keys(await h.rows()), ["a", "agent", "mine"]);
  ok(await h.person({ upsert_rows: [{ row_id: "between", after_row_id: "agent" }] }));
});

test("an agent's edit builds on a person's whose storage failed", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a", cells: { name: "One" } }]);
  const put = h.storage.put.bind(h.storage);
  let down = true;
  t.mock.method(h.storage, "put", async (key, value) => {
    const keys = typeof key === "object" ? Object.keys(key) : [key];
    if (down && keys.some((name) => !name.startsWith("host/"))) throw Error("disk");
    return put(key, value);
  });
  assert.equal(
    (await h.person({ patch_rows: [{ row_id: "a", cells: { name: "Person" } }] })).status,
    500,
  );
  down = false;
  ok(await h.agent({ upsert_rows: [{ row_id: "z", cells: { name: "Agent" } }] }));
  assert.equal(h.host.tables.doc("evals").seq, 3);
  assert.deepEqual(await h.rows(), { a: { name: "Person" }, z: { name: "Agent" } });
});

test("a table with no room for more history is read-only, and its Page still opens", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a", cells: { name: "One" } }]);
  let stored = TABLE_LIMITS.history;
  t.mock.method(PlainSync.prototype, "historyBytes", () => stored);
  const edit = { upsert_rows: [{ row_id: "b" }] };
  for (const write of [h.agent, h.person]) {
    const refused = await write(edit);
    assert.deepEqual([refused.status, refused.body.code], [409, "table_full"]);
  }
  const pending = [...h.storage.values.values()].filter((value) => value?.pending === true);
  assert.deepEqual(pending, [], "nothing is journaled that can't be applied");
  assert.deepEqual(await h.rows(), { a: { name: "One" } });

  // An edit an earlier build journaled and the gate refuses.
  stored = 0;
  dies(t, h.storage, (key, value) => key.startsWith("host/operation/") && value?.pending, true);
  await h.agent({ nonce: "cut", ...edit });
  const table = h.host.tables.servedDocumentIds()[0];
  const update = HostHandle.prototype.update;
  t.mock.method(HostHandle.prototype, "update", function (...args) {
    if (this.documentId === table) throw new Refusal("history_capacity", "full");
    return update.apply(this, args);
  });
  await h.restart();
  assert.equal((await h.tool("read_page")).status, 200);
  assert.deepEqual(await h.rows(), { a: { name: "One" } });
  assert.equal((await h.person(edit)).body.code, "table_full");
});

test("a table near its limit is compacted before it is called full", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a" }]);
  const real = PlainSync.prototype.historyBytes;
  const compacted = [];
  const compact = PlainSync.prototype.compact;
  t.mock.method(PlainSync.prototype, "compact", async function (id) {
    await compact.call(this, id);
    compacted.push(id);
  });
  // Past the limit in changes, and small as a snapshot.
  t.mock.method(PlainSync.prototype, "historyBytes", function (id) {
    return compacted.length ? real.call(this, id) : TABLE_LIMITS.history;
  });
  ok(await h.person({ patch_rows: [{ row_id: "a", cells: { name: "One" } }] }));
  assert.equal(compacted.length, 1);
  await h.restart();
  assert.deepEqual(await h.rows(), { a: { name: "One" } });
});

test("large writes are taken until the history limit, then refused", async (t) => {
  const h = await tableHost(t);
  await create(h);
  // Text that doesn't compress, near the largest request.
  const fill = (n) => ({
    upsert_rows: Array.from({ length: 200 }, (_, i) => ({
      row_id: `r${n}_${i}`,
      cells: { name: randomBytes(3000).toString("base64").slice(0, 4000) },
    })),
  });
  let taken = 0;
  let last;
  for (let n = 0; n < 8; n++) {
    last = await h.agent(fill(n));
    if (last.status !== 200) break;
    taken++;
  }
  assert.ok(taken >= 3 && taken <= 5, `${taken} writes taken`);
  assert.equal(last.body.code, "table_full");
  await h.restart();
  assert.equal((await h.tool("read_table", { table_id: "evals", limit: 1 })).status, 200);
});

test("if_seq takes a person's edit only at that count", async (t) => {
  const h = await tableHost(t);
  await create(h, [{ row_id: "a" }]);
  const moved = await h.person({ delete_rows: ["a"], if_seq: 9 });
  assert.deepEqual([moved.status, moved.body.code, moved.body.seq], [409, "table_changed", 1]);
  assert.equal(ok(await h.person({ delete_rows: ["a"], if_seq: 1 })).seq, 2);
});
