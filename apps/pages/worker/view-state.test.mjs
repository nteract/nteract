// End-to-end shared view state over plain DO map + WebSocket `t: "state"`
// broadcast, `edit_page` `set_view_state`, `read_page(view_id)` `live_state`,
// restarts, rate limits, legacy migration, and rolling-deploy compatibility.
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
import { stateDocumentId } from "../shared/document-ids.ts";
import { treeIdForDocument, stringifyAutomergeUrl } from "../shared/automerge-url.ts";
import { channelStateKey, stateSeq, viewStateKey } from "../shared/view-state.ts";
import { PlainByteStore } from "./plain-sync.ts";
import { LEGACY_STATE_MARKER_KEY, VIEW_STATE_META_KEY } from "./view-state-store.ts";
import { until } from "../sync/test-helpers.mjs";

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
    {
      principal = ownerPrincipal,
      role = "editor",
      stateFrames = true,
      features = ["comments-doc"],
    } = {},
  ) => {
    const pageDocId = targetHost.metadata.documentId;
    const stateFramesReceived = [];
    const client = await SyncClient.load({
      store: new DocStore(new MemoryByteStore()),
      peerId: `peer-${++peerSeq}`,
      scheduleLocalSync: (_id, start) => start(),
    });
    client.onState((frame) => stateFramesReceived.push(frame));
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
      features,
      formats: [{ type: "pages.page", format: 3 }],
      stateFrames,
      ...(isViewer && { readOnly: true }),
    });
    client.addConnection(link.client, { hostId: targetHost.plain.host.hostId });
    t.after(async () => {
      link.client.close();
      await client.shutdown();
    });
    await client.find(stringifyAutomergeUrl({ documentId: pageDocId }));
    assert.equal((await client.synchronizeTree(pageDocId)).outcome, "complete");
    if (stateFrames) {
      await until(() => stateFramesReceived.length >= 1, {
        label: "initial view-state snapshot on join",
      });
    }
    let nextR = 1;
    const sendState = async (op) => {
      const r = nextR++;
      assert.equal(client.sendState(pageDocId, r, op), true);
      await until(() => stateFramesReceived.some((f) => f.r === r), {
        label: `state reply r=${r}`,
      });
      return stateFramesReceived.find((f) => f.r === r);
    };
    return { client, link, conn, pageDocId, stateFrames: stateFramesReceived, sendState };
  };

  return { host, storage, page, call, tool, edit, ownerToken, viewerToken, modHash, connectPeer };
}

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

test("WS state writes and MCP set_view_state sync across peers, views, and restarts without Automerge state docs", async (t) => {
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

  // Connect no longer advertises an Automerge `documents.state` descriptor.
  const conn = await h.call(h.host, "/api/connect");
  assert.equal(conn.status, 200);
  assert.equal(Object.hasOwn(conn.body.documents, "state"), false);

  // Legacy HTTP route `/internal/view-state` is gone.
  const gone = await h.call(h.host, "/internal/view-state", {
    view_id: "scatter",
    patch: { threshold: 0.9 },
  });
  assert.equal(gone.status, 404);

  // Connect Editor A, Editor B, a Viewer, and an older build (`stateFrames: false`).
  const editorA = await h.connectPeer(h.host, { role: "editor" });
  const editorB = await h.connectPeer(h.host, { role: "editor" });
  const viewer = await h.connectPeer(h.host, { role: "viewer" });
  const oldTab = await h.connectPeer(h.host, { role: "editor", stateFrames: false });

  // Viewer write gets non-fatal permission_denied; host state unchanged; socket stays open.
  const kThresh = viewStateKey("scatter", "root", "threshold", 1);
  const kRun = channelStateKey("selection.run", 1);
  const viewerReply = await viewer.sendState({
    view_id: "scatter",
    patch: { threshold: 0.99 },
  });
  assert.equal(viewerReply.error?.code, "permission_denied");
  assert.equal(h.host.stateDoc(), undefined);
  assert.equal(viewer.conn.closed, false);

  // Editor A writes shared key + linked channel directly over WS `t: "state"`.
  const replyA = await editorA.sendState({
    view_id: "scatter",
    view_revision: "1",
    patch: { threshold: 0.75, selectedRun: "run-14" },
  });
  assert.equal(replyA.error, undefined);
  assert.equal(replyA.seq, 1);
  assert.equal(replyA.sets?.[kThresh], "0.75");
  assert.equal(replyA.sets?.[kRun], '"run-14"');

  // Editor B and Viewer receive the broadcast delta without `r`; oldTab receives nothing.
  await until(() => editorB.stateFrames.some((f) => f.seq === 1), {
    label: "Editor B receives broadcast delta",
  });
  const broadcastB = editorB.stateFrames.find((f) => f.seq === 1);
  assert.equal(broadcastB.r, undefined);
  assert.equal(broadcastB.sets?.[kThresh], "0.75");
  assert.equal(broadcastB.sets?.[kRun], '"run-14"');
  await until(() => viewer.stateFrames.some((f) => f.seq === 1), {
    label: "Viewer receives broadcast delta",
  });
  assert.equal(
    oldTab.stateFrames.length,
    0,
    "old build without view_state=1 receives no state frames",
  );

  // `/api/connect` now includes the plain `view_state` snapshot.
  const connAfter = await h.call(h.host, "/api/connect");
  assert.equal(connAfter.body.view_state?.seq, 1);
  assert.equal(connAfter.body.view_state?.values?.[kThresh], "0.75");

  // Companion view reading the same channel sees the live value via read_page.
  const readSummary = await h.tool(h.host, "read_page", { view_id: "summary" });
  assert.equal(readSummary.status, 200);
  assert.deepEqual(readSummary.body.view.live_state, {
    shared: {},
    channels: { "selection.run": "run-14" },
  });

  // Agent updates shared state via solo edit_page set_view_state with expected fence
  // and broadcasts the delta to connected browsers.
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
  await until(() => editorA.stateFrames.some((f) => f.seq === 2 && f.sets?.[kThresh] === "0.9"), {
    label: "Editor A receives MCP set_view_state broadcast",
  });

  // Retry with same nonce replays receipt cleanly without bumping seq.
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
  assert.deepEqual(retry.body, agentWrite.body);
  assert.equal(stateSeq(h.host.stateDoc()), 2);

  // Restarting the Page host reloads plain buckets from DO storage.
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

test("stateSeq advances monotonically across WS browser writes and MCP set_view_state, and stays flat on no-op", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const peer = await h.connectPeer(h.host);
  const k = viewStateKey("scatter", "root", "threshold", 1);

  assert.equal(stateSeq(h.host.stateDoc()), 0);
  const w1 = await peer.sendState({ view_id: "scatter", patch: { threshold: 0.8 } });
  assert.equal(w1.seq, 1);
  assert.equal(stateSeq(h.host.stateDoc()), 1);

  // No-op ack returns same seq without writing.
  const noop = await peer.sendState({ view_id: "scatter", patch: { threshold: 0.8 } });
  assert.equal(noop.seq, 1);
  assert.equal(noop.sets, undefined);

  const agent = await h.edit(h.host, [
    { op: "set_view_state", view_id: "scatter", patch: { threshold: 0.9 } },
  ]);
  assert.equal(agent.status, 200, JSON.stringify(agent.body));
  assert.equal(stateSeq(h.host.stateDoc()), 2);

  const reset = await peer.sendState({ view_id: "scatter", reset: ["threshold"] });
  assert.equal(reset.seq, 3);
  assert.deepEqual(reset.deletes, [k]);
  assert.equal(stateSeq(h.host.stateDoc()), 3);

  // Refused MCP set_view_state never blocks subsequent WS writes.
  const conflict = await h.edit(h.host, [
    {
      op: "set_view_state",
      view_id: "scatter",
      patch: { threshold: 0.4 },
      expected: { threshold: 0.123 },
    },
  ]);
  assert.equal(conflict.status, 409);
  const w4 = await peer.sendState({ view_id: "scatter", patch: { threshold: 0.65 } });
  assert.equal(w4.seq, 4);
  assert.equal(h.host.stateDoc().values[k], "0.65");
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

    const clean = await h.edit(h.host, [update(pair, initial)]);
    assert.equal(clean.status, 200, JSON.stringify(clean.body));
    const expected = await read();
    assert.deepEqual(expected, pair);
    assert.equal(stateSeq(h.host.stateDoc()), before + 1);

    const peer = await h.connectPeer(h.host);
    const value = competingKey === "label" ? "Second check" : 27500;
    const reply = await peer.sendState({ view_id, patch: { [competingKey]: value } });
    assert.equal(reply.seq, before + 2);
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

test("title-only set_view keeps mounted controls writing, while stale state_since generation is refused non-fatally", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const peer = await h.connectPeer(h.host);
  const gen1 = viewStateKey("scatter", "root", "threshold", 1);
  const gen3 = viewStateKey("scatter", "root", "threshold", 3);

  await peer.sendState({
    view_id: "scatter",
    state_since: { threshold: 1 },
    patch: { threshold: 0.8 },
  });

  // Title-only set_view bumps view_revision ("1" -> "2") without bumping state_since.
  // Mounted views (which don't remount on title edits) keep writing cleanly!
  const renamed = await saveView(h, "scatter", {
    ...THRESHOLD,
    title: "Renamed Scatter",
    view_revision: "1",
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  const afterRename = await peer.sendState({
    view_id: "scatter",
    state_since: { threshold: 1 },
    patch: { threshold: 0.85 },
  });
  assert.equal(afterRename.error, undefined);
  assert.equal(h.host.stateDoc().values[gen1], "0.85");

  // reset_state advances threshold to generation 2; stale state_since is refused non-fatally.
  const moved = await saveView(h, "scatter", {
    ...THRESHOLD,
    title: "Renamed Scatter",
    view_revision: "2",
    reset_state: true,
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));

  const seqBefore = stateSeq(h.host.stateDoc());
  const stale = await peer.sendState({
    view_id: "scatter",
    state_since: { threshold: 1 },
    patch: { threshold: 0.9 },
  });
  assert.equal(stale.error?.code, "state_stale_view");
  assert.equal(peer.conn.closed, false, "state refusal must never close the shared socket");
  assert.equal(stateSeq(h.host.stateDoc()), seqBefore);

  // Writing with generation 3 succeeds and prunes obsolete gen-1 key.
  const fresh = await peer.sendState({
    view_id: "scatter",
    state_since: { threshold: 3 },
    patch: { threshold: 0.7 },
  });
  assert.equal(fresh.error, undefined);
  assert.equal(h.host.stateDoc().values[gen3], "0.7");
  assert.equal(h.host.stateDoc().values[gen1], undefined);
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

test("channel type rules across unmounted views are enforced on both WS browser writes and MCP writes", async (t) => {
  const h = await stateHost(t);
  const saved = await saveView(h, "scatter", {
    state: { run: null },
    persistence: { run: { scope: "channel", name: "selection.run", type: "string" } },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const peer = await h.connectPeer(h.host);
  const kRun = channelStateKey("selection.run", 1);

  const badWs = await peer.sendState({ channel: "selection.run", patch: { value: 7 } });
  assert.equal(badWs.error?.code, "invalid_state");
  assert.equal(peer.conn.closed, false);

  const goodWs = await peer.sendState({
    channel: "selection.run",
    patch: { value: "run-browser" },
  });
  assert.equal(goodWs.error, undefined);
  assert.equal(h.host.stateDoc().values[kRun], '"run-browser"');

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

test("an unsupported stored view-state format lets the Page open and refuses set_view with persistence before committing", async (t) => {
  const h = await stateHost(t);
  await h.storage.put(VIEW_STATE_META_KEY, { format: 2, seq: 1 });
  const restarted = h.page();
  const read = await h.tool(restarted, "read_page", {});
  assert.equal(read.status, 200);
  assert.equal(restarted.stateDoc(), undefined);
  const refused = await saveView({ ...h, host: restarted }, "blocked", THRESHOLD);
  assert.equal(refused.status, 409);
  assert.equal(
    restarted.viewDoc("blocked"),
    undefined,
    "view must not commit when state format is unsupported",
  );
  assert.deepEqual(await h.storage.get(VIEW_STATE_META_KEY), { format: 2, seq: 1 });
});

test("WS browser writes enforce StateRateLimiter with non-fatal state_rate_limited without closing the socket", async (t) => {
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

  assert.equal((await peer.sendState({ view_id: "scatter", patch: { threshold: 0.1 } })).seq, 1);
  assert.equal((await peer.sendState({ view_id: "scatter", patch: { threshold: 0.2 } })).seq, 2);
  const limited = await peer.sendState({ view_id: "scatter", patch: { threshold: 0.3 } });
  assert.equal(limited.error?.code, "state_rate_limited");
  assert.equal(peer.conn.closed, false);

  clock += 250;
  const retried = await peer.sendState({ view_id: "scatter", patch: { threshold: 0.3 } });
  assert.equal(retried.error, undefined);
  assert.equal(retried.seq, 3);
  assert.equal(h.host.stateDoc().values[k], "0.3");
});

test("boot lazily migrates a legacy Automerge pages.state document and serves it over WS", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const k = viewStateKey("scatter", "root", "threshold", 1);

  let legacyDoc = A.change(A.init({ actor: "cc".repeat(16) }), { time: 0 }, (d) => {
    d.format = 1;
    d.seq = 0;
    d.values = {};
  });
  legacyDoc = A.change(legacyDoc, (d) => {
    d.values[k] = new A.ImmutableString("0.77");
  });
  const treeId = treeIdForDocument(await stateDocumentId(pageId));
  const docStore = new DocStore(new PlainByteStore(h.storage));
  await docStore.compact(treeId, A.save(legacyDoc), A.getHeads(legacyDoc));
  await h.storage.put(LEGACY_STATE_MARKER_KEY, { format: 1 });
  A.free(legacyDoc);

  const restarted = h.page();
  const read = await h.tool(restarted, "read_page", { view_id: "scatter" });
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.view.live_state, { shared: { threshold: 0.77 }, channels: {} });
  assert.equal(await h.storage.get(LEGACY_STATE_MARKER_KEY), undefined);
  assert.equal(await new DocStore(new PlainByteStore(h.storage)).read(treeId), null);

  const peer = await h.connectPeer(restarted);
  assert.equal(peer.stateFrames[0]?.values?.[k], "0.77");
});

test("unsupported Page schema stamp refuses both MCP set_view_state and WS state writes", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const r0 = await h.tool(h.host, "read_page", {});
  const peer = await h.connectPeer(h.host, { features: ["comments-doc"] });
  await h.host.handle.change((d) => {
    d.schema = { features: ["comments-doc", "future-feature"] };
  });
  await h.host.flush();

  const wsRefused = await peer.sendState({ view_id: "scatter", patch: { threshold: 0.8 } });
  assert.equal(wsRefused.error?.code, "unsupported_schema_feature");
  assert.equal(peer.conn.closed, false);

  const restarted = h.page();
  const retried = await h.tool(restarted, "edit_page", {
    revision: r0.body.revision,
    nonce: "state-unsupported-schema",
    operations: [{ op: "set_view_state", view_id: "scatter", patch: { threshold: 0.8 } }],
  });
  assert.equal(retried.status, 409, JSON.stringify(retried.body));
  assert.equal(retried.body.code, "unsupported_schema_feature");
});

test("relinking a channel-bound key refuses stale state_since without redirecting writes to the new channel", async (t) => {
  const h = await stateHost(t);
  assert.equal(
    (
      await saveView(h, "picker", {
        state: { run: null },
        persistence: {
          run: { scope: "channel", name: "selection.a", mode: "read-write", type: "string" },
        },
      })
    ).status,
    200,
  );
  const peer = await h.connectPeer(h.host);

  // Agent relinks `run` from selection.a to selection.b (advancing state_since.run to 2).
  const relinked = await saveView(h, "picker", {
    view_revision: "1",
    state: { run: null },
    persistence: {
      run: { scope: "channel", name: "selection.b", mode: "read-write", type: "string" },
    },
  });
  assert.equal(relinked.status, 200, JSON.stringify(relinked.body));

  const stale = await peer.sendState({
    view_id: "picker",
    state_since: { run: 1 },
    patch: { run: "r1" },
  });
  assert.equal(stale.error?.code, "state_stale_view");
  assert.equal(h.host.stateDoc()?.values?.[channelStateKey("selection.a", 1)], undefined);
  assert.equal(h.host.stateDoc()?.values?.[channelStateKey("selection.b", 1)], undefined);
});

test("recovering from an ambiguous storage.sync() failure broadcasts a full snapshot to both writer and peers", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const peerA = await h.connectPeer(h.host);
  const peerB = await h.connectPeer(h.host);
  const k = viewStateKey("scatter", "root", "threshold", 1);

  // Fail storage.sync() once after storage.put() has already persisted seq=1.
  let failSyncOnce = true;
  const origSync = h.storage.sync.bind(h.storage);
  h.storage.sync = async () => {
    if (failSyncOnce) {
      failSyncOnce = false;
      throw new Error("transient sync failure");
    }
    return origSync();
  };

  const first = await peerA.sendState({
    view_id: "scatter",
    state_since: { threshold: 1 },
    patch: { threshold: 0.77 },
  });
  assert.equal(first.error?.code, "io");
  assert.equal(
    peerB.stateFrames.some((f) => f.values?.[k] === "0.77" || f.sets?.[k] === "0.77"),
    false,
  );

  // Writer retries the same write: host reloads dirty storage and broadcasts a
  // full snapshot (with values + seq=1) to BOTH writer (with r) and peer B.
  const retry = await peerA.sendState({
    view_id: "scatter",
    state_since: { threshold: 1 },
    patch: { threshold: 0.77 },
  });
  assert.equal(retry.error, undefined);
  assert.equal(retry.seq, 1);
  assert.equal(retry.values?.[k], "0.77");
  await until(() => peerB.stateFrames.some((f) => f.seq === 1 && f.values?.[k] === "0.77"), {
    label: "peer B receives recovered snapshot after sync failure",
  });
});

test("a browser t: state write gets page_recovery_blocked while the page recovers", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const peer = await h.connectPeer(h.host);

  h.host.recoveryBlocked = {
    code: "page_recovery_blocked",
    pending: true,
    message: "A pending edit exceeds this Page's history capacity.",
  };
  const blocked = await peer.sendState({
    view_id: "scatter",
    state_since: { threshold: 1 },
    patch: { threshold: 0.91 },
  });
  assert.equal(blocked.error?.code, "page_recovery_blocked");
  assert.equal(peer.conn.closed, false);

  delete h.host.recoveryBlocked;
  const open = await peer.sendState({
    view_id: "scatter",
    state_since: { threshold: 1 },
    patch: { threshold: 0.92 },
  });
  assert.equal(open.error, undefined);
  assert.equal(open.seq, 1);
});

test("homogeneous set_view_state batch updates multiple channels atomically, broadcasts once, survives restart, and replays idempotently", async (t) => {
  const h = await stateHost(t);
  const peer = await h.connectPeer(h.host);
  const kDrop = channelStateKey("perf.drop", 1);
  const kMetric = channelStateKey("perf.metric", 1);
  const framesBefore = peer.stateFrames.length;
  const seqBefore = stateSeq(h.host.stateDoc());

  const batchOps = [
    { op: "set_view_state", channel: "perf.drop", patch: { value: 18 } },
    { op: "set_view_state", channel: "perf.metric", patch: { value: "p95" } },
  ];
  const res = await h.edit(h.host, batchOps, "batch-channels-1");
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(stateSeq(h.host.stateDoc()), seqBefore + 1);
  assert.deepEqual(res.body.result.edits, [
    { op: "set_view_state", channel: "perf.drop", changed: true },
    { op: "set_view_state", channel: "perf.metric", changed: true },
  ]);

  await until(() => peer.stateFrames.some((f) => f.seq === seqBefore + 1), {
    label: "peer receives single combined WS delta for batch",
  });
  const newFrames = peer.stateFrames.slice(framesBefore);
  assert.equal(newFrames.length, 1);
  assert.equal(newFrames[0].seq, seqBefore + 1);
  assert.deepEqual(newFrames[0].sets, { [kDrop]: "18", [kMetric]: '"p95"' });

  // Nonce idempotency replay returns the identical multi-edit receipt without bumping seq.
  const replay = await h.edit(h.host, batchOps, "batch-channels-1");
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, res.body);
  assert.equal(stateSeq(h.host.stateDoc()), seqBefore + 1);

  // Restart reloads both channels from DO storage.
  const restarted = h.page();
  const connAfter = await h.call(restarted, "/api/connect");
  assert.equal(connAfter.status, 200);
  assert.equal(connAfter.body.view_state?.seq, seqBefore + 1);
  assert.equal(connAfter.body.view_state?.values?.[kDrop], "18");
  assert.equal(connAfter.body.view_state?.values?.[kMetric], '"p95"');
});

test("set_view_state batch rolls back atomically when a later op fails its expected fence", async (t) => {
  const h = await stateHost(t);
  const kDrop = channelStateKey("perf.drop", 1);
  const kMetric = channelStateKey("perf.metric", 1);

  const seed = await h.edit(h.host, [
    { op: "set_view_state", channel: "perf.drop", patch: { value: 10 } },
    { op: "set_view_state", channel: "perf.metric", patch: { value: "p50" } },
  ]);
  assert.equal(seed.status, 200, JSON.stringify(seed.body));

  const peer = await h.connectPeer(h.host);
  const framesBefore = peer.stateFrames.length;
  const seqBefore = stateSeq(h.host.stateDoc());

  const conflicted = await h.edit(h.host, [
    { op: "set_view_state", channel: "perf.drop", patch: { value: 42 }, expected: { value: 10 } },
    {
      op: "set_view_state",
      channel: "perf.metric",
      patch: { value: "p99" },
      expected: { value: "stale-value" },
    },
  ]);
  assert.equal(conflicted.status, 409, JSON.stringify(conflicted.body));
  assert.match(conflicted.body.error, /Channel "perf\.metric" changed/);
  assert.equal(stateSeq(h.host.stateDoc()), seqBefore);
  assert.equal(h.host.stateDoc().values[kDrop], "10");
  assert.equal(h.host.stateDoc().values[kMetric], '"p50"');
  assert.equal(peer.stateFrames.length, framesBefore);

  // Storage also stayed untouched across restart.
  const restarted = h.page();
  const connAfter = await h.call(restarted, "/api/connect");
  assert.equal(connAfter.body.view_state?.seq, seqBefore);
  assert.equal(connAfter.body.view_state?.values?.[kDrop], "10");
  assert.equal(connAfter.body.view_state?.values?.[kMetric], '"p50"');
});

test("mixing set_view_state with non-state operations still rejects with 400 invalid_arguments", async (t) => {
  const h = await stateHost(t);
  const mixed = await h.edit(h.host, [
    { op: "set_view_state", channel: "perf.drop", patch: { value: 12 } },
    { op: "replace_match", node_id: "n0", match_text: "Body", replacement: "Changed" },
  ]);
  assert.equal(mixed.status, 400, JSON.stringify(mixed.body));
  assert.match(mixed.body.error, /holds only set_view_state operations/);
  assert.equal(h.host.stateDoc(), undefined);
});
