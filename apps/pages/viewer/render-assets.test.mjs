import assert from "node:assert/strict";
import { test } from "node:test";
import { RENDER_ASSET_REFUSED, renderAssets } from "./render-assets.ts";

const PAGE = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ASSET = "a".repeat(64);
const stored = (page, asset = ASSET) => `/api/pages/${page}/assets/${asset}`;

function mapping() {
  const asked = [];
  const assets = renderAssets(PAGE, {
    origin: "https://pages.example",
    fetcher: async (url, init) => {
      asked.push({ url, credentials: init?.credentials, method: init?.method });
      return new Response("bytes");
    },
  });
  return { asked, ...assets };
}

test("this Page's asset maps to its render route; nothing else maps", () => {
  const { address } = mapping();
  assert.equal(address(stored(PAGE)), `/render/${PAGE}/assets/${ASSET}`);
  assert.equal(address(`https://pages.example${stored(PAGE)}`), `/render/${PAGE}/assets/${ASSET}`);
  for (const outside of [
    stored(OTHER),
    `https://elsewhere.example${stored(PAGE)}`,
    `https://pages.example${stored(PAGE)}?download=1`,
    "https://example.com/picture.png",
    "data:image/png;base64,AAAA",
    `/api/pages/${PAGE}/assets/not-a-hash`,
    `/api/pages/${PAGE}/assets/${ASSET}/extra`,
    `/render/${PAGE}/assets/${ASSET}`,
    "/api/pages//assets/",
    "http://[::1",
    "",
    null,
    undefined,
    42,
  ])
    assert.equal(address(outside), null, String(outside));
});

test("request fetches only what address maps, with the render cookie's credentials", async () => {
  const { asked, address, request } = mapping();
  const response = await request(stored(PAGE), { method: "HEAD" });
  assert.equal(await response.text(), "bytes");
  assert.deepEqual(asked, [
    { url: `/render/${PAGE}/assets/${ASSET}`, credentials: "same-origin", method: "HEAD" },
  ]);
  await request(new URL(`https://pages.example${stored(PAGE)}`));
  assert.equal(asked.length, 2);
  for (const outside of [stored(OTHER), "https://example.com/picture.png", "/api/pages/x"]) {
    assert.equal(address(outside), null);
    await assert.rejects(request(outside), new TypeError(RENDER_ASSET_REFUSED));
  }
  assert.equal(asked.length, 2, "a refused address is never requested");
});
