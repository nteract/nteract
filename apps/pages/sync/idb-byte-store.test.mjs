import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { SyncClient } from "./client.mjs";
import { DocStore } from "./doc-store.mjs";
import { IdbByteStore } from "./idb-byte-store.mjs";
import { newId } from "./test-helpers.mjs";

test("the IndexedDB byte store round-trips, lists by prefix and removes", async () => {
  const store = new IdbByteStore(`t-${newId()}`);
  await store.saveMany([
    ["sync/a/m", new Uint8Array([1])],
    ["sync/a/o/1/0", new Uint8Array([2, 3])],
    ["other", new Uint8Array([4])],
  ]);
  assert.deepEqual(await store.load("sync/a/o/1/0"), new Uint8Array([2, 3]));
  assert.deepEqual(await store.list("sync/"), ["sync/a/m", "sync/a/o/1/0"]);
  await store.remove("sync/a/m");
  assert.equal(await store.load("sync/a/m"), undefined);
  await store.destroy();
});

test("a sync client over IndexedDB reopens its document", async () => {
  const name = `t-${newId()}`;
  const id = newId();
  const doc = A.change(A.from({ n: 1 }), (d) => (d.n = 2));
  const first = await SyncClient.load({
    store: new DocStore(new IdbByteStore(name)),
  });
  for (const blob of A.getAllChanges(doc)) {
    await first.store(id, blob);
  }
  await first.close();
  const second = await SyncClient.load({
    store: new DocStore(new IdbByteStore(name)),
  });
  assert.equal(second.doc(id).n, 2);
  await second.close();
});

test("a failed IndexedDB open does not poison subsequent reads or writes", async () => {
  const store = new IdbByteStore(`t-${newId()}`);
  const originalOpen = indexedDB.open.bind(indexedDB);
  let attempts = 0;
  indexedDB.open = (...args) => {
    attempts++;
    if (attempts === 1) {
      const request = /** @type {IDBOpenDBRequest} */ (
        /** @type {unknown} */ ({
          error: new Error("transient open failure"),
          onerror: null,
          onsuccess: null,
          onupgradeneeded: null,
          onblocked: null,
        })
      );
      queueMicrotask(() => request.onerror?.(/** @type {Event} */ ({})));
      return request;
    }
    return originalOpen(...args);
  };
  try {
    await assert.rejects(() => store.load("k"), /transient open failure/);
    await store.saveMany([["k", new Uint8Array([7])]]);
    assert.deepEqual(await store.load("k"), new Uint8Array([7]));
  } finally {
    indexedDB.open = originalOpen;
    await store.destroy();
  }
});

test("a late onsuccess after onblocked closes the orphaned database handle and close() is not clobbered", async () => {
  const store = new IdbByteStore(`t-${newId()}`);
  const originalOpen = indexedDB.open.bind(indexedDB);
  let attempts = 0;
  let closedOrphan = false;
  let lateRequest;
  let firstErrorReject;
  indexedDB.open = (...args) => {
    attempts++;
    if (attempts === 1) {
      lateRequest = /** @type {IDBOpenDBRequest} */ (
        /** @type {unknown} */ ({
          result: {
            close: () => {
              closedOrphan = true;
            },
          },
          onerror: null,
          onsuccess: null,
          onupgradeneeded: null,
          onblocked: null,
        })
      );
      queueMicrotask(() => lateRequest.onblocked?.(/** @type {Event} */ ({})));
      return lateRequest;
    }
    if (attempts === 2) {
      const pending = /** @type {IDBOpenDBRequest} */ (
        /** @type {unknown} */ ({
          error: new Error("stale open failed"),
          onerror: null,
          onsuccess: null,
          onupgradeneeded: null,
          onblocked: null,
        })
      );
      firstErrorReject = () => pending.onerror?.(/** @type {Event} */ ({}));
      return pending;
    }
    return originalOpen(...args);
  };
  try {
    await assert.rejects(() => store.load("k"), /IndexedDB open blocked/);
    lateRequest.onsuccess?.(/** @type {Event} */ ({}));
    assert.equal(closedOrphan, true);

    const staleRead = store.load("k");
    const closing = store.close();
    const liveWrite = store.saveMany([["k", new Uint8Array([9])]]);
    firstErrorReject();
    await assert.rejects(() => staleRead, /stale open failed/);
    await closing;
    await liveWrite;
    assert.deepEqual(await store.load("k"), new Uint8Array([9]));
  } finally {
    indexedDB.open = originalOpen;
    await store.destroy();
  }
});
