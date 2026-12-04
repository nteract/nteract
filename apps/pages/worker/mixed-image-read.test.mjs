import assert from "node:assert/strict";
import test from "node:test";
import { mixedImageRead } from "./mixed-image-read.ts";
import { HttpError } from "./auth.ts";
const pageId = "fixture";
const ids = Array.from({ length: 40 }, (_, n) => n.toString(16).padStart(64, "0"));
function manifest(count) {
  return {
    assets: ids.slice(0, count).map((asset_id) => ({
      asset_id,
      status: "available",
      occurrences: [],
      occurrence_count: 1,
      followup: {
        tool: "read_asset",
        arguments: { page_id: pageId, asset_id, representation: "preview" },
      },
    })),
    total_assets: count,
    truncated: false,
  };
}
function bucket(sizes, types = []) {
  const calls = [];
  return {
    calls,
    async get(key) {
      const id = key.split("/").at(-1);
      const index = ids.indexOf(id);
      calls.push(index);
      const size = sizes[index];
      if (size == null) return null;
      return {
        size,
        body: new Blob([new Uint8Array(size)]).stream(),
        httpMetadata: { contentType: types[index] ?? "image/png" },
        customMetadata: { page_id: pageId, hash: id, width: "1", height: "1" },
      };
    },
  };
}
const signal = new AbortController().signal;
test("four whole images are included, and the fifth is an explicit omission", async () => {
  const assets = manifest(5),
    storage = bucket([12, 12, 12, 12, 12]);
  const images = await mixedImageRead(storage, pageId, assets, {}, signal);
  assert.equal(images.length, 4);
  assert.deepEqual(
    assets.assets.map((asset) => asset.content_index),
    [1, 2, 3, 4, undefined],
  );
  assert.equal(assets.assets[4].reason, "image_limit");
  assert.equal(storage.calls.length, 4);
});
test("a large or unavailable image does not prevent later fitting images", async () => {
  const assets = manifest(5),
    storage = bucket([100, null, 12, 12, 12], ["image/png", null, "application/octet-stream"]);
  const images = await mixedImageRead(storage, pageId, assets, { max_image_bytes: 24 }, signal);
  assert.equal(images.length, 2);
  assert.deepEqual(
    assets.assets.map((asset) => asset.reason),
    ["image_byte_limit", "asset_not_found", "not_an_image", undefined, undefined],
  );
  assert.deepEqual(
    assets.assets.slice(3).map((asset) => asset.content_index),
    [1, 2],
  );
});
test("zero budgets avoid object reads and authorization failures are never partial successes", async () => {
  for (const options of [{ max_images: 0 }, { max_image_bytes: 0 }]) {
    const storage = bucket([12]);
    assert.deepEqual(await mixedImageRead(storage, pageId, manifest(1), options, signal), []);
    assert.equal(storage.calls.length, 0);
  }
  await assert.rejects(
    mixedImageRead(
      {
        get() {
          throw new HttpError(403, "Denied");
        },
      },
      pageId,
      manifest(1),
      {},
      signal,
    ),
    (error) => error.status === 403,
  );
});
