// Host-authored shared view state (`pages.state`), `/internal/view-state`,
// `edit_page` `set_view_state`, `read_page(view_id)` `live_state`, restarts,
// and rate limits over real PlainSync + in-memory DO storage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { Storage, pageId } from "./trash-fixture.mjs";
import { Page } from "./index.ts";
import { StateRateLimiter } from "./state-rate-limiter.ts";
import { DocStore } from "../sync/doc-store.ts";
import { derivedDocumentId, stateDocUuid } from "../shared/document-ids.ts";
import { treeOf } from "./plain-sync.ts";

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
  return { host, storage, page, call, tool, edit, ownerToken, viewerToken, modHash };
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

test("each applied write answers with the state document's next seq", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const write = (body) => h.call(h.host, "/internal/view-state", { view_id: "scatter", ...body });
  const seq = async (body) => (await write(body)).body.state_seq;
  assert.equal(await seq({ patch: { threshold: 0.8 } }), 1);
  assert.equal(await seq({ patch: { threshold: 0.8 } }), 1, "a no-op keeps the seq");
  const agent = await h.edit(h.host, [
    { op: "set_view_state", view_id: "scatter", patch: { threshold: 0.9 } },
  ]);
  assert.equal(agent.status, 200, JSON.stringify(agent.body));
  assert.equal(h.host.stateDoc().seq, 2, "an agent's write counts too");
  assert.equal(await seq({ reset: ["threshold"] }), 3);
});

test("a write from a mount of an earlier view revision is refused before it changes anything", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const write = (body) => h.call(h.host, "/internal/view-state", { view_id: "scatter", ...body });
  assert.equal((await write({ view_revision: "1", patch: { threshold: 0.8 } })).status, 200);
  const moved = await saveView(h, "scatter", {
    ...THRESHOLD,
    view_revision: "1",
    reset_state: true,
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));

  const before = h.host.stateDoc().seq;
  for (const body of [{ patch: { threshold: 0.9 } }, { reset: ["threshold"] }]) {
    const stale = await write({ view_revision: "1", ...body });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, "View changed before this state update.");
  }
  assert.equal(h.host.stateDoc().seq, before);
  assert.equal((await write({ view_revision: "2", patch: { threshold: 0.7 } })).status, 200);
  // A writer that names no revision is not fenced.
  assert.equal((await write({ patch: { threshold: 0.6 } })).status, 200);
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
  const before = h.host.stateDoc().seq;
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
  assert.equal(h.host.stateDoc().seq, before);
  assert.equal((await write({ reset: ["run"] })).status, 200);
  assert.equal(h.host.stateDoc().seq, before + 1);
});

test("direct channel writes are checked against the views that link the channel", async (t) => {
  const h = await stateHost(t);
  const saved = await saveView(h, "scatter", {
    state: { run: null },
    persistence: { run: { scope: "channel", name: "selection.run", type: "string" } },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const browser = (value) =>
    h.call(h.host, "/internal/view-state", { channel: "selection.run", patch: { value } });
  const agent = (value) =>
    h.edit(h.host, [{ op: "set_view_state", channel: "selection.run", patch: { value } }]);
  for (const write of [browser, agent]) {
    const refused = await write(7);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.error, /must be string, received number/);
    const accepted = await write(`run-${write.name}`);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  }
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

test("channel alias overlap and view-scoped cross-view channel types are rejected", async (t) => {
  const h = await stateHost(t);
  assert.equal(
    (
      await saveView(h, "typed", {
        state: { score: 0.5 },
        persistence: {
          score: { scope: "channel", name: "eval.score", mode: "read", type: "number" },
        },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await saveView(h, "writer", {
        state: { a: null, b: null },
        persistence: {
          a: { scope: "channel", name: "eval.score", mode: "read-write" },
          b: { scope: "channel", name: "eval.score", mode: "read-write" },
        },
      })
    ).status,
    200,
  );
  const badType = await h.call(h.host, "/internal/view-state", {
    view_id: "writer",
    patch: { a: "93%" },
  });
  assert.equal(badType.status, 400);
  const aliasOverlap = await h.call(h.host, "/internal/view-state", {
    view_id: "writer",
    patch: { a: 0.9 },
    reset: ["b"],
  });
  assert.equal(aliasOverlap.status, 400);
});

test("browser patches only scan the journal after an interrupted state write on the same host", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const patch = (threshold) => ({ view_id: "scatter", patch: { threshold } });
  const write = (host, value) => h.call(host, "/internal/view-state", patch(value));
  const edit = (value, nonce) => h.edit(h.host, [{ op: "set_view_state", ...patch(value) }], nonce);
  assert.equal((await edit(0.1, "first")).status, 200);
  const lists = t.mock.method(h.storage, "list").mock;
  const scans = () =>
    lists.calls.filter(({ arguments: [opts] }) => opts?.prefix === "host/operation/").length;
  assert.equal((await write(h.host, 0.2)).body.state_seq, 2);
  assert.equal(scans(), 0);

  const put = h.storage.put.bind(h.storage);
  h.storage.put = async (key, value) => {
    await put(key, value);
    if (
      typeof key === "object" &&
      Object.values(key).some((entry) => entry?.doc === "state" && entry.pending)
    )
      throw new Error("lost state journal acknowledgement");
  };
  assert.equal((await edit(0.3, "interrupted")).status, 500);
  h.storage.put = put;
  assert.equal((await edit(0.1, "first")).status, 200);
  lists.resetCalls();
  assert.equal((await write(h.host, 0.4)).body.state_seq, 4);
  assert.equal(scans(), 1);
  const retry = await edit(0.3, "interrupted");
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(h.host.stateDoc().seq, 4, "retry replays the receipt without another edit");
  assert.equal((await write(h.host, 0.5)).body.state_seq, 5);
  assert.equal(scans(), 1);

  const restarted = h.page();
  assert.equal((await h.tool(restarted, "read_page")).status, 200);
  lists.resetCalls();
  assert.equal((await write(restarted, 0.6)).body.state_seq, 6);
  assert.equal(scans(), 0);
});

test("pages.state boot capacity deferral preserves completed replays, blocks overtaking browser writes, and recovers monotonically", async (t) => {
  const h = await stateHost(t);
  assert.equal((await saveView(h, "scatter", THRESHOLD)).status, 200);
  const stateTree = treeOf(derivedDocumentId(await stateDocUuid(pageId)));

  const r0 = await h.tool(h.host, "read_page", {});
  // Complete one set_view_state (seq -> 1).
  const firstStateArgs = {
    revision: r0.body.revision,
    nonce: "state-completed-1",
    operations: [{ op: "set_view_state", view_id: "scatter", patch: { threshold: 0.6 } }],
  };
  const first = await h.tool(h.host, "edit_page", firstStateArgs);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(h.host.stateDoc().seq, 1);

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

  // Browser state write cannot overtake the deferred state intent and fork seq,
  // and repeated attempts are still charged against the state rate limiter
  // before scanning the operation journal. Freeze Date.now during the burst so
  // slow CI runners never replenish a token mid-burst.
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const overtaken = await h.call(restarted, "/internal/view-state", {
    view_id: "scatter",
    patch: { threshold: 0.9 },
  });
  assert.equal(overtaken.status, 409, JSON.stringify(overtaken.body));
  assert.equal(overtaken.body.code, "page_recovery_blocked");

  const blockedTool = await h.tool(restarted, "edit_page", {
    ...firstStateArgs,
    nonce: "state-new-over-pending",
  });
  assert.equal(blockedTool.status, 409);
  assert.equal(blockedTool.body.code, "page_recovery_blocked");

  // Exhaust the per-view burst limiter (10) against the deferred state intent:
  // the 11th attempt must be rejected with 429 without scanning the journal.
  for (let i = 0; i < 9; i++) {
    const blocked = await h.call(restarted, "/internal/view-state", {
      view_id: "scatter",
      patch: { threshold: 0.9 },
    });
    assert.equal(blocked.status, 409);
  }
  let listed = 0;
  const origList = h.storage.list.bind(h.storage);
  h.storage.list = async (...args) => {
    listed++;
    return origList(...args);
  };
  const throttled = await h.call(restarted, "/internal/view-state", {
    view_id: "scatter",
    patch: { threshold: 0.9 },
  });
  h.storage.list = origList;
  assert.equal(throttled.status, 429, JSON.stringify(throttled.body));
  assert.equal(listed, 0, "rate-limited request returns 429 before scanning the journal");

  // Once capacity returns and one token replenishes (+250 ms), retrying on the
  // same host recovers the pending intent inline before applying the browser
  // write (seq 1 -> 2 -> 3).
  capped = false;
  clock += 250;
  const recovered = await h.call(restarted, "/internal/view-state", {
    view_id: "scatter",
    patch: { threshold: 0.9 },
  });
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal(recovered.body.state_seq, 3);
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
  assert.equal((await h.tool(restarted, "read_page", {})).status, 200);
  const retried = await h.tool(restarted, "edit_page", stateArgs);
  assert.equal(retried.status, 409, JSON.stringify(retried.body));
  assert.equal(retried.body.code, "unsupported_schema_feature");
});
