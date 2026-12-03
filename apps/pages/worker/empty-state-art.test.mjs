import assert from "node:assert/strict";
import test from "node:test";
import { emptyStateArt } from "./empty-state-art.ts";

test("only selected illustrations read the deployment's public brand objects", async () => {
  const keys = [];
  const env = {
    PAGES_EMPTY_STATE_ART: "trash, search",
    PAGES_ASSETS: {
      get: async (key) => {
        keys.push(key);
        return key.endsWith("/search.webp") ? { body: "custom" } : null;
      },
      head: async () => ({ size: 6 }),
    },
    ASSETS: { fetch: async () => new Response("bundled") },
  };
  const read = (path, method = "GET") => {
    const url = new URL(path, "https://example.test");
    return emptyStateArt(new Request(url, { method }), url, env);
  };
  const search = await read("/empty-search.webp");
  assert.equal(search.headers.get("content-type"), "image/webp");
  assert.equal(await search.text(), "custom");
  assert.equal((await read("/empty-search.webp", "HEAD")).body, null);
  assert.equal(await (await read("/empty-trash.webp")).text(), "bundled");
  assert.equal(await (await read("/empty-project.webp")).text(), "bundled");
  assert.equal(await (await read("/empty-search.webp?default")).text(), "bundled");
  assert.equal(await read("/empty-unknown.webp"), null);
  assert.equal((await read("/empty-search.webp", "POST")).status, 405);
  assert.deepEqual(keys, ["brand/empty-states/search.webp", "brand/empty-states/trash.webp"]);
  env.PAGES_ASSETS.get = async () => {
    throw new Error("offline");
  };
  assert.equal(await (await read("/empty-search.webp")).text(), "bundled");
});
