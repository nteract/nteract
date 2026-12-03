import assert from "node:assert/strict";
import test from "node:test";
import { emptyStateArt } from "./empty-state-art.ts";

test("a deployment can point one illustration at its versioned CDN URL", async () => {
  const cdn = "https://cdn.example.test/v2/search.png";
  const env = {
    PAGES_EMPTY_STATE_SEARCH_URL: cdn,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://public.example.test",
    ASSETS: { fetch: async () => new Response("bundled") },
  };
  const read = (path, method = "GET") => {
    const url = new URL(path, "https://example.test");
    return emptyStateArt(new Request(url, { method }), url, env);
  };
  for (const method of ["GET", "HEAD"]) {
    const res = await read("/empty-search.webp", method);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("location"), cdn);
  }
  assert.equal(await (await read("/empty-search.webp?default")).text(), "bundled");
  assert.equal(await (await read("/empty-trash.webp")).text(), "bundled");
  assert.equal(await read("/empty-unknown.webp"), null);
  assert.equal((await read("/empty-search.webp", "POST")).status, 405);
  for (const invalid of [
    "bad url",
    "https://public.example.test/empty-trash.webp",
    "http://example.test/a",
    "https://example.test/empty-search.webp",
  ]) {
    env.PAGES_EMPTY_STATE_SEARCH_URL = invalid;
    assert.equal(await (await read("/empty-search.webp")).text(), "bundled");
  }
});
