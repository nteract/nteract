// Whole tables as Parquet and Arrow (table-columnar.ts), with Sift's own WASM.
import test from "node:test";
import assert from "node:assert/strict";
import { tableFromIPC } from "apache-arrow";
import * as sift from "#sift-wasm";
import worker from "./index.ts";
import { columnNames } from "../shared/table-columns.ts";
import { encodeTable } from "./table-columnar.ts";
import { tableWorld } from "./table-fixture.mjs";
import { TABLE_LIMITS } from "../shared/tables.ts";

/** Every row of an encoded table as plain values, read back through Arrow. */
const readBack = (bytes, format) => {
  const ipc =
    format === "arrow" ? bytes : sift.parquet_to_ipc_bounded(bytes, 10_000, 65, 48 * 2 ** 20);
  const table = tableFromIPC(ipc);
  return {
    types: table.schema.fields.map(({ name, type }) => `${name}: ${type}`),
    rows: table.toArray().map((row) => Object.values(row.toJSON())),
  };
};
const column = (id, type, name = id) => ({ id, name, type, position: id });

test("a repeated column name gets a number that no other column has", () => {
  const names = (...all) => columnNames(all.map((name) => ({ name })));
  assert.deepEqual(names("score", "score", "score"), ["score", "score_2", "score_3"]);
  assert.deepEqual(names("score", "score", "score_2"), ["score", "score_3", "score_2"]);
  assert.deepEqual(names("row_id", "__proto__"), ["row_id_2", "__proto__"]);
});

test("every column type keeps its values, in both formats", async () => {
  const cells = {
    text: "héllo 🙂",
    markdown: "**bold**\n- [ ] item",
    url: "https://example.com/a?b=c",
    tag: "pass",
    number: -0.1,
    checkbox: false,
    day: "1969-12-31",
    time: "2026-01-31T10:30+02:00",
    __proto__x: "own",
  };
  const types = { number: "number", checkbox: "checkbox", day: "date", time: "date" };
  const table = {
    seq: 1,
    title: "T",
    columns: Object.keys(cells).map((id) => column(id, types[id] ?? "text")),
    rows: [
      ["a", cells],
      ["b", {}],
      // A plain date and a time with no zone, beside one that has both.
      ["c", { time: "2026-01-31" }],
      ["d", { time: "2026-01-31 10:30" }],
    ],
  };
  for (const format of ["parquet", "arrow"]) {
    const { types: fields, rows } = readBack(await encodeTable(table, format), format);
    assert.deepEqual(fields.slice(-5, -1), [
      "number: Float64",
      "checkbox: Bool",
      "day: Date32<DAY>",
      "time: Timestamp<MILLISECOND>",
    ]);
    const time = (iso) => Date.parse(iso);
    const day = time("1969-12-31T00:00Z");
    const { day: _day, time: _time, ...plain } = cells;
    const [first, second, third, fourth] = rows;
    assert.deepEqual(first.slice(0, 7), ["a", ...Object.values(plain).slice(0, 6)]);
    assert.equal(Number(first[7]), day);
    assert.equal(Number(first[8]), time("2026-01-31T08:30Z"));
    assert.equal(first[9], "own");
    assert.deepEqual(second, ["b", ...Array(9).fill(null)]);
    assert.equal(Number(third[8]), time("2026-01-31T00:00Z"));
    assert.equal(Number(fourth[8]), time("2026-01-31T10:30Z"));
  }
});

test("a table with no rows or columns still encodes, and so does the largest one", async () => {
  for (const format of ["parquet", "arrow"]) {
    const none = await encodeTable({ seq: 1, title: "T", columns: [], rows: [] }, format);
    assert.deepEqual(readBack(none, format), { types: ["row_id: Utf8"], rows: [] });
  }
  // As many bytes as can be read whole, in text that hardly repeats.
  let seed = 1;
  const word = () => (seed = (seed * 48_271) % 2_147_483_647).toString(36);
  const each = Math.floor(TABLE_LIMITS.wholeBytes / TABLE_LIMITS.rows);
  const text = () => {
    let out = "";
    while (out.length < each) out += word();
    return out.slice(0, each);
  };
  const rows = Array.from({ length: TABLE_LIMITS.rows }, (_, at) => [`r${at}`, { note: text() }]);
  const table = { seq: 1, title: "T", columns: [column("note", "markdown")], rows };
  const { rows: read } = readBack(await encodeTable(table, "arrow"), "arrow");
  assert.equal(read.length, rows.length);
  assert.deepEqual(read.at(-1), ["r9999", rows.at(-1)[1].note]);
});

test("the address answers a table's readers, and says when nothing changed", async (t) => {
  const w = await tableWorld(t);
  const page = await w.page("Runs");
  const id = await w.makeOk("owner", page);
  const get = async (who, format, headers = {}, method = "GET") =>
    worker.fetch(
      new Request(`https://pages.invalid/api/tables/${id}/rows.${format}`, {
        method,
        headers: { ...(await w.credential(who)), ...headers },
      }),
      w.env,
    );
  assert.equal((await get("member", "parquet")).status, 404);
  await w.role(page, "viewer");
  for (const format of ["parquet", "arrow"]) {
    const answer = await get("member", format);
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get("content-type"), new RegExp(format));
    assert.equal(answer.headers.get("cache-control"), "private, no-cache");
    const { rows } = readBack(new Uint8Array(await answer.arrayBuffer()), format);
    assert.deepEqual(rows, [["a", "A"]]);
    const etag = answer.headers.get("etag");
    const again = await get("member", format, { "if-none-match": `W/${etag}` });
    assert.deepEqual([again.status, again.headers.get("etag")], [304, etag]);
    // The other format's tag is not this one's.
    const other = etag.replace(format, format === "arrow" ? "parquet" : "arrow");
    assert.equal((await get("member", format, { "if-none-match": other })).status, 200);
    await w.edit("owner", id, { upsert_rows: [{ row_id: "b", cells: { name: format } }] });
    assert.equal((await get("member", format, { "if-none-match": etag })).status, 200);
    await w.edit("owner", id, { delete_rows: ["b"] });
  }
  assert.equal((await get("member", "arrow", {}, "POST")).status, 405);
  // A signed-in browser sends its cookie and no Origin. Another site's page may not.
  const browser = async (site) => {
    const headers = new Headers(await w.credential("member", "", "", true));
    assert.ok(headers.has("cookie"));
    headers.delete("origin");
    headers.set("sec-fetch-site", site);
    const url = `https://pages.invalid/api/tables/${id}/rows.arrow`;
    return (await worker.fetch(new Request(url, { headers }), w.env)).status;
  };
  assert.deepEqual(
    [await browser("same-origin"), await browser("none"), await browser("cross-site")],
    [200, 200, 403],
  );
  // Over the limit it is refused before any row is read.
  const { storage } = w.objects.get(id);
  const over = TABLE_LIMITS.wholeBytes + 1;
  const held = storage.sql.exec("SELECT value FROM meta WHERE key = 'bytes'").one().value;
  storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'bytes'", over);
  const large = await get("member", "arrow");
  assert.deepEqual([large.status, (await large.json()).code], [413, "table_too_large"]);
  storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'bytes'", held);
  // Someone who lost the Page isn't told whether the table changed.
  const etag = (await get("member", "arrow")).headers.get("etag");
  await w.role(page, "none");
  assert.equal((await get("member", "arrow", { "if-none-match": etag })).status, 404);
  const signedOut = new Request(`https://pages.invalid/api/tables/${id}/rows.arrow`);
  assert.equal((await worker.fetch(signedOut, w.env)).status, 401);
});
