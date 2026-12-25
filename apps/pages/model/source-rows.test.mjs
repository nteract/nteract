import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import {
  applyRows,
  checkRowOperation,
  checkRowSelection,
  parseTyped,
  readTable,
  selectRows,
  writeTable,
} from "./source-rows.ts";
import {
  ROW_RUN_MS,
  SOURCE_HISTORY_LIMIT,
  readSource,
  setSourceRows,
  setSources,
  sourcesGenesis,
} from "./sources-doc.ts";

const CSV = "text/csv";
const JSON_TYPE = "application/json";
const RUNS = [
  "id,score,samples,done,day,at,zip,note",
  'a,0.50,3,true,2026-11-01,2026-11-01T09:00:00Z,01234,"said ""hi"", twice"',
  "b,,,,,,94110,",
].join("\r\n");
const runs = () => readTable(RUNS, CSV, "id");
const patch = (...rows) => ({ op: "patch_rows", source_id: "runs", rows });
const upsert = (...rows) => ({ op: "upsert_rows", source_id: "runs", rows });
const refused = (code, message) => (error) => error.code === code && message.test(error.message);

test("a CSV's columns get the narrowest type every cell reads as", () => {
  assert.deepEqual(
    runs().shape.columns.map(({ name, type }) => `${name}:${type}`),
    [
      "id:text",
      "score:number",
      "samples:integer",
      "done:boolean",
      "day:date",
      "at:timestamp",
      // A leading zero is not a number's: the column stays text.
      "zip:text",
      "note:text",
    ],
  );
  assert.deepEqual(selectRows(runs(), {}).rows, [
    {
      id: "a",
      score: 0.5,
      samples: 3,
      done: true,
      day: "2026-11-01",
      at: "2026-11-01T09:00:00Z",
      zip: "01234",
      note: 'said "hi", twice',
    },
    {
      id: "b",
      score: null,
      samples: null,
      done: null,
      day: null,
      at: null,
      zip: "94110",
      note: null,
    },
  ]);
});

test("a patch changes the cells it names and leaves every other cell's text", () => {
  const before = runs();
  const { table, counts } = applyRows(before, patch({ id: "b", samples: 7, note: "a,b\nc" }));
  assert.deepEqual(counts, { inserted: 0, updated: 1, deleted: 0, missing: 0 });
  // 0.50 keeps its trailing zero: the row wasn't touched.
  assert.equal(
    writeTable(table),
    `${RUNS.split("\r\n").slice(0, 2).join("\n")}\nb,,7,,,,94110,"a,b\nc"\n`,
  );
  assert.equal(before.rows.get("b")[2], null, "the table it read is unchanged");
  assert.deepEqual(readTable(writeTable(table), CSV, "id").rows, table.rows);
});

test("an upsert adds a new key at the end; a patch of a missing key refuses", () => {
  const { table, counts } = applyRows(runs(), upsert({ id: "c", done: false }, { id: "a" }));
  assert.deepEqual(counts, { inserted: 1, updated: 0, deleted: 0, missing: 0 });
  assert.deepEqual([...table.rows.keys()], ["a", "b", "c"]);
  assert.deepEqual(selectRows(table, { where: { id: "c" }, columns: ["done", "score"] }).rows, [
    { id: "c", score: null, done: false },
  ]);
  assert.throws(
    () => applyRows(runs(), patch({ id: "a", samples: 1 }, { id: "gone", samples: 1 })),
    refused("row_not_found", /gone/),
  );
});

test("deletes count the keys that had no row", () => {
  const { table, counts } = applyRows(runs(), {
    op: "delete_rows",
    source_id: "runs",
    keys: ["a", "x"],
  });
  assert.deepEqual(counts, { inserted: 0, updated: 0, deleted: 1, missing: 1 });
  assert.deepEqual([...table.rows.keys()], ["b"]);
});

test("a value its column can't hold is refused with what the column takes", () => {
  for (const [cells, message] of [
    [{ score: "0.5" }, /score takes a number, not 0\.5/],
    [{ samples: 1.5 }, /samples takes a whole number/],
    [{ done: "yes" }, /done takes true or false/],
    [{ day: "2026-02-30" }, /day takes a date/],
    [{ at: "noon" }, /at takes an ISO 8601 time/],
    [{ note: 4 }, /note takes text/],
    [{ nope: 1 }, /No column named nope; this source has id, score/],
    [{ note: "\ud800" }, /surrogate/],
  ])
    assert.throws(
      () => applyRows(runs(), patch({ id: "a", ...cells })),
      refused("invalid_rows", message),
    );
  assert.throws(
    () => applyRows(runs(), upsert({ score: 1 })),
    refused("invalid_rows", /names its id/),
  );
  const [, score] = runs().shape.columns;
  assert.equal(parseTyped(score, " 0.25 "), 0.25);
  assert.equal(parseTyped(score, ""), null);
  assert.throws(() => parseTyped(score, "high"), refused("invalid_rows", /takes a number/));
});

test("a file that can't be keyed says why", () => {
  for (const [text, message] of [
    ["id,a\n1,2\n1,3", /Two rows have the id 1/],
    ["id,a\n,2", /Row 1 has no id/],
    ["a,b\n1,2", /No column named id; this source has a, b/],
    ["id,a\n1", /Row 1 has 1 cells; the header names 2/],
    ["id,a,a\n1,2,3", /unique/],
    ['id,a\n1,"open', /quote that never closes/],
  ])
    assert.throws(() => readTable(text, CSV, "id"), refused("invalid_rows", message));
  assert.throws(
    () => readTable('[{"id":1,"tags":["x"]}]', JSON_TYPE, "id"),
    refused("invalid_rows", /tags holds a nested value/),
  );
});

test("a JSON table keeps its values' own types, and its columns with no rows left", () => {
  const table = readTable('[{"id":1,"v":"007"},{"id":2,"v":null,"n":1.5}]', JSON_TYPE, "id");
  assert.deepEqual(table.shape.columns, [
    { name: "id", type: "integer" },
    { name: "v", type: "text" },
    { name: "n", type: "number" },
  ]);
  const next = applyRows(table, upsert({ id: 3, v: "" })).table;
  assert.deepEqual(JSON.parse(writeTable(next)).at(-1), { id: 3, v: "", n: null });
  const empty = applyRows(table, { op: "delete_rows", source_id: "r", keys: [1, "2"] }).table;
  assert.deepEqual(
    readTable(writeTable(empty), JSON_TYPE, "id", table.shape.columns).shape,
    table.shape,
  );
});

test("a read filters, picks columns and pages by key", () => {
  const table = readTable(
    ["id,kind,n", ...Array.from({ length: 9 }, (_, i) => `r${i},${i % 2 ? "odd" : ""},${i}`)].join(
      "\n",
    ),
    CSV,
    "id",
  );
  const odd = { where: { kind: "odd" }, columns: ["n"], limit: 3 };
  const page = selectRows(table, odd);
  assert.deepEqual(page, {
    rows: [
      { id: "r1", n: 1 },
      { id: "r3", n: 3 },
      { id: "r5", n: 5 },
    ],
    matched: 4,
    next_after: "r5",
  });
  assert.deepEqual(selectRows(table, { ...odd, after: page.next_after }), {
    rows: [{ id: "r7", n: 7 }],
    matched: 4,
  });
  assert.equal(selectRows(table, { where: { kind: null, n: [0, 2, 3] } }).matched, 2);
  assert.throws(() => selectRows(table, { after: "gone" }), refused("row_not_found", /deleted/));
  assert.throws(() => selectRows(table, { where: { x: 1 } }), refused("invalid_rows", /named x/));
  assert.throws(() => checkRowSelection({ limit: 0 }), refused("invalid_rows", /limit/));
  assert.throws(() => checkRowSelection({ filter: {} }), refused("invalid_rows", /filter/));
  assert.throws(
    () => checkRowOperation({ op: "upsert_rows", rows: [] }),
    refused("invalid_rows", /non-empty/),
  );
});

test("a run of row writes shares one history state, and keeps the upload before it", () => {
  const by = { principal: "p", displayName: "Ines", driver: "browser" };
  const asset = (n) => n.toString(16).padStart(64, "0");
  const start = Date.parse("2026-11-01T09:00:00Z");
  const at = (ms) => new Date(start + ms).toISOString();
  const shape = runs().shape;
  let doc = A.change(sourcesGenesis("0".repeat(32)), (draft) => {
    setSources(draft, [{ op: "set_source", source_id: "runs", asset_id: asset(1), key: "id" }], {
      mediaTypes: new Map([[asset(1), CSV]]),
      by,
      at: at(0),
      keyed: new Map([["runs", { asset_id: asset(1), media_type: CSV, shape }]]),
    });
  });
  const write = (n, ms) => {
    doc = A.change(doc, (draft) => {
      setSourceRows(draft, "runs", { from: asset(n - 1), assetId: asset(n), by, at: at(ms) });
    });
    return readSource(doc, "runs");
  };
  for (let n = 2; n <= 80; n++) write(n, n * 1000);
  let source = write(81, 81_000);
  assert.equal(source.source_revision, "81");
  assert.equal(source.key, "id");
  assert.deepEqual(
    source.history.map(({ revision }) => revision),
    ["1", "81"],
  );
  assert.equal(source.history_truncated, true);
  source = write(82, 2000 + ROW_RUN_MS);
  assert.deepEqual(
    source.history.map(({ revision }) => revision),
    ["1", "81", "82"],
    "a write past the run's length starts another state",
  );
  for (let n = 83; n < 83 + 60; n++) source = write(n, n * ROW_RUN_MS);
  assert.equal(source.history.length, SOURCE_HISTORY_LIMIT);
  assert.throws(
    () => setSourceRows(A.clone(doc), "runs", { from: asset(1), assetId: asset(9), by }),
    /changed while it was merged/,
  );
});
