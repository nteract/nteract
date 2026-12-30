// The shared list_projects request: every state × event through the pure
// machine, then ProjectList's interpretation of it.
import test from "node:test";
import assert from "node:assert/strict";
import { runTable } from "../shared/machine-test.ts";
import { ProjectList, REJECT, projectListMachine, unlistedProjectStep } from "./project-list.ts";

const idle = { name: "idle" };
const loading = (principal = "alice", key = "k1") => ({ name: "loading", principal, key });
const ready = (principal = "alice", verified = true) => ({ name: "ready", principal, verified });
const refreshing = (principal = "alice", key = "k1", verified = true) => ({
  name: "refreshing",
  principal,
  key,
  verified,
});
const failed = (principal = "alice") => ({ name: "failed", principal });
const request = (principal = "alice", key = "k2", fresh = false) => ({
  type: "request",
  principal,
  key,
  fresh,
});
const fetch = (key) => ({ type: "fetch", key });
const rejected = (state, reason) => ({ state, effects: [], rejected: reason });

const ROWS = [
  {
    label: "the first request for an account asks list_projects",
    state: idle,
    event: request("alice", "k1"),
    expect: { state: loading("alice", "k1"), effects: [fetch("k1")] },
  },
  {
    label: "another screen's request joins the one in flight",
    case: "join",
    state: loading(),
    event: request(),
    expect: rejected(loading(), REJECT.joined),
  },
  {
    label: "a create this tab made asks again rather than trust the request in flight",
    case: "fresh",
    state: loading(),
    event: request("alice", "k2", true),
    expect: { state: loading("alice", "k2"), effects: [fetch("k2")] },
  },
  {
    label: "another account's request starts over",
    case: "account",
    state: loading(),
    event: request("bob", "k2"),
    expect: { state: loading("bob", "k2"), effects: [{ type: "clear" }, fetch("k2")] },
  },
  {
    label: "a later visit lists again with the Projects still shown",
    case: "same",
    state: ready(),
    event: request(),
    expect: { state: refreshing("alice", "k2"), effects: [fetch("k2")] },
  },
  {
    label: "another account never sees the Projects listed",
    case: "account",
    state: ready(),
    event: request("bob", "k2"),
    expect: { state: loading("bob", "k2"), effects: [{ type: "clear" }, fetch("k2")] },
  },
  {
    label: "a request during a refresh joins it",
    case: "join",
    state: refreshing(),
    event: request(),
    expect: rejected(refreshing(), REJECT.joined),
  },
  {
    label: "a move this tab made supersedes the refresh in flight",
    case: "fresh",
    state: refreshing(),
    event: request("alice", "k2", true),
    expect: { state: refreshing("alice", "k2"), effects: [fetch("k2")] },
  },
  {
    label: "another account during a refresh starts over",
    case: "account",
    state: refreshing(),
    event: request("bob", "k2"),
    expect: { state: loading("bob", "k2"), effects: [{ type: "clear" }, fetch("k2")] },
  },
  {
    label: "nothing answers before a request",
    state: idle,
    event: { type: "loaded", key: "k1", verified: true },
    expect: rejected(idle, REJECT.idle),
  },
  {
    label: "the first answer shows",
    case: "current",
    state: loading(),
    event: { type: "loaded", key: "k1", verified: true },
    expect: { state: ready(), effects: [{ type: "show", key: "k1" }] },
  },
  {
    label: "a superseded answer never shows",
    case: "stale",
    state: loading("alice", "k2"),
    event: { type: "loaded", key: "k1", verified: true },
    expect: rejected(loading("alice", "k2"), REJECT.stale),
  },
  {
    label: "an answer after the last one settled is ignored",
    state: ready(),
    event: { type: "loaded", key: "k1", verified: true },
    expect: rejected(ready(), REJECT.idle),
  },
  {
    label: "a refresh's answer replaces the Projects",
    case: "current",
    state: refreshing(),
    event: { type: "loaded", key: "k1", verified: true },
    expect: { state: ready(), effects: [{ type: "show", key: "k1" }] },
  },
  {
    label: "a superseded refresh never shows",
    case: "stale",
    state: refreshing("alice", "k2"),
    event: { type: "loaded", key: "k1", verified: true },
    expect: rejected(refreshing("alice", "k2"), REJECT.stale),
  },
  {
    label: "a failure before any request is ignored",
    state: idle,
    event: { type: "failed", key: "k1" },
    expect: rejected(idle, REJECT.idle),
  },
  {
    label: "a failed first request has nothing to fall back on",
    case: "current",
    state: loading(),
    event: { type: "failed", key: "k1" },
    expect: { state: failed(), effects: [] },
  },
  {
    label: "a superseded first request's failure changes nothing",
    case: "stale",
    state: loading("alice", "k2"),
    event: { type: "failed", key: "k1" },
    expect: rejected(loading("alice", "k2"), REJECT.stale),
  },
  {
    label: "a failure after the last answer is ignored",
    state: ready(),
    event: { type: "failed", key: "k1" },
    expect: rejected(ready(), REJECT.idle),
  },
  {
    label: "a failed refresh keeps the Projects listed",
    case: "kept",
    state: refreshing(),
    event: { type: "failed", key: "k1" },
    expect: { state: ready(), effects: [] },
  },
  {
    label: "a failed refresh drops Projects an answer naming no account listed",
    case: "dropped",
    state: refreshing("alice", "k1", false),
    event: { type: "failed", key: "k1" },
    expect: { state: failed(), effects: [{ type: "clear" }] },
  },
  {
    label: "an answer naming no account shows, unverified",
    case: "current",
    state: loading(),
    event: { type: "loaded", key: "k1", verified: false },
    expect: { state: ready("alice", false), effects: [{ type: "show", key: "k1" }] },
  },
  {
    label: "a refresh carries whether what's listed was verified",
    case: "same",
    state: ready("alice", false),
    event: request(),
    expect: { state: refreshing("alice", "k2", false), effects: [fetch("k2")] },
  },
  {
    label: "a superseded refresh's failure changes nothing",
    case: "stale",
    state: refreshing("alice", "k2"),
    event: { type: "failed", key: "k1" },
    expect: rejected(refreshing("alice", "k2"), REJECT.stale),
  },
  {
    label: "a retry after a failure loads again",
    case: "same",
    state: failed(),
    event: request(),
    expect: { state: loading("alice", "k2"), effects: [fetch("k2")] },
  },
  {
    label: "another account doesn't start from this one's failure",
    case: "account",
    state: failed(),
    event: request("bob", "k2"),
    expect: { state: loading("bob", "k2"), effects: [{ type: "clear" }, fetch("k2")] },
  },
  ...[
    { type: "loaded", key: "k1", verified: true },
    { type: "failed", key: "k1" },
  ].map((event) => ({
    label: `a late ${event.type} after the failure is ignored`,
    state: failed(),
    event,
    expect: rejected(failed(), REJECT.idle),
  })),
  {
    label: "with no request coming, a list nobody asked for reads as failed",
    state: idle,
    event: { type: "abandoned", principal: "alice" },
    expect: { state: failed(), effects: [] },
  },
  ...[loading(), ready(), refreshing(), failed()].map((state) => ({
    label: `abandoning changes nothing once ${state.name}`,
    state,
    event: { type: "abandoned", principal: "alice" },
    expect: rejected(state, REJECT.settled),
  })),
  ...[idle, loading(), ready(), refreshing(), failed()].map((state) => ({
    label: `signing out from ${state.name} forgets the Projects`,
    state,
    event: { type: "reset" },
    expect: { state: idle, effects: [{ type: "clear" }] },
  })),
];

test("the project-list table covers every state and event", async () => {
  assert.deepEqual(await runTable(projectListMachine, ROWS), {
    rows: 38,
    pairs: 25,
    unreachable: 0,
    cases: 19,
  });
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const calls = [];
  const others = [];
  let n = 0;
  const list = new ProjectList({
    call: (operation, args) => {
      const reply = deferred();
      calls.push({ operation, args, ...reply });
      return reply.promise;
    },
    newKey: () => `k${++n}`,
    onOtherAccount: () => others.push(true),
  });
  return { list, calls, others, shown: () => list.store.snapshot() };
}

test("screens asking at once share one list_projects request", async () => {
  const { list, calls, shown } = harness();
  const filter = list.request("alice");
  const projectsView = list.request("alice");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { limit: 100 });
  assert.equal(filter, projectsView, "both wait on the same answer");
  assert.equal(shown().status, "loading");
  calls[0].resolve({ projects: [{ project_id: "p1" }], next_cursor: null, principal: "alice" });
  assert.deepEqual((await filter).projects, [{ project_id: "p1" }]);
  await settle();
  assert.deepEqual(shown(), {
    principal: "alice",
    projects: [{ project_id: "p1" }],
    status: "ready",
  });
  // A later visit asks again; the Projects stay while it does.
  list.request("alice");
  assert.equal(calls.length, 2);
  assert.equal(shown().projects.length, 1);
});

test("a fresh request supersedes the one in flight, whose answer never shows", async () => {
  const { list, calls, shown } = harness();
  list.request("alice");
  const fresh = list.request("alice", { fresh: true });
  assert.equal(calls.length, 2);
  calls[1].resolve({ projects: [{ project_id: "new" }], principal: "alice" });
  await fresh;
  await settle();
  calls[0].resolve({ projects: [{ project_id: "old" }], principal: "alice" });
  await settle();
  assert.deepEqual(shown().projects, [{ project_id: "new" }]);
});

test("another account's Projects never show for this one", async () => {
  const { list, calls, shown } = harness();
  list.request("alice");
  calls[0].resolve({ projects: [{ project_id: "hers" }], principal: "alice" });
  await settle();
  list.request("bob");
  assert.deepEqual(
    shown(),
    { principal: null, projects: [], status: "loading" },
    "cleared at once",
  );
  list.reset();
  calls[1].resolve({ projects: [{ project_id: "his" }], principal: "bob" });
  await settle();
  assert.equal(shown().status, "idle", "a reply after sign-out shows nothing");
  assert.equal(list.state.name, "idle");
});

test("a failed refresh keeps what was listed; a failed first request can be retried", async () => {
  const { list, calls, shown } = harness();
  const first = list.request("alice");
  calls[0].reject(new TypeError("Failed to fetch"));
  await assert.rejects(first, TypeError);
  await settle();
  assert.equal(list.state.name, "failed");
  assert.deepEqual(shown(), { principal: "alice", projects: [], status: "failed" });
  list.request("alice");
  assert.equal(shown().status, "loading", "the retry is");
  calls[1].resolve({ projects: [{ project_id: "p1" }], principal: "alice" });
  await settle();
  const again = list.request("alice");
  calls[2].reject(new TypeError("Failed to fetch"));
  await assert.rejects(again, TypeError);
  await settle();
  assert.deepEqual(shown().projects, [{ project_id: "p1" }]);
  assert.equal(list.state.name, "ready");
  await assert.rejects(list.request(null), /Sign in/);
});

test("an answer for another account never shows as this one's Projects", async () => {
  const { list, calls, shown } = harness();
  list.request("alice");
  // Another window signed in as Bob, and the cookie followed.
  calls[0].resolve({ projects: [{ project_id: "his" }], principal: "bob" });
  await settle();
  assert.deepEqual(shown(), { principal: "alice", projects: [], status: "failed" });
  assert.equal(list.state.name, "failed");
  // An answer that names no account (an older API) shows, as the library
  // listing shows one; it isn't kept past the next request.
  list.request("alice");
  calls[1].resolve({ projects: [{ project_id: "anon" }] });
  await settle();
  assert.deepEqual(shown(), {
    principal: "alice",
    projects: [{ project_id: "anon" }],
    status: "ready",
  });
  list.request("alice");
  calls[2].resolve({ projects: [{ project_id: "hers" }], principal: "alice" });
  await settle();
  assert.deepEqual(shown(), {
    principal: "alice",
    projects: [{ project_id: "hers" }],
    status: "ready",
  });
  // A failed refresh drops Projects only an unverified answer listed.
  list.request("alice");
  calls[3].resolve({ projects: [{ project_id: "anon" }] });
  await settle();
  assert.deepEqual(shown().projects, [{ project_id: "anon" }]);
  list.request("alice");
  calls[4].reject(new TypeError("Failed to fetch"));
  await settle();
  assert.deepEqual(shown(), { principal: "alice", projects: [], status: "failed" });
  list.request("alice");
  calls[5].resolve({ projects: [{ project_id: "hers" }], principal: "alice" });
  await settle();
  // A refresh answered for Bob keeps what Alice was shown.
  list.request("alice");
  calls[6].resolve({ projects: [{ project_id: "his" }], principal: "bob" });
  await settle();
  assert.deepEqual(shown().projects, [{ project_id: "hers" }]);
});

test("an answer for another account asks the shell who is signed in, once per request", async () => {
  const { list, calls, others } = harness();
  list.request("alice");
  calls[0].resolve({ projects: [{ project_id: "his" }], principal: "bob" });
  await settle();
  assert.equal(others.length, 1, "the shell rechecks the session");
  // A superseded request answered for Bob says nothing: the current one
  // decides.
  list.request("alice");
  list.request("alice", { fresh: true });
  calls[1].resolve({ projects: [], principal: "bob" });
  await settle();
  assert.equal(others.length, 1);
  calls[2].resolve({ projects: [], principal: "bob" });
  await settle();
  assert.equal(others.length, 2);
  // Nor does a reply that lands after the account's Projects were reset.
  list.request("alice");
  list.reset();
  calls[3].resolve({ projects: [], principal: "bob" });
  await settle();
  assert.equal(others.length, 2);
  // This account's answers, and ones that name no account, never ask.
  list.request("alice");
  calls[4].resolve({ projects: [], principal: "alice" });
  await settle();
  list.request("alice");
  calls[5].resolve({ projects: [] });
  await settle();
  assert.equal(others.length, 2);
});

test("retitle patches a remembered Project in place and leaves idle or unrelated entries alone", async () => {
  const { list, calls, shown } = harness();
  // Before any answer has landed, retitle is a no-op.
  assert.equal(list.retitle("prj_1", "Renamed"), false);
  assert.equal(shown().status, "idle");

  list.request("alice");
  calls[0].resolve({
    projects: [
      { project_id: "prj_1", title: "Launch" },
      { project_id: "prj_2", title: "Notes" },
    ],
    principal: "alice",
  });
  await settle();

  assert.equal(list.retitle("prj_1", "Launch v2"), true);
  assert.deepEqual(shown().projects, [
    { project_id: "prj_1", title: "Launch v2" },
    { project_id: "prj_2", title: "Notes" },
  ]);

  const same = shown();
  assert.equal(list.retitle("prj_1", "Launch v2"), false);
  assert.equal(list.retitle("prj_unknown", "Other"), false);
  assert.equal(shown(), same, "no-op retitle keeps the same snapshot reference");
});

test("Home and /projects share every cursor, with each Project listed once", async () => {
  const { list, calls, shown } = harness();
  const first = list.request("alice");
  const projects = Array.from({ length: 100 }, (_, i) => ({ project_id: String(i) }));
  calls[0].resolve({ principal: "alice", projects, next_cursor: "next" });
  await settle();
  assert.equal(list.request("alice"), first);
  assert.deepEqual(calls[1].args, { limit: 100, cursor: "next" });
  assert.equal(shown().status, "loading");
  const last = { project_id: "100", role: "editor" };
  const updated = { ...projects[0], role: "viewer" };
  calls[1].resolve({ principal: "alice", projects: [updated, last] });
  const result = await first;
  assert.equal(result.next_cursor, null);
  assert.deepEqual(result.projects, [updated, ...projects.slice(1), last]);
  assert.deepEqual(shown().projects, result.projects);
});

test("a cursor cannot mix accounts, loop or continue a superseded walk", async () => {
  for (const reason of ["changed", "missing", "loop", "reset"]) {
    const { list, calls, shown, others } = harness();
    const result = list.request("alice");
    calls[0].resolve({ principal: "alice", projects: [{ project_id: "1" }], next_cursor: "next" });
    await settle();
    if (reason === "reset") list.reset();
    calls[1].resolve({
      principal: reason === "changed" ? "bob" : reason === "missing" ? undefined : "alice",
      projects: [{ project_id: "2" }],
      next_cursor: reason === "reset" ? "other" : "next",
    });
    if (reason === "changed") assert.equal((await result).projects, undefined);
    else await assert.rejects(result);
    await settle();
    assert.equal(calls.length, 2);
    assert.equal(others.length, Number(reason === "changed"));
    assert.equal(shown().status, reason === "reset" ? "idle" : "failed");
    assert.deepEqual(shown().projects, []);
  }
});

test("a listed Project the Projects lack asks for them again once", () => {
  const unlisted = { projectId: "prj_1", listed: false };
  const listed = { projectId: "prj_1", listed: true };
  assert.deepEqual(unlistedProjectStep(null, unlisted), { asked: "prj_1", refresh: true });
  assert.deepEqual(unlistedProjectStep("prj_1", unlisted), { asked: "prj_1", refresh: false });
  assert.deepEqual(unlistedProjectStep(null, listed), { asked: null, refresh: false });
  // A Project that leaves the list after it was asked about asks nothing more.
  assert.deepEqual(unlistedProjectStep("prj_1", listed), { asked: "prj_1", refresh: false });
  // Another Project is its own question; outside a Project the visit starts over.
  assert.deepEqual(unlistedProjectStep("prj_1", { projectId: "prj_2", listed: false }), {
    asked: "prj_2",
    refresh: true,
  });
  assert.deepEqual(unlistedProjectStep("prj_1", { projectId: null, listed: false }), {
    asked: null,
    refresh: false,
  });
});

test("only current, verified Project walks reach device storage", async () => {
  const saved = [];
  const replies = [];
  const list = new ProjectList({
    call: () => {
      const reply = deferred();
      replies.push(reply);
      return reply.promise;
    },
    onVerified: (...answer) => saved.push(answer),
  });
  const first = list.request("alice");
  const second = list.request("alice", { fresh: true });
  replies[0].resolve({ principal: "alice", projects: [] });
  replies[1].resolve({ projects: [] });
  await Promise.all([first, second]);
  const switched = list.request("alice");
  replies[2].resolve({ principal: "bob", projects: [] });
  await switched;
  const signedOut = list.request("alice");
  list.reset();
  replies[3].resolve({ principal: "alice", projects: [] });
  await signedOut;
  assert.deepEqual(saved, []);
  const final = list.request("alice");
  replies[4].resolve({ principal: "alice", projects: [{ project_id: "a" }], next_cursor: "two" });
  await settle();
  assert.deepEqual(saved, []);
  replies[5].resolve({ principal: "alice", projects: [{ project_id: "b" }] });
  await final;
  assert.deepEqual(saved, [["alice", [{ project_id: "a" }, { project_id: "b" }]]]);
});
