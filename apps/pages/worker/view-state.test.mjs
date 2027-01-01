// Realtime shared view state (`pages.state`) over PlainSync, `STATE_MODULE.admit`,
// `edit_page` `set_view_state`, `read_page(view_id)` `live_state`, restarts,
// and rate limits over real PlainSync + in-memory DO storage.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { Storage, pageId } from "./trash-fixture.mjs";
import { Page } from "./index.ts";
import { StateRateLimiter } from "./state-rate-limiter.ts";
import { DocStore, MemoryByteStore } from "../sync/doc-store.ts";
import { SyncClient } from "../sync/client.ts";
import { framePipe } from "../sync/wire.ts";
import { derivedDocumentId, stateDocUuid } from "../shared/document-ids.ts";
import { treeOf } from "./plain-sync.ts";
import { stateSeq } from "../model/view-state-doc.ts";
import { channelStateKey, viewStateKey } from "../shared/view-state.ts";
import { stringifyAutomergeUrl } from "../shared/automerge-url.ts";

async function stateHost(t) {
  const auth = await createAuthFixture();
  t.mock.method(globalThis, "fetch", auth.fetch);
  t.mock.method(console, "error", () => {});
  const storage = new Storage();
  storage.sync = async () => {};
  const assets = new Map();
  const env = {
    ...auth.env,
    CATALOGS: { getByName: () => ({ fetch: async () => Response.json({ ok: true }) }) },
    PAGES_ASSETS: {
      put: async (key, bytes, opts) => assets.set(key, { bytes: new Uint8Array(bytes), opts }),
      get: async (key) => {
        const entry = assets.get(key);
        if (!entry) return null;
        return {
          size: entry.bytes.byteLength,
          httpMetadata: entry.opts?.httpMetadata,
          customMetadata: entry.opts?.customMetadata,
          arrayBuffer: async () =>
            entry.bytes.buffer.slice(
              entry.bytes.byteOffset,
              entry.bytes.byteOffset + entry.bytes.byteLength,
            ),
          text: async () => new TextDecoder().decode(entry.bytes),
        };
      },
      head: async (key) => {
        const entry = assets.get(key);
        return entry
          ? {
              size: entry.bytes.byteLength,
              httpMetadata: entry.opts?.httpMetadata,
              customMetadata: entry.opts?.customMetadata,
            }
          : null;
      },
      delete: async (key) => void assets.delete(key),
      list: async () => ({ objects: [], truncated: false }),
    },
  };
  const ownerToken = auth.apiKey();
  const viewerToken = auth.apiKey({ scopes: ["cloud:read"] });
  const hosts = [];
  t.after(async () => {
    for (const host of hosts) await host.plain?.close();
  });
  const page = () => {
    const host = new Page(
      { id: { name: pageId }, storage, blockConcurrencyWhile: (fn) => fn(), waitUntil() {} },
      env,
    );
    hosts.push(host);
    return host;
  };
  const call = async (host, path, body, credential = ownerToken) => {
    const response = await host.fetch(
      new Request(`https://pages.invalid${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
          "x-pages-driver": "ChatGPT",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  };
  const tool = (host, operation, args = {}, credential = ownerToken) =>
    call(
      host,
      "/internal/tool",
      { operation, arguments: { page_id: pageId, ...args } },
      credential,
    );
  let nonces = 0;
  const edit = async (host, operations, nonce = `state-${++nonces}`, credential = ownerToken) => {
    const read = await tool(host, "read_page", { include_content: false });
    return tool(host, "edit_page", { revision: read.body.revision, nonce, operations }, credential);
  };
  const host = page();
  const created = await call(host, "/internal/create", {
    page_id: pageId,
    title: "State plan",
    markdown: "Body",
    nonce: "create-state-page",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const modHash = "a".repeat(64);
  const modBytes = new TextEncoder().encode("export default { render() {} };");
  await env.PAGES_ASSETS.put(`pages/${pageId}/assets/${modHash}`, modBytes, {
    httpMetadata: { contentType: "text/javascript" },
    customMetadata: { page_id: pageId, hash: modHash },
  });

  const ownerPrincipal = "user:anaconda-fixture:fixture-user";
  let peerSeq = 0;
  const connectPeer = async (
    targetHost,
    { principal = ownerPrincipal, role = "editor", onRefusal } = {},
  ) => {
    const stateDocId = derivedDocumentId(await stateDocUuid(pageId));
    const refusals = [];
    const client = await SyncClient.load({
      store: new DocStore(new MemoryByteStore()),
      peerId: `peer-${++peerSeq}`,
      scheduleLocalSync: (_id, start) => start(),
      onRefusal: (r) => {
        refusals.push(r);
        onRefusal?.(r);
      },
    });
    const link = framePipe();
    const isViewer = role === "viewer";
    const identity = {
      principal,
      credentialType: "api-key",
      canWrite: !isViewer,
      canComment: !isViewer,
      expiresAt: Date.now() + 60_000,
    };
    const conn = targetHost.plain.accept(null, identity, {
      transport: link.host,
      senderId: `peer-${peerSeq}`,
      features: ["comments-doc"],
      formats: [{ type: "pages.state", format: 1 }],
      ...(isViewer && { readOnly: true }),
    });
    client.addConnection(link.client, { hostId: targetHost.plain.host.hostId });
    t.after(async () => {
      link.client.close();
      await client.shutdown();
    });
    const handle = await client.find(stringifyAutomergeUrl({ documentId: stateDocId }));
    assert.equal((await client.synchronizeTree(stateDocId)).outcome, "complete");
    return { client, handle, link, conn, refusals, stateDocId };
  };

  return { host, storage, page, call, tool, edit, ownerToken, viewerToken, modHash, connectPeer };
}

test("set_view with persistence creates pages.state; PlainSync writes and set_view_state sync across peers, views, and restarts", async (t) => {
  const h = await stateHost(t);

  const src = await h.edit(h.host, [
    { op: "set_source", source_id: "mod", name: "mod.js", asset_id: h.modHash },
  ]);
  assert.equal(src.status, 200, JSON.stringify(src.body));

  const v1 = await h.edit(h.host, [
    {
      op: "set_view",
      view_id: "scatter",
      title: "Scatter",
      module: { source_id: "mod" },
      state: { threshold: 0.5, selectedRun: null, hoveredId: null },
      persistence: {
        threshold: { scope: "shared", type: "number" },
        selectedRun: {
          scope: "channel",
          name: "selection.run",
          mode: "read-write",
          type: "string",
        },
      },
    },
  ]);
  assert.equal(v1.status, 200, JSON.stringify(v1.body));
  assert.ok(h.host.stateDoc(), "pages.state doc is created when a view declares persistence");

  const v2 = await h.edit(h.host, [
    {
      op: "set_view",
      view_id: "summary",
      title: "Summary",
      module: { source_id: "mod" },
      state: { selectedRun: null },
      persistence: {
        selectedRun: {
          scope: "channel",
          name: "selection.run",
          mode: "read",
          type: "string",
        },
      },
    },
  ]);
  assert.equal(v2.status, 200, JSON.stringify(v2.body));

  // Connect advertises the state document for browser sync.
  const conn = await h.call(h.host, "/api/connect");
  assert.equal(conn.status, 200);
  assert.equal(conn.body.documents.state.type, "pages.state");
  assert.equal(conn.body.documents.state.format, 1);

  // Legacy HTTP route `/internal/view-state` is gone.
  const gone = await h.call(h.host, "/internal/view-state", {
    view_id: "scatter",
    patch: { threshold: 0.9 },
  });
  assert.equal(gone.status, 404);

  // Connect Editor A, Editor B, and a Viewer over PlainSync.
  const editorA = await h.connectPeer(h.host, { role: "editor" });
  const editorB = await h.connectPeer(h.host, { role: "editor" });
  const viewer = await h.connectPeer(h.host, { role: "viewer" });

  // Viewer writes to pages.state are stripped unrefused; host doc is unchanged.
  const kThresh = viewStateKey("scatter", "root", "threshold", 1);
  const kRun = channelStateKey("selection.run", 1);
  const strippedBefore = h.host.plain.host.stats.stripped;
  const viewerDoc = A.change(A.clone(viewer.handle.doc()), (d) => {
    d.values[kThresh] = new A.ImmutableString("0.99");
  });
  let viewerState = A.initSyncState();
  const sendViewer = (r, m) =>
    new Promise((resolve) => {
      viewer.link.client.onMessage((frame) => {
        if (frame.t === "sync" && frame.r === r) resolve(frame);
      });
      viewer.link.client.send({ t: "sync", doc: treeOf(viewer.stateDocId), m, r });
    });
  let viewerMsg;
  [viewerState, viewerMsg] = A.generateSyncMessage(viewerDoc, viewerState);
  const r1 = await sendViewer(998, viewerMsg);
  if (r1.m) [, viewerState] = A.receiveSyncMessage(viewerDoc, viewerState, r1.m);
  [viewerState, viewerMsg] = A.generateSyncMessage(viewerDoc, viewerState);
  if (viewerMsg) await sendViewer(999, viewerMsg);
  assert.ok(h.host.plain.host.stats.stripped > strippedBefore, "viewer write was stripped");
  assert.equal(h.host.stateDoc().values[kThresh], undefined);
  assert.deepEqual(viewer.refusals, []);
  assert.equal(viewer.conn.closed, false);

  // Editor A writes shared key + linked channel directly over PlainSync.
  await editorA.handle.change((d) => {
    d.values[kThresh] = new A.ImmutableString("0.75");
    d.values[kRun] = new A.ImmutableString('"run-14"');
  });
  assert.equal((await editorA.client.synchronizeTree(editorA.stateDocId)).outcome, "complete");

  // Editor B receives the broadcast over PlainSync automatically.
  assert.equal((await editorB.client.synchronizeTree(editorB.stateDocId)).outcome, "complete");
  assert.equal(String(editorB.handle.doc().values[kThresh]), "0.75");
  assert.equal(String(editorB.handle.doc().values[kRun]), '"run-14"');

  // Companion view reading the same channel sees the live value via read_page.
  const readSummary = await h.tool(h.host, "read_page", { view_id: "summary" });
  assert.equal(readSummary.status, 200);
  assert.deepEqual(readSummary.body.view.live_state, {
    shared: {},
    channels: { "selection.run": "run-14" },
  });

  // Agent updates shared state via solo edit_page set_view_state with expected fence.
  const agentWrite = await h.edit(
    h.host,
    [
      {
        op: "set_view_state",
        view_id: "scatter",
        patch: { threshold: 0.9 },
        expected: { threshold: 0.75 },
      },
    ],
    "agent-state-1",
  );
  assert.equal(agentWrite.status, 200, JSON.stringify(agentWrite.body));

  // Retry with same nonce replays receipt cleanly.
  const retry = await h.edit(
    h.host,
    [
      {
        op: "set_view_state",
        view_id: "scatter",
        patch: { threshold: 0.9 },
        expected: { threshold: 0.75 },
      },
    ],
    "agent-state-1",
  );
  assert.equal(retry.status, 200);

  // Restarting the Page host reloads `pages.state` from DO storage.
  const restarted = h.page();
  const afterRestart = await h.tool(restarted, "read_page", { view_id: "scatter" });
  assert.equal(afterRestart.status, 200);
  assert.deepEqual(afterRestart.body.view.live_state, {
    shared: { threshold: 0.9 },
    channels: { "selection.run": "run-14" },
  });

  // Removing a persisted key in set_view emits state_key_removed warning.
  const edited = await h.edit(restarted, [
    {
      op: "set_view",
      view_id: "scatter",
      view_revision: "1",
      module: { source_id: "mod" },
      state: { threshold: 0.5 },
      persistence: { threshold: { scope: "shared", type: "number" } },
    },
  ]);
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const warning = edited.body.warnings?.[0] ?? edited.body.edits?.[0]?.warnings?.[0];
  assert.equal(warning?.code, "state_key_removed");
  assert.deepEqual(warning?.keys, ["selectedRun"]);
});

test("StateRateLimiter enforces per-view, per-principal, and per-Page bursts and chargeFrame charges principal/page once", () => {
  const limiter = new StateRateLimiter(
    {
      viewRate: 5,
      viewBurst: 2,
      principalRate: 10,
      principalBurst: 3,
      pageRate: 30,
      pageBurst: 4,
    },
    1000,
  );
  assert.equal(limiter.charge("u1", "v1", 1000), null);
  assert.equal(limiter.charge("u1", "v1", 1000), null);
  assert.equal(limiter.charge("u1", "v1", 1000), "view");
  assert.equal(limiter.charge("u1", "v1", 1250), null);

  // One frame touching two views charges principal and page only once.
  const frameLimiter = new StateRateLimiter(
    {
      viewRate: 5,
      viewBurst: 5,
      principalRate: 10,
      principalBurst: 2,
      pageRate: 30,
      pageBurst: 2,
    },
    2000,
  );
  assert.equal(frameLimiter.chargeFrame("u1", ["view:a", "view:b"], 2000), null);
  assert.equal(frameLimiter.chargeFrame("u1", ["view:a", "view:b"], 2000), null);
  assert.equal(frameLimiter.chargeFrame("u1", ["view:a", "view:b"], 2000), "principal");
});

/** Save view `view_id` over the fixture's module, creating the module's source first. */
async function saveView(h, view_id, fields) {
  if (!h.moduleSaved) {
    const source = await h.edit(h.host, [
      { op: "set_source", source_id: "mod", name: "mod.js", asset_id: h.modHash },
    ]);
    assert.equal(source.status, 200, JSON.stringify(source.body));
    h.moduleSaved = true;
  }
  return h.edit(h.host, [
    { op: "set_view", view_id, title: view_id, module: { source_id: "mod" }, ...fields },
  ]);
}

const THRESHOLD = {
  state: { threshold: 0.5 },
  persistence: { threshold: { scope: "shared", type: "number" } },
};

test("stateSeq advances monotonically across PlainSync browser writes and MCP set_view_state", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const peer = await h.connectPeer(h.host);
  const k = viewStateKey("scatter", "root", "threshold", 1);

  assert.equal(stateSeq(h.host.stateDoc()), 0);
  await peer.handle.change((d) => {
    d.values[k] = new A.ImmutableString("0.8");
  });
  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  assert.equal(stateSeq(h.host.stateDoc()), 1);

  const agent = await h.edit(h.host, [
    { op: "set_view_state", view_id: "scatter", patch: { threshold: 0.9 } },
  ]);
  assert.equal(agent.status, 200, JSON.stringify(agent.body));
  assert.equal(stateSeq(h.host.stateDoc()), 2);

  await peer.client.synchronizeTree(peer.stateDocId);
  await peer.handle.change((d) => {
    delete d.values[k];
  });
  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  assert.equal(stateSeq(h.host.stateDoc()), 3);

  // A refused MCP set_view_state (400/409 expected conflict) never trips the
  // recovery barrier or blocks subsequent browser PlainSync writes.
  const conflict = await h.edit(h.host, [
    {
      op: "set_view_state",
      view_id: "scatter",
      patch: { threshold: 0.4 },
      expected: { threshold: 0.123 },
    },
  ]);
  assert.equal(conflict.status, 409);
  await peer.handle.change((d) => {
    d.values[k] = new A.ImmutableString("0.65");
  });
  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  assert.equal(String(h.host.stateDoc().values[k]), "0.65");
});

// A final read alone cannot distinguish an untouched pair from a partial save
// followed by a compensating write. Count committed pages.state changes too.
for (const competingKey of ["label", "amount"]) {
  test(`one guarded view patch saves both channels or neither when a peer changes ${competingKey}`, async (t) => {
    const h = await stateHost(t);
    const view_id = "review";
    const initial = { label: "Draft", amount: 0 };
    const saved = await saveView(h, view_id, {
      state: initial,
      persistence: {
        label: { scope: "channel", name: "review.label", type: "string" },
        amount: { scope: "channel", name: "review.amount", type: "number" },
      },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const read = async (host = h.host) => {
      const result = await h.tool(host, "read_page", { view_id });
      assert.equal(result.status, 200);
      const channels = result.body.view.live_state.channels;
      return { label: channels["review.label"], amount: channels["review.amount"] };
    };
    const update = (patch, expected) => ({ op: "set_view_state", view_id, patch, expected });
    const pair = { label: "Review", amount: 13514 };
    const before = stateSeq(h.host.stateDoc());
    const split = await h.edit(h.host, [
      update({ amount: pair.amount }, { amount: initial.amount }),
      update({ label: pair.label }, { label: initial.label }),
    ]);
    assert.equal(split.status, 400);
    assert.equal(stateSeq(h.host.stateDoc()), before);

    const clean = await h.edit(h.host, [update(pair, initial)]);
    assert.equal(clean.status, 200, JSON.stringify(clean.body));
    const expected = await read();
    assert.deepEqual(expected, pair);
    assert.equal(stateSeq(h.host.stateDoc()), before + 1);

    const peer = await h.connectPeer(h.host);
    const value = competingKey === "label" ? "Second check" : 27500;
    await peer.handle.change((doc) => {
      doc.values[channelStateKey(`review.${competingKey}`)] = new A.ImmutableString(
        JSON.stringify(value),
      );
    });
    assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
    const competing = { ...pair, [competingKey]: value };
    assert.deepEqual(await read(), competing);
    assert.equal(stateSeq(h.host.stateDoc()), before + 2);

    // Check the stale key last, after the other key passed its guard.
    const patch =
      competingKey === "label"
        ? { amount: 44306, label: "Approved" }
        : { label: "Approved", amount: 44306 };
    const rejected = await h.edit(h.host, [update(patch, expected)]);
    assert.equal(rejected.status, 409);
    assert.match(rejected.body.error, new RegExp(`"${competingKey}" changed`));
    assert.deepEqual(await read(), competing);
    assert.equal(stateSeq(h.host.stateDoc()), before + 2);
    const restarted = h.page();
    assert.deepEqual(await read(restarted), competing);
    assert.equal(stateSeq(restarted.stateDoc()), before + 2);
  });
}

test("stale generation writes over PlainSync are refused non-fatally and leave the socket open", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const peer = await h.connectPeer(h.host);
  const gen1 = viewStateKey("scatter", "root", "threshold", 1);
  const gen2 = viewStateKey("scatter", "root", "threshold", 2);

  await peer.handle.change((d) => {
    d.values[gen1] = new A.ImmutableString("0.8");
  });
  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");

  // reset_state advances threshold to generation 2.
  const moved = await saveView(h, "scatter", {
    ...THRESHOLD,
    view_revision: "1",
    reset_state: true,
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));

  // A stale mount writing generation 1 gets non-fatal state_stale_view and rolls back cleanly.
  const seqBefore = stateSeq(h.host.stateDoc());
  await peer.handle.change((d) => {
    d.values[gen1] = new A.ImmutableString("0.9");
  });
  await peer.client.synchronizeTree(peer.stateDocId);
  assert.equal(peer.refusals.at(-1)?.code, "state_stale_view");
  assert.equal(peer.conn.closed, false, "state refusal must never close the shared socket");
  assert.equal(stateSeq(h.host.stateDoc()), seqBefore);

  // Roll back and write generation 2: succeeds cleanly on the same socket.
  assert.equal(peer.client.rollbackToAcked(peer.stateDocId), true);
  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  await peer.handle.change((d) => {
    d.values[gen2] = new A.ImmutableString("0.7");
  });
  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  assert.equal(String(h.host.stateDoc().values[gen2]), "0.7");
});

test("a view write with a channel-style key suggests writable view keys and can be retried", async (t) => {
  const h = await stateHost(t);
  const saved = await saveView(h, "scatter", {
    state: { run: "private-default", locked: "hidden", local: false },
    persistence: {
      run: { scope: "channel", name: "selection.run", type: "string" },
      locked: { scope: "channel", name: "locked.run", mode: "read", type: "string" },
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const write = (fields) =>
    h.edit(h.host, [{ op: "set_view_state", view_id: "scatter", ...fields }]);
  assert.equal((await write({ patch: { run: "private-live" } })).status, 200);
  const before = stateSeq(h.host.stateDoc());
  for (const fields of [
    { reset: ["value"] },
    { patch: { "selection.run": "next" } },
    { patch: { run: "must-not-apply", bogus: "bad" } },
  ]) {
    const refused = await write(fields);
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /patch or reset: \["run"\]/);
    assert.doesNotMatch(refused.body.error, /private|locked|local|hidden|must-not-apply/);
    const read = await h.tool(h.host, "read_page", { view_id: "scatter" });
    assert.deepEqual(read.body.view.live_state.channels, { "selection.run": "private-live" });
  }
  assert.equal((await write({ reset: ["locked"] })).status, 403);
  assert.equal(stateSeq(h.host.stateDoc()), before);
  assert.equal((await write({ reset: ["run"] })).status, 200);
  assert.equal(stateSeq(h.host.stateDoc()), before + 1);
});

test("channel type rules across unmounted views are enforced on both PlainSync browser writes and MCP writes", async (t) => {
  const h = await stateHost(t);
  const saved = await saveView(h, "scatter", {
    state: { run: null },
    persistence: { run: { scope: "channel", name: "selection.run", type: "string" } },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const peer = await h.connectPeer(h.host);
  const kRun = channelStateKey("selection.run", 1);

  // Invalid type over PlainSync is refused non-fatally with invalid_state.
  await peer.handle.change((d) => {
    d.values[kRun] = new A.ImmutableString("7");
  });
  await peer.client.synchronizeTree(peer.stateDocId);
  assert.equal(peer.refusals.at(-1)?.code, "invalid_state");
  assert.equal(peer.conn.closed, false);

  // Roll back and write a valid string over PlainSync.
  assert.equal(peer.client.rollbackToAcked(peer.stateDocId), true);
  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  await peer.handle.change((d) => {
    d.values[kRun] = new A.ImmutableString('"run-browser"');
  });
  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  assert.equal(String(h.host.stateDoc().values[kRun]), '"run-browser"');

  // Agent channel write also enforces type rules.
  const badAgent = await h.edit(h.host, [
    { op: "set_view_state", channel: "selection.run", patch: { value: 7 } },
  ]);
  assert.equal(badAgent.status, 400);
  assert.match(badAgent.body.error, /must be string, received number/);
  const goodAgent = await h.edit(h.host, [
    { op: "set_view_state", channel: "selection.run", patch: { value: "run-agent" } },
  ]);
  assert.equal(goodAgent.status, 200, JSON.stringify(goodAgent.body));
});

test("pages.state is served only once its marker is durable, and a failed create starts over", async (t) => {
  const h = await stateHost(t);
  const put = h.storage.put.bind(h.storage);
  const sync = h.storage.sync;
  let fail = "put";
  h.storage.put = async (key, value) => {
    if (key === "host/state" && fail === "put") throw Error("put failed");
    return put(key, value);
  };
  h.storage.sync = async () => {
    if (fail === "sync" && h.storage.values.has("host/state")) throw Error("sync failed");
    return sync();
  };
  await assert.rejects(h.host.ensureStateDocument(), /put failed/);
  assert.equal(h.host.stateHandle, undefined);
  fail = "sync";
  await assert.rejects(h.host.ensureStateDocument(), /sync failed/);
  assert.equal(h.host.stateHandle, undefined);
  fail = undefined;
  const handle = await h.host.ensureStateDocument();
  assert.equal(h.host.stateHandle, handle);
  assert.deepEqual(await h.storage.get("host/state"), { format: 1 });
});

test("a stored pages.state in another format lets the Page open and refuses set_view with persistence before committing", async (t) => {
  const h = await stateHost(t);
  await h.storage.put("host/state", { format: 2 });
  const restarted = h.page();
  const read = await h.tool(restarted, "read_page", {});
  assert.equal(read.status, 200);
  assert.equal(restarted.stateHandle, undefined);
  await assert.rejects(restarted.ensureStateDocument(), /Unsupported pages\.state format 2/);
  const refused = await saveView({ ...h, host: restarted }, "blocked", THRESHOLD);
  assert.equal(refused.status, 409);
  assert.equal(
    restarted.viewDoc("blocked"),
    undefined,
    "view must not commit when state format is unsupported",
  );
  assert.deepEqual(await h.storage.get("host/state"), { format: 2 });
});

test("PlainSync browser writes enforce StateRateLimiter with non-fatal state_rate_limited without closing the socket", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  h.host.stateRate = new StateRateLimiter(
    {
      viewRate: 5,
      viewBurst: 2,
      principalRate: 10,
      principalBurst: 10,
      pageRate: 30,
      pageBurst: 30,
    },
    clock,
  );
  const peer = await h.connectPeer(h.host);
  const k = viewStateKey("scatter", "root", "threshold", 1);

  for (const val of ["0.1", "0.2"]) {
    await peer.handle.change((d) => {
      d.values[k] = new A.ImmutableString(val);
    });
    assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  }
  await peer.handle.change((d) => {
    d.values[k] = new A.ImmutableString("0.3");
  });
  await peer.client.synchronizeTree(peer.stateDocId);
  assert.equal(peer.refusals.at(-1)?.code, "state_rate_limited");
  assert.equal(peer.conn.closed, false);

  // After a token refills (+250ms), retrying the exact same sync round succeeds without rollback!
  clock += 250;
  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  assert.equal(String(h.host.stateDoc().values[k]), "0.3");
});

test("pages.state boot capacity deferral blocks overtaking PlainSync browser writes without deadlocking and recovers monotonically", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const stateTree = treeOf(derivedDocumentId(await stateDocUuid(pageId)));

  const r0 = await h.tool(h.host, "read_page", {});
  const firstStateArgs = {
    revision: r0.body.revision,
    nonce: "state-completed-1",
    operations: [{ op: "set_view_state", view_id: "scatter", patch: { threshold: 0.6 } }],
  };
  const first = await h.tool(h.host, "edit_page", firstStateArgs);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(stateSeq(h.host.stateDoc()), 1);

  // Interrupt a second set_view_state right after journaling its pending entry.
  const origPut = h.storage.put.bind(h.storage);
  let tripped = false;
  h.storage.put = async (keyOrMap, value) => {
    await origPut(keyOrMap, value);
    if (
      !tripped &&
      typeof keyOrMap === "object" &&
      keyOrMap !== null &&
      Object.entries(keyOrMap).some(
        ([k, v]) => k.startsWith("host/operation/") && v?.pending === true,
      )
    ) {
      tripped = true;
      throw new Error("simulated crash after state journal put");
    }
  };
  assert.equal(
    (
      await h.tool(h.host, "edit_page", {
        revision: r0.body.revision,
        nonce: "state-pending-2",
        operations: [{ op: "set_view_state", view_id: "scatter", patch: { threshold: 0.8 } }],
      })
    ).status,
    500,
  );
  h.storage.put = origPut;

  // Scale pages.state manifest to 16 MiB so boot recovery hits history_capacity.
  let capped = true;
  const manifest = DocStore.prototype.manifest;
  t.mock.method(DocStore.prototype, "manifest", function (id) {
    const value = manifest.call(this, id);
    if (capped && id === stateTree && value) {
      return { ...value, snapshot: { ...value.snapshot, bytes: 16 * 1024 * 1024 } };
    }
    return value;
  });

  const restarted = h.page();
  const read = await h.tool(restarted, "read_page", {});
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.recovery, undefined);

  // Completed set_view_state receipt still replays while the later state intent is deferred.
  const replayed = await h.tool(restarted, "edit_page", firstStateArgs);
  assert.equal(replayed.status, 200, JSON.stringify(replayed.body));
  assert.deepEqual(replayed.body, first.body);

  // While still capped at 16 MiB, a browser write is blocked by history_capacity;
  // once capacity frees BEFORE recovery runs, pendingRecovery() blocks it with
  // non-fatal page_recovery_blocked (no deadlock, socket stays open).
  const peer = await h.connectPeer(restarted);
  const k = viewStateKey("scatter", "root", "threshold", 1);
  const browserChannel = channelStateKey("browser.recovery", 1);
  await peer.handle.change((d) => {
    d.values[browserChannel] = new A.ImmutableString('"ok"');
  });
  await peer.client.synchronizeTree(peer.stateDocId);
  assert.equal(peer.refusals.at(-1)?.code, "history_capacity");
  assert.equal(peer.conn.closed, false);

  const blockedTool = await h.tool(restarted, "edit_page", {
    ...firstStateArgs,
    nonce: "state-new-over-pending",
  });
  assert.equal(blockedTool.status, 409);
  assert.equal(blockedTool.body.code, "page_recovery_blocked");

  // Capacity frees before recovery runs: roll back history_capacity latch and retry;
  // pendingRecovery() STILL blocks overtaking browser writes with page_recovery_blocked.
  capped = false;
  assert.equal(peer.client.rollbackToAcked(peer.stateDocId), true);
  await peer.handle.change((d) => {
    d.values[browserChannel] = new A.ImmutableString('"ok"');
  });
  await peer.client.synchronizeTree(peer.stateDocId);
  assert.equal(peer.refusals.at(-1)?.code, "page_recovery_blocked");
  assert.equal(peer.conn.closed, false);

  // Once MCP write triggers recovery, the pending intent replays first and
  // the browser's retry lands cleanly without rollback (seq 1 -> 2 -> 3).
  const recoveredTool = await h.tool(restarted, "edit_page", {
    revision: r0.body.revision,
    nonce: "state-pending-2",
    operations: [{ op: "set_view_state", view_id: "scatter", patch: { threshold: 0.8 } }],
  });
  assert.equal(recoveredTool.status, 200, JSON.stringify(recoveredTool.body));
  assert.equal(stateSeq(restarted.stateDoc()), 2);

  assert.equal((await peer.client.synchronizeTree(peer.stateDocId)).outcome, "complete");
  assert.equal(stateSeq(restarted.stateDoc()), 3);
  assert.equal(String(restarted.stateDoc().values[k]), "0.8");
  assert.equal(String(restarted.stateDoc().values[browserChannel]), '"ok"');
});

test("pending set_view_state retry under an unsupported Page stamp returns 409 unsupported_schema_feature", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const origPut = h.storage.put.bind(h.storage);
  let tripped = false;
  h.storage.put = async (keyOrMap, value) => {
    await origPut(keyOrMap, value);
    if (
      !tripped &&
      typeof keyOrMap === "object" &&
      keyOrMap !== null &&
      Object.entries(keyOrMap).some(
        ([k, v]) => k.startsWith("host/operation/") && v?.pending === true,
      )
    ) {
      tripped = true;
      throw new Error("simulated crash after state journal put");
    }
  };
  const r0 = await h.tool(h.host, "read_page", {});
  const stateArgs = {
    revision: r0.body.revision,
    nonce: "state-pending-schema",
    operations: [{ op: "set_view_state", view_id: "scatter", patch: { threshold: 0.8 } }],
  };
  assert.equal((await h.tool(h.host, "edit_page", stateArgs)).status, 500);
  h.storage.put = origPut;
  await h.host.handle.change((d) => {
    d.schema = { features: ["comments-doc", "future-feature"] };
  });
  await h.host.flush();

  const restarted = h.page();
  const retried = await h.tool(restarted, "edit_page", stateArgs);
  assert.equal(retried.status, 409, JSON.stringify(retried.body));
  assert.equal(retried.body.code, "unsupported_schema_feature");
});
