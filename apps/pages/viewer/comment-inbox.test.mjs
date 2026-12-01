// The inbox screen's machine over every state and event, its driver in
// virtual time, and the projections behind its rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import { runTable } from "../shared/machine-test.mjs";
import { REJECT, inboxMachine, inboxView } from "./comment-inbox-machine.mjs";
import {
  INBOX_LOADING_DELAY_MS,
  INBOX_PAGE_SIZE,
  InboxListing,
  answerPage,
  appendRows,
  inboxGroups,
  inboxRow,
} from "./comment-inbox.mjs";

const LISTED = { view: "unread", cursor: 40, before: 31, unread: 3, partial: false };
const S = {
  idle: { name: "idle" },
  loading: { name: "loading", key: "k1", view: "unread", slow: false },
  ready: { name: "ready", ...LISTED },
  more: { name: "more", key: "k1", ...LISTED },
  stalled: { name: "stalled", ...LISTED, message: "Offline" },
  marking: { name: "marking", key: "k1", ...LISTED },
  refreshing: { name: "refreshing", key: "k1", ...LISTED },
  failed: { name: "failed", view: "unread", message: "Boom", code: null },
};
const rejected = (state, reason) => ({ state, effects: [], rejected: reason });
const firstPage = (key, view = "unread") => [
  { type: "fetch", key, view, before: null },
  { type: "wait", key },
];
const PAGE = { cursor: 50, before: null, unread: 1, partial: true };

/** One row per state for an event every state answers alike. */
const everyState = (event, expect) =>
  Object.entries(S).map(([name, state]) => ({ state, event, expect: expect(state, name) }));

const ROWS = [
  ...everyState({ type: "load", key: "k2", view: "open" }, () => ({
    state: { name: "loading", key: "k2", view: "open", slow: false },
    effects: firstPage("k2", "open"),
  })),

  {
    case: "current",
    state: S.loading,
    event: { type: "slow", key: "k1" },
    expect: { state: { ...S.loading, slow: true }, effects: [] },
  },
  {
    case: "stale",
    state: S.loading,
    event: { type: "slow", key: "k0" },
    expect: rejected(S.loading, REJECT.stale),
  },
  {
    case: "shown",
    state: { ...S.loading, slow: true },
    event: { type: "slow", key: "k1" },
    expect: rejected({ ...S.loading, slow: true }, REJECT.shown),
  },
  ...["ready", "more", "stalled", "marking", "refreshing", "failed"].map((name) => ({
    state: S[name],
    event: { type: "slow", key: "k1" },
    expect: rejected(S[name], REJECT.idle),
  })),

  {
    state: S.idle,
    event: { type: "more", key: "k2" },
    expect: rejected(S.idle, REJECT.nothingListed),
  },
  {
    state: S.loading,
    event: { type: "more", key: "k2" },
    expect: rejected(S.loading, REJECT.busy),
  },
  {
    case: "next",
    state: S.ready,
    event: { type: "more", key: "k2" },
    expect: {
      state: { name: "more", key: "k2", ...LISTED },
      effects: [{ type: "fetch", key: "k2", view: "unread", before: 31 }],
    },
  },
  {
    case: "end",
    state: { ...S.ready, before: null },
    event: { type: "more", key: "k2" },
    expect: rejected({ ...S.ready, before: null }, REJECT.end),
  },
  { state: S.more, event: { type: "more", key: "k2" }, expect: rejected(S.more, REJECT.busy) },
  {
    state: S.stalled,
    event: { type: "more", key: "k2" },
    expect: {
      state: { name: "more", key: "k2", ...LISTED },
      effects: [{ type: "fetch", key: "k2", view: "unread", before: 31 }],
    },
  },
  {
    state: S.marking,
    event: { type: "more", key: "k2" },
    expect: rejected(S.marking, REJECT.busy),
  },
  {
    state: S.refreshing,
    event: { type: "more", key: "k2" },
    expect: rejected(S.refreshing, REJECT.busy),
  },
  {
    state: S.failed,
    event: { type: "more", key: "k2" },
    expect: rejected(S.failed, REJECT.reload),
  },

  {
    state: S.idle,
    event: { type: "refresh", key: "k2" },
    expect: rejected(S.idle, REJECT.nothingListed),
  },
  {
    state: S.loading,
    event: { type: "refresh", key: "k2" },
    expect: rejected(S.loading, REJECT.busy),
  },
  ...["ready", "stalled"].map((name) => ({
    state: S[name],
    event: { type: "refresh", key: "k2" },
    expect: {
      state: { name: "refreshing", key: "k2", ...LISTED },
      effects: [{ type: "fetch", key: "k2", view: "unread", before: null }],
    },
  })),
  ...["more", "marking", "refreshing"].map((name) => ({
    state: S[name],
    event: { type: "refresh", key: "k2" },
    expect: rejected(S[name], REJECT.busy),
  })),
  {
    state: S.failed,
    event: { type: "refresh", key: "k2" },
    expect: {
      state: { name: "loading", key: "k2", view: "unread", slow: false },
      effects: firstPage("k2"),
    },
  },

  {
    state: S.idle,
    event: { type: "markAll", key: "k2" },
    expect: rejected(S.idle, REJECT.nothingListed),
  },
  ...["ready", "stalled"].flatMap((name) => [
    {
      case: "unread",
      state: S[name],
      event: { type: "markAll", key: "k2" },
      expect: {
        state: { name: "marking", key: "k2", ...LISTED },
        effects: [{ type: "mark", key: "k2", through: 40 }],
      },
    },
    {
      case: "none",
      state: { ...S[name], unread: 0 },
      event: { type: "markAll", key: "k2" },
      expect: rejected({ ...S[name], unread: 0 }, REJECT.nothingUnread),
    },
  ]),
  ...["loading", "more", "marking", "refreshing"].map((name) => ({
    state: S[name],
    event: { type: "markAll", key: "k2" },
    expect: rejected(S[name], REJECT.busy),
  })),
  {
    state: S.failed,
    event: { type: "markAll", key: "k2" },
    expect: rejected(S.failed, REJECT.reload),
  },

  ...["loading", "refreshing"].flatMap((name) => [
    {
      case: "current",
      state: S[name],
      event: { type: "loaded", key: "k1", ...PAGE },
      expect: {
        state: { name: "ready", view: "unread", ...PAGE },
        effects: [{ type: "show", key: "k1", append: false }],
      },
    },
    {
      case: "stale",
      state: S[name],
      event: { type: "loaded", key: "k0", ...PAGE },
      expect: rejected(S[name], REJECT.stale),
    },
  ]),
  {
    case: "current",
    state: S.more,
    event: { type: "loaded", key: "k1", ...PAGE },
    expect: {
      // The first answer's cursor stays; the next page's before, unread
      // total and partial flag join it.
      state: { name: "ready", ...LISTED, before: null, unread: 1, partial: true },
      effects: [{ type: "show", key: "k1", append: true }],
    },
  },
  {
    case: "stale",
    state: S.more,
    event: { type: "loaded", key: "k0", ...PAGE },
    expect: rejected(S.more, REJECT.stale),
  },
  ...["ready", "stalled", "failed"].map((name) => ({
    state: S[name],
    event: { type: "loaded", key: "k1", ...PAGE },
    expect: rejected(S[name], REJECT.idle),
  })),
  {
    state: S.marking,
    event: { type: "loaded", key: "k1", ...PAGE },
    expect: rejected(S.marking, REJECT.idle),
  },

  ...["loading", "refreshing"].flatMap((name) => [
    {
      case: "current",
      state: S[name],
      event: { type: "failed", key: "k1", message: "Down", code: "comment_inbox_unavailable" },
      expect: {
        state: {
          name: "failed",
          view: "unread",
          message: "Down",
          code: "comment_inbox_unavailable",
        },
        effects: [],
      },
    },
    {
      case: "stale",
      state: S[name],
      event: { type: "failed", key: "k0", message: "Down", code: null },
      expect: rejected(S[name], REJECT.stale),
    },
  ]),
  {
    case: "current",
    state: S.more,
    event: { type: "failed", key: "k1", message: "Down", code: null },
    expect: {
      state: { name: "stalled", ...LISTED, message: "Down" },
      effects: [{ type: "report", message: "Down" }],
    },
  },
  {
    case: "stale",
    state: S.more,
    event: { type: "failed", key: "k0", message: "Down", code: null },
    expect: rejected(S.more, REJECT.stale),
  },
  {
    case: "current",
    state: S.marking,
    event: { type: "failed", key: "k1", message: "Down", code: null },
    expect: {
      state: { name: "ready", ...LISTED },
      effects: [{ type: "report", message: "Down" }],
    },
  },
  {
    case: "stale",
    state: S.marking,
    event: { type: "failed", key: "k0", message: "Down", code: null },
    expect: rejected(S.marking, REJECT.stale),
  },
  ...["ready", "stalled", "failed"].map((name) => ({
    state: S[name],
    event: { type: "failed", key: "k1", message: "Down", code: null },
    expect: rejected(S[name], REJECT.idle),
  })),

  {
    case: "current",
    state: S.marking,
    event: { type: "marked", key: "k1" },
    expect: {
      state: { name: "refreshing", key: "k1", ...LISTED },
      effects: [{ type: "fetch", key: "k1", view: "unread", before: null }],
    },
  },
  {
    case: "stale",
    state: S.marking,
    event: { type: "marked", key: "k0" },
    expect: rejected(S.marking, REJECT.stale),
  },
  ...["loading", "ready", "more", "stalled", "refreshing", "failed"].map((name) => ({
    state: S[name],
    event: { type: "marked", key: "k1" },
    expect: rejected(S[name], REJECT.idle),
  })),
];

test("the inbox machine answers every state and event", async () => {
  assert.deepEqual(await runTable(inboxMachine, ROWS), {
    rows: ROWS.length,
    pairs: 60,
    unreachable: 4,
    cases: 25,
  });
});

test("the screen reads what it shows from each state", () => {
  assert.equal(inboxView(S.idle).view, null);
  assert.deepEqual(
    { loading: inboxView(S.loading).loading, slow: inboxView(S.loading).slow },
    { loading: true, slow: false },
  );
  assert.equal(inboxView({ ...S.loading, slow: true }).slow, true);
  const ready = inboxView(S.ready);
  assert.deepEqual(
    [ready.rows, ready.canLoadMore, ready.canMarkAll, ready.unread, ready.partial],
    [true, true, true, 3, false],
  );
  assert.equal(inboxView({ ...S.ready, before: null }).canLoadMore, false);
  assert.equal(inboxView({ ...S.ready, unread: 0 }).canMarkAll, false);
  assert.equal(inboxView(S.marking).canMarkAll, false, "one Mark all read at a time");
  assert.equal(inboxView(S.refreshing).rows, true, "a refresh keeps the rows");
  assert.equal(inboxView(S.failed).unavailable, false);
  assert.equal(inboxView({ ...S.failed, code: "comment_inbox_unavailable" }).unavailable, true);
});

const author = (name, driver = "browser") => ({
  principal: "user:" + name,
  displayName: name,
  driver,
});
const row = (page, thread, fields = {}) => ({
  page_id: page,
  title: `Page ${page.slice(-1)}`,
  source: "owned",
  page_truncated: false,
  thread_id: thread,
  status: "open",
  quote: "",
  opening: "**Launch date:** can we move it?",
  message_count: 2,
  participating: true,
  actors: [author("Ada")],
  last: {
    message_id: `${thread}-m2`,
    created_at: "2026-11-30T12:00:00.000Z",
    author: author("Ada"),
    preview: "Yes, **Friday** works.",
  },
  activity_seq: 10,
  unread: true,
  ...fields,
});
const pageA = "1a160b47-6df1-4983-81eb-000000000001";
const pageB = "1a160b47-6df1-4983-81eb-000000000002";

test("rows group by Page where each Page first appears, in the server's order", () => {
  const rows = [
    row(pageA, "t1"),
    row(pageB, "t2", { page_truncated: true }),
    row(pageA, "t3"),
    row(pageB, "t4"),
  ];
  const groups = inboxGroups(rows);
  assert.deepEqual(
    groups.map((group) => [group.pageId, group.rows.map((r) => r.thread_id), group.truncated]),
    [
      [pageA, ["t1", "t3"], false],
      [pageB, ["t2", "t4"], true],
    ],
  );
  assert.equal(groups[0].href, `/p/${pageA}/Page-1`);
  assert.equal(inboxGroups([row(pageA, "t1", { title: "" })])[0].title, "Untitled");
});

test("a row links to its thread and shows the opening, the newest message and who wrote it", () => {
  const shown = inboxRow(row(pageA, "t 1", { quote: "the passage" }));
  assert.equal(shown.href, `/p/${pageA}/Page-1?thread=t%201`);
  assert.equal(shown.slug, "Page-1");
  assert.equal(shown.title, "Launch date");
  assert.equal(shown.preview, "Yes, Friday works.");
  assert.equal(shown.quote, "the passage");
  assert.equal(shown.author.displayName, "Ada");
  assert.equal(shown.count, 2);
  assert.equal(shown.unread, true);
  assert.equal(shown.resolved, false);
  const single = inboxRow(
    row(pageA, "t2", { message_count: 1, opening: "First line. Then more.", status: "resolved" }),
  );
  assert.equal(single.title, "First line");
  assert.equal(single.preview, "Then more.", "a one-message thread previews its opening");
  assert.equal(single.resolved, true);
});

test("appended rows keep the first copy of a thread", () => {
  const first = [row(pageA, "t1"), row(pageA, "t2")];
  assert.equal(appendRows(first, []), first);
  assert.deepEqual(
    appendRows(first, [row(pageA, "t2"), row(pageB, "t1")]).map((r) => [r.page_id, r.thread_id]),
    [
      [pageA, "t1"],
      [pageA, "t2"],
      [pageB, "t1"],
    ],
  );
});

test("an answer's malformed fields read as empty values", () => {
  assert.deepEqual(answerPage(null), {
    rows: [],
    event: { cursor: 0, before: null, unread: 0, partial: false },
  });
  assert.deepEqual(
    answerPage({ threads: [1], cursor: 7, next_before: 3, unread: { total: 2 }, partial: true })
      .event,
    { cursor: 7, before: 3, unread: 2, partial: true },
  );
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness() {
  const calls = [];
  const reports = [];
  const unread = [];
  let unavailable = 0;
  let n = 0;
  const scheduler = new VirtualTimeScheduler();
  const listing = new InboxListing(
    {
      call: (operation, args, { signal }) => {
        const reply = deferred();
        calls.push({ operation, args, signal, ...reply });
        return reply.promise;
      },
      report: (message) => reports.push(message),
      onUnread: (total) => unread.push(total),
      onUnavailable: () => unavailable++,
    },
    { newKey: () => `k${++n}`, scheduler },
  );
  const disconnect = listing.connect();
  return {
    listing,
    calls,
    reports,
    unread,
    scheduler,
    disconnect,
    unavailable: () => unavailable,
    view: () => inboxView(listing.snapshot().state),
    threads: () => listing.snapshot().rows.map((r) => r.thread_id),
  };
}
const answer = (threads, fields = {}) => ({
  threads,
  cursor: 40,
  next_before: null,
  partial: false,
  unread: { total: threads.filter((t) => t.unread).length, shared: 0, pages: {} },
  principal: "user:me",
  ...fields,
});

test("the first page shows after it lands, and only a slow one says it is loading", async () => {
  const { listing, calls, scheduler, view, threads, unread } = harness();
  listing.load("unread");
  assert.deepEqual(
    calls.map((call) => [call.operation, call.args]),
    [["list_comment_inbox", { view: "unread", limit: INBOX_PAGE_SIZE }]],
  );
  scheduler.maxFrames = INBOX_LOADING_DELAY_MS - 1;
  scheduler.flush();
  assert.equal(view().slow, false, "a fast answer never flashes the loading line");
  scheduler.maxFrames = Infinity;
  scheduler.flush();
  assert.equal(view().slow, true);
  calls[0].resolve(answer([row(pageA, "t1")], { next_before: 10 }));
  await settle();
  assert.deepEqual(threads(), ["t1"]);
  assert.deepEqual(unread, [1]);
  assert.equal(view().canLoadMore, true);

  listing.more();
  assert.deepEqual(calls[1].args, { view: "unread", limit: INBOX_PAGE_SIZE, before: 10 });
  calls[1].resolve(answer([row(pageB, "t2", { unread: false })], { partial: true, cursor: 99 }));
  await settle();
  assert.deepEqual(threads(), ["t1", "t2"]);
  assert.equal(view().partial, true, "a partial page is data on the rows, not a failure");
  assert.equal(listing.snapshot().state.cursor, 40, "the first answer's cursor stays");
});

test("a new filter supersedes the request in flight and aborts it", async () => {
  const { listing, calls, threads } = harness();
  listing.load("unread");
  listing.load("resolved");
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].args.view, "resolved");
  calls[0].resolve(answer([row(pageA, "late")]));
  calls[1].resolve(answer([row(pageA, "t9", { status: "resolved" })]));
  await settle();
  assert.deepEqual(threads(), ["t9"]);
});

test("Mark all read marks through the first cursor, then lists again", async () => {
  const { listing, calls, threads, unread, view } = harness();
  listing.load("unread");
  calls[0].resolve(answer([row(pageA, "t1"), row(pageB, "t2")], { cursor: 77 }));
  await settle();
  assert.equal(view().canMarkAll, true);
  listing.markAll();
  assert.deepEqual(calls[1].args, { through: 77 });
  assert.equal(calls[1].operation, "mark_comment_inbox_read");
  assert.deepEqual(threads(), ["t1", "t2"], "rows stay while the mark is in flight");
  calls[1].resolve({ unread: { total: 0, shared: 0, pages: {} } });
  await settle();
  assert.deepEqual(calls[2].args, { view: "unread", limit: INBOX_PAGE_SIZE });
  calls[2].resolve(answer([]));
  await settle();
  assert.deepEqual(threads(), []);
  assert.deepEqual(unread, [2, 0, 0]);
  assert.equal(view().canMarkAll, false);
});

test("failures: the first page fails with its code; Load more stalls and reports", async () => {
  const { listing, calls, reports, unavailable, view, threads } = harness();
  listing.load("unread");
  calls[0].reject(
    Object.assign(Error("The comment inbox is not available"), {
      status: 404,
      code: "comment_inbox_unavailable",
    }),
  );
  await settle();
  assert.equal(view().unavailable, true);
  assert.equal(unavailable(), 1);
  listing.refresh();
  calls[1].resolve(answer([row(pageA, "t1")], { next_before: 5 }));
  await settle();
  listing.more();
  calls[2].reject(new Error("Offline"));
  await settle();
  assert.equal(view().stalled, true);
  assert.deepEqual(threads(), ["t1"], "the rows already shown stay");
  assert.deepEqual(reports, ["Offline"]);
});

test("a disconnected listing abandons its request", async () => {
  const { listing, calls, disconnect, threads } = harness();
  listing.load("open");
  disconnect();
  assert.equal(calls[0].signal.aborted, true);
  calls[0].resolve(answer([row(pageA, "t1")]));
  await settle();
  assert.deepEqual(threads(), []);
  assert.equal(listing.load("open"), false, "nothing starts while disconnected");
});
