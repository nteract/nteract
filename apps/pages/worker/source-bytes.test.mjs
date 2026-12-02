import assert from "node:assert/strict";
import test from "node:test";
import { imageAssetKey } from "./image-assets.ts";
import { SourceBytesCache } from "./source-bytes.ts";

const PAGE_ID = "page-cache-test";
const enc = (text) => new TextEncoder().encode(text);

function fakeBucket(entries = {}) {
  const objects = new Map(
    Object.entries(entries).map(([assetId, text]) => [
      imageAssetKey(PAGE_ID, assetId),
      typeof text === "string" ? enc(text) : text,
    ]),
  );
  const calls = [];
  return {
    calls,
    objects,
    bucket: {
      head: async () => null,
      put: async () => null,
      delete: async () => {},
      list: async () => ({ objects: [], truncated: false }),
      get: async (key, options) => {
        calls.push({ key, range: options?.range });
        const bytes = objects.get(key);
        if (!bytes) return null;
        const { offset = 0, length = bytes.byteLength } = options?.range ?? {};
        const slice = bytes.subarray(offset, offset + length);
        return {
          size: bytes.byteLength,
          arrayBuffer: async () =>
            slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
          text: async () => new TextDecoder("utf-8").decode(slice),
        };
      },
    },
  };
}

test("SourceBytesCache serves warmed and read-through text from memory without repeating R2 reads", async () => {
  const assetA = "a".repeat(64);
  const assetB = "b".repeat(64);
  const { bucket, calls } = fakeBucket({
    [assetA]: "col1,col2\n1,2\n",
    [assetB]: "hello world from R2",
  });
  const cache = new SourceBytesCache({ bucket, pageId: PAGE_ID });

  // Warmed on write: zero R2 hops.
  cache.put(assetA, enc("col1,col2\n1,2\n"));
  assert.deepEqual(await cache.readText(assetA, 1024), {
    text: "col1,col2\n1,2\n",
    truncated: false,
  });
  assert.deepEqual(await cache.readText(assetA, 4), {
    text: "col1",
    truncated: true,
  });
  assert.equal(calls.length, 0);

  // Cold read fetches once from R2; subsequent reads hit memory.
  assert.deepEqual(await cache.readText(assetB, 1024), {
    text: "hello world from R2",
    truncated: false,
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].range, { offset: 0, length: 1025 });
  assert.deepEqual(await cache.readText(assetB, 1024), {
    text: "hello world from R2",
    truncated: false,
  });
  assert.equal(calls.length, 1);
});

test("SourceBytesCache upgrades a truncated prefix when a later read asks for a larger limit", async () => {
  const asset = "c".repeat(64);
  const { bucket, calls } = fakeBucket({ [asset]: "0123456789abcdefghij" }); // 20 bytes
  const cache = new SourceBytesCache({ bucket, pageId: PAGE_ID });

  // First read caches 5-byte prefix (totalSize 20).
  assert.deepEqual(await cache.readText(asset, 5), { text: "01234", truncated: true });
  assert.equal(calls.length, 1);

  // Smaller read serves from cached prefix (0 R2 hops).
  assert.deepEqual(await cache.readText(asset, 3), { text: "012", truncated: true });
  assert.equal(calls.length, 1);

  // Larger read misses, upgrades cached prefix to 12 bytes.
  assert.deepEqual(await cache.readText(asset, 12), { text: "0123456789ab", truncated: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].range, { offset: 0, length: 13 });

  // Full read upgrades to complete entry; subsequent reads of any size hit memory.
  assert.deepEqual(await cache.readText(asset, 64), {
    text: "0123456789abcdefghij",
    truncated: false,
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(await cache.readText(asset, 1024), {
    text: "0123456789abcdefghij",
    truncated: false,
  });
  assert.equal(calls.length, 3);

  // Repeated warm read at a mid-character UTF-8 cut boundary hits cache and emits no U+FFFD.
  const euro = "7".repeat(64);
  const { bucket: euroBucket, calls: euroCalls } = fakeBucket({ [euro]: "ab€cd" });
  const euroCache = new SourceBytesCache({ bucket: euroBucket, pageId: PAGE_ID });
  assert.deepEqual(await euroCache.readText(euro, 3), { text: "ab", truncated: true });
  assert.equal(euroCalls.length, 1);
  assert.deepEqual(await euroCache.readText(euro, 3), { text: "ab", truncated: true });
  assert.equal(euroCalls.length, 1);
});

test("SourceBytesCache evicts LRU entries by byte budget and skips entries over maxEntryBytes", async () => {
  const a = "1".repeat(64);
  const b = "2".repeat(64);
  const c = "3".repeat(64);
  const huge = "4".repeat(64);
  const { bucket, calls } = fakeBucket({
    [a]: "aaaaa",
    [b]: "bbbbb",
    [c]: "ccccc",
    [huge]: "x".repeat(20),
  });
  const cache = new SourceBytesCache({
    bucket,
    pageId: PAGE_ID,
    maxBytes: 10,
    maxEntryBytes: 8,
  });

  cache.put(a, enc("aaaaa"));
  cache.put(b, enc("bbbbb"));
  assert.equal(cache.byteSize, 10);
  // Touch `a` so `b` becomes LRU.
  assert.deepEqual(await cache.readText(a, 10), { text: "aaaaa", truncated: false });
  assert.equal(calls.length, 0);

  // Adding `c` evicts `b`, keeping `a` and `c`.
  cache.put(c, enc("ccccc"));
  assert.equal(cache.size, 2);
  assert.equal(cache.byteSize, 10);
  assert.deepEqual(await cache.readText(a, 10), { text: "aaaaa", truncated: false });
  assert.deepEqual(await cache.readText(c, 10), { text: "ccccc", truncated: false });
  assert.equal(calls.length, 0);
  // Reading `b` misses and hits R2.
  assert.deepEqual(await cache.readText(b, 10), { text: "bbbbb", truncated: false });
  assert.equal(calls.length, 1);

  // Oversized entry is never cached and does not evict existing entries.
  const beforeSize = cache.byteSize;
  assert.deepEqual(await cache.readText(huge, 20), { text: "x".repeat(20), truncated: false });
  assert.equal(cache.byteSize, beforeSize);
});

test("SourceBytesCache shares complete entries with readModuleObject and warms on module miss", async () => {
  const modA = "d".repeat(64);
  const modB = "e".repeat(64);
  const { bucket, calls } = fakeBucket({
    [modA]: "export const a = 1;",
    [modB]: "export const b = 2;",
  });
  const cache = new SourceBytesCache({ bucket, pageId: PAGE_ID });

  // Warmed via put -> readModuleObject hits memory with 0 R2 reads.
  cache.put(modA, enc("export const a = 1;"));
  const objA = await cache.readModuleObject(modA);
  assert.equal(objA?.size, 19);
  assert.equal(await objA?.text(), "export const a = 1;");
  assert.equal(calls.length, 0);

  // Module miss reads R2 once, warms cache, and subsequent readText/readModuleObject hit memory.
  const objB = await cache.readModuleObject(modB);
  assert.equal(calls.length, 1);
  assert.equal(await objB?.text(), "export const b = 2;");
  assert.deepEqual(await cache.readText(modB, 1024), {
    text: "export const b = 2;",
    truncated: false,
  });
  const objB2 = await cache.readModuleObject(modB);
  assert.equal(await objB2?.text(), "export const b = 2;");
  assert.equal(calls.length, 1);

  // Truncated prefix does not satisfy readModuleObject; falls through to R2 and upgrades to complete.
  const modC = "f".repeat(64);
  const { bucket: b2, calls: c2 } = fakeBucket({ [modC]: "export function render() {}" });
  const cache2 = new SourceBytesCache({ bucket: b2, pageId: PAGE_ID });
  await cache2.readText(modC, 6);
  assert.equal(c2.length, 1);
  const objC = await cache2.readModuleObject(modC);
  assert.equal(c2.length, 2);
  assert.equal(await objC?.text(), "export function render() {}");
  await cache2.readModuleObject(modC);
  assert.equal(c2.length, 2);
});

test("SourceBytesCache.close drops memory and prevents later or in-flight reads from repopulating", async () => {
  const asset = "9".repeat(64);
  let releaseGet;
  const gate = new Promise((resolve) => {
    releaseGet = resolve;
  });
  const bucket = {
    head: async () => null,
    put: async () => null,
    delete: async () => {},
    list: async () => ({ objects: [], truncated: false }),
    get: async () => {
      await gate;
      const bytes = enc("late bytes");
      return { size: bytes.byteLength, arrayBuffer: async () => bytes.buffer };
    },
  };
  const cache = new SourceBytesCache({ bucket, pageId: PAGE_ID });
  cache.put("0".repeat(64), enc("warm"));
  assert.equal(cache.size, 1);

  const pending = cache.readText(asset, 100);
  cache.close();
  assert.equal(cache.size, 0);
  assert.equal(cache.byteSize, 0);

  releaseGet();
  assert.equal(await pending, null);
  cache.put(asset, enc("after close"));
  assert.equal(cache.size, 0);
  assert.equal(await cache.readText(asset, 100), null);
  assert.equal(await cache.readModuleObject(asset), null);
});
