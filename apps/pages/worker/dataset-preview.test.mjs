import assert from "node:assert/strict";
import test from "node:test";
import {
  tableFromArrays,
  tableToIPC,
  makeVector,
  makeData,
  TimestampNanosecond,
  Decimal,
  Table,
} from "apache-arrow";
import { write_parquet_ipc_row_groups } from "@nteract/sift/wasm";
import "#sift-wasm";
import { readDatasetPreview, exactCell, PreviewUnavailable } from "./dataset-preview.ts";

const assetId = "a".repeat(64);
function stored(parquet) {
  const reads = [];
  return {
    reads,
    async head() {
      return { size: parquet.length };
    },
    async get(key, { range }) {
      reads.push(range);
      const data = parquet.slice(range.offset, range.offset + range.length);
      return { body: new Response(data).body, arrayBuffer: async () => data.buffer };
    },
  };
}
function parquet(table, group = 10000) {
  return write_parquet_ipc_row_groups(tableToIPC(table, "stream"), group);
}

test("real Parquet ranges preserve int64/null and paginate across row groups", async () => {
  const table = tableFromArrays({
    id: BigInt64Array.from([9007199254740993n, -9007199254740993n, 7n]),
    label: ["first", null, "last"],
  });
  const bucket = stored(parquet(table, 2));
  const read = (cursor) => readDatasetPreview({ bucket, key: "pinned", assetId, cursor });
  const first = await read();
  assert.deepEqual(first.rows, [
    ["9007199254740993", "first"],
    ["-9007199254740993", null],
  ]);
  assert.equal(JSON.parse(first.next_cursor).group, 1);
  const second = await read(first.next_cursor);
  assert.deepEqual(second.rows, [["7", "last"]]);
  assert.equal(second.next_cursor, null);
  assert.ok(bucket.reads.every((r) => r.length > 0));
  await assert.rejects(read(first.next_cursor.replace(assetId, "b".repeat(64))), /another asset/);
});

test("timestamp nanoseconds and signed decimal coefficients survive Arrow IPC without rounding", async () => {
  const times = makeVector(
    makeData({
      type: new TimestampNanosecond("UTC"),
      data: BigInt64Array.from([1700000000123456789n, -1n]),
    }),
  );
  const decimals = makeVector(
    makeData({
      type: new Decimal(4, 30, 128),
      data: Uint32Array.from([0xffffffff, 0xffffffff, 0xffffffff, 0xffffffff, 123456789, 0, 0, 0]),
    }),
  );
  assert.equal(exactCell(times, 0), "1700000000123456789");
  assert.equal(exactCell(times.slice(1), 0), "-1");
  assert.equal(exactCell(decimals, 0), "-1");
  const bucket = stored(parquet(new Table({ time: times, amount: decimals })));
  const result = await readDatasetPreview({ bucket, key: "x", assetId });
  assert.deepEqual(result.rows, [
    ["1700000000123456789", "-1"],
    ["-1", "123456789"],
  ]);
  assert.match(result.columns[0].type, /NANOSECOND/);
  assert.match(result.columns[1].type, /4/);
});

test("row/output limits advance within a group, retain null versus empty, and bound rescans", async () => {
  const table = tableFromArrays({
    x: Array.from({ length: 1050 }, (_, i) => (i === 0 ? null : i === 1 ? "" : `row ${i}`)),
  });
  const bucket = stored(parquet(table));
  let cursor;
  let count = 0;
  let last;
  do {
    last = await readDatasetPreview({ bucket, key: "x", assetId, cursor, maxBytes: 1400 });
    assert.ok(Buffer.byteLength(JSON.stringify(last)) <= 1400);
    if (count === 0) assert.deepEqual(last.rows.slice(0, 2), [[null], [""]]);
    assert.equal(last.row_offset, count);
    count += last.rows.length;
    cursor = last.next_cursor;
  } while (cursor);
  assert.equal(count, 1000);
  assert.match(last.continuation_unavailable, /prefix_limit/);
});

test("oversized cells are explicit omissions; unsupported nested values aren't formatted into fake data", async () => {
  const table = tableFromArrays({ text: ["x".repeat(3000)] });
  assert.deepEqual(exactCell(tableFromArrays({ nested: [[1, 2]] }).getChildAt(0), 0), {
    omitted: "unsupported_nested_or_interval_type",
  });
  const result = await readDatasetPreview({ bucket: stored(parquet(table)), key: "x", assetId });
  assert.deepEqual(result.rows, [[{ omitted: "cell_byte_limit" }]]);
  await assert.rejects(
    readDatasetPreview({ bucket: stored(parquet(table)), key: "x", assetId, maxBytes: 10 }),
    PreviewUnavailable,
  );
});

test("non-finite floats and negative zero have explicit lossless spellings", () => {
  const vector = tableFromArrays({
    x: Float64Array.from([NaN, Infinity, -Infinity, -0]),
  }).getChildAt(0);
  assert.deepEqual(
    Array.from({ length: 4 }, (_, i) => exactCell(vector, i)),
    ["NaN", "Infinity", "-Infinity", "-0"],
  );
});

test("a corrupt range is bounded and cancelled before decode", async () => {
  const bytes = parquet(tableFromArrays({ x: [1, 2, 3] }));
  const bucket = stored(bytes);
  const original = bucket.get;
  let calls = 0;
  let cancelled = false;
  bucket.get = async (...args) => {
    if (++calls === 1) return original(...args); // footer
    return {
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(5 * 1024 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      }),
    };
  };
  await assert.rejects(readDatasetPreview({ bucket, key: "x", assetId }), PreviewUnavailable);
  assert.equal(cancelled, true);
});

test("request cancellation stops before fetching data pages", async () => {
  const bytes = parquet(tableFromArrays({ x: [1, 2, 3] }));
  const bucket = stored(bytes);
  const controller = new AbortController();
  controller.abort(new Error("cancelled preview"));
  await assert.rejects(
    readDatasetPreview({ bucket, key: "x", assetId, signal: controller.signal }),
    /cancelled preview/,
  );
  assert.equal(bucket.reads.length, 0);
});

test("bad or oversized cursors are rejected before storage access", async () => {
  const bucket = {
    head() {
      throw Error("must not read storage");
    },
  };
  for (const cursor of [
    "{",
    "x".repeat(257),
    JSON.stringify({ v: 1, asset: assetId, group: -1, row: 0 }),
    JSON.stringify({ v: 1, asset: assetId, group: 0, row: 1000 }),
  ]) {
    await assert.rejects(
      readDatasetPreview({ bucket, key: "x", assetId, cursor }),
      PreviewUnavailable,
    );
  }
});

test("a known decoded prefix limit does not emit a cursor that repeats the same prefix", async () => {
  const real = await import("#sift-wasm");
  const data = parquet(tableFromArrays({ x: Array.from({ length: 150 }, (_, i) => i) }));
  const constrained = {
    ...real,
    parquet_open: (tail, size, _rows, cols, budget, truncate) =>
      real.parquet_open(tail, size, 20, cols, budget, truncate),
  };
  const result = await readDatasetPreview({
    bucket: stored(data),
    key: "x",
    assetId,
    sift: async () => constrained,
  });
  assert.equal(result.rows.length, 20);
  assert.equal(result.next_cursor, null);
  assert.match(result.continuation_unavailable, /decoded_memory_limit/);
});

test("scalar boundaries preserve unsigned integers, temporal units, binary and decimal256", async () => {
  const a = await import("apache-arrow");
  for (const [type, data, expected] of [
    [new a.Uint64(), BigUint64Array.of(18446744073709551615n), "18446744073709551615"],
    [new a.DateDay(), Int32Array.of(-1), "-1"],
    [new a.DateMillisecond(), BigInt64Array.of(9007199254740993n), "9007199254740993"],
    [new a.TimeNanosecond(), BigInt64Array.of(123456789n), "123456789"],
    [new a.DurationMicrosecond(), BigInt64Array.of(-9007199254740993n), "-9007199254740993"],
    [
      new a.Decimal(0, 76, 256),
      Uint32Array.of(0, 0, 0, 0, 0, 0, 0, 0x80000000),
      String(-(1n << 255n)),
    ],
  ]) {
    const vector = makeVector(makeData({ type, data }));
    assert.equal(exactCell(vector, 0), expected, String(type));
    for (const row of [-1, vector.length, 0.5])
      assert.throws(() => exactCell(vector, row), PreviewUnavailable);
  }
  for (const type of [new a.Binary(), new a.FixedSizeBinary(3)]) {
    const vector = a.vectorFromArray([Uint8Array.of(0, 128, 255)], type);
    assert.equal(exactCell(vector, 0), "0080ff");
  }
  const oversized = a.vectorFromArray([new Uint8Array(1025)], new a.Binary());
  assert.deepEqual(exactCell(oversized, 0), { omitted: "cell_byte_limit" });
  assert.equal(exactCell(a.vectorFromArray([true], new a.Bool()), 0), true);
  assert.equal(exactCell(a.vectorFromArray([null], new a.Null()), 0), null);
  const dictionary = makeVector(
    makeData({
      type: new a.Dictionary(new a.DateMillisecond(), new a.Int8()),
      data: Int8Array.of(0, -1),
      dictionary: makeVector(
        makeData({ type: new a.DateMillisecond(), data: BigInt64Array.of(9007199254740993n) }),
      ),
    }),
  );
  assert.equal(exactCell(dictionary, 0), "9007199254740993");
  assert.throws(() => exactCell(dictionary, 1), PreviewUnavailable);
});

test("one bounded data window covers touching and duplicated column ranges", async () => {
  const real = await import("#sift-wasm");
  const data = parquet(tableFromArrays({ a: [1, 2], b: [3, 4], c: [5, 6] }));
  const bucket = stored(data);
  const sift = {
    ...real,
    parquet_row_group_ranges(file, group) {
      const ranges = real.parquet_row_group_ranges(file, group);
      return new Float64Array([...ranges, ...ranges, ranges[0], 0]);
    },
  };
  const result = await readDatasetPreview({ bucket, key: "x", assetId, sift: async () => sift });
  assert.deepEqual(result.rows, [
    [1, 3, 5],
    [2, 4, 6],
  ]);
  assert.equal(bucket.reads.length, 2); // footer and one data window
  assert.ok(bucket.reads.every((range) => range.length > 0));
});

test("WASM refusals reset allocation caps and traps block every reader of that module", async () => {
  const real = await import("#sift-wasm");
  const { siftTrapped } = await import("./sift-health.ts");
  const { DatasetSummaries } = await import("./dataset-summary.ts");
  const data = parquet(tableFromArrays({ x: [1] }));
  const caps = [];
  const refused = {
    ...real,
    set_allocation_cap(value) {
      caps.push(value);
      real.set_allocation_cap(value);
    },
    parquet_open() {
      throw "refused input";
    },
  };
  await assert.rejects(
    readDatasetPreview({ bucket: stored(data), key: "x", assetId, sift: async () => refused }),
    PreviewUnavailable,
  );
  assert.equal(caps.at(-1), 0);
  assert.equal(siftTrapped(refused), false);
  const trapped = {
    ...real,
    parquet_open() {
      throw new WebAssembly.RuntimeError("test trap");
    },
  };
  await assert.rejects(
    readDatasetPreview({ bucket: stored(data), key: "x", assetId, sift: async () => trapped }),
    PreviewUnavailable,
  );
  assert.equal(siftTrapped(trapped), true);
  // The stand-in trap did not actually poison the real module; restore its test cap.
  real.set_allocation_cap(0);
  await assert.rejects(
    new DatasetSummaries({
      bucket: { get: async () => null },
      pageId: "p",
      sift: async () => trapped,
    }).summary(assetId),
    /trapped earlier/,
  );
});

test("empty row groups skip without range reads and an all-empty file explicitly declines preview", async () => {
  const real = await import("#sift-wasm");
  const data = parquet(tableFromArrays({ x: [1, 2] }));
  const shifted = {
    ...real,
    parquet_file_info: () => ({
      num_row_groups: 3,
      row_group_rows: [0, 2, 0],
      column_names: ["x"],
    }),
    parquet_row_group_ranges: (file) => real.parquet_row_group_ranges(file, 0),
    parquet_append_row_group: (file, store, _group, ranges, bytes) =>
      real.parquet_append_row_group(file, store, 0, ranges, bytes),
  };
  const result = await readDatasetPreview({
    bucket: stored(data),
    key: "x",
    assetId,
    sift: async () => shifted,
  });
  assert.equal(result.row_group, 1);
  assert.equal(result.next_cursor, null);
  const empty = {
    ...real,
    parquet_file_info: () => ({ num_row_groups: 2, row_group_rows: [0, 0], column_names: ["x"] }),
  };
  const bucket = stored(data);
  await assert.rejects(
    readDatasetPreview({ bucket, key: "x", assetId, sift: async () => empty }),
    /no rows/,
  );
  assert.equal(bucket.reads.length, 1);
});

test("unsupported Arrow IPC is an explicit preview fallback", async () => {
  const real = await import("#sift-wasm");
  const bytes = parquet(tableFromArrays({ x: [1] }));
  const badIPC = { ...real, get_viewport: () => Uint8Array.of(255, 255, 255, 255, 1, 0, 0, 0, 0) };
  await assert.rejects(
    readDatasetPreview({ bucket: stored(bytes), key: "x", assetId, sift: async () => badIPC }),
    PreviewUnavailable,
  );
});

test("cancellation during footer IO prevents WASM open", async () => {
  const real = await import("#sift-wasm");
  const bytes = parquet(tableFromArrays({ x: [1] }));
  const bucket = stored(bytes),
    get = bucket.get;
  const controller = new AbortController();
  bucket.get = async (...args) => {
    const result = await get(...args);
    controller.abort(new Error("cancelled during footer"));
    return result;
  };
  const sift = {
    ...real,
    parquet_open() {
      assert.fail("no decode after cancellation");
    },
  };
  await assert.rejects(
    readDatasetPreview({
      bucket,
      key: "x",
      assetId,
      sift: async () => sift,
      signal: controller.signal,
    }),
    /cancelled during footer/,
  );
});

test("incremental byte accounting matches exact JSON UTF-8 length at boundaries on wide Unicode rows", async () => {
  const columns = {};
  for (let col = 0; col < 32; col++) {
    columns[`c${col}`] = Array.from(
      { length: 100 },
      (_, row) => `r${row}_c${col}_"\\_\u2014_\u{1f680}`,
    );
  }
  const bytes = parquet(tableFromArrays(columns));
  const full = await readDatasetPreview({
    bucket: stored(bytes),
    key: "wide",
    assetId,
    maxBytes: 256 * 1024,
  });
  assert.equal(full.rows.length, 100);
  assert.equal(full.next_cursor, null);

  // Pick a tight budget matching the exact byte size of 3 rows + cursor + 128 headroom,
  // then verify +/- 1 byte shifts the row count at the exact UTF-8 byte boundary.
  const first3 = {
    ...full,
    rows: full.rows.slice(0, 3),
    next_cursor: JSON.stringify({ v: 1, asset: assetId, group: 0, row: 3 }),
  };
  const exactSize = Buffer.byteLength(JSON.stringify(first3));
  const fits3 = await readDatasetPreview({
    bucket: stored(bytes),
    key: "wide",
    assetId,
    maxBytes: exactSize + 128,
  });
  assert.equal(fits3.rows.length, 3);
  assert.equal(Buffer.byteLength(JSON.stringify(fits3)), exactSize);
  assert.equal(JSON.parse(fits3.next_cursor).row, 3);

  const fits2 = await readDatasetPreview({
    bucket: stored(bytes),
    key: "wide",
    assetId,
    maxBytes: exactSize + 127,
  });
  assert.equal(fits2.rows.length, 2);
  assert.equal(JSON.parse(fits2.next_cursor).row, 2);
});
