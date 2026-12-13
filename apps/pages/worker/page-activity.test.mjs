import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "../model/page.ts";
import { nodeAddresses } from "../model/addresses.ts";
import { PageActivity, ACTIVITY_LIMITS } from "./page-activity.ts";
import { pageAccess } from "./access.ts";

const pageId = "33333333-3333-4333-8333-333333333333";
const identity = (extra = {}) => ({
  principal: "user:owner",
  displayName: "Example Person",
  driver: "ChatGPT",
  namespace: "user",
  canWrite: true,
  expiresAt: 120_000,
  ...extra,
});
function fixture(t, markdown = "A visible selected passage. Another useful passage.") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const doc = A.change(A.from(createPageData({ pageId })), (draft) =>
    initializePage(draft, markdown),
  );
  const metadata = { pageId, owner: "user:owner", acl: { members: {}, revision: 0 } };
  let profiles = {};
  const broadcasts = [];
  const options = {
    pageId,
    access: (identity) => pageAccess(metadata, identity),
    profiles: () => profiles,
    onChange: (value) => broadcasts.push(value),
  };
  const activity = new PageActivity(options);
  t.after(() => {
    activity.close();
    A.free(doc);
  });
  return {
    activity,
    metadata,
    broadcasts,
    options,
    doc,
    blockId: Object.keys(doc.blocks)[0],
    node: nodeAddresses(doc, Object.keys(doc.blocks)[0])[0],
    profiles(value) {
      profiles = value;
    },
  };
}
// A report as the host passes it: `heads` is what args.revision names.
const report = (f, args = {}, person = identity(), heads = undefined) =>
  f.activity.report(
    f.doc,
    person,
    { page_id: pageId, message: "Reviewing this passage", ...args },
    heads,
  );
const lease = ({ progress_id, lease_token }) => ({ progress_id, lease_token });

test("progress leases separate two agents on one account without changing document history", (t) => {
  const f = fixture(t),
    before = A.save(f.doc),
    heads = A.getHeads(f.doc);
  const one = report(
    f,
    { targets: [{ node_id: f.node, match_text: "selected passage" }], revision: "r1" },
    identity(),
    heads,
  );
  const two = report(f);
  assert.notEqual(one.progress_id, two.progress_id);
  assert.notEqual(one.lease_token, two.lease_token);
  assert.throws(() => report(f, { ...lease(one), lease_token: two.lease_token }), { status: 403 });
  const renewed = report(f, { ...lease(one), message: "Checking sources" });
  assert.equal(renewed.lease_token, undefined);
  assert.equal(renewed.targets[0].quote, "selected passage");
  assert.equal(f.activity.read(f.doc).progress.length, 2);
  for (const value of [f.activity.snapshot(), f.activity.read(f.doc), ...f.broadcasts]) {
    assert.ok(!JSON.stringify(value).includes(one.lease_token));
    assert.ok(!JSON.stringify(value).includes(two.lease_token));
    assert.ok(!JSON.stringify(value).includes("lease_token"));
  }
  const cleared = f.activity.report(f.doc, identity(), {
    page_id: pageId,
    ...lease(one),
    clear: true,
  });
  assert.equal(cleared.cleared, true);
  assert.deepEqual(
    f.activity.read(f.doc).progress.map((value) => value.progress_id),
    [two.progress_id],
  );
  assert.deepEqual(A.getHeads(f.doc), heads);
  assert.deepEqual(A.save(f.doc), before);
});

test("lease ownership, scope and payload validation reject without replacing accepted progress", (t) => {
  const f = fixture(t),
    one = report(f);
  f.metadata.acl.members["user:other"] = { role: "editor", generation: 1 };
  assert.throws(() => report(f, lease(one), identity({ principal: "user:other" })), {
    status: 403,
  });
  assert.throws(() => report(f, lease(one), identity({ namespace: "another" })), { status: 403 });
  assert.throws(() => report(f, {}, identity({ canWrite: false })), { status: 403 });
  for (const args of [
    { unknown: true },
    { message: "" },
    { message: "x".repeat(241) },
    { message: "line\nbreak" },
    { progress_id: one.progress_id },
    { lease_token: one.lease_token },
    { clear: true },
    { clear: "yes" },
    { revision: "r1" },
    { ...lease(one), clear: true, targets: [] },
    { targets: "bad" },
  ])
    assert.throws(() => report(f, args), { status: 400 });
  assert.equal(f.activity.read(f.doc).progress.length, 1);
  assert.equal(f.activity.revision, 1);
});

test("server expiry clears broadcasts and credential expiry can shorten the lease", (t) => {
  const f = fixture(t);
  const first = report(f, {}, identity({ expiresAt: 2000 }));
  const second = report(f);
  assert.equal(first.expires_at, new Date(2000).toISOString());
  assert.equal(second.expires_at, new Date(61_000).toISOString());
  t.mock.timers.tick(1000);
  assert.deepEqual(
    f.activity.snapshot().progress.map((value) => value.progress_id),
    [second.progress_id],
  );
  t.mock.timers.tick(59_000);
  // Expiry is applied when the roster is next read, not by a host timer.
  assert.deepEqual(f.broadcasts.at(-1).progress.length, 1);
  f.activity.prune();
  assert.deepEqual(f.broadcasts.at(-1).progress, []);
  assert.throws(() => report(f, lease(second)), { status: 404 });
});

test("ACL generation change, removal and a fresh worker cannot revive old progress leases", (t) => {
  const f = fixture(t);
  const person = identity({ principal: "user:member" });
  f.metadata.acl.members[person.principal] = { role: "editor", generation: 1 };
  const first = report(f, {}, person);
  f.metadata.acl.members[person.principal] = { role: "editor", generation: 2 };
  assert.equal(f.activity.read(f.doc).progress.length, 0);
  assert.throws(() => report(f, lease(first), person), { status: 404 });
  report(f, {}, person);
  f.metadata.acl.members[person.principal] = { role: "viewer", generation: 3 };
  f.activity.prune();
  assert.deepEqual(f.broadcasts.at(-1).progress, []);
  const owner = report(f);
  const fresh = new PageActivity(f.options);
  t.after(() => fresh.close());
  assert.notEqual(fresh.epoch, f.activity.epoch);
  assert.equal(fresh.snapshot().progress.length, 0);
  assert.throws(
    () => fresh.report(f.doc, identity(), { page_id: pageId, ...lease(owner), message: "Resume" }),
    { status: 404 },
  );
});

test("bounded progress count and aggregate UTF-8 budget reject before changing existing records", (t) => {
  const passages = ["A", "B", "C"].map((end) => "甲".repeat(1023) + end);
  const f = fixture(t, passages.join("\n\n"));
  for (let i = 0; i < ACTIVITY_LIMITS.perPrincipal; i++) report(f);
  assert.throws(() => report(f), { status: 429 });
  f.activity.close();
  const nodes = nodeAddresses(f.doc, f.blockId);
  const targets = passages.map((match_text, index) => ({ node_id: nodes[index], match_text }));
  let rejected = false;
  for (let i = 0; i < ACTIVITY_LIMITS.progress; i++) {
    const person = identity({ principal: `user:${i}` });
    f.metadata.acl.members[person.principal] = { role: "editor", generation: 1 };
    const before = JSON.stringify(f.activity.snapshot()),
      broadcasts = f.broadcasts.length;
    try {
      report(f, { targets, revision: "r1" }, person, A.getHeads(f.doc));
    } catch (error) {
      assert.equal(error.status, 413);
      assert.equal(JSON.stringify(f.activity.snapshot()), before);
      assert.equal(f.broadcasts.length, broadcasts);
      rejected = true;
      break;
    }
  }
  assert.equal(rejected, true, "large multibyte quotes should hit the aggregate budget");
  f.activity.close();
  for (let i = 0; i < ACTIVITY_LIMITS.progress; i++) {
    f.metadata.acl.members[`user:${i}`] = { role: "editor", generation: 1 };
    report(f, {}, identity({ principal: `user:${i}` }));
  }
  f.metadata.acl.members["user:last"] = { role: "editor", generation: 1 };
  assert.throws(() => report(f, {}, identity({ principal: "user:last" })), { status: 429 });
});

test("reverse selections trust live native peers and expire on server time or disconnect", (t) => {
  const f = fixture(t);
  const profile = identity();
  f.profiles({ browser: profile });
  const path = ["blocks", f.blockId, "richText"];
  const value = {
    block_id: f.blockId,
    start: A.getCursor(f.doc, path, 2),
    end: A.getCursor(f.doc, path, 9),
    backward: false,
    heads: A.getHeads(f.doc),
  };
  f.activity.receive({
    senderId: "impostor",
    message: { kind: "selection", value, identity: profile },
  });
  assert.equal(f.activity.selections.size, 0);
  f.activity.receive({
    senderId: "browser",
    message: { kind: "selection", value: { ...value, heads: [] } },
  });
  assert.equal(f.activity.selections.size, 0);
  f.activity.receive({ senderId: "browser", message: { kind: "selection", value } });
  const peer = f.activity.read(f.doc).participants[0];
  assert.equal(peer.selection.kind, "selection");
  assert.equal(peer.last_seen, new Date(1000).toISOString());
  assert.equal(peer.principal, profile.principal);
  assert.equal("typing" in peer, false);
  t.mock.timers.tick(30_000);
  assert.equal(f.activity.read(f.doc).participants[0].selection, undefined);
  f.activity.receive({ senderId: "browser", message: { kind: "selection", value } });
  f.activity.receive({ senderId: "browser", message: { kind: "selection", value: null } });
  assert.equal(f.activity.selections.size, 0);
  f.activity.receive({ senderId: "browser", message: { kind: "selection", value } });
  f.profiles({ browser: { ...profile, driver: "Different browser lease" } });
  assert.equal(f.activity.read(f.doc).participants[0].selection, undefined);
  f.profiles({ browser: profile });
  f.activity.receive({ senderId: "browser", message: { kind: "selection", value } });
  f.profiles({});
  assert.deepEqual(f.activity.read(f.doc).participants, []);
  assert.equal(f.activity.selections.size, 0);
});

const blockTarget = (f) => [{ kind: "block", block_id: f.blockId }];
// An API-key agent session.
const agentIdentity = (extra = {}) => identity({ credentialKind: "api-key", ...extra });

test("an agent reads a selection by its node and offsets from that node's marker", (t) => {
  const f = fixture(t, "First paragraph.\n\nSecond paragraph.");
  const profile = identity();
  f.profiles({ browser: profile });
  const path = ["blocks", f.blockId, "richText"];
  const text = f.doc.blocks[f.blockId].richText;
  const [first, second] = nodeAddresses(f.doc, f.blockId);
  const send = (from, to) =>
    f.activity.receive({
      senderId: "browser",
      message: {
        kind: "selection",
        value: {
          block_id: f.blockId,
          start: A.getCursor(f.doc, path, from),
          end: A.getCursor(f.doc, path, to),
          backward: false,
          heads: A.getHeads(f.doc),
        },
      },
    });
  const selection = () => f.activity.read(f.doc).participants[0].selection;
  // "Second" sits in the second node; its marker is that node's unit 0.
  const at = text.indexOf("Second");
  send(at, at + "Second".length);
  assert.deepEqual(
    [selection().node_id, selection().start_utf16, selection().end_utf16, selection().quote],
    [second, 1, 1 + "Second".length, "Second"],
  );
  assert.equal("block_id" in selection(), false);
  // A caret after the first node's last character is at that node's end,
  // though the block offset is where the second node's marker stands.
  const boundary = text.indexOf("Second") - 1;
  send(boundary, boundary);
  assert.deepEqual(
    [selection().kind, selection().node_id, selection().caret_utf16],
    ["caret", first, boundary],
  );
});

test("an agent reads another agent's block-level write as the node it wrote", (t) => {
  const f = fixture(t, "First paragraph.\n\nSecond paragraph.");
  const [, second] = nodeAddresses(f.doc, f.blockId);
  const path = ["blocks", f.blockId, "richText"];
  const at = A.getCursor(f.doc, path, f.doc.blocks[f.blockId].richText.indexOf("Second") - 1);
  f.activity.agentEvent(agentIdentity(), "write", [{ kind: "block", block_id: f.blockId, at }]);
  assert.deepEqual(f.activity.read(f.doc).agents[0].targets, [{ kind: "node", node_id: second }]);
  // Browsers still get the block key, and draw a dot on the block.
  assert.equal(f.broadcasts.at(-1).agents[0].targets[0].block_id, f.blockId);
});

test("agent presence publishes its fade and expiry and follows them without a host timer", (t) => {
  const f = fixture(t);
  const timers = t.mock.method(globalThis, "setTimeout");
  assert.equal(f.activity.agentEvent(agentIdentity(), "write", blockTarget(f)), true);
  let [agent] = f.broadcasts.at(-1).agents;
  assert.equal(agent.state, "active");
  assert.equal(agent.driver, "ChatGPT");
  // The caret fades 15 s after the write and leaves 60 s after the last call.
  assert.equal(agent.idle_at, new Date(1000 + 15_000).toISOString());
  assert.equal(agent.expires_at, new Date(1000 + 60_000).toISOString());
  t.mock.timers.tick(15_000);
  // Nothing is announced on its own; the next read of the roster applies it.
  assert.equal(f.broadcasts.at(-1).agents[0].state, "active");
  [agent] = f.activity.snapshot().agents;
  assert.equal(agent.state, "idle");
  assert.equal(agent.idle_at, new Date(1000 + 15_000).toISOString());
  assert.equal(agent.expires_at, new Date(1000 + 60_000).toISOString());
  assert.equal(f.broadcasts.at(-1).agents[0].state, "idle");
  t.mock.timers.tick(45_000);
  assert.deepEqual(f.activity.snapshot().agents, []);
  assert.deepEqual(f.broadcasts.at(-1).agents, []);

  f.activity.agentEvent(agentIdentity(), "read", blockTarget(f));
  [agent] = f.broadcasts.at(-1).agents;
  assert.equal(agent.state, "reading");
  assert.equal(agent.idle_at, null);
  assert.equal(agent.expires_at, new Date(61_000 + 10_000).toISOString());
  t.mock.timers.tick(10_000);
  assert.deepEqual(f.activity.read(f.doc).agents, []);
  // Under celld a timer keeps the request that set it in flight; presence
  // sets none, so an edit's request ends when its response does.
  report(f);
  f.activity.receive({ senderId: "nobody", message: { kind: "selection", value: null } });
  assert.equal(timers.mock.callCount(), 0);
});

test("agent presence needs an agent driver, current read access and a live credential", (t) => {
  const f = fixture(t);
  const count = () => f.broadcasts.length;
  assert.equal(
    f.activity.agentEvent(identity({ driver: "Browser" }), "write", blockTarget(f)),
    false,
  );
  assert.equal(
    f.activity.agentEvent(identity({ principal: "user:stranger" }), "write", blockTarget(f)),
    false,
  );
  assert.equal(count(), 0);
  // A viewer can show where it is reading.
  f.metadata.acl.members["user:viewer"] = { role: "viewer", generation: 1 };
  const viewer = agentIdentity({ principal: "user:viewer", canWrite: false });
  assert.equal(f.activity.agentEvent(viewer, "read", blockTarget(f)), true);
  // A generation change hides it at the next prune.
  f.metadata.acl.members["user:viewer"] = { role: "viewer", generation: 2 };
  f.activity.prune();
  assert.deepEqual(f.broadcasts.at(-1).agents, []);
  // An expiring credential hides its caret when it expires.
  f.activity.agentEvent(agentIdentity({ expiresAt: 3000 }), "write", blockTarget(f));
  t.mock.timers.tick(2000);
  f.activity.prune();
  assert.deepEqual(f.broadcasts.at(-1).agents, []);
});

test("records key by account, harness and session label; the roster keeps eight", (t) => {
  const f = fixture(t);
  f.activity.agentEvent(
    agentIdentity({ driver: "Kilo", agent: "release agent" }),
    "write",
    blockTarget(f),
  );
  f.activity.agentEvent(
    agentIdentity({ driver: "Kilo", agent: "rich text" }),
    "write",
    blockTarget(f),
  );
  f.activity.agentEvent(agentIdentity({ driver: "Codex" }), "write", blockTarget(f));
  assert.deepEqual(
    f.broadcasts.at(-1).agents.map((a) => [a.driver, a.agent]),
    [
      ["Kilo", "release agent"],
      ["Kilo", "rich text"],
      ["Codex", null],
    ],
  );
  // The same session writing again updates its own record.
  f.activity.agentEvent(
    agentIdentity({ driver: "Kilo", agent: "rich text" }),
    "read",
    blockTarget(f),
  );
  assert.equal(f.broadcasts.at(-1).agents.length, 3);
  for (let i = 0; i < 9; i++) {
    t.mock.timers.tick(10);
    f.activity.agentEvent(
      agentIdentity({ driver: "Kilo", agent: `session ${i}` }),
      "write",
      blockTarget(f),
    );
  }
  const agents = f.broadcasts.at(-1).agents.map((a) => a.agent);
  assert.equal(agents.length, 8);
  assert.ok(!agents.includes("release agent"));
  assert.ok(agents.includes("session 8"));
});

test("an oversized presence update is dropped without failing the call", (t) => {
  const f = fixture(t);
  const huge = Array.from({ length: 3 }, () => ({ kind: "block", block_id: "x".repeat(30_000) }));
  assert.equal(f.activity.agentEvent(agentIdentity(), "write", huge), false);
  assert.equal(f.broadcasts.length, 0);
});

test("progress carries the agent's session label so it merges with its caret", (t) => {
  const f = fixture(t);
  f.activity.report(f.doc, agentIdentity({ driver: "Kilo", agent: "release agent" }), {
    page_id: pageId,
    message: "Reviewing",
  });
  f.activity.report(f.doc, agentIdentity({ driver: "Kilo" }), {
    page_id: pageId,
    message: "Plain",
  });
  assert.deepEqual(
    f.broadcasts.at(-1).progress.map((p) => [p.message, p.agent]),
    [
      ["Reviewing", "release agent"],
      ["Plain", null],
    ],
  );
});

test("two MCP sessions on one credential keep separate records", (t) => {
  const f = fixture(t);
  f.activity.agentEvent(
    agentIdentity({ driver: "Kilo", session: "aaaaaaaaaaaaaaaa" }),
    "write",
    blockTarget(f),
  );
  f.activity.agentEvent(
    agentIdentity({ driver: "Kilo", session: "bbbbbbbbbbbbbbbb" }),
    "write",
    blockTarget(f),
  );
  const agents = f.broadcasts.at(-1).agents;
  assert.deepEqual(
    agents.map((a) => a.session),
    ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"],
  );
  // A malformed session tag is refused, not silently merged.
  assert.equal(
    f.activity.agentEvent(
      agentIdentity({ driver: "Kilo", session: "NOT-HEX" }),
      "write",
      blockTarget(f),
    ),
    false,
  );
});

test("one account varying its MCP session id can't flood presence", (t) => {
  const f = fixture(t);
  // Another account's agent is already here.
  f.metadata.acl.members["user:other"] = { role: "editor", generation: 1 };
  f.activity.agentEvent(
    agentIdentity({ principal: "user:other", driver: "Codex" }),
    "write",
    blockTarget(f),
  );
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(10);
    f.activity.agentEvent(
      agentIdentity({ driver: "Kilo", session: i.toString(16).padStart(16, "0") }),
      "write",
      blockTarget(f),
    );
  }
  const agents = f.broadcasts.at(-1).agents;
  const mine = agents.filter((a) => a.driver === "Kilo");
  // 8 agents per Page in total: the flooding account keeps its 7 newest.
  assert.equal(agents.length, 8);
  assert.deepEqual(
    mine.map((a) => parseInt(a.session, 16)),
    [5, 6, 7, 8, 9, 10, 11],
    "the least recent sessions were evicted",
  );
  assert.ok(
    agents.some((a) => a.driver === "Codex"),
    "other accounts keep their agents",
  );
});

test("an idle session drops out on the normal timeout", (t) => {
  const f = fixture(t);
  f.activity.agentEvent(
    agentIdentity({ driver: "Kilo", session: "aaaaaaaaaaaaaaaa" }),
    "write",
    blockTarget(f),
  );
  t.mock.timers.tick(60_000);
  assert.deepEqual(f.activity.snapshot().agents, []);
  assert.deepEqual(f.broadcasts.at(-1).agents, []);
});

test("with room on the Page, one account keeps at most eight sessions", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 12; i++) {
    t.mock.timers.tick(10);
    f.activity.agentEvent(
      agentIdentity({ driver: "Kilo", session: i.toString(16).padStart(16, "0") }),
      "write",
      blockTarget(f),
    );
  }
  assert.deepEqual(
    f.broadcasts.at(-1).agents.map((a) => parseInt(a.session, 16)),
    [4, 5, 6, 7, 8, 9, 10, 11],
  );
});

test("a ninth single-session account evicts the least recent agent: plain LRU", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 9; i++) {
    const principal = `user:account-${i}`;
    f.metadata.acl.members[principal] = { role: "editor", generation: 1 };
    t.mock.timers.tick(10);
    assert.equal(
      f.activity.agentEvent(agentIdentity({ principal }), "write", blockTarget(f)),
      true,
    );
  }
  const principals = f.broadcasts.at(-1).agents.map((a) => a.principal);
  assert.equal(principals.length, 8);
  assert.ok(!principals.includes("user:account-0"), "the oldest went");
  assert.ok(principals.includes("user:account-8"), "the newest appears");
});

test("read can exclude the caller's own agent entry while keeping other sessions and peers", (t) => {
  const f = fixture(t);
  const self = agentIdentity({ driver: "Kilo", session: "aaaaaaaaaaaaaaaa" });
  const peer = agentIdentity({ driver: "Kilo", session: "bbbbbbbbbbbbbbbb" });
  f.profiles({ browser: identity({ driver: "Browser" }) });
  f.activity.agentEvent(self, "read", blockTarget(f));
  f.activity.agentEvent(peer, "write", blockTarget(f));
  const full = f.activity.read(f.doc);
  assert.deepEqual(
    full.agents.map((a) => a.session),
    ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"],
  );
  const withoutSelf = f.activity.read(f.doc, { excludeAgent: self });
  assert.deepEqual(
    withoutSelf.agents.map((a) => a.session),
    ["bbbbbbbbbbbbbbbb"],
  );
  assert.equal(withoutSelf.participants.length, 1);
  // A browser session caller excludes no API agent.
  assert.equal(f.activity.read(f.doc, { excludeAgent: identity() }).agents.length, 2);
});

test("comment activity supports structured states, short messages, stale/expiry, commenter access, and reply clear", (t) => {
  const f = fixture(t);
  const commentsDoc = { threads: { "thread-1": { messages: {} } } };
  f.metadata.acl.members["user:commenter"] = { role: "commenter", generation: 1 };
  f.metadata.acl.members["user:viewer"] = { role: "viewer", generation: 1 };
  const activity = new PageActivity({
    ...f.options,
    commentAccess: (who) => pageAccess(f.metadata, who),
  });
  const commenter = identity({
    principal: "user:commenter",
    displayName: "Pat",
    driver: "Chalkie",
    actor: { id: "agent:chalkie" },
    expiresAt: 600_000,
  });
  const viewer = identity({
    principal: "user:viewer",
    displayName: "Val",
    driver: "API",
    expiresAt: 600_000,
  });

  // Viewers cannot report comment activity; unknown threads are 404.
  assert.throws(
    () =>
      activity.reportCommentActivity(commentsDoc, viewer, {
        page_id: pageId,
        thread_id: "thread-1",
        state: "thinking",
      }),
    { status: 403 },
  );
  assert.throws(
    () =>
      activity.reportCommentActivity(commentsDoc, commenter, {
        page_id: pageId,
        thread_id: "missing-thread",
        state: "thinking",
      }),
    { status: 404, code: "comment_thread_not_found" },
  );
  // Invalid state or message on idle is rejected.
  assert.throws(
    () =>
      activity.reportCommentActivity(commentsDoc, commenter, {
        page_id: pageId,
        thread_id: "thread-1",
        state: "bogus",
      }),
    { status: 400 },
  );
  assert.throws(
    () =>
      activity.reportCommentActivity(commentsDoc, commenter, {
        page_id: pageId,
        thread_id: "thread-1",
        state: "idle",
        message: "should fail",
      }),
    { status: 400 },
  );

  // Commenter reports searching with a short message; broadcast carries stale_at (45s) and expires_at (5m).
  const reported = activity.reportCommentActivity(commentsDoc, commenter, {
    page_id: pageId,
    thread_id: "thread-1",
    state: "searching",
    message: "querying scc-rpttf-panel",
  });
  assert.equal(reported.state, "searching");
  assert.equal(reported.message, "querying scc-rpttf-panel");
  assert.equal(reported.actor.id, "agent:chalkie");
  assert.equal(Date.parse(reported.stale_at) - Date.parse(reported.updated_at), 45_000);
  assert.equal(Date.parse(reported.expires_at) - Date.parse(reported.updated_at), 300_000);
  assert.equal(f.broadcasts.at(-1).thread_activity.length, 1);
  assert.equal(activity.read(f.doc).thread_activity.length, 1);

  // Updating the same (actor, thread_id) refreshes in place without adding a duplicate.
  const typing = activity.reportCommentActivity(commentsDoc, commenter, {
    page_id: pageId,
    thread_id: "thread-1",
    state: "typing",
  });
  assert.equal(typing.activity_id, reported.activity_id);
  assert.equal(typing.state, "typing");
  assert.equal(typing.message, undefined);
  assert.equal(activity.snapshot().thread_activity.length, 1);

  // clearCommentActivity (called on reply commit) removes it immediately and broadcasts.
  assert.equal(activity.clearCommentActivity(commenter, "thread-1"), true);
  assert.equal(activity.snapshot().thread_activity.length, 0);
  assert.equal(f.broadcasts.at(-1).thread_activity.length, 0);

  // 5-minute TTL expires lazily on prune() without a host timer.
  activity.reportCommentActivity(commentsDoc, commenter, {
    page_id: pageId,
    thread_id: "thread-1",
    state: "computing",
    message: "running DuckDB sql()",
  });
  t.mock.timers.tick(300_000);
  assert.equal(activity.snapshot().thread_activity.length, 0);

  // Browser peer comment-typing frames appear in read() and clear on null or expiry.
  f.profiles({ peer1: identity({ driver: "Browser" }) });
  activity.receive({
    senderId: "peer1",
    message: { kind: "comment-typing", value: { thread_id: "thread-1" } },
  });
  assert.equal(activity.read(f.doc).participants[0].typing_thread_id, "thread-1");
  activity.receive({
    senderId: "peer1",
    message: { kind: "comment-typing", value: null },
  });
  assert.equal(activity.read(f.doc).participants[0].typing_thread_id, undefined);
});

test("agent presence, progress, and comment activity publish canonical icons and suppress them for verified actors", (t) => {
  const f = fixture(t);
  const { activity } = f;
  const commentsDoc = {
    threads: {
      "thread-1": {
        target: { kind: "block", blockId: "b1" },
        author: { principal: "user:owner", displayName: "Alice", driver: "Browser" },
        createdAt: "2026-01-01T00:00:00.000Z",
        status: { value: "open", at: "2026-01-01T00:00:00.000Z" },
        messages: {},
      },
    },
  };
  const scribe = identity({
    driver: "Voice Scribe",
    agent: "Voice Scribe",
    agentIcon: "Microphone",
    credentialKind: "api-key",
  });
  assert.equal(activity.agentEvent(scribe, "read", [{ kind: "block", block_id: "b1" }]), true);
  assert.equal(activity.snapshot().agents[0].icon, "mic");

  const prog = activity.report(f.doc, scribe, { page_id: pageId, message: "Transcribing" });
  assert.equal(prog.icon, "mic");

  const cact = activity.reportCommentActivity(commentsDoc, scribe, {
    page_id: pageId,
    thread_id: "thread-1",
    state: "thinking",
  });
  assert.equal(cact.icon, "mic");

  // Unknown icons are omitted, and verified actors suppress asserted icons.
  const bogus = identity({
    driver: "Custom",
    agent: "BadIcon",
    agentIcon: "not-an-icon",
    credentialKind: "api-key",
  });
  assert.equal(activity.agentEvent(bogus, "read", [{ kind: "block", block_id: "b1" }]), true);
  assert.equal("icon" in activity.snapshot().agents.find((a) => a.agent === "BadIcon"), false);

  const verified = identity({
    driver: "Agent",
    actor: { id: "agent-7" },
    agentIcon: "mic",
    credentialKind: "oauth",
  });
  assert.equal(activity.agentEvent(verified, "read", [{ kind: "block", block_id: "b1" }]), true);
  const verifiedEntry = activity.snapshot().agents.find((a) => a.actor?.id === "agent-7");
  assert.equal("icon" in verifiedEntry, false);

  // Browser OIDC sessions never publish an asserted agent icon.
  const browser = identity({
    driver: "Browser",
    agentIcon: "mic",
    credentialKind: "oidc",
  });
  assert.equal(
    "icon" in activity.report(f.doc, browser, { page_id: pageId, message: "Hi" }),
    false,
  );

  // Changing an active session's icon republishes even when targets are empty.
  const updatedScribe = { ...scribe, agentIcon: "audio-lines" };
  assert.equal(activity.agentEvent(updatedScribe, "read", []), true);
  assert.equal(
    activity.snapshot().agents.find((a) => a.agent === "Voice Scribe").icon,
    "audio-lines",
  );
});

test("agent presence, progress, and comment activity publish registered same-origin avatars and suppress them for browser and verified actors", (t) => {
  const f2 = fixture(t);
  const commentsDoc = {
    threads: {
      "thread-1": {
        target: { kind: "block", blockId: "b1" },
        author: { principal: "user:owner", displayName: "Alice", driver: "Browser" },
        createdAt: "2026-01-01T00:00:00.000Z",
        status: { value: "open", at: "2026-01-01T00:00:00.000Z" },
        messages: {},
      },
    },
  };
  const updatedScribe = identity({
    driver: "Voice Scribe",
    agent: "Voice Scribe",
    agentIcon: "audio-lines",
    credentialKind: "api-key",
  });
  const verified = identity({
    driver: "Agent",
    actor: { id: "agent-7" },
    credentialKind: "oauth",
  });
  const browser = identity({
    driver: "Browser",
    credentialKind: "oidc",
  });
  const avatarA = `/api/agent-avatars/av_${"A".repeat(22)}`;
  const avatarB = `/api/agent-avatars/av_${"B".repeat(22)}`;
  assert.equal(
    f2.activity.agentEvent({ ...updatedScribe, agentAvatar: avatarA }, "read", [
      { kind: "block", block_id: "b1" },
    ]),
    true,
  );
  assert.equal(
    f2.activity.snapshot().agents.find((a) => a.agent === "Voice Scribe").avatar,
    avatarA,
  );
  assert.equal(
    f2.activity.report(
      f2.doc,
      { ...updatedScribe, agentAvatar: avatarA },
      { page_id: pageId, message: "Hi" },
    ).avatar,
    avatarA,
  );
  assert.equal(
    f2.activity.reportCommentActivity(
      commentsDoc,
      { ...updatedScribe, agentAvatar: avatarA },
      { page_id: pageId, thread_id: "thread-1", state: "thinking" },
    ).avatar,
    avatarA,
  );
  assert.equal(
    f2.activity.agentEvent({ ...updatedScribe, agentAvatar: avatarB }, "read", []),
    true,
  );
  assert.equal(
    f2.activity.snapshot().agents.find((a) => a.agent === "Voice Scribe").avatar,
    avatarB,
  );
  assert.equal(
    "avatar" in
      f2.activity.report(
        f2.doc,
        { ...updatedScribe, agentAvatar: "https://evil.example/a.png" },
        { page_id: pageId, message: "Bad" },
      ),
    false,
  );
  assert.equal(
    "avatar" in
      f2.activity.report(
        f2.doc,
        { ...verified, agentAvatar: avatarA },
        { page_id: pageId, message: "Actor" },
      ),
    false,
  );
  assert.equal(
    "avatar" in
      f2.activity.report(
        f2.doc,
        { ...browser, agentAvatar: avatarA },
        { page_id: pageId, message: "Browser" },
      ),
    false,
  );
});
