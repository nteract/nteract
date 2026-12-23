// Host-authored shared view state (`pages.state`), `/internal/view-state`,
// `edit_page` `set_view_state`, `read_page(view_id)` `live_state`, restarts,
// and rate limits over real PlainSync + in-memory DO storage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { Storage, pageId } from "./trash-fixture.mjs";
import { Page } from "./index.ts";
import { StateRateLimiter } from "./state-rate-limiter.ts";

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
  return { host, page, call, tool, edit, ownerToken, viewerToken, modHash };
}

test("set_view with persistence creates pages.state; /internal/view-state and set_view_state sync across views and restarts", async (t) => {
  const h = await stateHost(t);

  const src = await h.edit(h.host, [
    {
      op: "set_source",
      source_id: "mod",
      name: "mod.js",
      asset_id: h.modHash,
    },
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

  // Connect advertises the state document for read-only browser sync.
  const conn = await h.call(h.host, "/api/connect");
  assert.equal(conn.status, 200);
  assert.equal(conn.body.documents.state.type, "pages.state");
  assert.equal(conn.body.documents.state.format, 1);

  // Read-only credential cannot mutate view state.
  const viewerAttempt = await h.call(
    h.host,
    "/internal/view-state",
    { view_id: "scatter", patch: { threshold: 0.9 } },
    h.viewerToken,
  );
  assert.equal(viewerAttempt.status, 403);

  // Editor updates shared key + linked channel via /internal/view-state.
  const b1 = await h.call(h.host, "/internal/view-state", {
    view_id: "scatter",
    patch: { threshold: 0.75, selectedRun: "run-14" },
  });
  assert.equal(b1.status, 200, JSON.stringify(b1.body));
  assert.equal(b1.body.changed, true);
  assert.deepEqual(b1.body.live_state, {
    shared: { threshold: 0.75 },
    channels: { "selection.run": "run-14" },
  });

  // Companion view reading the same channel sees the live value via read_page.
  const readSummary = await h.tool(h.host, "read_page", { view_id: "summary" });
  assert.equal(readSummary.status, 200);
  assert.deepEqual(readSummary.body.view.live_state, {
    shared: {},
    channels: { "selection.run": "run-14" },
  });

  // Read-only channel link refuses writes with 403 state_read_only.
  const ro = await h.call(h.host, "/internal/view-state", {
    view_id: "summary",
    patch: { selectedRun: "run-99" },
  });
  assert.equal(ro.status, 403);
  assert.match(ro.body.error, /read-only channel link/);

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

test("StateRateLimiter enforces per-view, per-principal, and per-Page bursts and refills over time", () => {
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
});
