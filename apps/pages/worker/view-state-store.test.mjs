// Unit tests for the plain DO-backed ViewStateStore (`worker/view-state-store.ts`):
// bucketed O(live keys) storage, atomic commits, crash-safe bucket cleanup,
// unsupported format guards, lazy one-time migration from legacy Automerge
// `pages.state` documents, and purge cleanup.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { DocStore } from "../sync/doc-store.ts";
import { treeIdForDocument } from "../shared/automerge-url.ts";
import { stateDocumentId } from "../shared/document-ids.ts";
import { channelStateKey, viewStateKey } from "../shared/view-state.ts";
import { PlainByteStore } from "./plain-sync.ts";
import { Storage, pageId } from "./trash-fixture.mjs";
import {
  LEGACY_STATE_MARKER_KEY,
  VIEW_STATE_BUCKET_PREFIX,
  VIEW_STATE_META_KEY,
  VIEW_STATE_PREFIX,
  ViewStateStore,
  stateBucket,
} from "./view-state-store.ts";

const confettiMeta = {
  view_id: "confetti",
  view_revision: "1",
  state: { count: 0, label: "go" },
  persistence: {
    count: { scope: "shared", type: "number" },
    label: { scope: "channel", name: "confetti.label", type: "string", mode: "read-write" },
  },
  state_since: { count: 1, label: 1 },
};

test("stateBucket isolates per-view and per-channel keys", () => {
  assert.equal(stateBucket(viewStateKey("scatter", "root", "threshold", 1)), "v:scatter");
  assert.equal(stateBucket(channelStateKey("selection.run", 1)), "c:selection.run");
});

test("ViewStateStore stays O(live keys) across 500 rapid clicks with zero history growth", async () => {
  const storage = new Storage();
  storage.sync = async () => {};
  const store = new ViewStateStore(storage);

  for (let i = 1; i <= 500; i++) {
    const res = await store.mutate({
      req: { view_id: "confetti", patch: { count: i } },
      viewMeta: confettiMeta,
      channelRules: () => [],
    });
    assert.equal(res.changed, true);
    assert.equal(res.seq, i);
  }

  // Storage holds only `meta` + one view bucket, regardless of click count.
  const entries = await storage.list({ prefix: VIEW_STATE_PREFIX });
  assert.deepEqual([...entries.keys()].sort(), [
    `${VIEW_STATE_BUCKET_PREFIX}v:confetti`,
    VIEW_STATE_META_KEY,
  ]);
  assert.deepEqual(entries.get(VIEW_STATE_META_KEY), { format: 1, seq: 500 });
  assert.deepEqual(entries.get(`${VIEW_STATE_BUCKET_PREFIX}v:confetti`), {
    [viewStateKey("confetti", "root", "count", 1)]: "500",
  });

  // No-op write does not bump seq or rewrite storage.
  let puts = 0;
  const origPut = storage.put.bind(storage);
  storage.put = async (...args) => {
    puts++;
    return origPut(...args);
  };
  const noop = await store.mutate({
    req: { view_id: "confetti", patch: { count: 500 } },
    viewMeta: confettiMeta,
    channelRules: () => [],
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.seq, 500);
  assert.equal(puts, 0);
  storage.put = origPut;

  // Resetting the last key in a bucket deletes the bucket cleanly and survives reload.
  const reset = await store.mutate({
    req: { view_id: "confetti", reset: ["count"] },
    viewMeta: confettiMeta,
    channelRules: () => [],
  });
  assert.equal(reset.changed, true);
  assert.equal(reset.seq, 501);
  assert.equal(await storage.get(`${VIEW_STATE_BUCKET_PREFIX}v:confetti`), undefined);

  const reloaded = new ViewStateStore(storage);
  await reloaded.load(pageId);
  assert.equal(reloaded.seq, 501);
  assert.deepEqual(reloaded.snapshot()?.values, {});
});

test("ViewStateStore reloads from storage after an ambiguous sync() failure so seq never reuses a committed value", async () => {
  const storage = new Storage();
  let fail = "put";
  const origPut = storage.put.bind(storage);
  storage.put = async (...args) => {
    if (fail === "put") throw new Error("put boom");
    return origPut(...args);
  };
  storage.sync = async () => {
    if (fail === "sync") throw new Error("sync boom");
  };

  const store = new ViewStateStore(storage);
  await assert.rejects(
    store.mutate({
      req: { view_id: "confetti", patch: { count: 1 } },
      viewMeta: confettiMeta,
      channelRules: () => [],
    }),
    /put boom/,
  );
  assert.equal(store.seq, 0);
  assert.equal(store.snapshot(), undefined);

  // put() succeeds (writes seq 1, count 1 to storage) then sync() throws.
  fail = "sync";
  await assert.rejects(
    store.mutate({
      req: { view_id: "confetti", patch: { count: 1 } },
      viewMeta: confettiMeta,
      channelRules: () => [],
    }),
    /sync boom/,
  );
  assert.equal(store.seq, 0);

  // Next mutate reloads seq 1 from storage first and commits seq 2 (never reusing seq 1).
  fail = "";
  const ok = await store.mutate({
    req: { view_id: "confetti", patch: { count: 2 } },
    viewMeta: confettiMeta,
    channelRules: () => [],
  });
  assert.equal(ok.seq, 2);
  assert.equal(store.snapshot()?.values[viewStateKey("confetti", "root", "count", 1)], "2");
});

test("ViewStateStore batches migration over > 128 buckets and replays pending legacy journal intents", async () => {
  const storage = new Storage();
  storage.sync = async () => {};
  const origPut = storage.put.bind(storage);
  // Enforce Cloudflare Durable Object's 128-key per-put limit in the test fixture.
  storage.put = async (keyOrMap, value) => {
    if (keyOrMap && typeof keyOrMap === "object") {
      const count = Object.keys(keyOrMap).length;
      if (count > 128) throw new Error(`DO put limit exceeded: ${count} > 128`);
    }
    return origPut(keyOrMap, value);
  };

  let legacyDoc = A.change(A.init({ actor: "aa".repeat(16) }), { time: 0 }, (d) => {
    d.format = 1;
    d.seq = 0;
    d.values = {};
  });
  legacyDoc = A.change(legacyDoc, (d) => {
    for (let i = 0; i < 140; i++) {
      d.values[channelStateKey(`ch${i}`, 1)] = new A.ImmutableString(String(i));
    }
  });
  const pendingAfter = A.change(A.clone(legacyDoc), (d) => {
    d.values[channelStateKey("pending_ch", 1)] = new A.ImmutableString('"recovered"');
  });
  const pendingChanges = A.getChanges(legacyDoc, pendingAfter);
  const pendingHeads = A.getHeads(pendingAfter);

  const treeId = treeIdForDocument(await stateDocumentId(pageId));
  const docStore = new DocStore(new PlainByteStore(storage));
  await docStore.compact(treeId, A.save(legacyDoc), A.getHeads(legacyDoc));
  await origPut(LEGACY_STATE_MARKER_KEY, { format: 1 });
  const journalKey = "host/operation/test-pending-state-intent";
  await origPut(journalKey, {
    pending: true,
    doc: "state",
    fingerprint: "fp-1",
    recordedAt: Date.now(),
    changes: pendingChanges,
    heads: pendingHeads,
    receipt: { page_id: pageId, result: { edits: [{ op: "set_view_state", changed: true }] } },
  });
  A.free(legacyDoc);
  A.free(pendingAfter);

  const store = new ViewStateStore(storage);
  await store.load(pageId, { editable: true });
  assert.equal(store.snapshot()?.values[channelStateKey("ch0", 1)], "0");
  assert.equal(store.snapshot()?.values[channelStateKey("ch139", 1)], "139");
  assert.equal(store.snapshot()?.values[channelStateKey("pending_ch", 1)], '"recovered"');
  assert.equal(await storage.get(LEGACY_STATE_MARKER_KEY), undefined);
  const completed = await storage.get(journalKey);
  assert.equal(completed.pending, false);
  assert.equal(completed.changes, undefined);
});

test("ViewStateStore tolerates corrupt legacy state on boot, refuses writes, and still purges cleanly", async (t) => {
  t.mock.method(console, "error", () => {});
  const storage = new Storage();
  storage.sync = async () => {};
  const treeId = treeIdForDocument(await stateDocumentId(pageId));
  // Write corrupt manifest bytes so DocStore.read throws on boot.
  await new PlainByteStore(storage).saveMany([
    [`sync/${treeId}/m2`, new Uint8Array([0xff, 0x00, 0x42])],
  ]);
  await storage.put(LEGACY_STATE_MARKER_KEY, { format: 1 });

  const store = new ViewStateStore(storage);
  await store.load(pageId, { editable: true });
  assert.equal(store.snapshot(), undefined);
  assert.throws(() => store.assertWritable(), /Legacy view state could not be loaded/);
  // Legacy marker stays intact until repair or purge.
  assert.deepEqual(await storage.get(LEGACY_STATE_MARKER_KEY), { format: 1 });

  // Purge succeeds without throwing and removes the legacy marker.
  await store.purge(pageId);
  assert.equal(await storage.get(LEGACY_STATE_MARKER_KEY), undefined);
});

test("ViewStateStore completes deferred legacy migration and journal entries when an uneditable boot later mutates", async () => {
  const storage = new Storage();
  storage.sync = async () => {};
  const kCount = viewStateKey("confetti", "root", "count", 1);
  let legacyDoc = A.change(A.init({ actor: "aa".repeat(16) }), { time: 0 }, (d) => {
    d.format = 1;
    d.seq = 0;
    d.values = {};
  });
  const pendingAfter = A.change(A.clone(legacyDoc), (d) => {
    d.values[kCount] = new A.ImmutableString("10");
  });
  const treeId = treeIdForDocument(await stateDocumentId(pageId));
  const docStore = new DocStore(new PlainByteStore(storage));
  await docStore.compact(treeId, A.save(legacyDoc), A.getHeads(legacyDoc));
  await storage.put(LEGACY_STATE_MARKER_KEY, { format: 1 });
  const journalKey = "host/operation/deferred-legacy-intent";
  await storage.put(journalKey, {
    pending: true,
    doc: "state",
    fingerprint: "fp-deferred",
    recordedAt: Date.now(),
    changes: A.getChanges(legacyDoc, pendingAfter),
    heads: A.getHeads(pendingAfter),
    receipt: { page_id: pageId, result: { edits: [{ op: "set_view_state", changed: true }] } },
  });
  A.free(legacyDoc);
  A.free(pendingAfter);

  // Read-only boot (e.g. Page in Trash) loads legacy state into memory without writing storage.
  const store = new ViewStateStore(storage);
  await store.load(pageId, { editable: false });
  assert.equal(store.snapshot()?.values[kCount], "10");
  assert.equal(await storage.get(VIEW_STATE_META_KEY), undefined);

  // Later mutation after restore persists migration AND completes the legacy journal entry first.
  const res = await store.mutate({
    req: { view_id: "confetti", patch: { count: 11 } },
    viewMeta: confettiMeta,
    channelRules: () => [],
  });
  assert.equal(res.seq, 2);
  assert.equal(await storage.get(LEGACY_STATE_MARKER_KEY), undefined);
  const completed = await storage.get(journalKey);
  assert.equal(completed.pending, false);
  assert.equal(completed.changes, undefined);
});

test("ViewStateStore lazily migrates a legacy Automerge pages.state document once and removes old chunks", async () => {
  const storage = new Storage();
  storage.sync = async () => {};
  const kCount = viewStateKey("confetti", "root", "count", 1);
  const kLabel = channelStateKey("confetti.label", 1);

  // Seed legacy Automerge `pages.state` doc under `plain/` + `host/state` marker.
  let legacyDoc = A.change(A.init({ actor: "aa".repeat(16) }), { time: 0 }, (d) => {
    d.format = 1;
    d.seq = 0;
    d.values = {};
  });
  legacyDoc = A.change(legacyDoc, (d) => {
    d.values[kCount] = new A.ImmutableString("42");
    d.values[kLabel] = new A.ImmutableString('"boom"');
  });
  const treeId = treeIdForDocument(await stateDocumentId(pageId));
  const docStore = new DocStore(new PlainByteStore(storage));
  await docStore.compact(treeId, A.save(legacyDoc), A.getHeads(legacyDoc));
  await storage.put(LEGACY_STATE_MARKER_KEY, { format: 1 });
  A.free(legacyDoc);

  // First boot migrates legacy doc into `host/view-state/*` and deletes old data.
  const store = new ViewStateStore(storage);
  await store.load(pageId, { editable: true });
  assert.equal(store.seq, 1);
  assert.deepEqual(store.snapshot()?.values, { [kCount]: "42", [kLabel]: '"boom"' });
  assert.equal(await storage.get(LEGACY_STATE_MARKER_KEY), undefined);
  assert.equal(
    await new DocStore(new PlainByteStore(storage)).read(treeId),
    null,
    "legacy Automerge state chunks removed",
  );

  // Second boot reads straight from plain buckets.
  const second = new ViewStateStore(storage);
  await second.load(pageId, { editable: true });
  assert.equal(second.seq, 1);
  assert.deepEqual(second.snapshot()?.values, { [kCount]: "42", [kLabel]: '"boom"' });

  // Purge clears all plain view-state keys.
  await second.purge(pageId);
  assert.equal((await storage.list({ prefix: VIEW_STATE_PREFIX })).size, 0);
  assert.equal(second.snapshot(), undefined);
});

test("ViewStateStore skips unsupported format on boot and refuses writes", async () => {
  const storage = new Storage();
  storage.sync = async () => {};
  await storage.put(VIEW_STATE_META_KEY, { format: 99, seq: 3 });

  const store = new ViewStateStore(storage);
  await store.load(pageId);
  assert.equal(store.unsupportedFormat, 99);
  assert.equal(store.snapshot(), undefined);
  assert.throws(() => store.assertWritable(), /Unsupported view state format 99/);
  await assert.rejects(
    store.mutate({
      req: { view_id: "confetti", patch: { count: 1 } },
      viewMeta: confettiMeta,
      channelRules: () => [],
    }),
    /Unsupported view state format 99/,
  );
  assert.deepEqual(await storage.get(VIEW_STATE_META_KEY), { format: 99, seq: 3 });
});

test("ViewStateStore.mutateBatch merges sequential sets/deletes and rolls back on failure", async () => {
  const storage = new Storage();
  storage.sync = async () => {};
  const store = new ViewStateStore(storage);
  const kA = channelStateKey("ch.a", 1);
  const kB = channelStateKey("ch.b", 1);

  // Set then delete a previously absent key -> net no-op, seq stays 0.
  const noop = await store.mutateBatch({
    items: [
      { req: { channel: "ch.a", patch: { value: "tmp" } }, viewMeta: undefined },
      { req: { channel: "ch.a", reset: ["value"] }, viewMeta: undefined },
    ],
    channelRules: () => [],
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.seq, 0);
  assert.deepEqual(noop.sets, {});
  assert.deepEqual(noop.deletes, []);

  // Seed both channels in one batch.
  const seeded = await store.mutateBatch({
    items: [
      { req: { channel: "ch.a", patch: { value: "v1" } }, viewMeta: undefined },
      { req: { channel: "ch.b", patch: { value: "v2" } }, viewMeta: undefined },
    ],
    channelRules: () => [],
  });
  assert.equal(seeded.changed, true);
  assert.equal(seeded.seq, 1);

  // Delete then set ch.a (lands in sets, not deletes); set then delete ch.b (lands in deletes, not sets).
  const merged = await store.mutateBatch({
    items: [
      { req: { channel: "ch.a", reset: ["value"] }, viewMeta: undefined },
      { req: { channel: "ch.a", patch: { value: "v3" } }, viewMeta: undefined },
      { req: { channel: "ch.b", patch: { value: "v4" } }, viewMeta: undefined },
      { req: { channel: "ch.b", reset: ["value"] }, viewMeta: undefined },
    ],
    channelRules: () => [],
  });
  assert.equal(merged.changed, true);
  assert.equal(merged.seq, 2);
  assert.deepEqual(merged.sets, { [kA]: '"v3"' });
  assert.deepEqual(merged.deletes, [kB]);
  assert.deepEqual(store.snapshot()?.values, { [kA]: '"v3"' });

  // Second op fails expected -> first op is not applied and seq stays 2.
  await assert.rejects(
    store.mutateBatch({
      items: [
        { req: { channel: "ch.b", patch: { value: "new" } }, viewMeta: undefined },
        {
          req: { channel: "ch.a", patch: { value: "v9" }, expected: { value: "wrong" } },
          viewMeta: undefined,
        },
      ],
      channelRules: () => [],
    }),
    /changed before this write/,
  );
  assert.equal(store.seq, 2);
  assert.deepEqual(store.snapshot()?.values, { [kA]: '"v3"' });
});
