import { test } from "node:test";
import assert from "node:assert/strict";
import { readAsset, assetReadArguments } from "./asset-reads.ts";
const asset = "a".repeat(64);
const signal = new AbortController().signal;
function bucket(text, mime) {
  const bytes = new TextEncoder().encode(text);
  return {
    head: async () => ({ size: bytes.length, httpMetadata: { contentType: mime } }),
    get: async (_key, { range }) => ({
      body: new Blob([bytes.slice(range.offset, range.offset + range.length)]).stream(),
    }),
  };
}

test("read_asset distinguishes selector count from filename and unknown argument mistakes", () => {
  for (const [args, message] of [
    [{}, /exactly one/],
    [{ asset_id: asset, source_id: "sales" }, /exactly one/],
    [{ asset_id: "sales.csv" }, /Invalid asset_id.*upload.*source_id/],
    [{ source_id: "sales.csv" }, /Invalid source_id.*read_page/],
    [{ source_id: "sales", extra: true }, /Unknown read_asset/],
  ])
    assert.throws(() => assetReadArguments(args), {
      status: 400,
      code: "invalid_arguments",
      message,
    });
});

test("UTF-8 previews keep character boundaries and leave CSV/JSON unparsed", async () => {
  for (const [text, mime] of [
    ["x,é\n1,2\n", "text/csv"],
    ['{"é":3}', "application/json"],
  ]) {
    const value = await readAsset(
      bucket(text, mime),
      "page",
      asset,
      { asset_id: asset, max_bytes: 3 },
      signal,
    );
    assert.equal(value.preview_kind, "utf8_text");
    assert.equal(value.truncated, true);
    assert.ok(new TextEncoder().encode(value.text).length <= 3);
    assert.ok(!value.text.includes("\uFFFD"));
    assert.equal(value.rows, undefined);
  }
});
test("inspect never reads bytes; binary preview explicitly requests download", async () => {
  const b = {
    head: async () => ({ size: 10, httpMetadata: { contentType: "application/octet-stream" } }),
    get: () => assert.fail("no byte read"),
  };
  const inspected = await readAsset(
    b,
    "page",
    asset,
    { asset_id: asset, representation: "inspect" },
    signal,
  );
  assert.equal(inspected.size, 10);
  assert.equal(inspected.download_url, undefined);
  const preview = await readAsset(b, "page", asset, { asset_id: asset }, signal);
  assert.equal(preview.delivery, "download");
  assert.equal(preview.reason, "preview_unavailable");
});
test("selectors and byte budgets are strictly validated", () => {
  for (const args of [
    {},
    { asset_id: asset, source_id: "data" },
    { asset_id: asset, max_bytes: 0 },
    { asset_id: asset, max_bytes: 6 * 1024 * 1024 },
    { asset_id: asset, unexpected: true },
  ])
    assert.throws(() => assetReadArguments(args), { code: "invalid_arguments" });
});

test("read_asset routes Parquet previews through exact rows and a pinned continuation", async () => {
  const { tableFromArrays, tableToIPC } = await import("apache-arrow");
  await import("#sift-wasm");
  const { write_parquet_ipc_row_groups } = await import("@nteract/sift/wasm");
  const data = write_parquet_ipc_row_groups(
    tableToIPC(tableFromArrays({ value: BigInt64Array.from([9007199254740993n, 2n]) }), "stream"),
    1,
  );
  const b = {
    head: async () => ({
      size: data.length,
      httpMetadata: { contentType: "application/vnd.apache.parquet" },
    }),
    get: async (_key, { range }) => {
      const bytes = data.slice(range.offset, range.offset + range.length);
      return { body: new Response(bytes).body, arrayBuffer: async () => bytes.buffer };
    },
  };
  const first = await readAsset(b, "page", asset, { asset_id: asset }, signal);
  assert.equal(first.preview_kind, "parquet_rows");
  assert.deepEqual(first.preview.rows, [["9007199254740993"]]);
  const second = await readAsset(
    b,
    "page",
    asset,
    { asset_id: asset, cursor: first.preview.next_cursor },
    signal,
  );
  assert.deepEqual(second.preview.rows, [["2"]]);
  assert.equal(second.preview.next_cursor, null);
  const fallback = await readAsset(b, "page", asset, { asset_id: asset, max_bytes: 1 }, signal);
  assert.equal(fallback.delivery, "download");
  assert.equal(fallback.reason, "preview_unavailable");
});

test("read_asset accepts optional numeric source_revision only alongside source_id", () => {
  assert.doesNotThrow(() =>
    assetReadArguments({ source_id: "sales", source_revision: "1", representation: "download" }),
  );
  for (const bad of [
    { asset_id: asset, source_revision: "1" },
    { source_id: "sales", source_revision: "v1" },
    { source_id: "sales", source_revision: "" },
    { source_id: "sales", source_revision: 1 },
  ])
    assert.throws(() => assetReadArguments(bad), { code: "invalid_arguments" });
});
