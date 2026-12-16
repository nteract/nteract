import "fake-indexeddb/auto";
import { LocalStore } from "./local-store.ts";
import { LibraryDeviceCache } from "./library-device-cache.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { firstValueFrom, filter } from "rxjs";
import { TestScheduler } from "rxjs/testing";
import { readCardStream, settleThumbnail } from "./shared-card-stream.ts";
import { request, tool } from "./request.ts";
import { ListingCache, thumbnailView } from "./listing-cache.ts";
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
  const body = await readCardStream(response, { deadlineMs: 500, scheduler });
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
  const stream = { cachedThumbnails: async () => false };
  const body = await tool("list_pages", { ...grid, access: "shared" }, stream);
  assert.deepEqual(body.pages, listing.pages);
  assert.equal((await settled(thumbnails.get(body.cards.a.image))).name, "ready");
  assert.deepEqual(await tool("list_pages", grid, stream), { pages: [] });
  await tool("list_pages", { ...grid, cursor: "next" }, stream);
  await tool("list_pages", { ...grid, access: "owned" }, stream);
  await tool("list_pages", {}, stream);
  await tool("list_pages", grid);
  const saved = globalThis.DecompressionStream;
  try {
    globalThis.DecompressionStream = undefined;
    await tool("list_pages", grid, stream);
  } finally {
    globalThis.DecompressionStream = saved;
  }
  assert.deepEqual(headers, ["light", "light", null, null, null, null, null]);
});

test("abort cancels even a transport that ignores the signal, before and after the listing", async () => {
  for (const after of [false, true]) {
    const caller = new AbortController();
    const started = Promise.withResolvers();
    let cancelled = false;
    const response = new Response(
      new ReadableStream(
        {
          start(controller) {
            if (after) controller.enqueue(first);
          },
          pull() {
            started.resolve();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { "content-type": "application/vnd.nteract.page-cards.v1" } },
    );
    const pending = request(
      "/api/tools",
      { signal: caller.signal },
      {
        cardStream: true,
        fetch: async () => response,
      },
    );
    if (!after) {
      await started.promise;
      caller.abort();
      await assert.rejects(pending, { name: "AbortError" });
    } else {
      const body = await pending;
      const slot = thumbnails.get(body.cards.a.image);
      caller.abort();
      assert.equal((await settled(slot)).name, "fallback");
    }
    assert.equal(cancelled, true);
  }
});

test("only a fresh matching listing can reuse the tab's stream, within its original lifetime", async () => {
  let now = 0;
  const cache = new ListingCache({ now: () => now, maxAgeMs: 10 });
  const scope = cache.scope("alice");
  const body = await readCardStream(new Response(Buffer.concat([first, image])));
  const slot = thumbnails.get(body.cards.a.image);
  await settled(slot);
  const bind = (
    rows = listing.pages,
    cards = structuredClone(listing.cards),
    account = "alice",
    revision = scope.revision(),
  ) => {
    scope.write({}, rows, account, revision, cards);
    return thumbnails.get(cards.a.image);
  };
  assert.equal(bind(), undefined, "decoding alone does not publish a batch");
  // Deep refills keep the first-page rows but combine the cards from all pages.
  bind(body.pages, { ...body.cards, c: null });
  assert.equal(await scope.hasThumbnails("dark"), true);
  assert.equal(await cache.scope("bob").hasThumbnails("dark"), false);
  assert.equal(bind([]), undefined, "revoked row");
  assert.equal(bind([{ page_id: "a", shared: false }]), undefined);
  assert.equal(bind(undefined, { a: { image: { dark: "changed.webp" } } }), undefined);
  assert.equal(bind(undefined, { a: { image: { light: "a.webp" } } }), undefined);
  const stale = scope.revision();
  cache.retitle("a", "New title");
  assert.equal(bind(undefined, undefined, "alice", stale), undefined);
  assert.equal(bind(), slot);
  now = 11;
  assert.equal(scope.read({}), null);
  assert.equal(bind(), slot, "thumbnail outlives the listing");
  now = 86_400_000;
  assert.equal(bind(), undefined, "reuse does not extend expiry");
  bind(body.pages, body.cards);
  assert.equal(bind(undefined, undefined, "bob"), undefined);
  assert.equal(await scope.hasThumbnails("dark"), false);
  bind(body.pages, body.cards);
  const before = scope.revision();
  cache.clear();
  bind(body.pages, body.cards, "alice", before);
  assert.equal(bind(), undefined, "an in-flight reply cannot repopulate a cleared cache");
});

test("a stream with no usable frames leaves the next grid eligible to stream", async () => {
  const scope = new ListingCache().scope("alice");
  const body = await readCardStream(new Response(first));
  scope.write({}, body.pages, "alice", scope.revision(), body.cards);
  await settled(thumbnails.get(body.cards.a.image));
  assert.equal(await scope.hasThumbnails("dark"), false);
});

test("a reload reuses one day's rasters only after a fresh matching answer", async () => {
  let now = 100;
  const store = new LocalStore({ database: "shared-reload" });
  const device = new LibraryDeviceCache({ store, now: () => now });
  const reload = () => new ListingCache({ device, now: () => now });
  const alice = reload().scope("alice");
  const body = await readCardStream(new Response(Buffer.concat([first, image])));
  alice.write({}, body.pages, "alice", alice.revision(), body.cards);
  await settled(thumbnails.get(body.cards.a.image));
  await settled(thumbnails.get(body.cards.b.image));
  await Promise.resolve();
  now += 23 * 60 * 60_000;
  const cache = reload();
  const scope = cache.scope("alice");
  assert.equal(await cache.scope("bob").hasThumbnails("dark"), false);
  assert.equal(await scope.hasThumbnails("dark"), true);
  assert.equal(await scope.hasThumbnails("light"), false);
  assert.equal(scope.read({}), null);
  const recalled = await scope.device.read();
  assert.deepEqual(recalled.cards, []);
  assert.ok(recalled.rows.every((row) => row.held && !row.title));
  const bind = (rows, url = "a.webp") => {
    const fresh = { dark: url };
    scope.write({}, rows, "alice", scope.revision(), { a: { image: fresh } });
    return thumbnails.get(fresh)?.snapshot().src;
  };
  assert.equal(bind([]), undefined);
  assert.equal(bind(listing.pages, "new.webp"), undefined);
  assert.equal(bind(listing.pages), "data:image/webp;base64,YWJj");
  now += 60 * 60_000;
  assert.equal(bind(listing.pages), undefined);
  assert.equal(await reload().scope("alice").hasThumbnails("dark"), false);
  assert.equal((await device.keys()).length, 1, "only the rows remain");
});

test("forget, account switch and late completion cannot restore saved thumbnails", async () => {
  const device = new LibraryDeviceCache({ store: new LocalStore({ database: "shared-clear" }) });
  const cache = new ListingCache({ device });
  const scope = cache.scope("alice");
  for (const action of ["forget", "clear", "pending"]) {
    let stream;
    const body = await readCardStream(
      new Response(
        new ReadableStream({
          start(controller) {
            stream = controller;
            controller.enqueue(first);
          },
        }),
      ),
    );
    scope.write({}, body.pages, "alice", scope.revision(), body.cards);
    if (action === "pending") await cache.clearDevice();
    stream.enqueue(image);
    stream.close();
    await settled(thumbnails.get(body.cards.b.image));
    await Promise.resolve();
    if (action !== "pending") {
      assert.ok(await device.readThumbnails("alice"));
      if (action === "forget") cache.forget("a");
      else await cache.clearDevice();
    }
    assert.equal(await device.readThumbnails("alice"), undefined);
    assert.equal(await scope.hasThumbnails("dark"), false);
  }
});

test("bad thumbnail records cannot choose an external source or outlive a clock rollback", async () => {
  const store = new LocalStore({ database: "shared-bad" });
  const device = new LibraryDeviceCache({ store, now: () => 10 });
  const slot = { id: "a", theme: "dark", url: "a.webp", src: "data:image/webp;base64,YWJj" };
  const record = { principal: "alice", at: 5, images: [slot] };
  for (const change of [
    { principal: "bob" },
    { at: 11 },
    { images: Array(6).fill(slot) },
    ...["https://example.org", "data:image/svg+xml;base64,YWJj", slot.src + "a".repeat(90000)].map(
      (src) => ({ images: [{ ...slot, src }] }),
    ),
  ]) {
    await store.save(
      "library/thumbnails/v1/alice",
      new TextEncoder().encode(JSON.stringify({ ...record, ...change })),
    );
    assert.equal(await device.readThumbnails("alice"), undefined);
  }
});

test("a stalled thumbnail read cannot block a listing or install after a clear", async () => {
  const read = Promise.withResolvers();
  const cache = new ListingCache({ device: { readThumbnails: () => read.promise } });
  const scope = cache.scope("alice");
  assert.equal(await scope.hasThumbnails("dark"), false);
  cache.clear();
  const pending = scope.hasThumbnails("dark");
  cache.clear();
  read.resolve({
    age: 0,
    slots: [{ theme: "dark", store: { snapshot: () => ({ name: "ready" }) } }],
  });
  assert.equal(await pending, false);
});

test("only the dashboard and Shared with you can replace its thumbnails", () => {
  assert.equal(thumbnailView({}), true);
  assert.equal(thumbnailView({ access: "shared" }), true);
  for (const filter of [
    { access: "owned" },
    { query: "budget" },
    { projectId: "prj_00000000-0000-4000-8000-000000000001" },
  ])
    assert.equal(thumbnailView(filter), false);
});

test("the session and grid share one lookup, including a miss", async () => {
  let reads = 0;
  const cache = new ListingCache({
    device: {
      async readThumbnails() {
        reads++;
      },
    },
  });
  const scope = cache.scope("alice");
  void cache.prepareThumbnails("alice");
  assert.equal(await scope.hasThumbnails("dark"), false);
  assert.equal(await scope.hasThumbnails("light"), false);
  assert.equal(reads, 1);
});

test("a failed lookup leaves the grid eligible to stream", async () => {
  const cache = new ListingCache({
    device: {
      async readThumbnails() {
        throw Error("storage unavailable");
      },
    },
  });
  assert.equal(await cache.scope("alice").hasThumbnails("dark"), false);
});

test("a sign-out removes even a pending device write on the same store", async () => {
  const device = new LibraryDeviceCache({ store: new LocalStore({ database: "shared-inflight" }) });
  const body = await readCardStream(new Response(Buffer.concat([first, image])));
  const store = thumbnails.get(body.cards.a.image);
  await settled(store);
  const save = device.writeThumbnails(
    "alice",
    [{ id: "a", theme: "dark", url: "a.webp", store }],
    0,
  );
  await device.clear();
  await save;
  assert.deepEqual(await device.keys(), []);
});
