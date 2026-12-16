import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { firstValueFrom, filter } from "rxjs";
import { TestScheduler } from "rxjs/testing";
import { readCardStream, settleThumbnail } from "./shared-card-stream.ts";
import { tool } from "./request.ts";
import { thumbnails } from "./thumbnail.ts";

function frame(index, bytes) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(bytes.length);
  header[4] = index;
  return Buffer.concat([header, bytes]);
}

const listing = {
  pages: [
    { page_id: "a", shared: true },
    { page_id: "b", shared: true },
  ],
  cards: { a: { image: { dark: "a.webp" } }, b: { image: { dark: "b.jpg" } } },
};
const first = frame(0, gzipSync(JSON.stringify([listing, "dark", ["a", "b"]])));
const image = frame(1, Buffer.from("abc"));
const settled = (slot) =>
  firstValueFrom(slot.state$.pipe(filter((state) => state.name !== "waiting")));

test("split listing, reordered and coalesced thumbnails, no bytes on the JSON cards", async () => {
  let stream;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        stream = controller;
      },
    }),
  );
  const result = readCardStream(response);
  for (const byte of first) stream.enqueue(Uint8Array.of(byte));
  const body = await result;
  const a = thumbnails.get(body.cards.a.image);
  const b = thumbnails.get(body.cards.b.image);
  assert.deepEqual(a.snapshot(), { name: "waiting", theme: "dark" });
  stream.enqueue(Buffer.concat([frame(2, Buffer.from("def")), image.subarray(0, 3)]));
  assert.deepEqual(await settled(b), {
    name: "ready",
    theme: "dark",
    src: "data:image/jpeg;base64,ZGVm",
  });
  assert.equal(a.snapshot().name, "waiting");
  stream.enqueue(image.subarray(3));
  stream.close();
  assert.deepEqual(await settled(a), {
    name: "ready",
    theme: "dark",
    src: "data:image/webp;base64,YWJj",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(body)), listing);
});

test("bad listing fails, a truncated image leaves its siblings and the listing usable", async () => {
  await assert.rejects(readCardStream(new Response(image)));
  await assert.rejects(readCardStream(new Response(first.subarray(0, 6))));
  const body = await readCardStream(
    new Response(Buffer.concat([first, image, frame(2, Buffer.from("x")).subarray(0, 5)])),
  );
  assert.equal((await settled(thumbnails.get(body.cards.b.image))).name, "fallback");
  assert.equal(thumbnails.get(body.cards.a.image).snapshot().name, "ready");
});

test("deadline releases a stalled thumbnail, and settled states ignore later events", async () => {
  const scheduler = new TestScheduler(assert.deepEqual);
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(first);
      },
    }),
  );
  const body = await readCardStream(response, 500, scheduler);
  const slot = thumbnails.get(body.cards.a.image);
  assert.equal(slot.snapshot().name, "waiting");
  scheduler.flush();
  assert.equal(slot.snapshot().name, "fallback");
  const ready = settleThumbnail({ name: "waiting", theme: "light" }, "one");
  for (const state of [ready, slot.snapshot()]) {
    for (const event of [null, "two"]) assert.equal(settleThumbnail(state, event), state);
  }
});

test("only first grid listings opt into the theme stream, and an old Worker can answer JSON", async (t) => {
  const headers = [];
  t.mock.method(globalThis, "fetch", async (_, options) => {
    headers.push(new Headers(options.headers).get("X-Pages-Card-Theme"));
    return headers.length === 1
      ? new Response(Buffer.concat([first, image]), {
          headers: { "content-type": "application/vnd.nteract.page-cards.v1" },
        })
      : Response.json({ pages: [] });
  });
  const grid = { include_cards: true };
  const body = await tool("list_pages", { ...grid, access: "shared" });
  assert.deepEqual(body.pages, listing.pages);
  assert.equal((await settled(thumbnails.get(body.cards.a.image))).name, "ready");
  assert.deepEqual(await tool("list_pages", grid), { pages: [] });
  await tool("list_pages", { ...grid, cursor: "next" });
  await tool("list_pages", { ...grid, access: "owned" });
  await tool("list_pages", {});
  const saved = globalThis.DecompressionStream;
  try {
    globalThis.DecompressionStream = undefined;
    await tool("list_pages", grid);
  } finally {
    globalThis.DecompressionStream = saved;
  }
  assert.deepEqual(headers, ["light", "light", null, null, null, null]);
});
