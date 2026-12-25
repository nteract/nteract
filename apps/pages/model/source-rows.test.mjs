import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import {
  MAX_TABLE_ROWS,
  applyRows,
  checkExactNumbers,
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

test("an integer key names one row however it is typed", () => {
  const table = readTable("id,note\n7,a\n", CSV, "id");
  const edited = applyRows(table, upsert({ id: " 7 ", note: "b" }, { id: "8 ", note: "c" })).table;
  const text = writeTable(edited);
  assert.equal(text, "id,note\n7,b\n8,c\n");
  assert.deepEqual([...readTable(text, CSV, "id").rows.keys()], [...edited.rows.keys()]);
});

test("a key is never blank, rounded, or read against another column", () => {
  const table = readTable("id,rank\n9007199254740992,1\n9007199254740993,2\n1,3\n", CSV, "id");
  const remove = (keys, extra) => ({ op: "delete_rows", source_id: "runs", keys, ...extra });
  for (const op of [upsert({ id: " " }), remove([" "]), upsert({ id: null })])
    assert.throws(() => applyRows(table, op), refused("invalid_rows", /names its id/));
  // The JSON number 9007199254740993 arrives as its neighbour.
  for (const op of [remove([2 ** 53]), patch({ id: 2 ** 53, rank: 9 })])
    assert.throws(() => applyRows(table, op), refused("invalid_rows", /write it as a string/));
  const exact = applyRows(table, remove(["9007199254740993"])).table;
  assert.deepEqual([...exact.rows.keys()], ["9007199254740992", "1"]);
  const rekeyed = readTable(writeTable(table), CSV, "rank");
  assert.throws(
    () => applyRows(rekeyed, checkRowOperation(remove(["1"], { key: "id" }))),
    refused("invalid_rows", /key is now rank/),
  );
});

test("a JSON number that a rewrite would change is refused, and no written one is", () => {
  for (const lossy of ["9007199254740993", "1e400", "0.1234567890123456789"])
    assert.throws(
      () => checkExactNumbers(`[{"id":"${lossy}","n":${lossy}}]`),
      refused("invalid_rows", /would lose digits/),
    );
  const table = readTable('[{"id":"a","n":1.50}]', JSON_TYPE, "id");
  for (const n of [1e20, 6.02e23, 5e-324, -0.1, 1.7976931348623157e308, 100, 0]) {
    const text = writeTable(applyRows(table, patch({ id: "a", n })).table);
    checkExactNumbers(text);
    assert.equal(readTable(text, JSON_TYPE, "id").rows.get("a")[1], n);
  }
  // A column of such numbers is number, so a row goes back as it was read.
  const big = readTable('[{"id":"a","n":1e20}]', JSON_TYPE, "id");
  assert.equal(big.shape.columns[1].type, "number");
  applyRows(big, upsert(selectRows(big, {}).rows[0]));
  // Whole keys stay integers, so new ones and bounds still work as numbers.
  const keys = readTable('[{"id":2},{"id":10},{"id":100000000000000000000}]', JSON_TYPE, "id");
  assert.equal(selectRows(keys, { where: { id: { gt: 5 } } }).matched, 2);
  assert.equal(applyRows(keys, upsert({ id: 11 })).counts.inserted, 1);
  const typed = (text) => parseTyped({ name: "n", type: "number" }, text);
  assert.throws(() => typed("9007199254740993"), refused("invalid_rows", /every digit/));
  assert.deepEqual(["1.50", "-0.1", "1e20"].map(typed), [1.5, -0.1, 1e20]);
  for (const text of ["1.50", "6.02e23", "0.0", "1E2", "-12.0"]) checkExactNumbers(`[${text}]`);
});

test("a table has a row and a cell limit, however small its file", () => {
  const rows = (count) => Array.from({ length: count }, (_, id) => ({ id }));
  const table = readTable(
    `id\n${rows(MAX_TABLE_ROWS)
      .map(({ id }) => id)
      .join("\n")}`,
    CSV,
    "id",
  );
  assert.throws(
    () => applyRows(table, upsert({ id: MAX_TABLE_ROWS })),
    refused("invalid_rows", /up to 50,000 rows/),
  );
  const names = Array.from({ length: 256 }, (_, n) => `c${n}`);
  const wide = [names, ...rows(4000).map(({ id }) => [id, ...names.slice(1).map(() => "")])];
  assert.throws(
    () => readTable(wide.map((cells) => cells.join(",")).join("\n"), CSV, "c0"),
    refused("invalid_rows", /1,000,000 cells/),
  );
  // Refused while the names are counted: a cell for each would be 36 million.
  const sparse = JSON.stringify(rows(6000).map(({ id }) => ({ id, [`c${id}`]: 1 })));
  assert.throws(
    () => readTable(sparse, JSON_TYPE, "id"),
    refused("invalid_rows", /1,000,000 cells/),
  );
  const long = JSON.stringify([{ id: 1, ["x".repeat(100_000)]: {} }]);
  assert.throws(
    () => readTable(long, JSON_TYPE, "id"),
    (error) => error.message.length < 300,
  );
});

test("a filter takes bounds, and a value in either spelling", () => {
  const table = readTable(
    "id,n,day\na,2,2026-01-05\nb,10,2026-02-01\nc,,\nd,30,2026-03-01\n",
    CSV,
    "id",
  );
  const ids = (where) => selectRows(table, checkRowSelection({ where })).rows.map(({ id }) => id);
  assert.deepEqual(ids({ n: { gte: 10 } }), ["b", "d"]);
  assert.deepEqual(ids({ n: { gt: "2", lt: 30 } }), ["b"]);
  assert.deepEqual(ids({ day: { gte: "2026-01-05", lte: "2026-02-01" } }), ["a", "b"]);
  assert.deepEqual(ids({ n: "10" }), ["b"]);
  assert.deepEqual(ids({ n: null }), ["c"]);
  assert.throws(() => ids({ n: { gt: "soon" } }), refused("invalid_rows", /compares numbers/));
  const long = readTable("id,n\na,5\nb,100000000000000000001\nc,200\n", CSV, "id");
  const over = (n) => selectRows(long, { where: { n } }).rows.map(({ id }) => id);
  assert.deepEqual(over({ gt: 100 }), ["b", "c"]);
  assert.deepEqual(over({ gt: "100000000000000000000" }), ["b"]);
  assert.deepEqual(over({ lt: 150.5 }), ["a"]);
  assert.throws(() => over({ gt: 2 ** 53 }), refused("invalid_rows", /write it as a string/));
  for (const bad of [{ n: {} }, { n: { above: 1 } }, { n: { gt: null } }, { n: [[1]] }])
    assert.throws(() => ids(bad), refused("invalid_rows", /rows\.where\.n is a value/));
  assert.throws(
    () => checkRowSelection({ source_id: "runs", where: {} }),
    refused("invalid_rows", /source_id goes beside rows/),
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
