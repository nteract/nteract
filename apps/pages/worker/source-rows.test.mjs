// Row writes on a Page host over real plain sync and in-memory storage: two
// writers at once, receipts, a restart mid-write, whole-file writes to a keyed
// source, Parquet import and row reads.
import assert from "node:assert/strict";
import test from "node:test";
import { Field, Float64, List, Table, TimeMicrosecond, Utf8, vectorFromArray } from "apache-arrow";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { parquetFixture, parquetFromTable } from "../test/parquet-fixture.mjs";
import { Bucket } from "./source-bucket-fixture.mjs";
import { Storage, pageId } from "./trash-fixture.mjs";
import { assetIdOf, imageAssetKey } from "./image-assets.ts";
import { world } from "./projects-fixture.mjs";
import { Page } from "./index.ts";

const CSV = "text/csv";
const TABLE = "id,status,score\na,queued,\nb,done,0.5\n";

class PlainStorage extends Storage {
  crash;
  async delete(key) {
    for (const name of Array.isArray(key) ? key : [key]) this.values.delete(name);
  }
  async put(key, value) {
    await super.put(key, value);
    const entries = typeof key === "object" ? Object.entries(key) : [[key, value]];
    if (this.crash && entries.some(([, v]) => v?.pending === true)) {
      this.crash = false;
      throw Error("Simulated crash after the intent was stored");
    }
  }
}

async function rowsHost(t) {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  t.mock.method(console, "error", () => {});
  const storage = new PlainStorage();
  const bucket = new Bucket();
  const env = {
    ...auth.env,
    CATALOGS: { getByName: () => ({ fetch: async () => Response.json({ ok: true }) }) },
    PAGES_ASSETS: bucket,
  };
  const token = auth.apiKey(false);
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.plain?.close();
  });
  const start = () => {
    const host = new Page(
      { id: { name: pageId }, storage, blockConcurrencyWhile: (fn) => fn(), waitUntil() {} },
      env,
    );
    hosts.push(host);
    return host;
  };
  const h = { host: start(), storage, bucket, restart: () => (h.host = start()) };
  h.call = async (path, body) => {
    const response = await h.host.fetch(
      new Request(`https://pages.invalid${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "x-pages-driver": "Agent" },
        body: JSON.stringify(body),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  h.tool = (operation, args) =>
    h.call("/internal/tool", { operation, arguments: { page_id: pageId, ...args } });
  const created = await h.call("/internal/create", {
    page_id: pageId,
    title: "Runs",
    markdown: "Text",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { revision } = (await h.tool("read_page", { include_content: false })).body;
  h.revision = revision;
  h.edit = (operations, nonce = crypto.randomUUID()) =>
    h.tool("edit_page", { revision, nonce, operations });
  h.ok = async (operations, nonce) => {
    const answer = await h.edit(operations, nonce);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body.result.edits;
  };
  h.source = async (args = {}) => {
    const read = await h.tool("read_page", { source_id: "runs", ...args });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    return read.body.source;
  };
  h.key = (text = TABLE, extra = {}) =>
    h.ok([{ op: "set_source", source_id: "runs", text, media_type: CSV, key: "id", ...extra }]);
  h.store = async (bytes, contentType) => {
    const hash = await assetIdOf(bytes);
    await bucket.put(imageAssetKey(pageId, hash), bytes, {
      httpMetadata: { contentType },
      customMetadata: { page_id: pageId, hash },
    });
    return hash;
  };
  return h;
}
const upsert = (...rows) => ({ op: "upsert_rows", source_id: "runs", rows });
const patch = (...rows) => ({ op: "patch_rows", source_id: "runs", rows });

test("writes sent at once all land, and the later write to one cell wins", async (t) => {
  const h = await rowsHost(t);
  assert.deepEqual(await h.key(), [
    { op: "set_source", source_id: "runs", source_revision: "1", key: "id" },
  ]);
  const edits = await Promise.all([
    ...Array.from({ length: 6 }, (_, n) => h.ok([upsert({ id: `n${n}`, score: n })])),
    h.ok([patch({ id: "a", status: "running" })]),
    h.ok([patch({ id: "a", status: "done", score: 1 })]),
  ]);
  assert.deepEqual(
    edits.map(([edit]) => edit.source_revision),
    ["2", "3", "4", "5", "6", "7", "8", "9"],
  );
  assert.deepEqual(edits[0], [
    { op: "upsert_rows", source_id: "runs", source_revision: "2", inserted: 1 },
  ]);
  const source = await h.source();
  assert.equal(
    source.text,
    "id,status,score\na,done,1\nb,done,0.5\nn0,,0\nn1,,1\nn2,,2\nn3,,3\nn4,,4\nn5,,5\n",
  );
  assert.deepEqual(
    source.history.map(({ revision }) => revision),
    ["1", "9"],
  );
});

test("a retry replays its receipt, and other rows under its nonce conflict", async (t) => {
  const h = await rowsHost(t);
  await h.key();
  const first = await h.edit([upsert({ id: "c", score: 2 })], "once");
  await h.ok([patch({ id: "c", score: 3 })]);
  const puts = h.bucket.calls.filter(([call]) => call === "put").length;
  const again = await h.edit([upsert({ id: "c", score: 2 })], "once");
  assert.deepEqual(again.body, first.body);
  assert.equal(h.bucket.calls.filter(([call]) => call === "put").length, puts);
  assert.equal((await h.source({ rows: { where: { id: "c" } } })).rows[0].score, 3);
  const other = await h.edit([upsert({ id: "c", score: 9 })], "once");
  assert.deepEqual([other.status, other.body.code], [409, "nonce_conflict"]);
});

test("a retry that read the Page again, or names a conflict scope, is still the same write", async (t) => {
  const h = await rowsHost(t);
  await h.key();
  const operations = [upsert({ id: "c", score: 2 })];
  const first = await h.edit(operations, "once");
  const again = await h.tool("edit_page", {
    revision: "r999",
    conflict_scope: "target",
    nonce: "once",
    operations,
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(again.body, first.body);
});

test("a file that isn't UTF-8 can't be keyed, so no write replaces its characters", async (t) => {
  const h = await rowsHost(t);
  const asset_id = await h.store(new Uint8Array([...Buffer.from("id,name\na,Jos"), 0xe9, 10]), CSV);
  const answer = await h.edit([{ op: "set_source", source_id: "runs", asset_id, key: "id" }]);
  assert.deepEqual([answer.status, answer.body.code], [400, "invalid_rows"]);
  assert.match(answer.body.error ?? answer.body.message, /isn't UTF-8/);
  await h.ok([{ op: "set_source", source_id: "runs", asset_id }]);
  // A file that holds the replacement character itself is UTF-8.
  await h.ok([
    { op: "set_source", source_id: "odd", text: "id,note\n1,\uFFFD\n", media_type: CSV, key: "id" },
  ]);
  const rounded = await h.edit([
    {
      op: "set_source",
      source_id: "json",
      text: '[{"id":9007199254740992},{"id":9007199254740993}]',
      media_type: "application/json",
      key: "id",
    },
  ]);
  assert.deepEqual([rounded.status, rounded.body.code], [400, "invalid_rows"]);
  assert.match(rounded.body.error, /would lose digits/);
  const cut = await h.store(new TextEncoder().encode('[{"id":1}'), "application/json");
  const broken = await h.edit([{ op: "set_source", source_id: "json", asset_id: cut, key: "id" }]);
  assert.deepEqual([broken.status, broken.body.code], [400, "invalid_rows"]);
});

test("a revision a view or a table is pinned to outlives the row writes after it", async (t) => {
  const h = await rowsHost(t);
  await h.key();
  const score = (value) => h.ok([patch({ id: "a", score: value })]);
  await score(2);
  await h.ok([
    {
      op: "set_view",
      view_id: "pinned",
      title: "Pinned",
      media_type: "application/vnd.vegalite.v6+json",
      spec: { data: { name: "runs" }, mark: "bar", encoding: {} },
      data: { runs: { source_id: "runs", revision: "2" } },
    },
  ]);
  await score(3);
  await score(4);
  const page = await h.tool("read_page", { include_content: false });
  const inserted = await h.tool("edit_page", {
    revision: page.body.revision,
    nonce: "table",
    operations: [
      {
        op: "insert_node",
        type: "dataframe",
        attrs: { binding: { source_id: "runs", revision: "4" }, media_type: CSV },
      },
    ],
  });
  assert.equal(inserted.status, 200, JSON.stringify(inserted.body));
  await score(5);
  await score(6);
  assert.deepEqual(
    (await h.source()).history.map(({ revision }) => revision),
    ["1", "2", "4", "6"],
  );
});

test("a batch holds up to 100 operations", async (t) => {
  const h = await rowsHost(t);
  await h.key();
  const drop = { op: "delete_rows", source_id: "runs", keys: ["none"] };
  const many = await h.edit(Array(101).fill(drop));
  assert.deepEqual([many.status, many.body.code], [400, "invalid_rows"]);
  assert.equal((await h.ok(Array(100).fill(drop))).length, 100);
});

test("a write stored before a crash is applied once by its retry", async (t) => {
  const h = await rowsHost(t);
  await h.key();
  h.storage.crash = true;
  const lost = await h.edit([upsert({ id: "c", score: 2 })], "crashed");
  assert.equal(lost.status, 500);
  h.restart();
  const [edit] = await h.ok([upsert({ id: "c", score: 2 })], "crashed");
  assert.deepEqual([edit.source_revision, edit.inserted], ["2", 1]);
  assert.equal((await h.source()).source_revision, "2");
});

test("a batch applies in order as one revision, or not at all", async (t) => {
  const h = await rowsHost(t);
  await h.key();
  const edits = await h.ok([
    upsert({ id: "c", status: "new" }),
    { op: "delete_rows", source_id: "runs", keys: ["a", "zz"] },
    patch({ id: "c", score: 4 }),
  ]);
  assert.deepEqual(edits, [
    { op: "upsert_rows", source_id: "runs", source_revision: "2", inserted: 1 },
    { op: "delete_rows", source_id: "runs", source_revision: "2", deleted: 1, missing: 1 },
    { op: "patch_rows", source_id: "runs", source_revision: "2", updated: 1 },
  ]);
  for (const [operations, status, code] of [
    [[upsert({ id: "d" }), patch({ id: "gone", score: 1 })], 404, "row_not_found"],
    [[upsert({ id: "d" }), patch({ id: "b", score: "high" })], 400, "invalid_rows"],
    [[{ ...upsert({ id: "d" }), source_id: "none" }], 404, "source_not_found"],
    [[upsert({ id: "d" }), { op: "set_title", title: "x" }], 400, "invalid_arguments"],
  ]) {
    const refused = await h.edit(operations);
    assert.deepEqual([refused.status, refused.body.code], [status, code], JSON.stringify(refused));
  }
  const source = await h.source();
  assert.deepEqual(
    [source.source_revision, source.text],
    ["2", "id,status,score\nb,done,0.5\nc,new,4\n"],
  );
  // A write that changes no cell stores nothing and keeps the revision.
  const [same] = await h.ok([patch({ id: "c", score: 4 })]);
  assert.equal(same.source_revision, "2");
});

test("a whole-file write keeps the key, needs the current revision, and can drop the key", async (t) => {
  const h = await rowsHost(t);
  await h.key();
  await h.ok([upsert({ id: "c" })]);
  const replace = (fields) => [
    { op: "set_source", source_id: "runs", media_type: CSV, source_revision: "2", ...fields },
  ];
  const stale = await h.edit(replace({ text: TABLE, source_revision: "1" }));
  assert.deepEqual([stale.status, stale.body.code], [409, "stale_source"]);
  const wrong = await h.edit(replace({ text: "name,score\nx,1\n" }));
  assert.deepEqual([wrong.status, wrong.body.code], [400, "invalid_rows"]);
  assert.match(wrong.body.error, /^runs: No column named id/);
  const [kept] = await h.ok(replace({ text: "id,extra\nz,1\n" }));
  assert.deepEqual([kept.source_revision, kept.key], ["3", "id"]);
  await h.ok([patch({ id: "z", extra: 2 })]);
  const plain = await h.ok(replace({ text: "x\n1\n", source_revision: "4", key: null }));
  assert.equal(plain[0].key, undefined);
  assert.equal((await h.source()).key, undefined);
  const unkeyed = await h.edit([upsert({ id: "z" })]);
  assert.deepEqual([unkeyed.status, unkeyed.body.code], [400, "invalid_source"]);
});

test("a Parquet source becomes keyed CSV rows with its schema's types", async (t) => {
  const h = await rowsHost(t);
  const parquet = await h.store(parquetFixture({ days: 4 }), "application/vnd.apache.parquet");
  await h.ok([{ op: "set_source", source_id: "runs", asset_id: parquet }]);
  assert.equal((await h.source()).media_type, "application/vnd.apache.parquet");
  await h.ok([
    { op: "set_source", source_id: "runs", asset_id: parquet, source_revision: "1", key: "day" },
  ]);
  await h.ok([patch({ day: "2026-11-02", name: "Monday", people: 40 })]);
  const { key, columns, media_type, rows } = await h.source({ rows: { limit: 3 } });
  assert.deepEqual([key, media_type], ["day", CSV]);
  assert.deepEqual(
    columns.map(({ name, type }) => `${name}:${type}`),
    ["day:text", "at:timestamp", "at_ms:timestamp", "people:integer", "name:text", "score:number"],
  );
  assert.deepEqual(rows, [
    {
      day: "2026-11-01",
      at: "2026-11-01T12:00:00Z",
      at_ms: "2026-11-01T12:00:00Z",
      people: 3,
      name: "day 1",
      score: 0,
    },
    {
      day: "2026-11-02",
      at: "2026-11-02T12:00:00Z",
      at_ms: "2026-11-02T12:00:00Z",
      people: 40,
      name: "Monday",
      score: 0.5,
    },
    {
      day: "2026-11-03",
      at: "2026-11-03T12:00:00Z",
      at_ms: "2026-11-03T12:00:00Z",
      people: 13,
      name: "day 3",
      score: null,
    },
  ]);
});

test("Parquet text, long cells and lists survive the import", async (t) => {
  const h = await rowsHost(t);
  const long = "word ".repeat(1000).trim();
  const bytes = parquetFromTable(
    new Table({
      id: vectorFromArray(["x", "y"], new Utf8()),
      zip: vectorFromArray(["00501", "10001"], new Utf8()),
      note: vectorFromArray([long, null], new Utf8()),
      tags: vectorFromArray([["a", "b"], []], new List(new Field("item", new Utf8()))),
    }),
  );
  const asset_id = await h.store(new Uint8Array(bytes), "application/vnd.apache.parquet");
  await h.ok([{ op: "set_source", source_id: "runs", asset_id, key: "id" }]);
  const { rows, columns } = await h.source({ rows: {} });
  assert.deepEqual(rows, [
    { id: "x", zip: "00501", note: long, tags: '["a","b"]' },
    { id: "y", zip: "10001", note: null, tags: "[]" },
  ]);
  assert.equal(columns[1].type, "text");
});

test("a Parquet time of day keeps its meaning, and an infinity is refused", async (t) => {
  const h = await rowsHost(t);
  const key = async (columns) => {
    const id = vectorFromArray(["x"], new Utf8());
    const bytes = parquetFromTable(new Table({ id, ...columns }));
    const asset_id = await h.store(new Uint8Array(bytes), "application/vnd.apache.parquet");
    const source_id = Object.keys(columns)[0];
    return h.edit([{ op: "set_source", source_id, asset_id, key: "id" }]);
  };
  const start = vectorFromArray([3_600_500_000n], new TimeMicrosecond());
  assert.equal((await key({ start })).status, 200);
  const { rows } = await h.source({ source_id: "start", rows: {} });
  assert.deepEqual(rows, [{ id: "x", start: "01:00:00.500000" }]);
  const refused = await key({ score: vectorFromArray([Infinity], new Float64()) });
  assert.deepEqual([refused.status, refused.body.code], [400, "invalid_rows"]);
  const list = (value, type) => vectorFromArray([[value]], new List(new Field("item", type)));
  for (const nested of [list(Infinity, new Float64()), list(3_600_500_000n, new TimeMicrosecond())])
    assert.equal((await key({ nested })).status, 400);
});

test("a row read is trimmed to max_bytes and names where to go on", async (t) => {
  const h = await rowsHost(t);
  const count = 400;
  await h.key(
    ["id,note", ...Array.from({ length: count }, (_, n) => `r${n},${"x".repeat(100)}`)].join("\n"),
  );
  const seen = [];
  let after;
  do {
    const read = await h.source({
      max_bytes: 8192,
      rows: { limit: 1000, ...(after && { after }) },
    });
    assert.equal(read.matched, count);
    assert.equal(read.history, undefined);
    assert.equal(read.text, undefined);
    seen.push(...read.rows.map((row) => row.id));
    after = read.next_after;
  } while (after);
  assert.deepEqual(
    seen,
    Array.from({ length: count }, (_, n) => `r${n}`),
  );
  const bad = await h.tool("read_page", { source_id: "runs", rows: { where: { nope: 1 } } });
  assert.deepEqual([bad.status, bad.body.code], [400, "invalid_rows"]);
});

test("the browser route writes rows without a Page revision", async (t) => {
  const h = await rowsHost(t);
  await h.key();
  const saved = await h.call("/internal/source-rows", {
    nonce: "cell-1",
    operations: [patch({ id: "a", status: "done" })],
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.result.edits[0].source_revision, "2");
  const other = await h.call("/internal/source-rows", {
    nonce: "cell-2",
    operations: [{ op: "delete_source", source_id: "runs", source_revision: "2" }],
  });
  assert.deepEqual([other.status, other.body.code], [400, "invalid_rows"]);
});

test("a reader by signed-in link reads rows and can't write them", async (t) => {
  const w = await world(t);
  w.env.PAGES_ASSETS = new Bucket();
  const page_id = (await w.createPage({ title: "Runs" })).body.page_id;
  const { revision } = (await w.call("owner", "read_page", { page_id })).body;
  const edit = (who, operations) =>
    w.call(who, "edit_page", { page_id, revision, nonce: w.key(), operations });
  const keyed = await edit("owner", [
    { op: "set_source", source_id: "runs", text: TABLE, media_type: CSV, key: "id" },
  ]);
  assert.equal(keyed.status, 200, JSON.stringify(keyed.body));
  const rows = (who) =>
    w.call(who, "read_page", { page_id, source_id: "runs", rows: { where: { id: "a" } } });
  assert.equal((await rows("member")).status, 403);
  for (const [index, role] of ["viewer", "commenter"].entries()) {
    const linked = await w.call("owner", "manage_page_access", {
      page_id,
      action: "set_signed_in_link",
      role,
      expected_revision: index,
      nonce: w.key(),
    });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    await w.settle();
    assert.equal((await rows("member")).body.source.rows[0].status, "queued");
    assert.equal((await edit("member", [patch({ id: "a", status: "done" })])).status, 403);
    const grid = await w.page(page_id).fetch(
      new Request("https://pages.invalid/internal/source-rows", {
        method: "POST",
        headers: { authorization: `Bearer ${w.token("member")}`, "x-pages-driver": "Browser" },
        body: JSON.stringify({
          nonce: w.key(),
          operations: [patch({ id: "a", status: "done" })],
        }),
      }),
    );
    assert.equal(grid.status, 403, await grid.text());
  }
  assert.equal((await rows("owner")).body.source.source_revision, "1");
});
