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
