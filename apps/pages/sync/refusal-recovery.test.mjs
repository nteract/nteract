import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { concat, DocStore, MemoryByteStore } from "./doc-store.ts";
import { Refusal } from "./host.ts";
import { browser, host, newId, raw, reconnect, until, urlOf } from "./test-helpers.mjs";
import { encodeFrame } from "./wire.ts";

const history = (doc) =>
  A.getAllChanges(doc)
    .map((c) => A.decodeChange(c).hash)
    .sort();

async function fixture(
  t,
  { trusted = false, policy, syncTimeoutMs = 1000, syncTimer, onRefusal } = {},
) {
  const bytes = new MemoryByteStore();
  const h = await host({ bytes, policy });
  const id = newId();
  const base = A.change(A.init({ actor: "aa".repeat(16) }), { time: 0 }, (d) => {
    d.n = 0;
  });
  await h.seed(id, "page", base);
  const client = await browser(
    h,
    { trusted, principal: "account:a" },
    {
      scheduleLocalSync: (_id, start) => start(),
      syncTimeoutMs,
      syncTimer,
      onRefusal,
    },
  );
  t.after(() => client.repo.shutdown());
  const handle = await client.repo.find(urlOf(id));
  assert.equal((await client.backend.synchronizeTree(id)).outcome, "complete");
  await client.backend.flush();
  return { bytes, h, id, base, client, handle };
}

for (const trusted of [false, true])
  for (const committed of [false, true])
    for (const peerDelivery of [false, true])
      test(
        `io refusal recovery: trusted=${trusted}, committed=${committed}, peer=${peerDelivery}`,
        { timeout: 5000 },
        async (t) => {
          const { bytes, h, id, base, client, handle } = await fixture(t, { trusted });
          const save = bytes.saveMany.bind(bytes);
          bytes.saveMany = async (entries) => {
            if (committed) await save(entries);
            throw Error("injected append rejection");
          };
          t.after(() => {
            bytes.saveMany = save;
          });
          await handle.update((doc) =>
            A.change(doc, (d) => {
              d.n = 1;
            }),
          );
          const edited = A.clone(handle.doc());
          t.after(() => A.free(edited));
          const failed = await client.backend.synchronizeTree(id);
          assert.equal(failed.outcome, "failed");
          assert.equal(failed.peers[0].outcome, "failed");
          assert.equal(client.conn.closed, false, "io refusal leaves the connection open");
          const offered = [];
          client.link.host.onMessage((frame) => {
            if (frame.m) offered.push(A.decodeSyncMessage(frame.m));
          });
          bytes.saveMany = save;
          let expected = edited;
          if (peerDelivery) {
            const peer = raw(h, { principal: "account:b", role: "editor" });
            t.after(() => peer.link.client.close());
            const other = A.change(A.clone(base), (d) => {
              d.peer = "survived";
            });
            const helloDoc = A.init();
            const message = A.decodeSyncMessage(
              A.generateSyncMessage(helloDoc, A.initSyncState())[1],
            );
            A.free(helloDoc);
            message.changes = [A.getLastLocalChange(other)];
            peer.link.client.send({ t: "sync", doc: id, m: A.encodeSyncMessage(message), r: 1 });
            await until(() => peer.frames.some((f) => f.r === 1));
            assert.equal(peer.frames.find((f) => f.r === 1).t, "sync");
            expected = A.merge(A.clone(edited), other);
            A.free(other);
            t.after(() => A.free(expected));
          }
          assert.equal((await client.backend.synchronizeTree(id)).outcome, "complete");
          if (!peerDelivery) assert.deepEqual(offered[0].have[0].lastSync, A.getHeads(base));
          assert.deepEqual((await h.durableHeads(id)).sort(), A.getHeads(expected).sort());
          // A new host loads only durable bytes, not cached documents or manifests.
          const reopened = await host({ bytes });
          reopened.register(id);
          const restored = await reopened.document(id);
          assert.deepEqual(restored, expected);
          assert.deepEqual(A.getHeads(restored).sort(), A.getHeads(expected).sort());
          assert.deepEqual(history(restored), history(expected));
        },
      );

test(
  "a repeated non-fatal policy refusal ends each round without spinning or saving sync state",
  { timeout: 5000 },
  async (t) => {
    // The round timeout never fires here, so each round ends on the host's
    // refusal however slowly the frames travel. The set holds the timers a
    // round left armed.
    const timers = new Set();
    const syncTimer = {
      set: (fire) => {
        const timer = { fire };
        timers.add(timer);
        return timer;
      },
      clear: (timer) => timers.delete(timer),
    };
    const { h, id, client, handle } = await fixture(t, {
      syncTimer,
      policy: {
        admit() {
          throw new Refusal("history_capacity", "History is full");
        },
      },
    });
    const store = new DocStore(client.bytes);
    const saved = await store.syncState(id);
    assert.ok(saved);
    const frames = [];
    client.link.client.onMessage((frame) => {
      if (frame.t === "refused") frames.push(frame);
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = client.link.stats.framesAToB;
      if (attempt !== 1)
        await handle.update((doc) =>
          A.change(doc, (d) => {
            d.n++;
          }),
        );
      const result = await client.backend.synchronizeTree(id);
      assert.equal(result.outcome, "failed");
      assert.equal(result.peers[0].outcome, "failed");
      assert.equal(frames.length, attempt + 1);
      assert.equal(frames.at(-1).code, "history_capacity");
      assert.equal(frames.at(-1).fatal, false);
      const sent = client.link.stats.framesAToB;
      assert.ok(sent - before <= 3, "one bounded handshake per explicit attempt");
      const received = client.link.stats.framesBToA;
      // The refused round disarmed its timer, and nothing retries on its own.
      assert.equal(timers.size, 0);
      await delay(150);
      assert.equal(client.link.stats.framesAToB, sent);
      assert.equal(client.link.stats.framesBToA, received);
      await client.backend.flush();
      assert.deepEqual(await store.syncState(id), saved, "failed rounds do not persist a reset");
    }
    assert.equal(client.conn.closed, false);
    assert.equal((await h.document(id)).n, 0);
  },
);

test("sync-state serialization preserves shared heads and bounds the first retry to missing history", (t) => {
  let base = A.from({ n: 0 }, { actor: "aa".repeat(16) });
  for (let n = 1; n < 800; n++)
    base = A.change(base, (d) => {
      d.n = n;
    });
  const heads = A.getHeads(base);
  const edited = A.change(A.clone(base, { actor: "bb".repeat(16) }), (d) => {
    d.n = 800;
  });
  const hash = A.getHeads(edited)[0];
  let state = {
    ...A.initSyncState(),
    sharedHeads: heads,
    theirHeads: heads,
    theirNeed: [],
    theirHave: [{ lastSync: heads, bloom: new Uint8Array() }],
    haveResponded: true,
  };
  [state] = A.generateSyncMessage(edited, state);
  assert.equal(state.sentHashes[hash], true);
  assert.equal(state.inFlight, true);
  const reset = A.decodeSyncState(A.encodeSyncState(state));
  assert.deepEqual(reset.sharedHeads, heads);
  assert.deepEqual(reset.sentHashes, {});
  assert.equal(reset.inFlight, false);
  assert.equal(reset.theirHeads, null);
  const measure = (start) => {
    let local = start;
    let sender = A.clone(edited);
    // The host retains its settled pre-refusal state; only the sender resets.
    let remote = {
      ...A.initSyncState(),
      sharedHeads: heads,
      lastSentHeads: heads,
      theirHeads: heads,
      theirNeed: [],
      theirHave: [{ lastSync: heads, bloom: new Uint8Array() }],
      haveResponded: true,
    };
    let doc = A.clone(base);
    const messages = [];
    let bytes = 0;
    for (let r = 1; r < 10; r++) {
      let message;
      [local, message] = A.generateSyncMessage(sender, local);
      if (!message) break;
      messages.push(A.decodeSyncMessage(message));
      bytes += encodeFrame({ t: "sync", doc: "01".repeat(16), m: message, r }).byteLength;
      [doc, remote] = A.receiveSyncMessage(doc, remote, message);
      [remote, message] = A.generateSyncMessage(doc, remote);
      bytes += encodeFrame({
        t: "sync",
        doc: "01".repeat(16),
        m: message,
        r,
        has: true,
        heads: A.getHeads(doc),
      }).byteLength;
      if (message) [sender, local] = A.receiveSyncMessage(sender, local, message);
    }
    assert.ok(A.hasHeads(doc, [hash]));
    const changes = messages.flatMap((m) => m.changes);
    assert.deepEqual(
      changes.map((c) => A.decodeChange(c).hash),
      [hash],
    );
    A.free(doc);
    A.free(sender);
    return { bytes, messages };
  };
  const before = measure(A.initSyncState());
  const after = measure(reset);
  assert.deepEqual(after.messages[0].have[0].lastSync, heads);
  assert.ok(
    after.messages[0].have[0].bloom.byteLength < before.messages[0].have[0].bloom.byteLength,
  );
  assert.ok(after.bytes < before.bytes);
  t.diagnostic(
    JSON.stringify({
      historyChanges: 800,
      beforeBytes: before.bytes,
      afterBytes: after.bytes,
      beforeBloom: before.messages[0].have[0].bloom.byteLength,
      afterBloom: after.messages[0].have[0].bloom.byteLength,
    }),
  );
  A.free(edited);
  A.free(base);
});

test(
  "reconnecting re-offers an edit whose refusal was lost on the closed socket",
  { timeout: 5000 },
  async (t) => {
    let entered, release;
    const entering = new Promise((resolve) => {
      entered = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const { h, id, client, handle } = await fixture(t, {
      policy: {
        async admit(_conn, _doc, _live, _fresh, preview) {
          entered();
          await gate;
          return preview;
        },
      },
    });
    t.after(release);
    await handle.update((doc) =>
      A.change(doc, (d) => {
        d.n = 1;
      }),
    );
    const heads = A.getHeads(handle.doc());
    await entering;
    client.link.client.close();
    await until(() => client.conn.closed);
    release();
    await h.durableHeads(id);
    reconnect(client, h);
    assert.equal((await client.backend.synchronizeTree(id)).outcome, "complete");
    assert.deepEqual(await h.durableHeads(id), heads);
  },
);

for (const code of [
  "actor_claimed",
  "history_capacity",
  "history_capacity_then_accept",
  "malformed_change",
  "invalid_block",
  "invalid_principal",
  "merge_conflict",
  "outdated_form",
  "request_rejected",
  "schema_unsupported",
  "unsupported_feature",
  "io",
  "closed",
  "missing_dependencies",
  "converting",
])
  test(
    `incoming host changes after ${code} are acknowledged without a retry storm`,
    { timeout: 5000 },
    async (t) => {
      let refusals = 0;
      const acceptsOnReconnect = code === "history_capacity_then_accept";
      const policyCode = acceptsOnReconnect ? "history_capacity" : code;
      let accepting = false;
      const terminal = [
        "actor_claimed",
        "history_capacity",
        "invalid_block",
        "invalid_principal",
        "malformed_change",
        "merge_conflict",
        "outdated_form",
        "request_rejected",
        "schema_unsupported",
        "unsupported_feature",
      ].includes(policyCode);
      const { h, id, base, bytes, client, handle } = await fixture(t, {
        policy: {
          admit(conn, _doc, _live, _fresh, preview) {
            if (conn.principal === "account:a" && !accepting) {
              refusals++;
              throw new Refusal(policyCode, "refused");
            }
            return preview;
          },
        },
      });
      const store = new DocStore(client.bytes);
      const saved = await store.syncState(id);
      await handle.update((doc) =>
        A.change(A.clone(doc, { actor: "00000000000000000000000000000014" }), { time: 0 }, (d) => {
          d.n = 1;
        }),
      );
      const refusedHeads = A.getHeads(handle.doc());
      assert.equal((await client.backend.synchronizeTree(id)).outcome, "failed");
      const peer = await browser(h, { principal: "account:b" });
      t.after(() => peer.repo.shutdown());
      const other = await peer.repo.find(urlOf(id));
      await other.update((doc) =>
        A.change(A.clone(doc, { actor: "cc".repeat(16) }), { time: 0 }, (d) => {
          d.peer = 1;
        }),
      );
      assert.equal((await peer.backend.synchronizeTree(id)).outcome, "complete");
      await until(() => handle.doc().peer === 1);
      await delay(50);
      assert.equal(refusals, terminal ? 1 : code === "missing_dependencies" ? 3 : 2);
      const sent = client.link.stats.framesAToB;
      await delay(50);
      assert.equal(client.link.stats.framesAToB, sent);
      // Another host change must arrive: the first one was acknowledged.
      await other.update((doc) =>
        A.change(A.clone(doc, { actor: "cc".repeat(16) }), { time: 0 }, (d) => {
          d.peer = 2;
        }),
      );
      assert.equal((await peer.backend.synchronizeTree(id)).outcome, "complete");
      await until(() => handle.doc().peer === 2);
      await delay(50);
      assert.equal(refusals, terminal ? 1 : code === "missing_dependencies" ? 4 : 3);
      assert.equal((await h.document(id)).n, base.n);
      if (terminal) {
        await client.backend.flush();
        assert.deepEqual(
          await store.syncState(id),
          saved,
          "ack-only rounds must not persist sync progress",
        );
        const durableHeads = await h.durableHeads(id);
        const durable = await h.document(id);
        assert.equal(A.hasHeads(A.view(durable, durableHeads), refusedHeads), false);
        assert.equal((await client.backend.synchronizeTree(id)).outcome, "failed");
        assert.equal(refusals, 2, "explicit synchronize permits retry");
        const refused = new Promise((resolve) => {
          client.link.client.onMessage((frame) => {
            if (frame.t === "refused") resolve();
          });
        });
        await handle.update((doc) =>
          A.change(
            A.clone(doc, { actor: "00000000000000000000000000000014" }),
            { time: 0 },
            (d) => {
              d.n = 2;
            },
          ),
        );
        await refused;
        assert.equal(refusals, 3, "local store permits retry");
        const frames = [];
        accepting = acceptsOnReconnect;
        reconnect(client, h);
        client.link.client.onMessage((frame) => {
          if (frame.t === "refused") frames.push({ r: frame.r, code: frame.code });
        });
        const result = await client.backend.synchronizeTree(id);
        if (acceptsOnReconnect) {
          assert.equal(result.outcome, "complete");
          assert.deepEqual(
            frames.map((frame) => frame.code),
            ["missing_dependencies"],
          );
          assert.equal(refusals, 3, "no policy refusal after admission is enabled");
          await client.backend.flush();
          const persisted = await store.read(id);
          const restored = A.load(
            concat([persisted.snapshot, ...persisted.chunks].filter(Boolean)),
          );
          const reopened = await host({ bytes });
          reopened.register(id);
          const durableHeads = await h.durableHeads(id);
          assert.deepEqual(durableHeads, A.getHeads(handle.doc()));
          assert.deepEqual(history(await h.document(id)), history(restored));
          assert.deepEqual(history(await reopened.document(id)), history(restored));
          assert.equal(restored.n, 2);
          assert.equal(restored.peer, 2);
          A.free(restored);
          return;
        }
        assert.equal(result.outcome, "failed");
        assert.deepEqual(
          frames.map((frame) => frame.code),
          ["missing_dependencies", code],
          "fixed history must traverse dependency recovery before normal policy admission",
        );
        assert.equal(refusals, 4, "new connection permits retry");
        assert.equal((await h.document(id)).n, base.n, "policy still rejects local content");
        assert.equal(handle.doc().n, 2, "all local edits remain available");
        await client.backend.flush();
        assert.deepEqual(await store.syncState(id), saved, "no refused retry becomes saved");
      }
    },
  );

test(
  "a terminal refusal still pulls host history hidden by a Bloom false positive",
  { timeout: 5000 },
  async (t) => {
    const { h, id, client, handle } = await fixture(t, {
      policy: {
        admit(conn, _doc, _live, _fresh, preview) {
          if (conn.principal === "account:a") throw new Refusal("history_capacity", "full");
          return preview;
        },
      },
    });
    const store = new DocStore(client.bytes);
    const saved = await store.syncState(id);
    assert.ok(saved);
    client.link.client.close();
    await until(() => !client.repo.connected);
    const peer = await browser(h, { principal: "account:b" });
    t.after(() => peer.repo.shutdown());
    const other = await peer.repo.find(urlOf(id));

    // These actors and time make the client's Bloom filter match the unseen peer edit.
    const actor = (n) => n.toString(16).padStart(32, "0");
    await handle.update((doc) =>
      A.change(A.clone(doc, { actor: actor(88) }), { time: 0 }, (d) => {
        d.n = 1;
      }),
    );
    await other.update((doc) =>
      A.change(A.clone(doc, { actor: actor(88 + 65536) }), { time: 0 }, (d) => {
        d.peer = 1;
      }),
    );
    assert.equal((await peer.backend.synchronizeTree(id)).outcome, "complete");
    const heads = A.getHeads(other.doc());
    const received = [],
      sent = [],
      replies = [];
    handle.on("change", ({ doc, catchUp }) => received.push([doc.peer, catchUp]));
    const link = reconnect(client, h);
    link.host.onMessage((frame) => {
      if (frame.m) sent.push(A.decodeSyncMessage(frame.m));
    });
    link.client.onMessage((frame) => replies.push(frame));
    assert.equal((await client.backend.synchronizeTree(id)).outcome, "failed");
    const first = A.decodeSyncMessage(replies[0].m);
    assert.deepEqual(first.heads, heads);
    assert.equal(first.changes.length, 0);
    assert.deepEqual(sent[1].need, heads);
    assert.ok(sent[1].changes.length);
    assert.equal(replies[1].code, "history_capacity");
    assert.equal(sent.filter((m) => m.changes.length).length, 1);
    assert.deepEqual(received, [[1, true]]);
    assert.equal(handle.doc().n, 1);
    assert.deepEqual(await h.durableHeads(id), heads);
    await client.backend.flush();
    assert.deepEqual(await store.syncState(id), saved);

    await other.change((d) => {
      d.peer = 2;
    });
    await until(() => handle.doc().peer === 2);
    assert.deepEqual(received.at(-1), [2, false], "subsequent edits are live");
  },
);

// Fixed actors and timestamps exercise both a direct retry and a Bloom
// false positive where the host must first request the omitted change.
for (const bloomMiss of [false, true])
  test(
    `explicit synchronize during a gated ack waits for its own refused round (bloomMiss=${bloomMiss})`,
    { timeout: 5000 },
    async (t) => {
      const { h, id, client, handle } = await fixture(t, {
        policy: {
          admit(conn, _doc, _live, _fresh, preview) {
            if (conn.principal === "account:a") throw new Refusal("history_capacity", "full");
            return preview;
          },
        },
      });
      const seed = bloomMiss ? 2 : 1;
      const actor = (n) => n.toString(16).padStart(32, "0");
      await handle.update((doc) =>
        A.change(A.clone(doc, { actor: actor(seed) }), { time: 0 }, (d) => {
          d.n = 1;
        }),
      );
      assert.equal((await client.backend.synchronizeTree(id)).outcome, "failed");
      const localHeads = A.getHeads(handle.doc());
      const peer = await browser(h, { principal: "account:b" });
      t.after(() => peer.repo.shutdown());
      const other = await peer.repo.find(urlOf(id));
      const send = client.link.host.send;
      let ack, refused;
      const requested = [];
      client.link.host.send = (frame) => {
        if (frame.r === undefined) return send(frame);
        if (!ack) ack = frame;
        else if (frame.t === "refused") refused = frame;
        else {
          // Holding a request for history would prevent the refusal itself.
          if (frame.m) requested.push(...A.decodeSyncMessage(frame.m).need);
          send(frame);
        }
      };
      t.after(() => {
        client.link.host.send = send;
      });
      const outgoing = [];
      client.link.host.onMessage((frame) => {
        if (frame.t === "sync") outgoing.push(frame);
      });
      await other.update((doc) =>
        A.change(A.clone(doc, { actor: actor(seed + 65536) }), { time: 0 }, (d) => {
          d.peer = 1;
        }),
      );
      assert.equal((await peer.backend.synchronizeTree(id)).outcome, "complete");
      await until(() => ack);
      assert.equal(ack.t, "sync");
      assert.ok(
        outgoing.every((frame) => !frame.m || A.decodeSyncMessage(frame.m).changes.length === 0),
      );
      let settled = false;
      const round = client.backend.synchronizeTree(id).then((result) => {
        settled = true;
        return result;
      });
      send(ack);
      await until(() => refused);
      assert.equal(settled, false, "finishing the ack must not report local durability");
      assert.deepEqual(requested, bloomMiss ? localHeads : []);
      assert.equal(refused.code, "history_capacity");
      assert.ok(refused.r > ack.r);
      assert.ok(
        outgoing.some(
          (frame) =>
            frame.r === refused.r && frame.m && A.decodeSyncMessage(frame.m).changes.length > 0,
        ),
      );
      client.link.host.send = send;
      send(refused);
      assert.equal((await round).outcome, "failed");
      assert.equal((await h.document(id)).n, 0);
    },
  );

for (const code of ["io", "history_capacity", "missing_dependencies"])
  test(
    `a late ${code} refusal does not finish or suppress a newer in-flight round`,
    { timeout: 5000 },
    async (t) => {
      // Round timeouts fire only when the test fires them, so the newer round
      // stays in flight however long the steps below take.
      const timers = new Set();
      const syncTimer = {
        set: (fire) => {
          const timer = { fire };
          timers.add(timer);
          return timer;
        },
        clear: (timer) => timers.delete(timer),
      };
      const refusals = [];
      const { h, id, client, handle } = await fixture(t, {
        syncTimer,
        onRefusal: (refusal) => refusals.push(refusal),
      });
      const send = client.link.host.send;
      const replies = [];
      client.link.host.send = (frame) => {
        replies.push(frame);
      };
      await handle.update((doc) =>
        A.change(doc, (d) => {
          d.n = 1;
        }),
      );
      const timedOut = client.backend.synchronizeTree(id);
      await until(() => replies.some((f) => f.r !== undefined));
      const old = replies.find((f) => f.r !== undefined);
      assert.equal(timers.size, 1);
      const [oldTimer] = timers;
      timers.delete(oldTimer);
      oldTimer.fire();
      assert.equal((await timedOut).outcome, "failed");
      let settled = false;
      const round = client.backend.synchronizeTree(id).then((result) => {
        settled = true;
        return result;
      });
      await until(() => replies.some((f) => f.r > old.r));
      send({ t: "refused", doc: id, r: old.r, code, message: "late refusal", fatal: false });
      await until(() => refusals.length > 0);
      assert.equal(refusals[0].correlated, false);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false);
      client.link.host.send = send;
      for (const frame of replies.filter((f) => f.r > old.r)) send(frame);
      assert.equal((await round).outcome, "complete");
      assert.deepEqual(await h.durableHeads(id), A.getHeads(handle.doc()));
    },
  );

test(
  "a corrective local edit made while a terminal refusal is in flight is not suppressed",
  { timeout: 5000 },
  async (t) => {
    let allow = false;
    const { h, id, client, handle } = await fixture(t, {
      policy: {
        admit(_conn, _doc, _live, _fresh, preview) {
          if (!allow) throw new Refusal("merge_conflict", "empty merge");
          return preview;
        },
      },
    });
    const send = client.link.host.send;
    const held = [];
    client.link.host.send = (frame) => {
      if (frame.t === "refused") held.push(frame);
      else send(frame);
    };
    handle.change((d) => {
      d.n = 1;
    });
    await until(() => held.length === 1);
    // Make a newer corrective edit BEFORE the refusal frame reaches the client.
    allow = true;
    handle.change((d) => {
      d.n = 2;
    });
    client.link.host.send = send;
    send(held.shift());
    await until(async () => (await h.document(id)).n === 2);
    assert.deepEqual(await h.durableHeads(id), A.getHeads(handle.doc()));
  },
);

test(
  "a concurrent remote change arriving while a terminal refusal is in flight does not cause a duplicate refusal",
  { timeout: 5000 },
  async (t) => {
    let refusals = 0;
    const { h, id, client, handle } = await fixture(t, {
      policy: {
        admit(conn, _doc, _live, _fresh, preview) {
          if (conn.principal === "account:a") {
            refusals++;
            throw new Refusal("invalid_block", "bad block");
          }
          return preview;
        },
      },
    });
    const send = client.link.host.send;
    const held = [];
    client.link.host.send = (frame) => {
      if (frame.t === "refused") held.push(frame);
      else send(frame);
    };
    handle.change((d) => {
      d.n = 1;
    });
    await until(() => held.length === 1);
    // A peer writes and syncs to client BEFORE the refusal frame reaches client.
    const peer = await browser(h, { principal: "account:b" });
    t.after(() => peer.repo.shutdown());
    const other = await peer.repo.find(urlOf(id));
    other.change((d) => {
      d.peer = 1;
    });
    await until(() => handle.doc().peer === 1);
    // Now deliver the held refusal; client must NOT resend its unchanged local edit.
    client.link.host.send = send;
    send(held.shift());
    await delay(100);
    assert.equal(refusals, 1, "remote change did not re-trigger the refused local edit");
  },
);

test(
  "redundant store() of already-known bytes during an in-flight terminal refusal does not re-trigger admission",
  { timeout: 5000 },
  async (t) => {
    let refusals = 0;
    const { id, base, client, handle } = await fixture(t, {
      policy: {
        admit(conn, _doc, _live, _fresh, preview) {
          if (conn.principal === "account:a") {
            refusals++;
            throw new Refusal("invalid_block", "bad block");
          }
          return preview;
        },
      },
    });
    const send = client.link.host.send;
    const held = [];
    client.link.host.send = (frame) => {
      if (frame.t === "refused") held.push(frame);
      else send(frame);
    };
    handle.change((d) => {
      d.n = 1;
    });
    await until(() => held.length === 1);
    // Redundantly store already-known base bytes while refusal is in flight.
    await client.backend.store(id, A.save(base));
    client.link.host.send = send;
    send(held.shift());
    await delay(100);
    assert.equal(refusals, 1, "no-op store did not cause a duplicate refusal");
  },
);

for (const code of ["invalid_principal", "outdated_form", "request_rejected"])
  test(
    `${code} offers a refused write once when a Bloom false positive hides host history`,
    { timeout: 5000 },
    async (t) => {
      const { h, id, client, handle } = await fixture(t, {
        policy: {
          admit(conn, _doc, _live, _fresh, preview) {
            if (conn.principal === "account:a") throw new Refusal(code, "refused");
            return preview;
          },
        },
      });
      const store = new DocStore(client.bytes);
      const saved = await store.syncState(id);
      assert.ok(saved);
      client.link.client.close();
      await until(() => !client.repo.connected);
      const peer = await browser(h, { principal: "account:b" });
      t.after(() => peer.repo.shutdown());
      const other = await peer.repo.find(urlOf(id));

      // These actors and time make the client's Bloom filter match the unseen peer edit.
      const actor = (n) => n.toString(16).padStart(32, "0");
      await handle.update((doc) =>
        A.change(A.clone(doc, { actor: actor(88) }), { time: 0 }, (d) => {
          d.n = 1;
        }),
      );
      await other.update((doc) =>
        A.change(A.clone(doc, { actor: actor(88 + 65536) }), { time: 0 }, (d) => {
          d.peer = 1;
        }),
      );
      assert.equal((await peer.backend.synchronizeTree(id)).outcome, "complete");
      const heads = A.getHeads(other.doc());
      const sent = [];
      const replies = [];
      const link = reconnect(client, h);
      link.host.onMessage((frame) => {
        if (frame.m) sent.push(A.decodeSyncMessage(frame.m));
      });
      link.client.onMessage((frame) => replies.push(frame));
      const result = await client.backend.synchronizeTree(id);
      assert.equal(result.outcome, "failed");
      assert.equal(result.peers[0].outcome, "failed");
      const first = A.decodeSyncMessage(replies[0].m);
      assert.deepEqual(first.heads, heads);
      assert.equal(first.changes.length, 0, "the Bloom filter hides the peer edit");
      assert.deepEqual(sent[1].need, heads, "the refused frame carries the request for it");
      assert.ok(sent[1].changes.length);
      assert.equal(replies[1].code, code);

      // The next host edit brings the hidden one, without another offer.
      await other.update((doc) =>
        A.change(A.clone(doc, { actor: actor(88 + 65536) }), { time: 0 }, (d) => {
          d.next = 1;
        }),
      );
      assert.equal((await peer.backend.synchronizeTree(id)).outcome, "complete");
      await until(() => handle.doc().next === 1 && handle.doc().peer === 1);
      await delay(50);
      const settled = link.stats.framesAToB;
      await delay(50);
      assert.equal(link.stats.framesAToB, settled, "the client goes quiet");
      assert.equal(sent.filter((m) => m.changes.length).length, 1);
      assert.equal(replies.filter((frame) => frame.t === "refused").length, 1);
      assert.equal(client.conn.closed, false);
      assert.equal(handle.doc().n, 1, "the refused edit stays local");
      assert.deepEqual(await h.durableHeads(id), A.getHeads(other.doc()));
      await client.backend.flush();
      assert.deepEqual(await store.syncState(id), saved);
    },
  );
