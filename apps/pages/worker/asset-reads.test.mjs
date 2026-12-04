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
