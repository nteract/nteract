// A Page's live tables end to end, on a Page host over real plain sync and
// in-memory storage: the agent contract (write_table, query_table, insert_node
// of a live-table node), a browser's direct cell edits and their admission,
// retries, crashes, restarts, limits, access and purge.

import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { MEMBER_FORMATS, readableFormats } from "../model/document-types.ts";
import { BUILD_FEATURES, documentFeatures } from "../model/schema-features.ts";
import { applyTableOps, readTable } from "../model/table-doc.ts";
import { tableDocumentId } from "../shared/document-ids.ts";
import { MAX_TABLES, MAX_TABLE_HISTORY } from "../shared/live-tables.ts";
import { SyncClient } from "../sync/client.ts";
import { DocStore, MemoryByteStore } from "../sync/doc-store.ts";
import { HOST_SENDER_ID } from "./plain-sync.ts";
import { until } from "../sync/test-helpers.mjs";
import { decodeFrame, encodeFrame, framePipe } from "../sync/wire.ts";
import { Page } from "./index.ts";
import { Storage, pageId } from "./trash-fixture.mjs";

/** Storage that deletes key lists, as plain sync's purge does. A crash
 * `{ test, before }` throws once from the first put with an entry that
 * passes `test`: before storing it, or after. */
class PlainStorage extends Storage {
  crashes = [];
  async delete(key) {
    for (const name of Array.isArray(key) ? key : [key]) this.values.delete(name);
  }
  async put(key, value) {
    const entries = typeof key === "object" ? Object.entries(key) : [[key, value]];
    const index = this.crashes.findIndex(({ test }) => entries.some(([name, v]) => test(name, v)));
    const crash = index >= 0 ? this.crashes.splice(index, 1)[0] : undefined;
    if (crash?.before) throw Error("Simulated crash before a write");
    await super.put(key, value);
    if (crash) throw Error("Simulated crash after a durable write");
  }
}

const COLUMNS = [
  { id: "title", name: "Title" },
  { id: "status", name: "Status", type: "tag" },
  { id: "score", name: "Score", type: "number" },
];
const ROWS = [
  { id: "arxiv:1", title: "One", status: "new", score: 1 },
  { id: "arxiv:2", title: "Two", status: "new", score: 2 },
  { id: "arxiv:3", title: "Three", status: "read", score: 3 },
];

async function tablesHost(t) {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  t.mock.method(console, "error", () => {});
  const storage = new PlainStorage();
  const env = {
    ...auth.env,
    CATALOGS: { getByName: () => ({ fetch: async () => Response.json({ ok: true }) }) },
  };
  const token = auth.apiKey();
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.plain?.close();
  });
  const page = () => {
    const host = new Page(
      { id: { name: pageId }, storage, blockConcurrencyWhile: (fn) => fn(), waitUntil() {} },
      env,
    );
    hosts.push(host);
    return host;
  };
  const call = async (host, path, body, credential = token) => {
    const response = await host.fetch(
      new Request(`https://pages.invalid${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "x-pages-driver": "ChatGPT" },
        body: JSON.stringify(body),
      }),
    );
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  };
  const tool = (host, operation, args = {}, credential) =>
    call(
      host,
      "/internal/tool",
      { operation, arguments: { page_id: pageId, ...args } },
      credential,
    );
  let nonces = 0;
  const write = (host, args, credential) =>
    tool(host, "write_table", { nonce: `t-${++nonces}`, table_id: "papers", ...args }, credential);
  const query = async (host, args = {}) => {
    const read = await tool(host, "query_table", { table_id: "papers", ...args });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    return read.body;
  };
  const host = page();
  const created = await call(host, "/internal/create", {
    page_id: pageId,
    title: "Usage",
    markdown: "Some text",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const make = async (args = {}) => {
    const made = await write(host, { title: "Papers", columns: COLUMNS, rows: ROWS, ...args });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    return made.body;
  };
  const keys = async (prefix) => [...(await storage.list({ prefix })).keys()];
  return { host, page, call, tool, write, query, make, keys, storage, auth };
}

/** A browser on `host`'s sync, holding table `papers`. */
async function browser(t, host, { canWrite = true, onMissing } = {}) {
  const client = await SyncClient.load({ store: new DocStore(new MemoryByteStore()) });
  t.after(() => client.shutdown());
  const refusals = [];
  let link;
  const open = (on = host) => {
    link = framePipe();
    const socket = new EventTarget();
    socket.send = (bytes) => link.host.send(decodeFrame(bytes));
    socket.close = (code, reason) => link.host.close(code, reason);
    link.host.onMessage((frame) =>
      socket.dispatchEvent(
        Object.assign(new Event("message"), { data: encodeFrame(frame).buffer }),
      ),
    );
    link.host.onClose(() => socket.dispatchEvent(new Event("close")));
    link.client.onMessage((frame) => frame.t === "refused" && refusals.push(frame));
    on.plain.accept(
      socket,
      {
        principal: "user:anaconda-fixture:fixture-user",
        displayName: "Person",
        driver: "Browser",
        canWrite,
        credentialKind: "api-key",
        expiresAt: Date.now() + 3_600_000,
      },
      {
        features: [...BUILD_FEATURES],
        formats: readableFormats(),
        senderId: `b-${crypto.randomUUID()}`,
      },
    );
    client.addConnection(link.client, { hostId: HOST_SENDER_ID });
  };
  open();
  const handle = await client.find(await tableDocumentId(pageId, "papers"), { onMissing });
  return {
    handle,
    refusals,
    open,
    drop: () => link.client.close(),
    table: () => readTable(handle.doc()),
    apply: (ops) => handle.change((draft) => void applyTableOps(draft, ops)),
  };
}
const cell = (table, id, column) => table?.rows.find((row) => row.id === id)?.cells[column];

test("an agent creates a table, places it, and changes only the cells it sends", async (t) => {
  const h = await tablesHost(t);
  assert.deepEqual((await h.tool(h.host, "query_table")).body, { page_id: pageId, tables: [] });
  const made = await h.make();
  assert.deepEqual(made.result, {
    table_id: "papers",
    created: 3,
    updated: 0,
    unchanged: 0,
    deleted: 0,
    rows: 3,
  });
  // The key is the table's only record: a host that predates tables opens the
  // Page.
  assert.deepEqual(await h.keys("host/table/"), ["host/table/papers"]);
  assert.deepEqual((await h.storage.get("host/document")).documentFormats, MEMBER_FORMATS);

  const patched = await h.write(h.host, {
    rows: [
      { id: "arxiv:1", status: "read" },
      { id: "arxiv:4", title: "Four" },
    ],
    delete_rows: ["arxiv:3", "arxiv:9"],
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.deepEqual(patched.body.result, {
    table_id: "papers",
    created: 1,
    updated: 1,
    unchanged: 0,
    deleted: 1,
    rows: 3,
    not_found: ["arxiv:9"],
  });
  const read = await h.query(h.host);
  assert.deepEqual(read.rows, [
    { id: "arxiv:1", title: "One", status: "read", score: 1 },
    { id: "arxiv:2", title: "Two", status: "new", score: 2 },
    { id: "arxiv:4", title: "Four" },
  ]);
  assert.equal(read.next_offset, null);
  assert.deepEqual(
    (await h.query(h.host, { filter: { score: { gte: 2 } }, fields: ["title"] })).rows,
    [{ id: "arxiv:2", title: "Two" }],
  );

  const before = await h.tool(h.host, "read_page", {});
  const placed = await h.tool(h.host, "edit_page", {
    revision: before.body.revision,
    nonce: "place",
    operations: [{ op: "insert_node", type: "live-table", attrs: { table_id: "papers" } }],
  });
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  assert.ok(documentFeatures(h.host.handle.doc()).includes("live-table"));
  const page = await h.tool(h.host, "read_page", { outline: "nodes" });
  assert.ok(page.body.blocks.at(-1).markdown.endsWith("\\[Live table: papers\\]"));
  assert.match(JSON.stringify(page.body.outline), /"title":"Papers","rows":3/);
  // Rows change without moving the Page's revision.
  await h.write(h.host, { rows: [{ id: "arxiv:1", score: 9 }] });
  assert.equal((await h.tool(h.host, "read_page", {})).body.revision, page.body.revision);

  const wrong = await h.tool(h.host, "edit_page", {
    revision: page.body.revision,
    nonce: "place-wrong",
    operations: [{ op: "insert_node", type: "live-table", attrs: { table_id: "nope" } }],
  });
  assert.equal(wrong.status, 404, JSON.stringify(wrong.body));
  assert.equal(wrong.body.code, "unknown_table");
});

test("a retry returns its receipt, even after a restart, and never repeats the write", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  const args = { table_id: "papers", nonce: "once", rows: [{ id: "arxiv:1", score: 5 }] };
  const first = await h.tool(h.host, "write_table", args);
  await h.write(h.host, { rows: [{ id: "arxiv:1", score: 6 }] });
  const again = await h.tool(h.host, "write_table", args);
  assert.deepEqual(again.body.result, first.body.result);
  const host = h.page();
  assert.deepEqual((await h.tool(host, "write_table", args)).body.result, first.body.result);
  assert.equal((await h.query(host, { filter: { id: "arxiv:1" } })).rows[0].score, 6);
  const other = await h.tool(host, "write_table", { ...args, rows: [{ id: "arxiv:1", score: 7 }] });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, "nonce_conflict");
});

test("a row's values read beside its id or under cells, and a row with none says so", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  const nested = await h.write(h.host, { rows: [{ id: "arxiv:1", cells: { score: 7 } }] });
  assert.equal(nested.body.result.updated, 1, JSON.stringify(nested.body));
  const empty = await h.write(h.host, { rows: [{ id: "arxiv:1" }, { id: "arxiv:new" }] });
  assert.deepEqual([empty.body.result.unchanged, empty.body.result.created], [1, 1]);
  assert.equal(empty.body.result.warnings.length, 1);
  assert.match(empty.body.result.warnings[0], /row arxiv:1, so nothing changed/);
  assert.equal((await h.query(h.host, { filter: { id: "arxiv:1" } })).rows[0].score, 7);
});

test("a refused write changes nothing, creates no table and names what was wrong", async (t) => {
  const h = await tablesHost(t);
  for (const [args, status, code] of [
    [{ rows: ROWS }, 404, "unknown_table"],
    [{ columns: COLUMNS, rows: [{ id: "a", score: "many" }] }, 400, "invalid_cell"],
    [{ columns: COLUMNS, rows: [{ id: "a", stars: 1 }] }, 400, "unknown_column"],
    [{ columns: [{ id: "Bad" }] }, 400, "invalid_column"],
    [{ table_id: "constructor", columns: COLUMNS }, 400, "invalid_arguments"],
    [{ columns: COLUMNS, extra: 1 }, 400, "invalid_arguments"],
    [{ columns: COLUMNS, rows: [{ id: "a" }, { id: "a" }] }, 400, "invalid_arguments"],
    [{ columns: COLUMNS, rows: {} }, 400, "invalid_arguments"],
    [{}, 400, "invalid_arguments"],
    [{ nonce: "", columns: COLUMNS }, 400, "invalid_nonce"],
  ]) {
    const refused = await h.write(h.host, args);
    assert.equal(refused.status, status, JSON.stringify([args, refused.body]));
    assert.equal(refused.body.code, code, JSON.stringify(refused.body));
  }
  assert.deepEqual(await h.keys("host/table/"), []);
  await h.make();
  const refused = await h.write(h.host, {
    rows: [
      { id: "arxiv:1", score: 100 },
      { id: "arxiv:2", score: "many" },
    ],
  });
  assert.equal(refused.body.code, "invalid_cell");
  assert.match(refused.body.error, /"arxiv:2", column "score"/);
  assert.equal((await h.query(h.host, { filter: { id: "arxiv:1" } })).rows[0].score, 1);
  for (const [args, code] of [
    [{ filter: { nope: 1 } }, "invalid_table_query"],
    [{ fields: ["nope"] }, "unknown_column"],
    [{ limit: 501 }, "invalid_arguments"],
    [{ table_id: "other" }, "unknown_table"],
  ])
    assert.equal(
      (await h.tool(h.host, "query_table", { table_id: "papers", ...args })).body.code,
      code,
    );
});

test("a read pages through every row by next_offset, within its byte budget", async (t) => {
  const h = await tablesHost(t);
  const rows = Array.from({ length: 40 }, (_, n) => ({
    id: `row-${String(n).padStart(2, "0")}`,
    title: "x".repeat(8_000),
  }));
  await h.make({ rows });
  const seen = [];
  let offset = 0;
  let pages = 0;
  while (offset !== null) {
    const read = await h.query(h.host, { offset });
    seen.push(...read.rows.map(({ id }) => id));
    offset = read.next_offset;
    assert.ok(++pages < 20);
  }
  assert.ok(pages > 1);
  assert.deepEqual(
    seen,
    rows.map(({ id }) => id),
  );
  const counted = await h.query(h.host, { limit: 0, search: "row-1" });
  assert.deepEqual([counted.matched_rows, counted.rows, counted.next_offset], [10, [], null]);
});

test("a person's cell edit and an agent's write to the same row both stay", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  const one = await browser(t, h.host);
  const two = await browser(t, h.host);
  await until(() => one.table()?.rows.length === 3 && two.table()?.rows.length === 3);
  // One tab is offline while the agent and the other tab write.
  one.drop();
  one.apply([{ op: "upsert_row", id: "arxiv:1", cells: { title: "Mine" } }]);
  two.apply([{ op: "upsert_row", id: "arxiv:1", cells: { score: "about 5" } }]);
  assert.equal((await h.write(h.host, { rows: [{ id: "arxiv:1", status: "read" }] })).status, 200);
  one.open();
  for (const read of [one.table, two.table, () => h.host.tables.read("papers")])
    await until(
      () =>
        cell(read(), "arxiv:1", "title") === "Mine" &&
        cell(read(), "arxiv:1", "score") === "about 5" &&
        cell(read(), "arxiv:1", "status") === "read",
    );
  const read = await h.query(h.host);
  assert.deepEqual(read.mismatched_columns, ["score"]);
  // The edit is durable: a new host boots with it.
  const booted = await h.query(h.page(), { filter: { id: "arxiv:1" } });
  assert.deepEqual(booted.rows, [
    { id: "arxiv:1", title: "Mine", status: "read", score: "about 5" },
  ]);
});

test("a tab waiting for a table gets it when an agent creates it", async (t) => {
  const h = await tablesHost(t);
  let missing = false;
  const waiting = browser(t, h.host, { onMissing: () => (missing = true) });
  await until(() => missing);
  await h.make();
  assert.equal((await waiting).table()?.rows.length, 3);
});

test("a change that breaks a table is refused, and one from a viewer is not kept", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  const bad = await browser(t, h.host);
  const viewer = await browser(t, h.host, { canWrite: false });
  const good = await browser(t, h.host);
  await until(() => [bad, viewer, good].every((tab) => tab.table()?.rows.length === 3));
  bad.handle.change((d) => void (d.rows = {}));
  await until(() => bad.refusals.length > 0);
  assert.equal(bad.refusals[0].code, "invalid_table");
  viewer.apply([{ op: "delete_row", id: "arxiv:1" }]);
  good.apply([{ op: "upsert_row", id: "arxiv:2", cells: { title: "Still works" } }]);
  await until(() => cell(h.host.tables.read("papers"), "arxiv:2", "title") === "Still works");
  assert.deepEqual(
    (await h.query(h.host)).rows.map(({ id }) => id),
    ["arxiv:1", "arxiv:2", "arxiv:3"],
  );
});

test("a reader may query and not write", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  const reader = h.auth.apiKey({ scopes: ["cloud:read"] });
  const stranger = h.auth.apiKey({ userId: "someone-else" });
  assert.equal((await h.tool(h.host, "query_table", {}, reader)).status, 200);
  assert.equal((await h.write(h.host, { rows: ROWS }, reader)).status, 403);
  assert.equal((await h.tool(h.host, "query_table", {}, stranger)).status, 403);
  assert.equal((await h.write(h.host, { rows: ROWS }, stranger)).status, 403);
});

test("a crash at each step of a first write starts over or finishes on retry", async (t) => {
  const args = { table_id: "papers", nonce: "first", columns: COLUMNS, rows: ROWS };
  for (const [name, crash] of [
    ["before the key", { test: (key) => key === "host/table/papers", before: true }],
    ["after the key", { test: (key) => key === "host/table/papers", before: false }],
    [
      "after the journal entry",
      {
        test: (key, value) => key.startsWith("host/operation/") && value?.pending === true,
        before: false,
      },
    ],
  ]) {
    const h = await tablesHost(t);
    h.storage.crashes.push(crash);
    assert.equal((await h.tool(h.host, "write_table", args)).status, 500, name);
    const host = h.page();
    const retried = await h.tool(host, "write_table", args);
    assert.equal(retried.status, 200, `${name}: ${JSON.stringify(retried.body)}`);
    assert.equal(retried.body.result.created, 3, name);
    assert.equal((await h.query(host)).total_rows, 3, name);
  }
});

test("two first writes to one table both land", async (t) => {
  const h = await tablesHost(t);
  const [a, b] = await Promise.all([
    h.write(h.host, { columns: COLUMNS, rows: ROWS.slice(0, 1) }),
    h.write(h.host, { columns: COLUMNS, rows: ROWS.slice(1) }),
  ]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  assert.equal((await h.query(h.host)).total_rows, 3);
});

test("a Page holds a limited number of tables, and names them when full", async (t) => {
  const h = await tablesHost(t);
  for (let n = 0; n < MAX_TABLES; n++)
    assert.equal((await h.write(h.host, { table_id: `t${n}`, columns: COLUMNS })).status, 200);
  const full = await h.write(h.host, { table_id: "more", columns: COLUMNS });
  assert.equal(full.status, 400);
  assert.equal(full.body.code, "table_limit");
  assert.equal((await h.keys("host/table/")).length, MAX_TABLES);
  assert.equal((await h.write(h.host, { table_id: "t1", rows: [{ id: "a" }] })).status, 200);
});

test("a table in a format this build doesn't write is left alone", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  h.storage.values.set("host/table/papers", { format: 2 });
  const host = h.page();
  assert.deepEqual((await h.tool(host, "query_table")).body.tables, []);
  const refused = await h.write(host, { rows: ROWS });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "document_format_unsupported");
});

test("a trashed Page's tables read but don't change, and purge deletes them", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  const tab = await browser(t, h.host);
  await until(() => tab.table()?.rows.length === 3);
  const trash = await h.call(h.host, "/internal/trash", { page_id: pageId, nonce: "trash-it" });
  assert.equal(trash.status, 200, JSON.stringify(trash.body));
  assert.notEqual((await h.write(h.host, { rows: ROWS })).status, 200);
  const host = h.page();
  assert.equal((await h.query(host)).total_rows, 3);
  const preview = await h.call(host, "/internal/purge", { page_id: pageId, action: "preview" });
  const purged = await h.call(host, "/internal/purge", {
    page_id: pageId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: "purge-it",
  });
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  assert.deepEqual(await h.keys("plain/"), []);
  assert.deepEqual(await h.keys("host/table/"), []);
});

test("a save receipt waits for the table heads it names", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  const tab = await browser(t, h.host);
  await until(() => tab.table()?.rows.length === 3);
  const heads = A.getHeads(h.host.handle.doc());
  const receipt = (table_heads) =>
    h.call(h.host, "/api/saved?page=" + pageId, {
      heads,
      table_heads,
      schema_features: [...BUILD_FEATURES],
    });
  tab.drop();
  tab.apply([{ op: "upsert_row", id: "arxiv:1", cells: { title: "Unsent" } }]);
  let answered = false;
  const waiting = receipt({ papers: tab.handle.heads() }).then((answer) => {
    answered = true;
    return answer;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(answered, false, "the host doesn't hold the edit yet");
  tab.open();
  assert.equal((await waiting).status, 200);
  assert.equal(cell(h.host.tables.read("papers"), "arxiv:1", "title"), "Unsent");
  assert.equal((await receipt({ nope: tab.handle.heads() })).status, 409);
  assert.equal((await receipt([1])).status, 400);
  assert.equal((await receipt({ papers: ["x"] })).status, 400);
});

test("a full journal refuses a new table before it exists", async (t) => {
  const h = await tablesHost(t);
  for (let n = 0; n < 64; n++)
    h.storage.values.set(`host/operation/held-${n}`, {
      fingerprint: `held-${n}`,
      pending: true,
      createdAt: new Date().toISOString(),
    });
  const refused = await h.write(h.host, { columns: COLUMNS, rows: ROWS });
  assert.equal(refused.status, 429, JSON.stringify(refused.body));
  assert.deepEqual(await h.keys("host/table/"), []);
});

test("a table whose document id is the Page's own is refused, and nothing is recorded", async (t) => {
  const h = await tablesHost(t);
  // An imported Page can name any document id for itself.
  h.host.plain.serve(await tableDocumentId(pageId, "papers"), "page");
  const refused = await h.write(h.host, { columns: COLUMNS, rows: ROWS });
  assert.deepEqual([refused.status, refused.body.code], [409, "document_conflict"]);
  assert.deepEqual(await h.keys("host/table/"), []);
  assert.equal((await h.write(h.host, { table_id: "other", columns: COLUMNS })).status, 200);
});

test("access lost while a row write waits is checked again before it lands", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  const identify = h.host.identify.bind(h.host);
  let checks = 0;
  h.host.identify = async (...args) => {
    const identity = await identify(...args);
    return ++checks === 1 ? identity : { ...identity, principal: "user:someone:else" };
  };
  const refused = await h.write(h.host, { rows: [{ id: "arxiv:1", score: 9 }] });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(checks, 2);
  assert.notEqual(cell(h.host.tables.read("papers"), "arxiv:1", "score"), 9);
});

test("a table is listed before a browser can write to it, and a purge finds it", async (t) => {
  const h = await tablesHost(t);
  const open = h.host.importDerived.bind(h.host);
  const listed = [];
  h.host.importDerived = async (module, uuid) => {
    if (module.kind === "table") listed.push(await h.keys("host/table/"));
    return open(module, uuid);
  };
  await h.make();
  assert.deepEqual(listed, [["host/table/papers"]]);
});

test("a table at its history limit is folded first, then takes no more writes", async (t) => {
  const h = await tablesHost(t);
  await h.make();
  const sizes = [];
  const plain = h.host.plain;
  plain.historyBytes = () => sizes.shift() ?? 0;
  let folded = 0;
  const compact = plain.compact.bind(plain);
  plain.compact = (id) => (folded++, compact(id));
  sizes.push(MAX_TABLE_HISTORY, 100);
  const nonce = { nonce: "fold" };
  const written = await h.write(h.host, { ...nonce, rows: [{ id: "arxiv:1", score: 5 }] });
  assert.deepEqual([written.status, folded], [200, 1]);
  sizes.push(MAX_TABLE_HISTORY, MAX_TABLE_HISTORY);
  const full = await h.write(h.host, { rows: [{ id: "arxiv:1", score: 6 }] });
  assert.deepEqual([full.status, full.body.code], [409, "table_full"]);
  assert.equal(cell(h.host.tables.read("papers"), "arxiv:1", "score"), 5);
  // A retry of a write that landed still gets its receipt.
  sizes.push(MAX_TABLE_HISTORY, MAX_TABLE_HISTORY);
  const retried = await h.write(h.host, { ...nonce, rows: [{ id: "arxiv:1", score: 5 }] });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
});

test("placing or renaming a table is reported at once, and other edits wait", async (t) => {
  const h = await tablesHost(t);
  const soon = [];
  const { contentActivity } = h.host;
  const changed = contentActivity.changed.bind(contentActivity);
  contentActivity.changed = (now) => (soon.push(!!now), changed(now));
  const during = async (work) => {
    soon.length = 0;
    await work();
    return [soon.length > 0, soon.includes(true)];
  };
  await h.make();
  const write = (args) => () => h.write(h.host, args);
  assert.deepEqual(await during(write({ rows: [{ id: "arxiv:1", score: 9 }] })), [true, false]);
  assert.deepEqual(await during(write({ title: "Reading" })), [true, true]);
  const edit = (operations) => async () => {
    const read = await h.tool(h.host, "read_page", { outline: "nodes" });
    const edited = await h.tool(h.host, "edit_page", {
      revision: read.body.revision,
      nonce: crypto.randomUUID(),
      operations: operations(read.body.outline.entries),
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
  };
  const place = edit((nodes) => [
    {
      op: "insert_node",
      type: "live-table",
      attrs: { table_id: "papers" },
      after_node_id: nodes[0].node_id,
    },
  ]);
  assert.deepEqual(await during(place), [true, true]);
  assert.deepEqual(h.host.placedTables(), [{ table_id: "papers", title: "Reading" }]);
  const say = edit(() => [{ op: "insert_markdown", markdown: "More text." }]);
  assert.deepEqual(await during(say), [true, false]);
  const remove = edit((nodes) => [{ op: "delete_node", node_id: nodes[1].node_id }]);
  assert.deepEqual(await during(remove), [true, false]);
  assert.deepEqual(h.host.placedTables(), []);
});
