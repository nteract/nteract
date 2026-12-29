// BodySearch over a fake `tool`: the account it is bound to, the one
// request a tab sends before it knows search exists, cancellation,
// superseded answers, the tab's memory of an unavailable deployment, scope
// refusals, and what the library shows under each tab.
import assert from "node:assert/strict";
import test from "node:test";
import { BodySearch, bodySearchAnswer, bodySearchRequest, bodySearchView } from "./body-search.ts";

const ALICE = "user:alice";
const BOB = "user:bob";
const id = (n) => `1a160b47-6df1-4983-81eb-${String(n).padStart(12, "0")}`;
const projectId = "prj_2b160b47-6df1-4983-81eb-489ca5a26812";
const section = (text, marks = [[0, 5]], extra = {}) => ({
  anchor: "field-notes",
  node_id: "n1",
  heading: "Field notes",
  heading_path: [],
  snippet: { text, marks },
  ...extra,
});
const result = (n, extra = {}) => ({
  page_id: id(n),
  title: `Page ${n}`,
  url: `https://pages.example/p/${id(n)}`,
  source: "owned",
  content_updated_at: "2026-11-01T12:00:00.000Z",
  sections: [section("heron by the reservoir")],
  ...extra,
});
const answer = (results, extra = {}) => ({
  results,
  limit: 10,
  sort: "relevance",
  partial: false,
  indexing: null,
  principal: ALICE,
  ...extra,
});
const params = (query, extra = {}) => ({
  query,
  access: null,
  sort: "activity",
  projectId: null,
  ...extra,
});
const refusal = (status, code) => Object.assign(Error(code), { status, code });
/** A tab where search_pages has answered for Alice. */
const knownAvailable = () => new Map([[ALICE, true]]);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A BodySearch whose search_pages calls wait for the test to settle them. */
function searcher({ memory = new Map(), principal = ALICE } = {}) {
  const calls = [];
  let n = 0;
  const search = new BodySearch(
    {
      call: (operation, args, { signal }) => {
        const reply = deferred();
        calls.push({ operation, args, signal, ...reply });
        return reply.promise;
      },
      memory,
      principal,
    },
    { newKey: () => `k${++n}` },
  );
  const disconnect = search.connect();
  return { search, calls, memory, disconnect };
}

test("a query asks search_pages for ten results, and the answer shows", async () => {
  const { search, calls, memory } = searcher();
  assert.equal(search.show(params("heron")), true);
  assert.deepEqual(
    calls.map(({ operation, args }) => [operation, args]),
    [["search_pages", { query: "heron", limit: 10 }]],
  );
  assert.equal(search.snapshot().name, "checking");
  calls[0].resolve(answer([result(1), result(2, { sections: [] })]));
  await flush();
  const state = search.snapshot();
  assert.equal(state.name, "shown");
  assert.deepEqual(
    state.answer.results.map((hit) => hit.page_id),
    [id(1)],
    "a title-only match is left to the title listing",
  );
  assert.equal(memory.get(ALICE), true, "the tab remembers that search answers Alice");
  const { section: shown, available } = bodySearchView(state);
  assert.equal(available, true);
  assert.equal(shown.stale, false);
  assert.equal(shown.results.length, 1);
});

test("an answer for another account is discarded before it reaches the store", async () => {
  const { search, calls, memory } = searcher();
  const seen = [];
  search.store.state$.subscribe((state) => seen.push(state));
  search.show(params("heron"));
  calls[0].resolve(answer([result(1, { title: "Bob's secret" })], { principal: BOB }));
  await flush();
  assert.equal(search.snapshot().name, "idle");
  assert.equal(bodySearchView(search.snapshot()).section, null);
  assert.ok(
    !JSON.stringify(seen).includes("Bob's secret"),
    "no state the store published holds the other account's text",
  );
  assert.equal(memory.has(ALICE), false, "a foreign answer teaches nothing");

  // One that names no account is discarded too.
  search.show(params("egret"));
  calls[1].resolve(answer([result(2)], { principal: undefined }));
  await flush();
  assert.equal(search.snapshot().name, "idle");
  assert.ok(!JSON.stringify(seen).includes(id(2)));
});

test("a library that doesn't know its account asks nothing until it does", async () => {
  const { search, calls } = searcher({ principal: null });
  assert.equal(search.show(params("heron")), false);
  assert.equal(calls.length, 0);
  assert.equal(search.bind(ALICE), true);
  assert.deepEqual(
    calls.map(({ args }) => args),
    [{ query: "heron", limit: 10 }],
    "the query listed meanwhile is asked once the account is known",
  );
  assert.equal(search.bind(ALICE), false, "the same account binds once");
});

test("another account clears the section at once and starts from its own memory", async () => {
  const memory = new Map([
    [ALICE, true],
    [BOB, false],
  ]);
  const { search, calls } = searcher({ memory });
  search.show(params("heron"));
  calls[0].resolve(answer([result(1)]));
  await flush();
  assert.equal(search.snapshot().name, "shown");
  search.show(params("egret"));
  assert.ok(bodySearchView(search.snapshot()).section, "Alice's answer shows, stale");

  // Bob's memory says his tab has no body search: nothing of Alice's stays,
  // and nothing is asked for him.
  search.bind(BOB);
  assert.equal(calls[1].signal.aborted, true, "Alice's request is abandoned");
  assert.deepEqual(search.snapshot(), { name: "unavailable" });
  assert.deepEqual(bodySearchView(search.snapshot()), { section: null, available: false });
  calls[1].resolve(answer([result(2)]));
  await flush();
  assert.deepEqual(search.snapshot(), { name: "unavailable" }, "her late answer is dropped");
  assert.equal(calls.length, 2);

  // Alice's unavailable is not Bob's, nor the other way round: a third
  // account starts unknown and asks.
  search.bind("user:carol");
  assert.equal(search.snapshot().name, "checking");
  assert.equal(calls.length, 3);
  assert.equal(bodySearchView(search.snapshot()).available, false);
});

test("an account the tab learned nothing about starts unknown, whatever another learned", async () => {
  const memory = new Map();
  const { search, calls } = searcher({ memory });
  search.show(params("heron"));
  calls[0].reject(refusal(404, "search_unavailable"));
  await flush();
  assert.equal(memory.get(ALICE), false);
  search.bind(BOB);
  assert.equal(search.snapshot().name, "checking", "Bob's view asks for itself");
  assert.equal(calls.length, 2);
});

test("before search is known, fast typing sends one request; none if search is off", async () => {
  const { search, calls, memory } = searcher();
  search.show(params("her"));
  search.show(params("heron"));
  assert.equal(calls.length, 1, "the newer query waits");
  assert.equal(calls[0].signal.aborted, false, "the first request is not aborted");
  calls[0].reject(refusal(404, "search_unavailable"));
  await flush();
  assert.equal(calls.length, 1, "exactly one search_pages call");
  assert.equal(search.snapshot().name, "unavailable");
  assert.equal(memory.get(ALICE), false);
});

test("before search is known, the newest query is sent once the first answers", async () => {
  const { search, calls } = searcher();
  search.show(params("her"));
  search.show(params("heron"));
  calls[0].resolve(answer([result(9)]));
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.query, "heron");
  assert.equal(search.snapshot().name, "searching");
  assert.equal(bodySearchView(search.snapshot()).section, null, "the first answer never shows");
  calls[1].resolve(answer([result(1)]));
  await flush();
  assert.deepEqual(
    search.snapshot().answer.results.map((hit) => hit.page_id),
    [id(1)],
  );

  // A failure is not unavailability: the newest query still goes out.
  const failing = searcher();
  failing.search.show(params("her"));
  failing.search.show(params("heron"));
  failing.calls[0].reject(refusal(500, "internal"));
  await flush();
  assert.equal(failing.calls.length, 2);
  assert.equal(failing.calls[1].args.query, "heron");
  assert.equal(failing.search.snapshot().name, "checking");
});

test("once search is known, a newer query aborts the one in flight", async () => {
  const { search, calls } = searcher({ memory: knownAvailable() });
  search.show(params("her"));
  search.show(params("heron"));
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal.aborted, false);
  calls[0].resolve(answer([result(9)]));
  await flush();
  assert.equal(search.snapshot().name, "searching", "the aborted answer is dropped");
  calls[1].resolve(answer([result(1)]));
  await flush();
  assert.deepEqual(
    search.snapshot().answer.results.map((hit) => hit.page_id),
    [id(1)],
  );

  // While the next query runs, the answer stays and is stale.
  search.show(params("egret"));
  const view = bodySearchView(search.snapshot());
  assert.equal(view.section.stale, true);
  assert.deepEqual(
    view.section.results.map((hit) => hit.page_id),
    [id(1)],
  );
  // A request the listing lists again (a sort change) asks nothing new.
  assert.equal(search.show(params("egret", { sort: "title" })), false);
  assert.equal(calls.length, 3);
  calls[2].reject(refusal(500, "internal"));
  await flush();
  assert.equal(search.snapshot().name, "idle", "a failure shows nothing");
  assert.equal(bodySearchView(search.snapshot()).section, null);
  assert.equal(search.show(params("egret")), true, "a later query tries again");
  assert.equal(calls.length, 4);
});

test("search_unavailable is remembered for the account: nothing is asked again", async () => {
  const memory = new Map();
  const first = searcher({ memory });
  first.search.show(params("heron"));
  first.calls[0].reject(refusal(404, "search_unavailable"));
  await flush();
  assert.equal(first.search.snapshot().name, "unavailable");
  assert.equal(memory.get(ALICE), false);
  assert.equal(first.search.show(params("egret")), false);
  assert.equal(first.calls.length, 1);
  assert.deepEqual(bodySearchView(first.search.snapshot()), { section: null, available: false });

  // Another library mount in the same tab starts unavailable.
  const second = searcher({ memory });
  assert.equal(second.search.snapshot().name, "unavailable");
  assert.equal(second.search.show(params("heron")), false);
  assert.equal(second.calls.length, 0);
});

test("a Project filter scopes the search; a Project the caller doesn't own shows nothing", async () => {
  const { search, calls } = searcher();
  search.show(params("heron", { access: "owned", projectId }));
  // A Project filter takes no access filter (normalizeLibraryView).
  assert.deepEqual(calls[0].args, { query: "heron", limit: 10, project_id: projectId });
  calls[0].reject(refusal(404, "search_scope_unavailable"));
  await flush();
  assert.equal(search.snapshot().name, "idle");
  assert.deepEqual(bodySearchView(search.snapshot()), { section: null, available: false });
  // Leaving the Project asks without it.
  search.show(params("heron"));
  assert.deepEqual(calls[1].args, { query: "heron", limit: 10 });
  // Another 404 is an ordinary failure, not an unavailable deployment.
  calls[1].reject(refusal(404, "not_found"));
  await flush();
  assert.equal(search.snapshot().name, "idle");
});

test("each tab asks the server for its own source", async () => {
  const { search, calls } = searcher({ memory: knownAvailable() });
  search.show(params("heron"));
  search.show(params("heron", { access: "owned" }));
  search.show(params("heron", { access: "shared" }));
  assert.deepEqual(
    calls.map(({ args }) => args),
    [
      { query: "heron", limit: 10 },
      { query: "heron", limit: 10, access: "owned" },
      { query: "heron", limit: 10, access: "shared" },
    ],
  );
  assert.deepEqual(
    calls.map(({ signal }) => signal.aborted),
    [true, true, false],
    "a tab change supersedes the request in flight",
  );
  // Shared Pages are in no Project: that view asks nothing and shows nothing.
  calls[2].resolve(answer([result(2, { source: "shared" })]));
  await flush();
  assert.equal(search.show(params("heron", { access: "shared", projectId })), true);
  assert.equal(calls.length, 3);
  assert.equal(search.snapshot().name, "off");
});

test("the tab's source filter guards against a server that ignores access", async () => {
  const { search, calls } = searcher();
  search.show(params("heron", { access: "owned" }));
  calls[0].resolve(
    answer([result(1), result(2, { source: "shared" })], {
      partial: true,
      indexing: { pending: 3 },
    }),
  );
  await flush();
  const state = search.snapshot();
  const ids = (access) => bodySearchView(state, access).section.results.map((hit) => hit.page_id);
  assert.deepEqual(ids("owned"), [id(1)]);
  assert.deepEqual(ids(null), [id(1), id(2)]);
  const { section } = bodySearchView(state, "owned");
  assert.equal(section.pending, 3);
  assert.equal(section.partial, true);

  // No results under a tab, and no status line: no section.
  search.show(params("egret", { access: "owned" }));
  calls[1].resolve(answer([result(3, { source: "shared" })]));
  await flush();
  assert.equal(bodySearchView(search.snapshot(), "owned").section, null);
  // A status line alone keeps it.
  search.show(params("osprey"));
  calls[2].resolve(answer([], { indexing: { pending: 1 } }));
  await flush();
  assert.deepEqual(bodySearchView(search.snapshot()).section, {
    results: [],
    pending: 1,
    partial: false,
    stale: false,
  });
});

test("an empty query clears at once and cancels the request; disconnecting abandons it", async () => {
  const { search, calls, disconnect } = searcher({ memory: knownAvailable() });
  search.show(params("heron"));
  assert.equal(search.show(params("")), true);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(search.snapshot().name, "off");
  assert.equal(search.show(params("")), false);

  search.show(params("egret"));
  disconnect();
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(search.snapshot().name, "off");
  calls[1].resolve(answer([result(1)]));
  await flush();
  assert.equal(search.snapshot().name, "off", "a reply after the screen went is dropped");
  assert.equal(search.show(params("heron")), false, "nothing is asked while disconnected");
  // Connected again (StrictMode's second mount), the same request asks again.
  search.connect();
  assert.equal(search.show(params("egret")), true);
  assert.equal(calls.length, 3);
});

test("before search is known, clearing keeps the first request and disconnecting abandons it", async () => {
  const { search, calls, disconnect } = searcher();
  search.show(params("heron"));
  search.show(params(""));
  assert.equal(calls[0].signal.aborted, false, "its answer still says whether search exists");
  assert.equal(bodySearchView(search.snapshot()).section, null);
  disconnect();
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(search.snapshot().name, "off");
});

test("a malformed answer counts as a failure; a thrown call too", async () => {
  const { search, calls } = searcher();
  search.show(params("heron"));
  calls[0].resolve({ pages: [] });
  await flush();
  assert.equal(search.snapshot().name, "idle");

  const thrown = new BodySearch({
    call: () => {
      throw Error("offline");
    },
    memory: new Map(),
    principal: ALICE,
  });
  thrown.connect();
  thrown.show(params("heron"));
  await flush();
  assert.equal(thrown.snapshot().name, "idle");
});

test("bodySearchAnswer keeps what the section draws and drops what it can't link", () => {
  assert.equal(bodySearchAnswer(null), null);
  assert.equal(bodySearchAnswer({ results: "nope" }), null);
  const kept = bodySearchAnswer(
    answer(
      [
        result(1, {
          title: 7,
          source: "elsewhere",
          content_updated_at: undefined,
          sections: [
            section("one", [[0, 3]], { anchor: null, heading: null, heading_path: [] }),
            section("two", [[0, 3], "x", [1]]),
            section("", [[0, 1]]),
            section("three", [], { heading_path: ["A", "", 3, "B"] }),
            section("four"),
          ],
        }),
        result(2, { page_id: "not-a-page" }),
        null,
      ],
      { indexing: { pending: 2 }, partial: "yes" },
    ),
  );
  assert.deepEqual(kept, {
    results: [
      {
        page_id: id(1),
        title: "",
        source: "owned",
        content_updated_at: null,
        sections: [
          { anchor: null, trail: [], snippet: { text: "one", marks: [[0, 3]] } },
          {
            anchor: "field-notes",
            trail: ["Field notes"],
            snippet: { text: "two", marks: [[0, 3]] },
          },
          {
            anchor: "field-notes",
            trail: ["A", "B", "Field notes"],
            snippet: { text: "three", marks: [] },
          },
        ],
      },
    ],
    partial: false,
    pending: 2,
  });
  assert.equal(bodySearchAnswer(answer([], { indexing: { pending: 0 } })).pending, 0);
});

test("bodySearchRequest reads the query, Project and tab of a library request", () => {
  assert.equal(bodySearchRequest(params("")), null);
  assert.equal(bodySearchRequest(params("   ")), null);
  assert.equal(bodySearchRequest(params('"')), null);
  assert.equal(bodySearchRequest(params("---")), null);
  assert.equal(bodySearchRequest(params("() :")), null);
  assert.deepEqual(bodySearchRequest(params(" heron ", { access: "shared" })), {
    query: "heron",
    projectId: null,
    access: "shared",
  });
  assert.deepEqual(bodySearchRequest(params("heron", { projectId, access: "owned" })), {
    query: "heron",
    projectId,
    access: null,
  });
});
