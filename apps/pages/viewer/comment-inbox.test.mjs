// The inbox screen's machine over every state and event, its driver in
// virtual time, and the projections behind its rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import { runTable } from "../shared/machine-test.mjs";
import { EMPTY_PAGES_FOLLOWED, REJECT, inboxMachine, inboxView } from "./comment-inbox-machine.mjs";
import {
  INBOX_LOADING_DELAY_MS,
  INBOX_PAGE_SIZE,
  InboxListing,
  OTHER_ACCOUNT_MESSAGE,
  answerPage,
  appendRows,
  inboxGroups,
  inboxRow,
} from "./comment-inbox.mjs";

const LISTED = {
  view: "unread",
  cursor: 40,
  before: 31,
  unread: 3,
  waiting: 2,
  partial: false,
  shown: 2,
  arrived: false,
  reread: false,
};
const S = {
  idle: { name: "idle" },
  loading: { name: "loading", key: "k1", view: "unread", slow: false, mark: null },
  ready: { name: "ready", ...LISTED, mark: null },
  more: { name: "more", key: "k1", ...LISTED, mark: null, skips: 0 },
  stalled: { name: "stalled", ...LISTED, mark: null, message: "Offline" },
  refreshing: { name: "refreshing", key: "k1", ...LISTED, mark: null },
  failed: { name: "failed", view: "unread", message: "Boom", code: null, mark: null },
};
/** The same state with Mark all read `m1` in flight. */
const marking = (state) => ({ ...state, mark: "m1" });
const rejected = (state, reason) => ({ state, effects: [], rejected: reason });
const firstPage = (key, view = "unread") => [
  { type: "fetch", key, view, before: null },
  { type: "wait", key },
];
const PAGE = { cursor: 50, before: null, unread: 1, waiting: 1, partial: true, rows: 2 };
const EMPTY = { cursor: 50, before: 20, unread: 1, waiting: 1, partial: false, rows: 0 };
/** The last page of a reading, with no rows and 51 unread threads counted. */
const EMPTY_END = { before: null, unread: 51, waiting: 0, partial: false, rows: 0 };

/** One row per state for an event every state answers alike. */
const everyState = (event, expect) =>
  Object.entries(S).map(([name, state]) => ({ state, event, expect: expect(state, name) }));

const ROWS = [
  ...everyState({ type: "load", key: "k2", view: "open" }, () => ({
    state: { name: "loading", key: "k2", view: "open", slow: false, mark: null },
    effects: firstPage("k2", "open"),
  })),
  {
    label: "a new view keeps the Mark all read in flight",
    state: marking(S.ready),
    event: { type: "load", key: "k2", view: "open" },
    expect: {
      state: { name: "loading", key: "k2", view: "open", slow: false, mark: "m1" },
      effects: firstPage("k2", "open"),
    },
  },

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
  ...["ready", "more", "stalled", "refreshing", "failed"].map((name) => ({
    state: S[name],
    event: { type: "slow", key: "k1" },
    expect: rejected(S[name], REJECT.idle),
  })),

  {
    state: S.idle,
    event: { type: "more", key: "k2" },
    expect: rejected(S.idle, REJECT.nothingListed),
  },
  ...["loading", "more", "refreshing"].map((name) => ({
    state: S[name],
    event: { type: "more", key: "k2" },
    expect: rejected(S[name], REJECT.busy),
  })),
  {
    case: "next",
    state: marking(S.ready),
    event: { type: "more", key: "k2" },
    expect: {
      state: { name: "more", key: "k2", ...LISTED, mark: "m1", skips: 0 },
      effects: [{ type: "fetch", key: "k2", view: "unread", before: 31 }],
    },
  },
  {
    case: "end",
    state: { ...S.ready, before: null },
    event: { type: "more", key: "k2" },
    expect: rejected({ ...S.ready, before: null }, REJECT.end),
  },
  {
    state: S.stalled,
    event: { type: "more", key: "k2" },
    expect: {
      state: { name: "more", key: "k2", ...LISTED, mark: null, skips: 0 },
      effects: [{ type: "fetch", key: "k2", view: "unread", before: 31 }],
    },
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
  ...["loading", "more", "refreshing"].map((name) => ({
    state: S[name],
    event: { type: "refresh", key: "k2" },
    expect: rejected(S[name], REJECT.busy),
  })),
  ...["ready", "stalled"].map((name) => ({
    state: marking(S[name]),
    event: { type: "refresh", key: "k2" },
    expect: {
      state: { name: "refreshing", key: "k2", ...LISTED, mark: "m1" },
      effects: [{ type: "fetch", key: "k2", view: "unread", before: null }],
    },
  })),
  {
    state: S.failed,
    event: { type: "refresh", key: "k2" },
    expect: {
      state: { name: "loading", key: "k2", view: "unread", slow: false, mark: null },
      effects: firstPage("k2"),
    },
  },

  {
    state: S.idle,
    event: { type: "markAll", key: "m2" },
    expect: rejected(S.idle, REJECT.nothingListed),
  },
  {
    state: S.loading,
    event: { type: "markAll", key: "m2" },
    expect: rejected(S.loading, REJECT.busy),
  },
  {
    state: S.failed,
    event: { type: "markAll", key: "m2" },
    expect: rejected(S.failed, REJECT.reload),
  },
  ...["ready", "stalled", "more", "refreshing"].map((name) => ({
    ...(name === "refreshing" ? {} : { case: "unread" }),
    state: S[name],
    event: { type: "markAll", key: "m2" },
    expect: {
      state: { ...S[name], mark: "m2" },
      effects: [{ type: "mark", key: "m2", through: 40, view: "unread" }],
    },
  })),
  {
    case: "waiting",
    note: "the waiting view marks only the rows it lists",
    state: { ...S.ready, view: "waiting" },
    event: { type: "markAll", key: "m2" },
    expect: {
      state: { ...S.ready, view: "waiting", mark: "m2" },
      effects: [{ type: "mark", key: "m2", through: 40, view: "waiting" }],
    },
  },
  ...["ready", "stalled"].map((name) => ({
    case: "none",
    state: { ...S[name], unread: 0 },
    event: { type: "markAll", key: "m2" },
    expect: rejected({ ...S[name], unread: 0 }, REJECT.nothingUnread),
  })),
  {
    case: "none",
    note: "nothing waits, though threads the account never joined are unread",
    state: { ...S.ready, view: "waiting", waiting: 0 },
    event: { type: "markAll", key: "m2" },
    expect: rejected({ ...S.ready, view: "waiting", waiting: 0 }, REJECT.nothingUnread),
  },
  ...["ready", "more"].map((name) => ({
    case: "pending",
    state: marking(S[name]),
    event: { type: "markAll", key: "m2" },
    expect: rejected(marking(S[name]), REJECT.marking),
  })),

  {
    case: "current",
    state: marking(S.loading),
    event: { type: "loaded", key: "k1", ...PAGE },
    expect: {
      state: {
        name: "ready",
        view: "unread",
        cursor: 50,
        before: null,
        unread: 1,
        waiting: 1,
        partial: true,
        shown: 2,
        arrived: false,
        reread: false,
        mark: "m1",
      },
      effects: [{ type: "show", key: "k1", append: false }],
    },
  },
  ...[false, true].map((reread) => ({
    case: "current",
    note: "a catch-up's first page keeps reread, so it starts no other",
    state: { ...S.refreshing, reread },
    event: { type: "loaded", key: "k1", ...PAGE },
    expect: {
      state: {
        name: "ready",
        view: "unread",
        cursor: 50,
        before: null,
        unread: 1,
        waiting: 1,
        partial: true,
        shown: 2,
        arrived: false,
        reread,
        mark: null,
      },
      effects: [{ type: "show", key: "k1", append: false }],
    },
  })),
  {
    case: "unlisted",
    note: "one empty page with a count: nothing arrived, so the count holds",
    state: S.loading,
    event: { type: "loaded", key: "k1", ...EMPTY_END, cursor: 50 },
    expect: {
      state: {
        name: "ready",
        view: "unread",
        cursor: 50,
        before: null,
        unread: 51,
        waiting: 0,
        partial: false,
        shown: 0,
        arrived: false,
        reread: false,
        mark: null,
      },
      effects: [{ type: "show", key: "k1", append: false }],
    },
  },
  ...["loading", "more", "refreshing"].map((name) => ({
    case: "stale",
    state: S[name],
    event: { type: "loaded", key: "k0", ...PAGE },
    expect: rejected(S[name], REJECT.stale),
  })),
  {
    case: "empty",
    note: "a page with no rows and a next page is followed at once",
    state: S.loading,
    event: { type: "loaded", key: "k1", ...EMPTY },
    expect: {
      state: {
        name: "more",
        key: "k1",
        view: "unread",
        cursor: 50,
        before: 20,
        unread: 1,
        waiting: 1,
        partial: false,
        shown: 0,
        arrived: false,
        reread: false,
        mark: null,
        skips: 1,
      },
      effects: [
        { type: "show", key: "k1", append: false },
        { type: "fetch", key: "k1", view: "unread", before: 20 },
      ],
    },
  },
  {
    case: "current",
    state: S.more,
    event: { type: "loaded", key: "k1", ...PAGE },
    expect: {
      // The first answer's cursor stays; the next page's before, unread
      // total and partial flag join it.
      state: {
        name: "ready",
        ...LISTED,
        before: null,
        unread: 1,
        waiting: 1,
        partial: true,
        shown: 4,
        // Its cursor, 50, is above the first page's: a row arrived.
        arrived: true,
        mark: null,
      },
      effects: [{ type: "show", key: "k1", append: true }],
    },
  },
  {
    case: "empty",
    state: { ...S.more, skips: 1 },
    event: { type: "loaded", key: "k1", ...EMPTY, before: 12 },
    expect: {
      state: { ...S.more, before: 12, unread: 1, waiting: 1, arrived: true, skips: 2 },
      effects: [
        { type: "show", key: "k1", append: true },
        { type: "fetch", key: "k1", view: "unread", before: 12 },
      ],
    },
  },
  {
    case: "enough",
    note: "after EMPTY_PAGES_FOLLOWED empty pages, Load more waits for a click",
    state: { ...S.more, skips: EMPTY_PAGES_FOLLOWED },
    event: { type: "loaded", key: "k1", ...EMPTY, before: 12 },
    expect: {
      state: {
        name: "ready",
        ...LISTED,
        before: 12,
        unread: 1,
        waiting: 1,
        arrived: true,
        mark: null,
      },
      effects: [{ type: "show", key: "k1", append: true }],
    },
  },
  {
    case: "arrival",
    note: "an empty reading a row arrived during is read again from its first page",
    state: { ...S.more, shown: 0, skips: 1 },
    event: { type: "loaded", key: "k1", ...EMPTY_END, cursor: 41 },
    expect: {
      state: {
        name: "refreshing",
        key: "k1",
        ...LISTED,
        before: null,
        unread: 51,
        waiting: 0,
        shown: 0,
        arrived: true,
        reread: true,
        mark: null,
      },
      effects: [
        { type: "show", key: "k1", append: true },
        { type: "fetch", key: "k1", view: "unread", before: null },
      ],
    },
  },
  {
    case: "arrivalAgain",
    note: "a catch-up that sees another arrival ends there: one catch-up per load",
    state: { ...S.more, shown: 0, reread: true, skips: 1 },
    event: { type: "loaded", key: "k1", ...EMPTY_END, cursor: 41 },
    expect: {
      state: {
        name: "ready",
        ...LISTED,
        before: null,
        unread: 51,
        waiting: 0,
        shown: 0,
        arrived: true,
        reread: true,
        mark: null,
      },
      effects: [{ type: "show", key: "k1", append: true }],
    },
  },
  ...["ready", "stalled", "failed"].map((name) => ({
    state: S[name],
    event: { type: "loaded", key: "k1", ...PAGE },
    expect: rejected(S[name], REJECT.idle),
  })),

  ...["loading", "refreshing"].map((name) => ({
    case: "current",
    state: marking(S[name]),
    event: { type: "failed", key: "k1", message: "Down", code: "comment_inbox_unavailable" },
    expect: {
      state: {
        name: "failed",
        view: "unread",
        message: "Down",
        code: "comment_inbox_unavailable",
        mark: "m1",
      },
      effects: [],
    },
  })),
  ...["loading", "more", "refreshing"].map((name) => ({
    case: "stale",
    state: S[name],
    event: { type: "failed", key: "k0", message: "Down", code: null },
    expect: rejected(S[name], REJECT.stale),
  })),
  {
    case: "current",
    state: S.more,
    event: { type: "failed", key: "k1", message: "Down", code: null },
    expect: {
      state: { name: "stalled", ...LISTED, mark: null, message: "Down" },
      effects: [{ type: "report", message: "Down" }],
    },
  },
  ...["ready", "stalled", "failed"].map((name) => ({
    state: S[name],
    event: { type: "failed", key: "k1", message: "Down", code: null },
    expect: rejected(S[name], REJECT.idle),
  })),

  ...["loading", "ready"].map((name) => ({
    case: "stale",
    state: marking(S[name]),
    event: { type: "marked", key: "m0" },
    expect: rejected(marking(S[name]), REJECT.stale),
  })),
  // A mark that landed reads the view selected now from its first page.
  ...["loading", "failed"].map((name) => ({
    ...(name === "loading" ? { case: "current" } : {}),
    state: marking(S[name]),
    event: { type: "marked", key: "m1" },
    expect: {
      state: { name: "loading", key: "m1", view: "unread", slow: false, mark: null },
      effects: firstPage("m1"),
    },
  })),
  ...["ready", "more", "stalled", "refreshing"].map((name) => ({
    ...(name === "ready" ? { case: "current" } : {}),
    state: marking(S[name]),
    event: { type: "marked", key: "m1" },
    expect: {
      state: { name: "refreshing", key: "m1", ...LISTED, mark: null },
      effects: [{ type: "fetch", key: "m1", view: "unread", before: null }],
    },
  })),
  {
    label: "a mark that is not in flight",
    state: S.stalled,
    event: { type: "marked", key: "m1" },
    expect: rejected(S.stalled, REJECT.noMark),
  },

  {
    case: "current",
    state: marking(S.ready),
    event: { type: "markFailed", key: "m1", message: "Forbidden" },
    expect: { state: S.ready, effects: [{ type: "report", message: "Forbidden" }] },
  },
  {
    case: "stale",
    state: marking(S.ready),
    event: { type: "markFailed", key: "m0", message: "Forbidden" },
    expect: rejected(marking(S.ready), REJECT.stale),
  },
  ...["loading", "more", "stalled", "refreshing", "failed"].map((name) => ({
    state: marking(S[name]),
    event: { type: "markFailed", key: "m1", message: "Forbidden" },
    expect: { state: S[name], effects: [{ type: "report", message: "Forbidden" }] },
  })),
];

test("the inbox machine answers every state and event", async () => {
  assert.deepEqual(await runTable(inboxMachine, ROWS), {
    rows: ROWS.length,
    pairs: 58,
    unreachable: 5,
    cases: 37,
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
    [ready.rows, ready.canLoadMore, ready.canMarkAll, ready.unread, ready.partial, ready.complete],
    [true, true, true, 3, false, false],
  );
  assert.equal(inboxView({ ...S.ready, before: null }).canLoadMore, false);
  assert.equal(inboxView({ ...S.ready, before: null }).complete, true, "read to its end");
  assert.equal(
    inboxView({ ...S.ready, before: null, partial: true }).complete,
    false,
    "a partial reading is never complete",
  );
  assert.equal(inboxView({ ...S.ready, unread: 0 }).canMarkAll, false);
  // An empty complete reading: its count holds unless a row arrived during it.
  const empty = { ...S.ready, before: null, shown: 0 };
  assert.deepEqual(
    [inboxView(empty).unlisted, inboxView(empty).unsettled],
    [3, false],
    "Unread's count, nothing arrived",
  );
  assert.equal(inboxView({ ...empty, view: "waiting" }).unlisted, 2, "For you's count");
  assert.equal(inboxView({ ...empty, view: "open" }).unlisted, 0, "Open counts nothing");
  assert.deepEqual(
    [
      inboxView({ ...empty, arrived: true }).unlisted,
      inboxView({ ...empty, arrived: true }).unsettled,
    ],
    [0, true],
  );
  assert.deepEqual([inboxView(S.ready).unlisted, inboxView(S.ready).unsettled], [0, false]);
  assert.equal(inboxView(marking(S.ready)).canMarkAll, false, "one Mark all read at a time");
  assert.equal(inboxView(marking(S.loading)).marking, true);
  assert.equal(inboxView(S.refreshing).rows, true, "a refresh keeps the rows");
  assert.equal(inboxView(S.loading).rows, false, "a new view shows no old rows");
  assert.equal(inboxView(S.failed).rows, false);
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
    event: { cursor: 0, before: null, unread: 0, waiting: 0, partial: false, rows: 0 },
  });
  const counts = { total: 2, waiting: 1 };
  assert.deepEqual(
    answerPage({ threads: [1], cursor: 7, next_before: 3, unread: counts, partial: true }).event,
    { cursor: 7, before: 3, unread: 2, waiting: 1, partial: true, rows: 1 },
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
  let otherAccount = 0;
  let n = 0;
  const scheduler = new VirtualTimeScheduler();
  const listing = new InboxListing(
    {
      call: (operation, args, { signal }) => {
        const reply = deferred();
        calls.push({ operation, args, signal, ...reply });
        return reply.promise;
      },
      principal: "user:me",
      report: (message) => reports.push(message),
      onUnread: (waiting) => unread.push(waiting),
      onUnavailable: () => unavailable++,
      onOtherAccount: () => otherAccount++,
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
    otherAccount: () => otherAccount,
    view: () => inboxView(listing.snapshot().state),
    threads: () => listing.snapshot().rows.map((r) => r.thread_id),
  };
}
const answer = (threads, fields = {}) => ({
  threads,
  cursor: 40,
  next_before: null,
  partial: false,
  unread: {
    total: threads.filter((t) => t.unread).length,
    shared: 0,
    waiting: threads.filter((t) => t.unread && t.participating).length,
    pages: {},
  },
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
  assert.deepEqual(calls[1].args, { through: 77, view: "unread", expected_principal: "user:me" });
  assert.equal(calls[1].operation, "mark_comment_inbox_read");
  assert.deepEqual(threads(), ["t1", "t2"], "rows stay while the mark is in flight");
  calls[1].resolve({ unread: { total: 0, shared: 0, waiting: 0, pages: {} } });
  await settle();
  assert.deepEqual(calls[2].args, { view: "unread", limit: INBOX_PAGE_SIZE });
  calls[2].resolve(answer([]));
  await settle();
  assert.deepEqual(threads(), []);
  assert.deepEqual(unread, [2, 0, 0]);
  assert.equal(view().canMarkAll, false);
});

test("For you reports waiting, and its Mark all read covers only the rows it lists", async () => {
  const { listing, calls, threads, unread, view } = harness();
  listing.load("waiting");
  assert.deepEqual(calls[0].args, { view: "waiting", limit: INBOX_PAGE_SIZE });
  // One thread waits on the person; one unread thread is on a Page the
  // account owns and never joined, so only the Unread view lists it.
  const first = { total: 2, shared: 0, waiting: 1, pages: {} };
  calls[0].resolve(answer([row(pageA, "joined")], { cursor: 77, unread: first }));
  await settle();
  assert.deepEqual(threads(), ["joined"]);
  assert.deepEqual(unread, [1], "the library's count takes waiting, not total");
  assert.deepEqual([view().unread, view().waiting, view().canMarkAll], [2, 1, true]);
  listing.markAll();
  assert.deepEqual(calls[1].args, { through: 77, view: "waiting", expected_principal: "user:me" });
  const left = { total: 1, shared: 0, waiting: 0, pages: {} };
  calls[1].resolve({ unread: left });
  await settle();
  assert.deepEqual(unread, [1, 0]);
  assert.deepEqual(calls[2].args, { view: "waiting", limit: INBOX_PAGE_SIZE });
  calls[2].resolve(answer([], { unread: left }));
  await settle();
  assert.deepEqual([view().complete, view().unread, view().canMarkAll], [true, 1, false]);
  listing.load("unread");
  calls[3].resolve(answer([row(pageB, "owned-only", { participating: false })], { unread: left }));
  await settle();
  assert.equal(view().canMarkAll, true, "the Unread view marks every unread row");
  listing.markAll();
  assert.equal(calls[4].args.view, "unread");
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

test("an answer for another account shows no rows and no count, and asks who is signed in", async () => {
  const { listing, calls, view, threads, unread, otherAccount } = harness();
  listing.load("unread");
  calls[0].resolve(answer([row(pageA, "theirs")], { principal: "user:other" }));
  await settle();
  assert.deepEqual(threads(), []);
  assert.deepEqual(unread, [], "no unread total reaches the library");
  assert.equal(view().failed, true);
  assert.equal(listing.snapshot().state.message, OTHER_ACCOUNT_MESSAGE);
  assert.equal(otherAccount(), 1);
});

test("Mark all read survives a filter change and refreshes the view chosen since", async () => {
  const { listing, calls, threads, unread, view } = harness();
  listing.load("unread");
  calls[0].resolve(answer([row(pageA, "t1")], { cursor: 77 }));
  await settle();
  listing.markAll();
  assert.equal(calls[1].operation, "mark_comment_inbox_read");
  listing.load("open");
  assert.equal(calls[1].signal.aborted, false, "the mark is not part of the listing");
  assert.equal(view().marking, true);
  calls[2].resolve(answer([row(pageB, "o1", { unread: true })]));
  await settle();
  assert.deepEqual(threads(), ["o1"]);
  calls[1].resolve({ unread: { total: 0, shared: 0, waiting: 0, pages: {} } });
  await settle();
  assert.equal(calls[3].operation, "list_comment_inbox");
  assert.deepEqual(calls[3].args, { view: "open", limit: INBOX_PAGE_SIZE });
  calls[3].resolve(answer([row(pageB, "o1", { unread: false })]));
  await settle();
  assert.deepEqual(threads(), ["o1"]);
  assert.equal(view().view, "open");
  assert.equal(view().marking, false);
  assert.deepEqual(unread, [1, 1, 0, 0]);
});

test("pages the access check emptied are followed, a few at a time", async () => {
  const { listing, calls, view, threads } = harness();
  listing.load("unread");
  calls[0].resolve(answer([], { next_before: 90 }));
  await settle();
  for (let page = 1; page <= EMPTY_PAGES_FOLLOWED; page++) {
    assert.equal(calls.length, page + 1, "the next page is asked for without a click");
    assert.equal(view().complete, false);
    calls[page].resolve(answer([], { next_before: 90 - page * 10 }));
    await settle();
  }
  assert.equal(calls.length, EMPTY_PAGES_FOLLOWED + 1, "then it waits for Load more");
  assert.equal(view().canLoadMore, true);
  assert.equal(view().complete, false, "not an empty inbox");
  listing.more();
  calls.at(-1).resolve(answer([row(pageA, "t1")]));
  await settle();
  assert.deepEqual(threads(), ["t1"]);
  assert.equal(view().complete, true);
});

test("a partial page with no rows is not an empty inbox", async () => {
  const { listing, calls, view } = harness();
  listing.load("unread");
  calls[0].resolve(answer([], { partial: true }));
  await settle();
  assert.equal(calls.length, 1, "a partial page is not followed");
  assert.equal(view().partial, true);
  assert.equal(view().complete, false);
});

test("Mark all read refused for another account shows nothing new and asks who is signed in", async () => {
  const { listing, calls, view, threads, reports, otherAccount } = harness();
  listing.load("unread");
  calls[0].resolve(answer([row(pageA, "t1")], { cursor: 77 }));
  await settle();
  listing.markAll();
  calls[1].reject(
    Object.assign(Error("Sign in with the inbox's account to mark it read"), {
      status: 403,
      code: "inbox_other_account",
    }),
  );
  await settle();
  assert.equal(otherAccount(), 1);
  assert.deepEqual(reports, [OTHER_ACCOUNT_MESSAGE]);
  assert.equal(view().marking, false);
  assert.deepEqual(threads(), ["t1"]);
  assert.equal(calls.length, 2, "nothing is listed again");
});
