// The listing table through the pure machine, Listing's interpretation of it,
// and the row projections behind /pages and /projects.
import test from "node:test";
import assert from "node:assert/strict";
import { VirtualTimeScheduler } from "rxjs";
import { loadTable, runTable } from "../shared/machine-test.ts";
import { listingMachine } from "./listing-machine.ts";
import {
  Listing,
  SEARCH_DEBOUNCE_MS,
  deviceRows,
  activityAt,
  appendRows,
  listingView,
  pageRow,
  pagesRequest,
  projectTitles,
  projectsRequest,
} from "./listing.ts";
import { SERVER_UNREACHABLE_ACTION } from "./alerts.ts";
import { LISTING_CACHE_MAX_AGE_MS, ListingCache } from "./listing-cache.ts";

const pageId = "1a160b47-6df1-4983-81eb-489ca5a26812";
const projectId = "prj_2b160b47-6df1-4983-81eb-489ca5a26812";
const TABLE = new URL("../test/fixtures/machines/listing.json", import.meta.url);

test("the listing table runs through the pure machine", async () => {
  assert.deepEqual(await runTable(listingMachine, loadTable(TABLE)), {
    rows: 95,
    pairs: 77,
    unreachable: 3,
    cases: 27,
  });
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness({ cache = null, onShown } = {}) {
  const requests = [];
  const reports = [];
  let n = 0;
  const scheduler = new VirtualTimeScheduler();
  const listing = new Listing(
    {
      fetch: (request) => {
        const reply = deferred();
        requests.push({ ...request, query: request.params.query, ...reply });
        return reply.promise;
      },
      report: (message) => reports.push(message),
      idOf: (item) => item.id,
      cache,
      onShown,
    },
    { newKey: () => `k${++n}`, scheduler },
  );
  const disconnect = listing.connect();
  return {
    disconnect,
    listing,
    requests,
    reports,
    scheduler,
    view: () => listingView(listing.snapshot()),
    ids: () => listing.snapshot().items.map((item) => item.id),
  };
}

test("the first page shows, Load more appends from its cursor, and the end stops", async () => {
  const { listing, requests, view, ids } = harness();
  assert.equal(view().loading, true);
  listing.load();
  assert.deepEqual(
    requests.map(({ query, cursor }) => ({ query, cursor })),
    [{ query: "", cursor: null }],
  );
  requests[0].resolve({ items: [{ id: "a" }, { id: "b" }], cursor: "c1" });
  await settle();
  assert.deepEqual(ids(), ["a", "b"]);
  assert.equal(view().canLoadMore, true);
  assert.equal(listing.more(), true);
  assert.equal(listing.more(), false, "one Load more at a time");
  assert.equal(view().loadingMore, true);
  assert.equal(requests[1].cursor, "c1");
  // A Page edited during pagination moved onto the next page: it shows once.
  requests[1].resolve({ items: [{ id: "b" }, { id: "c" }], cursor: null });
  await settle();
  assert.deepEqual(ids(), ["a", "b", "c"]);
  assert.equal(view().canLoadMore, false);
  assert.equal(listing.more(), false);
  assert.equal(requests.length, 2);
});

test("return refresh replaces the loaded window using fresh cursors and retains the current filter", async () => {
  const { listing, requests, ids } = harness();
  listing.load({ query: "plan", projectId });
  requests[0].resolve({ items: [{ id: "removed" }], cursor: "old" });
  await settle();
  listing.more();
  requests[1].resolve({ items: [{ id: "second" }], cursor: null });
  await settle();
  listing.refresh();
  listing.refresh();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].params, requests[0].params);
  requests[2].resolve({ items: [{ id: "new" }], cursor: "fresh" });
  await settle();
  assert.deepEqual(ids(), ["removed", "second"]);
  assert.equal(requests[3].cursor, "fresh");
  requests[3].resolve({ items: [{ id: "second" }], cursor: "more" });
  await settle();
  assert.deepEqual(ids(), ["new", "second"]);
  listing.more();
  assert.equal(requests[4].cursor, "more");
});

test("a return refresh that goes unanswered keeps the rows and their cursor", async () => {
  const { listing, requests, view, ids, reports } = harness();
  listing.load();
  requests[0].resolve({ items: [{ id: "first" }], cursor: "c1" });
  await settle();
  listing.more();
  requests[1].resolve({ items: [{ id: "second" }], cursor: "c2" });
  await settle();
  listing.refresh();
  assert.equal(view().refreshing, true, "the rows stay while they are asked for again");
  requests[2].resolve({ items: [{ id: "first" }], cursor: "c1b" });
  await settle();
  // The replay's second page never gets an answer: the network is still down.
  requests[3].reject(new TypeError("Failed to fetch"));
  await settle();
  assert.deepEqual(ids(), ["first", "second"]);
  assert.equal(view().failed, false);
  assert.deepEqual(reports, []);
  assert.equal(listing.more(), true);
  assert.equal(requests[4].cursor, "c2", "Load more continues where the rows ended");
});

test("a return refresh on an empty listing stays empty while the recheck is in flight", async () => {
  const { listing, requests, view } = harness();
  listing.load();
  requests[0].resolve({ items: [], cursor: null });
  await settle();
  assert.equal(view().empty, true);
  listing.refresh();
  assert.equal(view().refreshing, true);
  assert.equal(view().empty, true, "an empty listing stays empty during a background recheck");
  requests[1].resolve({ items: [], cursor: null });
  await settle();
  assert.equal(view().empty, true);
  assert.equal(view().refreshing, false);
});

test("a return refresh the server answers with an error lists nothing", async () => {
  const { listing, requests, view, ids } = harness();
  listing.load({ projectId });
  requests[0].resolve({ items: [{ id: "child" }], cursor: null });
  await settle();
  listing.refresh();
  requests[1].reject(Object.assign(new Error("Project not found"), { code: "project_not_found" }));
  await settle();
  assert.equal(view().failed, true);
  assert.equal(view().failureCode, "project_not_found");
  assert.deepEqual(ids(), ["child"], "the rows are hidden by the failed view, not erased");
  // Focus returns do not keep hammering a missing Project with 404s.
  listing.refresh();
  assert.equal(requests.length, 2, "refresh skips reloading after project_not_found");
});

test("return refresh still retries a transient first-page failure", async () => {
  const { listing, requests, view } = harness();
  listing.load({ projectId });
  requests[0].reject(new Error("Temporary outage"));
  await settle();
  assert.equal(view().failed, true);
  assert.equal(view().failureCode, null);
  listing.refresh();
  assert.equal(requests.length, 2);
  requests[1].resolve({ items: [{ id: "back" }], cursor: null });
  await settle();
  assert.equal(view().failed, false);
});

test("a search supersedes the request in flight and its late rows never show", async () => {
  const { listing, requests, view, ids } = harness();
  listing.load();
  requests[0].resolve({ items: [{ id: "all" }], cursor: "c1" });
  await settle();
  listing.more();
  listing.load({ query: "road" });
  assert.equal(view().searching, true, "earlier rows stay while the search runs");
  requests[1].resolve({ items: [{ id: "late" }], cursor: null });
  await settle();
  assert.deepEqual(ids(), ["all"]);
  requests[2].resolve({ items: [{ id: "roadmap" }], cursor: null });
  await settle();
  assert.deepEqual(ids(), ["roadmap"]);
  assert.equal(view().query, "road");
  assert.equal(view().empty, false);
  listing.load({ query: "nothing" });
  requests[3].resolve({ items: [], cursor: null });
  await settle();
  assert.equal(view().empty, true);
});

test("typing searches once it pauses, and only when the query changed", async () => {
  const { listing, requests, scheduler, disconnect } = harness();
  listing.load({ query: "" });
  requests[0].resolve({ items: [], cursor: null });
  await settle();
  listing.search("r");
  listing.search("ro");
  scheduler.flush();
  listing.search(" road ");
  scheduler.flush();
  assert.deepEqual(
    requests.map(({ query }) => query),
    ["", "ro", "road"],
  );
  listing.search("road");
  scheduler.flush();
  assert.equal(requests.length, 3, "the same query doesn't list again");
  assert.equal(SEARCH_DEBOUNCE_MS > 0, true);
  disconnect();
  listing.search("after");
  scheduler.flush();
  assert.equal(requests.length, 3, "a disconnected listing stops searching");
  // React's StrictMode connects, disconnects and connects again.
  const again = listing.connect();
  listing.search("again");
  scheduler.flush();
  assert.equal(requests.at(-1).query, "again");
  again();
});

test("a failed first page reports once and Retry lists it again", async () => {
  const { listing, requests, reports, view, ids } = harness();
  listing.load({ query: "road" });
  requests[0].reject(new TypeError("Failed to fetch"));
  await settle();
  assert.equal(view().failed, true);
  assert.equal(view().loading, false);
  assert.deepEqual(reports, [SERVER_UNREACHABLE_ACTION]);
  assert.equal(listing.more(), false);
  listing.load({ query: "road" });
  requests[1].resolve({ items: [{ id: "a" }], cursor: null });
  await settle();
  assert.deepEqual(ids(), ["a"]);
  assert.equal(view().failed, false);
});

test("a failed Load more keeps the rows and retries the same cursor", async () => {
  const { listing, requests, reports, view, ids } = harness();
  listing.load();
  requests[0].resolve({ items: [{ id: "a" }], cursor: "c1" });
  await settle();
  listing.more();
  requests[1].reject(Object.assign(Error("Invalid cursor"), { status: 400 }));
  await settle();
  assert.equal(view().stalled, true);
  assert.deepEqual(ids(), ["a"]);
  assert.deepEqual(reports, ["Invalid cursor"]);
  assert.equal(listing.more(), true);
  assert.equal(requests[2].cursor, "c1");
});

test("an expired cursor starts the listing over; a transient failure keeps its cursor", async () => {
  const { listing, requests, reports, view, ids } = harness();
  listing.load({ query: "road" });
  requests[0].resolve({ items: [{ id: "a" }, { id: "b" }], cursor: "c1" });
  await settle();
  listing.more();
  requests[1].reject(
    Object.assign(Error("Pages can't reach the server."), { code: "NETWORK_ERROR" }),
  );
  await settle();
  assert.equal(view().stalled, true);
  listing.more();
  assert.equal(requests[2].cursor, "c1", "a transient failure retries the same cursor");
  // A day later the cursor has expired: the listing restarts, it doesn't stall.
  requests[2].reject(
    Object.assign(Error("Invalid cursor; restart from the first page"), {
      status: 400,
      code: "invalid_cursor",
    }),
  );
  await settle();
  assert.deepEqual(
    requests.slice(3).map(({ query, cursor }) => ({ query, cursor })),
    [{ query: "road", cursor: null }],
  );
  assert.equal(view().stalled, false);
  assert.equal(view().searching, true, "the old rows show while the first page reloads");
  assert.equal(reports.length, 1, "the restart reports nothing");
  requests[3].resolve({ items: [{ id: "new" }, { id: "a" }], cursor: "c2" });
  await settle();
  assert.deepEqual(ids(), ["new", "a"], "the first page replaces the rows");
  assert.equal(view().canLoadMore, true);
  listing.more();
  assert.equal(requests[4].cursor, "c2");
});

test("disconnecting abandons requests in flight: no rows, no banner", async () => {
  const { listing, requests, reports, ids, disconnect } = harness();
  listing.load();
  requests[0].resolve({ items: [{ id: "a" }], cursor: "c1" });
  await settle();
  listing.more();
  disconnect();
  requests[1].reject(new TypeError("Failed to fetch"));
  await settle();
  assert.deepEqual(reports, [], "a screen that is gone reports nothing");
  assert.deepEqual(ids(), ["a"]);
  assert.equal(listing.load(), false, "a disconnected listing requests nothing");
  assert.equal(listing.more(), false);
  assert.equal(requests.length, 2);
  // StrictMode reconnects the same listing; the next load wins.
  listing.connect();
  listing.load();
  requests[2].resolve({ items: [{ id: "b" }], cursor: null });
  await settle();
  assert.deepEqual(ids(), ["b"]);
});

test("a late first page after disconnecting never reaches the store", async () => {
  const { listing, requests, ids, disconnect } = harness();
  listing.load();
  disconnect();
  requests[0].resolve({ items: [{ id: "late" }], cursor: null });
  await settle();
  assert.deepEqual(ids(), []);
});

test("searches and requests follow one query rule: trimmed, at most 200 units", async () => {
  const { listing, requests, scheduler, view } = harness();
  const long = "  " + "x".repeat(250) + "  ";
  listing.load({ query: long });
  assert.equal(requests[0].query, "x".repeat(200));
  assert.equal(view().query, "x".repeat(200));
  listing.search("  road  ");
  scheduler.flush();
  assert.equal(requests[1].query, "road");
  const calls = [];
  await pagesRequest(async (name, args) => (calls.push(args), { pages: [] }))({
    params: { query: "y".repeat(300) },
    cursor: null,
  });
  assert.equal(calls[0].query.length, 200);
});

test("a fetch adapter that throws reports like one that rejects", async () => {
  const reports = [];
  const listing = new Listing({
    fetch: () => {
      throw new Error("No tools");
    },
    report: (message) => reports.push(message),
    idOf: (item) => item.id,
  });
  listing.connect();
  listing.load();
  await settle();
  assert.equal(listing.snapshot().state.name, "failed");
  assert.deepEqual(reports, ["No tools"]);
});

test("appendRows keeps identity when nothing new arrives", () => {
  const items = [{ id: "a" }];
  assert.equal(
    appendRows(items, [{ id: "a" }], (item) => item.id),
    items,
  );
});

test("the request adapters page with cursors and search only where the API can", async () => {
  const calls = [];
  const call = async (name, args) => {
    calls.push([name, args]);
    return name === "list_pages"
      ? { pages: [{ page_id: "p" }], next_cursor: "next" }
      : { projects: [{ project_id: "prj" }], next_cursor: null };
  };
  assert.deepEqual(await pagesRequest(call)({ params: {}, cursor: null }), {
    items: [{ page_id: "p" }],
    cursor: "next",
    principal: null,
    quota: null,
  });
  await pagesRequest(call, { includeCards: () => true })({ params: {}, cursor: null });
  await pagesRequest(call, { includeCards: () => false })({ params: {}, cursor: null });
  await pagesRequest(call)({ params: { query: "road" }, cursor: "next" });
  await pagesRequest(call)({
    params: { query: "", access: "owned", sort: "title", projectId },
    cursor: null,
  });
  await pagesRequest(call)({ params: { access: "shared", sort: "activity" }, cursor: null });
  assert.deepEqual(await projectsRequest(call)({ params: { query: "ignored" }, cursor: "c" }), {
    items: [{ project_id: "prj" }],
    cursor: null,
  });
  assert.deepEqual(calls, [
    ["list_pages", { limit: 50 }],
    ["list_pages", { limit: 50, include_cards: true }],
    ["list_pages", { limit: 50 }],
    ["list_pages", { limit: 50, query: "road", cursor: "next" }],
    ["list_pages", { limit: 50, access: "owned", sort: "title", project_id: projectId }],
    ["list_pages", { limit: 50, access: "shared" }],
    ["list_projects", { limit: 100, cursor: "c" }],
  ]);
});

test("Grid retries an older worker's refusal of inline cards without dropping the listing filters", async () => {
  const calls = [];
  const fetch = pagesRequest(
    async (operation, args) => {
      calls.push([operation, args]);
      if (args.include_cards)
        throw Object.assign(Error("list_pages has no argument `include_cards`"), {
          status: 400,
          code: "invalid_arguments",
        });
      return { pages: [{ page_id: pageId }], principal: "account", next_cursor: "next" };
    },
    { includeCards: () => true },
  );
  const params = { query: "road", access: "owned", sort: "title", projectId };
  assert.deepEqual(await fetch({ params, cursor: "here" }), {
    items: [{ page_id: pageId }],
    cursor: "next",
    principal: "account",
    quota: null,
  });
  const args = {
    limit: 50,
    query: "road",
    access: "owned",
    sort: "title",
    project_id: projectId,
    cursor: "here",
  };
  assert.deepEqual(calls, [
    ["list_pages", { ...args, include_cards: true }],
    ["list_pages", args],
  ]);
});

test("Grid does not retry other listing errors as an older worker", async () => {
  for (const error of [
    Object.assign(Error("list_pages has no argument `other`"), {
      status: 400,
      code: "invalid_arguments",
    }),
    Object.assign(Error("Forbidden"), { status: 403, code: "forbidden" }),
  ]) {
    let calls = 0;
    const fetch = pagesRequest(
      async () => {
        calls++;
        throw error;
      },
      { includeCards: () => true },
    );
    await assert.rejects(fetch({}), (failure) => failure === error);
    assert.equal(calls, 1);
  }
});

test("library Page rows retain only host-disclosed Project membership", () => {
  const titles = projectTitles([{ project_id: projectId, title: "Launch" }]);
  assert.deepEqual(pageRow({ page_id: pageId, title: "", project_id: projectId }, titles), {
    id: pageId,
    title: "Untitled",
    held: false,
    href: `/p/${pageId}`,
    slug: null,
    activityAt: null,
    contentUpdatedAt: null,
    project: { id: projectId, title: "Launch", href: `/project/${projectId}` },
    shared: false,
    owner: null,
    role: null,
    local: null,
  });
  assert.deepEqual(pageRow({ page_id: pageId, title: "Notes" }).project, null);
  // A shared row's place from the device cache names nothing.
  const held = pageRow({
    page_id: pageId,
    shared: true,
    held: true,
    title: "Secret",
    owner: { key: "k1", name: "Rin Okafor" },
    role: "editor",
  });
  assert.equal(held.held, true);
  assert.equal(held.title, "");
  assert.equal(held.owner, null);
  assert.equal(held.role, null);
  assert.equal(
    pageRow({ page_id: pageId, updated_at: "2026-11-01T18:00:00.000Z" }).activityAt,
    "2026-11-01T18:00:00.000Z",
    "a Page with no content time is as active as its catalog entry",
  );
  assert.equal(activityAt({ page_id: pageId }), null);
  assert.equal(activityAt(undefined), null);
  assert.equal(
    pageRow({ page_id: pageId, project_id: projectId }).project.title,
    "Project",
    "a Project that hasn't loaded still links",
  );
  const shared = pageRow({ page_id: pageId, title: "Theirs", shared: true, project_id: projectId });
  assert.equal(shared.shared, true);
  assert.equal(shared.project.id, projectId);
  assert.equal(pageRow({ page_id: pageId, shared: true }).project, null);
  assert.equal(pageRow({ page_id: pageId, project_id: projectId }).href, `/p/${pageId}`);
  assert.equal(pageRow({ page_id: pageId, shared: true }).href, `/p/${pageId}`);
});

test("a shared row keeps the owner and role the host named, and nothing malformed", () => {
  const row = (fields) => pageRow({ page_id: pageId, shared: true, ...fields });
  const named = row({
    owner: { key: "k1", name: "Rin Okafor", picture: "https://avatars.example/rin.png" },
    role: "commenter",
  });
  assert.deepEqual(named.owner, {
    key: "k1",
    name: "Rin Okafor",
    picture: "https://avatars.example/rin.png",
  });
  assert.equal(named.role, "commenter");
  assert.deepEqual(row({ owner: { key: "k1", name: "Rin Okafor" } }).owner, {
    key: "k1",
    name: "Rin Okafor",
    picture: null,
  });
  for (const owner of [undefined, null, "Rin", { name: "Rin" }, { key: "k1" }, { key: 1, name: 2 }])
    assert.equal(row({ owner }).owner, null);
  for (const role of [undefined, "owner", "none", 3]) assert.equal(row({ role }).role, null);
});

test("a library row links to its Page with the title's slug, and opens it at that address", () => {
  const row = pageRow({ page_id: pageId, title: "Q3: Launch plan" });
  assert.equal(row.title, "Q3: Launch plan");
  assert.equal(row.href, `/p/${pageId}/Q3-Launch-plan`);
  assert.equal(row.slug, "Q3-Launch-plan");
  // A title with no slug, or none at all, links to the bare address; the
  // shown "Untitled" never becomes a slug.
  for (const title of ["", "日本語", "view", undefined]) {
    const bare = pageRow({ page_id: pageId, title });
    assert.equal(bare.href, `/p/${pageId}`, String(title));
    assert.equal(bare.slug, null, String(title));
  }
});

test("a change to any param supersedes the request in flight; typing keeps the other params", async () => {
  const { listing, requests, scheduler, ids } = harness();
  listing.load({ query: "road", access: "owned" });
  listing.load({ query: "road", access: "shared" });
  requests[0].resolve({ items: [{ id: "owned" }], cursor: null });
  requests[1].resolve({ items: [{ id: "shared" }], cursor: null });
  await settle();
  assert.deepEqual(ids(), ["shared"], "the superseded tab's rows never show");
  assert.deepEqual(listing.params(), {
    query: "road",
    access: "shared",
    sort: "activity",
    projectId: null,
  });
  listing.search("plan");
  scheduler.flush();
  assert.deepEqual(requests[2].params, { ...listing.params(), query: "plan" });
  assert.equal(requests[2].params.access, "shared", "a search keeps the tab");
  listing.load({ query: "plan", access: "owned", projectId, sort: "title" });
  assert.deepEqual(requests[3].params, {
    query: "plan",
    access: "owned",
    sort: "title",
    projectId,
  });
  // A Project with the shared tab is a request list_pages refuses; the
  // listing never sends it.
  listing.load({ access: "shared", projectId });
  assert.deepEqual(requests[4].params, {
    query: "",
    access: "shared",
    sort: "activity",
    projectId: null,
  });
});

test("an expired cursor restarts with the same params", async () => {
  const { listing, requests } = harness();
  const params = { query: "", access: "owned", sort: "title", projectId };
  listing.load(params);
  requests[0].resolve({ items: [{ id: "a" }], cursor: "c1" });
  await settle();
  listing.more();
  requests[1].reject(Object.assign(Error("Invalid cursor"), { code: "invalid_cursor" }));
  await settle();
  assert.deepEqual(requests[2].params, params);
  assert.equal(requests[2].cursor, null);
});

test("a Project's content document never shows as a local Page", () => {
  // The server never lists content, so its local copy stays pending.
  const local = [
    { page_id: "content", title: "Project", pending: true },
    { page_id: "draft", title: "Draft", pending: true },
  ];
  const all = { query: "", access: null, projectId: null };
  const ids = (rows) => rows.map((page) => page.page_id);
  const contents = new Set(["content"]);
  assert.deepEqual(ids(deviceRows(local, [], all, { contents })), ["draft"]);
  assert.deepEqual(ids(deviceRows(local, [], all, { failed: true, contents })), ["draft"]);
  assert.deepEqual(ids(deviceRows(local, [], all)), ["content", "draft"]);
});

test("drafts on this device show on All and Your items until the server lists them", () => {
  const local = [
    { page_id: "draft", title: "Draft", pending: true },
    { page_id: "synced", title: "Synced", pending: false },
    { page_id: "copy", title: "Copy", pending: false },
  ];
  const items = [{ page_id: "synced" }];
  const all = { query: "", access: null, projectId: null };
  const ids = (rows) => rows.map((page) => page.page_id);
  assert.deepEqual(ids(deviceRows(local, items, all)), ["draft"]);
  assert.deepEqual(ids(deviceRows(local, items, { ...all, access: "owned" })), ["draft"]);
  assert.deepEqual(ids(deviceRows(local, [], all, { failed: true })), ["draft", "synced", "copy"]);
  assert.deepEqual(
    ids(deviceRows(local, [], { ...all, access: "owned" }, { failed: true })),
    ["draft"],
    "offline, Your items shows only drafts: a local copy can be someone else's Page",
  );
  for (const view of [
    { ...all, access: "shared" },
    { ...all, access: "owned", projectId },
  ])
    assert.deepEqual(deviceRows(local, items, view), [], JSON.stringify(view));
  // The server's search can't see drafts; their titles are searched here.
  assert.deepEqual(ids(deviceRows(local, items, { ...all, query: "DR" })), ["draft"]);
  assert.deepEqual(ids(deviceRows(local, items, { ...all, query: "road" })), []);
  assert.deepEqual(
    ids(deviceRows([{ page_id: "blank", title: "", pending: true }], [], { ...all, query: "unt" })),
    ["blank"],
    "an untitled draft matches Untitled, as it shows",
  );
  assert.deepEqual(
    ids(deviceRows(local, [], { ...all, query: "co" }, { failed: true })),
    ["copy"],
    "offline, a search keeps the local copies whose title holds it",
  );
  assert.deepEqual(ids(deviceRows(local, [{ page_id: "draft" }], all)), [], "listed once");
  assert.deepEqual(deviceRows(undefined, items, all), []);
  assert.equal(
    pageRow({ ...local[0], page_id: pageId }, new Map(), { local: true }).local,
    "pending",
  );
  assert.equal(pageRow({ ...local[2], page_id: pageId }, new Map(), { local: true }).local, "copy");
});

test("a pending copy of a shared Page shows only where the server lists it, unless the listing failed", () => {
  const local = [
    // Opened once, left before its first receipt: pending, and someone else's.
    { page_id: "shared", title: "Launch plan", pending: true, registered: true, owned: false },
    { page_id: "owned", title: "Mine", pending: true, registered: true, owned: true },
    // Written before ownership was recorded, or under a refused grant only.
    { page_id: "unknown", title: "Old copy", pending: true, registered: true },
    { page_id: "draft", title: "Draft", pending: true, registered: false, owned: true },
    { page_id: "synced", title: "Synced", pending: false, registered: true, owned: false },
  ];
  const all = { query: "", access: null, projectId: null };
  const ids = (rows) => rows.map((page) => page.page_id);
  // The server's answer doesn't hold the shared Page: no row, no title.
  assert.deepEqual(ids(deviceRows(local, [], all)), ["owned", "unknown", "draft"]);
  assert.deepEqual(ids(deviceRows(local, [], { ...all, access: "owned" })), [
    "owned",
    "unknown",
    "draft",
  ]);
  assert.deepEqual(ids(deviceRows(local, [], { ...all, query: "launch" })), []);
  // A first page of other rows says nothing about an owned Page further on.
  const firstPage = Array.from({ length: 50 }, (_, index) => ({ page_id: `server-${index}` }));
  assert.deepEqual(ids(deviceRows(local, firstPage, all)), ["owned", "unknown", "draft"]);
  // Where the server lists the shared Page, it shows once, as the server's row.
  assert.deepEqual(ids(deviceRows(local, [{ page_id: "shared" }], all)), [
    "owned",
    "unknown",
    "draft",
  ]);
  // A draft that never reached the server shows whatever it records.
  assert.deepEqual(ids(deviceRows([{ ...local[3], owned: false }], [], all)), ["draft"]);
  // Offline, local copies show as they always have.
  assert.deepEqual(ids(deviceRows(local, [], all, { failed: true })), [
    "shared",
    "owned",
    "unknown",
    "draft",
    "synced",
  ]);
  assert.deepEqual(ids(deviceRows(local, [], { ...all, access: "owned" }, { failed: true })), [
    "shared",
    "owned",
    "unknown",
    "draft",
  ]);
});

test("Last activity is the content time when the Page reported one, else the catalog time", () => {
  // A content edit doesn't move updated_at; list_pages orders by
  // content_updated_at || updated_at, and the row shows the same time.
  const edited = {
    page_id: pageId,
    updated_at: "2026-09-02T10:00:00.000Z",
    content_updated_at: "2026-11-03T09:00:00.000Z",
  };
  assert.equal(activityAt(edited), "2026-11-03T09:00:00.000Z");
  assert.equal(pageRow(edited).activityAt, "2026-11-03T09:00:00.000Z");
  assert.equal(activityAt({ ...edited, content_updated_at: null }), "2026-09-02T10:00:00.000Z");
  assert.equal(activityAt({ ...edited, content_updated_at: "" }), "2026-09-02T10:00:00.000Z");
});

test("Load more in flight, then another view: the next page never appends to it", async () => {
  const { listing, requests, ids, view } = harness();
  listing.load();
  requests[0].resolve({ items: [{ id: "a" }, { id: "b" }], cursor: "c1" });
  await settle();
  assert.equal(listing.more(), true);
  listing.load({ access: "shared" });
  // The old view's next page lands first, then the new view's first page.
  requests[1].resolve({ items: [{ id: "old-next" }], cursor: "c2" });
  await settle();
  assert.deepEqual(ids(), ["a", "b"], "the abandoned page appends nothing");
  requests[2].resolve({ items: [{ id: "shared" }], cursor: null });
  await settle();
  assert.deepEqual(ids(), ["shared"]);
  assert.equal(view().canLoadMore, false, "the old cursor is gone with its view");
  assert.equal(listing.more(), false);
  assert.equal(requests.length, 3);
});

/** A cache scope for one account, as Library passes it. */
const scoped = (cache = new ListingCache(), principal = "alice") => ({
  cache,
  scope: cache.scope(principal),
});

test("a view this tab showed paints from memory, then its first page replaces it", async () => {
  const { cache, scope } = scoped();
  const first = harness({ cache: scope });
  first.listing.load();
  assert.equal(first.view().loading, true, "nothing remembered yet");
  first.requests[0].resolve({
    items: [{ id: "a" }, { id: "b" }],
    cursor: "c1",
    principal: "alice",
  });
  await settle();
  first.listing.more();
  first.requests[1].resolve({ items: [{ id: "c" }], cursor: null, principal: "alice" });
  await settle();
  first.disconnect();
  assert.deepEqual(
    cache.read("alice", {}).map((item) => item.id),
    ["a", "b"],
    "only the first page is remembered",
  );

  // A return visit: a new Listing for the same account paints at once.
  const again = harness({ cache: scope });
  again.listing.load();
  assert.deepEqual(again.ids(), ["a", "b"]);
  assert.equal(again.view().refreshing, true);
  assert.equal(again.view().loading, false, "no Loading… over remembered rows");
  assert.equal(again.view().searching, false);
  assert.equal(again.listing.more(), false, "Load more waits for the fresh first page");
  assert.equal(again.requests.length, 1, "and the first page is asked for again");
  again.requests[0].resolve({
    items: [{ id: "new" }, { id: "a" }],
    cursor: null,
    principal: "alice",
  });
  await settle();
  assert.deepEqual(again.ids(), ["new", "a"]);
  assert.equal(again.view().refreshing, false);
  assert.deepEqual(
    cache.read("alice", {}).map((item) => item.id),
    ["new", "a"],
  );
});

test("a remembered view that fails to refresh drops its rows and reports", async () => {
  const { scope } = scoped();
  const first = harness({ cache: scope });
  first.listing.load({ access: "owned" });
  first.requests[0].resolve({ items: [{ id: "mine" }], cursor: null, principal: "alice" });
  await settle();
  const again = harness({ cache: scope });
  again.listing.load({ access: "owned" });
  assert.deepEqual(again.ids(), ["mine"]);
  again.requests[0].reject(new TypeError("Failed to fetch"));
  await settle();
  assert.equal(again.view().failed, true);
  assert.deepEqual(again.reports, [SERVER_UNREACHABLE_ACTION]);
});

test("switching back to a tab paints it from memory while it refreshes", async () => {
  const { scope } = scoped();
  const { listing, requests, ids, view } = harness({ cache: scope });
  listing.load();
  requests[0].resolve({ items: [{ id: "all" }], cursor: null, principal: "alice" });
  await settle();
  listing.load({ access: "shared" });
  assert.equal(view().searching, true, "a tab never shown keeps the old rows and says so");
  requests[1].resolve({ items: [{ id: "theirs" }], cursor: null, principal: "alice" });
  await settle();
  listing.load();
  assert.deepEqual(ids(), ["all"], "All paints at once");
  assert.equal(view().refreshing, true);
  // A late answer for the superseded request changes nothing.
  listing.load({ access: "shared" });
  assert.deepEqual(ids(), ["theirs"]);
  requests[2].resolve({ items: [{ id: "stale-all" }], cursor: null, principal: "alice" });
  await settle();
  assert.deepEqual(ids(), ["theirs"]);
  requests[3].resolve({ items: [{ id: "theirs-2" }], cursor: null, principal: "alice" });
  await settle();
  assert.deepEqual(ids(), ["theirs-2"]);
});

test("the listing cache keeps one account's rows to that account", () => {
  const cache = new ListingCache({ limit: 2 });
  const rows = [{ page_id: "p1" }, { page_id: "p2" }];
  cache.write("alice", { access: "owned" }, rows, { revision: cache.revision });
  assert.deepEqual(cache.read("alice", { access: "owned" }), rows);
  assert.equal(cache.read("bob", { access: "owned" }), null, "never across accounts");
  assert.equal(cache.read(null, { access: "owned" }), null);
  assert.equal(cache.scope(null), null, "no account, no cache");
  // Params normalize like the request: a Project implies Your items.
  cache.write("alice", { projectId }, rows, { revision: cache.revision });
  assert.deepEqual(cache.read("alice", { access: "owned", projectId }), rows);
  // An empty first page forgets the view: nothing to paint.
  cache.write("alice", { projectId }, [], { revision: cache.revision });
  assert.equal(cache.read("alice", { projectId }), null);
  // The least recently written view goes first.
  cache.write("alice", { query: "a" }, rows, { revision: cache.revision });
  cache.write("alice", { query: "b" }, rows, { revision: cache.revision });
  assert.equal(cache.read("alice", { access: "owned" }), null);
  assert.equal(cache.size, 2);
  // A Page moved to Trash leaves every remembered page.
  cache.forget("p1");
  assert.deepEqual(cache.read("alice", { query: "a" }), [{ page_id: "p2" }]);
  cache.forget("p2");
  assert.equal(cache.read("alice", { query: "a" }), null);
  cache.write("alice", {}, rows, { revision: cache.revision });
  cache.clear();
  assert.equal(cache.size, 0);
});

test("a cache write without the revision its request began under writes nothing", () => {
  const cache = new ListingCache();
  const rows = [{ page_id: "p1" }];
  cache.write("alice", {}, rows);
  cache.write("alice", {}, rows, { revision: undefined });
  assert.equal(cache.size, 0, "a missing revision is stale, not current");
  const scope = cache.scope("alice");
  scope.write({}, rows, "alice");
  assert.equal(cache.size, 0);
  scope.write({}, rows, "alice", scope.revision());
  assert.deepEqual(cache.read("alice", {}), rows);
  // Nor does a missing revision forget what is there.
  scope.write({}, [], "alice");
  assert.deepEqual(cache.read("alice", {}), rows);
});

test("the request adapters carry each answer's account and quota, and can share the first Projects page", async () => {
  const call = async (name) =>
    name === "list_pages"
      ? { pages: [], next_cursor: null, quota: { limit: 10, count: 9 }, principal: "alice" }
      : { projects: [{ project_id: "later" }], next_cursor: null };
  assert.deepEqual(await pagesRequest(call)({ params: {}, cursor: null }), {
    items: [],
    cursor: null,
    principal: "alice",
    quota: { limit: 10, count: 9 },
  });
  let firsts = 0;
  const first = async () => (firsts++, { projects: [{ project_id: "shared" }], next_cursor: "c" });
  assert.deepEqual(await projectsRequest(call, { first })({ cursor: null }), {
    items: [{ project_id: "shared" }],
    cursor: "c",
  });
  assert.deepEqual(await projectsRequest(call, { first })({ cursor: "c" }), {
    items: [{ project_id: "later" }],
    cursor: null,
  });
  assert.equal(firsts, 1, "only the first page comes from the shared request");
});

test("a reply reports its quota only once the listing shows it", async () => {
  const shown = [];
  const { listing, requests, disconnect } = harness({ onShown: (answer) => shown.push(answer) });
  listing.load();
  listing.load({ query: "road" });
  // The superseded request's reply is dropped before it shows.
  requests[0].resolve({ items: [{ id: "old" }], cursor: null, quota: { count: 1 } });
  await settle();
  assert.deepEqual(shown, []);
  requests[1].resolve({
    items: [{ id: "road" }],
    cursor: "c1",
    principal: "alice",
    quota: { count: 2 },
  });
  await settle();
  assert.deepEqual(shown, [
    { items: [{ id: "road" }], principal: "alice", quota: { count: 2 }, append: false },
  ]);
  // Disconnected (the screen left, or the account changed), then the reply
  // lands: no rows, no quota.
  listing.more();
  disconnect();
  requests[2].resolve({ items: [{ id: "late" }], cursor: null, quota: { count: 3 } });
  await settle();
  assert.equal(shown.length, 1);
  assert.deepEqual(
    listing.snapshot().items.map((item) => item.id),
    ["road"],
  );
});

test("a first page is remembered only under the account that answered it", async () => {
  const { cache, scope } = scoped();
  const { listing, requests } = harness({ cache: scope });
  listing.load();
  // Another window signed in as Bob; this tab still lists as Alice.
  requests[0].resolve({ items: [{ id: "bobs" }], cursor: null, principal: "bob" });
  await settle();
  assert.equal(cache.size, 0);
  assert.equal(cache.read("bob", {}), null, "nor under the account that answered");
  listing.load({ access: "owned" });
  // A reply that names no account (an older server) isn't remembered either.
  requests[1].resolve({ items: [{ id: "anon" }], cursor: null });
  await settle();
  assert.equal(cache.size, 0);
  listing.load();
  requests[2].resolve({ items: [{ id: "alices" }], cursor: null, principal: "alice" });
  await settle();
  assert.deepEqual(cache.read("alice", {}), [{ id: "alices" }]);
  // A later reply for someone else forgets the view: this tab just saw
  // something other than Alice's rows there.
  listing.load();
  requests[3].resolve({ items: [{ id: "bobs" }], cursor: null, principal: "bob" });
  await settle();
  assert.equal(cache.read("alice", {}), null);
});

test("a remembered view paints for five minutes after it was shown, then loads normally", async () => {
  const scheduler = new VirtualTimeScheduler();
  const advance = (ms) => {
    scheduler.schedule(() => {}, ms);
    scheduler.flush();
  };
  const cache = new ListingCache({ now: () => scheduler.now() });
  assert.equal(LISTING_CACHE_MAX_AGE_MS, 5 * 60_000);
  const scope = cache.scope("alice");
  const first = harness({ cache: scope });
  first.listing.load({ access: "shared" });
  first.requests[0].resolve({ items: [{ id: "theirs" }], cursor: null, principal: "alice" });
  await settle();
  first.disconnect();

  advance(LISTING_CACHE_MAX_AGE_MS);
  const within = harness({ cache: scope });
  within.listing.load({ access: "shared" });
  assert.deepEqual(within.ids(), ["theirs"], "at five minutes it still paints");
  assert.equal(within.view().refreshing, true);
  within.disconnect();
  // Painting doesn't renew it: only a fresh first page would.

  advance(1);
  const expired = harness({ cache: scope });
  expired.listing.load({ access: "shared" });
  assert.deepEqual(expired.ids(), [], "older than five minutes: nothing seeds the view");
  assert.equal(expired.view().loading, true, "the normal loading state");
  assert.equal(cache.size, 0, "and the entry is gone");
  expired.requests[0].resolve({ items: [{ id: "theirs" }], cursor: null, principal: "alice" });
  await settle();
  advance(LISTING_CACHE_MAX_AGE_MS - 1);
  assert.deepEqual(cache.read("alice", { access: "shared" }), [{ id: "theirs" }], "renewed");
});

test("edits this tab made patch what it remembers", () => {
  const cache = new ListingCache();
  const roadmap = { page_id: "p1", title: "Roadmap" };
  const notes = { page_id: "p2", title: "Notes" };
  const shared = { page_id: "p3", title: "Theirs", shared: true };
  cache.write("alice", {}, [roadmap, notes, shared], { revision: cache.revision });
  cache.write("alice", { access: "owned", projectId }, [roadmap], { revision: cache.revision });
  cache.write("alice", { access: "shared" }, [shared], { revision: cache.revision });
  // A rename shows wherever the Page is remembered, and nothing else changes.
  const before = cache.read("alice", {});
  cache.retitle("p2", "Notes");
  assert.equal(cache.read("alice", {}), before, "the same title changes nothing");
  cache.retitle("p1", "Roadmap v2");
  assert.deepEqual(cache.read("alice", {}), [{ ...roadmap, title: "Roadmap v2" }, notes, shared]);
  assert.deepEqual(cache.read("alice", { access: "owned", projectId }), [
    { ...roadmap, title: "Roadmap v2" },
  ]);
  // A create, move or restore drops every view of the account's own Pages.
  cache.forgetOwnedViews();
  assert.equal(cache.read("alice", {}), null);
  assert.equal(cache.read("alice", { access: "owned", projectId }), null);
  assert.deepEqual(cache.read("alice", { access: "shared" }), [shared]);
  // A scope files a page only for the account that answered it.
  const scope = cache.scope("alice");
  scope.write({}, [notes], "bob", scope.revision());
  assert.equal(cache.read("alice", {}), null);
  scope.write({}, [notes], "alice", scope.revision());
  assert.deepEqual(scope.read({}), [notes]);
});

test("a failed first page keeps the server's code for the screen", async () => {
  const { listing, requests, view } = harness();
  listing.load({ projectId });
  requests[0].reject(Object.assign(Error("Project not found"), { code: "project_not_found" }));
  await settle();
  assert.equal(view().failed, true);
  assert.equal(view().failureCode, "project_not_found");
  listing.load();
  assert.equal(view().failureCode, null);
});

test("a reply asked for before a patch is never written after it", async () => {
  const { cache, scope } = scoped();
  const { listing, requests } = harness({ cache: scope });
  listing.load();
  requests[0].resolve({ items: [{ id: "a" }], cursor: null, principal: "alice" });
  await settle();
  assert.deepEqual(cache.read("alice", {}), [{ id: "a" }]);
  // A load in flight, then this tab creates a Page: the account's own views
  // are forgotten while the old reply is still on its way.
  listing.load({ query: "a" });
  listing.load();
  cache.forgetOwnedViews();
  requests[2].resolve({ items: [{ id: "a" }], cursor: null, principal: "alice" });
  await settle();
  assert.deepEqual(listing.snapshot().items, [{ id: "a" }], "the reply still shows");
  assert.equal(cache.read("alice", {}), null, "but isn't written back");
  // Every patch moves the revision.
  for (const patch of [
    () => cache.forget("x"),
    () => cache.retitle("x", "X"),
    () => cache.forgetOwnedViews(),
    () => cache.clear(),
  ]) {
    const before = cache.revision;
    patch();
    assert.equal(cache.revision, before + 1);
  }
  // A request that starts after the patch writes as usual.
  listing.load({ access: "owned" });
  requests[3].resolve({ items: [{ id: "mine" }], cursor: null, principal: "alice" });
  await settle();
  assert.deepEqual(cache.read("alice", { access: "owned" }), [{ id: "mine" }]);
});

test("a first page owns its stream through pagination, until replacement or disconnect", async () => {
  const { listing, requests, disconnect } = harness();
  listing.load();
  const first = requests[0];
  first.resolve({ items: [{ id: "one" }], cursor: "more" });
  await settle();
  listing.more();
  assert.equal(first.signal.aborted, false);
  assert.equal(requests[1].signal, first.signal);
  listing.load({ access: "shared" });
  assert.equal(first.signal.aborted, true);
  assert.equal(requests[2].signal.aborted, false);
  disconnect();
  assert.equal(requests[2].signal.aborted, true);
});
