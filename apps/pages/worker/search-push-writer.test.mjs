import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { runTable } from "../shared/machine-test.mjs";
import { sqliteObject } from "../test/sqlite-object.mjs";
import { applyPageOperation, createPageData, initializePage } from "../model/page.mjs";
import { pageSearchSections } from "../model/search-sections.mjs";
import { retryDelay } from "./content-activity.mjs";
import { SEARCH_PUSH_KEY } from "./search-push.mjs";
import {
  SearchCallRefused,
  SearchPushWriter,
  removeDeletedPage,
  searchPushBounds,
  searchPushWriterMachine,
} from "./search-push-writer.mjs";
import {
  applyPagePush,
  clearSearchText,
  migrateSearchIndex,
  removePage,
} from "./user-search-index.mjs";

const NOW = Date.parse("2026-11-30T00:00:00.000Z");
const unread = { name: "unread" };
const idle = { name: "idle" };
const queued = (attempt = 0) => ({ name: "queued", attempt });
const syncing = (again = false, attempt = 0) => ({ name: "syncing", again, attempt });
const waiting = (attempt = 1, retryAt = NOW + retryDelay(1)) => ({
  name: "waiting",
  attempt,
  retryAt,
});
const stopped = { name: "stopped" };
const ok = (state, effects = []) => ({ state, effects });
const no = (state, rejected) => ({ state, effects: [], rejected });
const SYNC = [{ type: "sync" }];
const restored = (pending) => ({ type: "restored", pending });
const tick = (now = NOW) => ({ type: "tick", now });
const failed = (now = NOW) => ({ type: "failed", now });

const rows = [
  // unread
  { case: "pending", state: unread, event: restored(true), expect: ok(queued()) },
  { case: "settled", state: unread, event: restored(false), expect: ok(idle) },
  {
    label: "a request before the read queues a pass that reads the record",
    state: unread,
    event: { type: "requested" },
    expect: ok(queued()),
  },
  { state: unread, event: { type: "start" }, expect: no(unread, "no pass is queued") },
  { state: unread, event: tick(), expect: no(unread, "no retry waits") },
  { state: unread, event: { type: "stop" }, expect: ok(stopped) },
  // idle
  { state: idle, event: restored(true), expect: no(idle, "the writer is past its restore") },
  { state: idle, event: { type: "requested" }, expect: ok(queued()) },
  { state: idle, event: { type: "start" }, expect: no(idle, "no pass is queued") },
  { state: idle, event: tick(), expect: no(idle, "no retry waits") },
  { state: idle, event: { type: "stop" }, expect: ok(stopped) },
  // queued
  {
    state: queued(),
    event: restored(false),
    expect: no(queued(), "the writer is past its restore"),
  },
  {
    state: queued(),
    event: { type: "requested" },
    expect: no(queued(), "a pass is already queued"),
  },
  {
    label: "a retry keeps its attempt count",
    state: queued(2),
    event: { type: "start" },
    expect: ok(syncing(false, 2), SYNC),
  },
  { state: queued(), event: tick(), expect: no(queued(), "no retry waits") },
  { state: queued(), event: { type: "stop" }, expect: ok(stopped) },
  // syncing
  {
    state: syncing(),
    event: restored(true),
    expect: no(syncing(), "the writer is past its restore"),
  },
  {
    case: "first",
    label: "a request during a pass asks for one more",
    state: syncing(),
    event: { type: "requested" },
    expect: ok(syncing(true)),
  },
  {
    case: "again",
    state: syncing(true),
    event: { type: "requested" },
    expect: no(syncing(true), "another pass is already asked for"),
  },
  { state: syncing(), event: { type: "start" }, expect: no(syncing(), "a pass is running") },
  { state: syncing(), event: tick(), expect: no(syncing(), "no retry waits") },
  { case: "done", state: syncing(false, 2), event: { type: "synced" }, expect: ok(idle) },
  {
    case: "again",
    label: "a success resets the attempt count",
    state: syncing(true, 2),
    event: { type: "synced" },
    expect: ok(queued()),
  },
  {
    case: "done",
    label: "a failed pass waits for its backoff",
    state: syncing(false, 1),
    event: failed(),
    expect: ok(waiting(2, NOW + retryDelay(2))),
  },
  {
    case: "again",
    label: "a request during a failed pass queues at once",
    state: syncing(true),
    event: failed(),
    expect: ok(queued(1)),
  },
  { state: syncing(), event: { type: "stop" }, expect: ok(stopped) },
  // waiting
  {
    state: waiting(),
    event: restored(true),
    expect: no(waiting(), "the writer is past its restore"),
  },
  {
    label: "a new request queues at once",
    state: waiting(3),
    event: { type: "requested" },
    expect: ok(queued(3)),
  },
  { state: waiting(), event: { type: "start" }, expect: no(waiting(), "no pass is queued") },
  {
    case: "early",
    state: waiting(),
    event: tick(NOW + retryDelay(1) - 1),
    expect: no(waiting(), "the retry is not due yet"),
  },
  {
    case: "due",
    state: waiting(),
    event: tick(NOW + retryDelay(1)),
    expect: ok(syncing(false, 1), SYNC),
  },
  { state: waiting(), event: { type: "stop" }, expect: ok(stopped) },
  // stopped
  ...[
    restored(true),
    { type: "requested" },
    { type: "start" },
    tick(),
    { type: "synced" },
    failed(),
    { type: "stop" },
  ].map((event) => ({ state: stopped, event, expect: no(stopped, "the Page host stopped") })),
];

test("the search-push-writer machine covers every state and event", async () => {
  const result = await runTable(searchPushWriterMachine, rows);
  assert.equal(result.unreachable, 8);
});

test("searchPushBounds caps concurrency and each call's time", () => {
  assert.deepEqual(searchPushBounds, { concurrency: 4, timeoutMs: 10_000 });
});

// The runner against real indexes: each recipient's Catalog is a SQLite
// object with the search tables, and `send` applies what the host sends.

const pageId = "00000005-0000-4000-8000-000000000000";
const OWNER = "user:o";
const VIEWER = "user:v";
const T1 = "2026-11-29T10:00:00.000Z";
const T2 = "2026-11-29T11:00:00.000Z";

/** A Page document with `markdown`, freed after the test. */
function page(t, markdown, title = "Plan") {
  const doc = A.change(A.from(createPageData({ pageId, title })), (draft) =>
    initializePage(draft, markdown),
  );
  t.after(() => A.free(doc));
  return doc;
}

/** Page metadata with direct grants to `readers`, at ACL `revision`. */
function metadataFor(readers = [], { revision = 1, lifecycleRevision = 0, trashed = false } = {}) {
  return {
    pageId,
    owner: OWNER,
    acl: {
      revision,
      members: Object.fromEntries(
        readers.map((principal) => [principal, { role: "viewer", generation: 1 }]),
      ),
    },
    lifecycleRevision,
    ...(trashed && { deleted: true, trash: true }),
  };
}

/** A writer over a Map storage, with an index per recipient. */
function harness(t, { doc, metadata = metadataFor() }) {
  const values = new Map();
  const holds = [];
  const errors = [];
  const calls = [];
  const indexes = new Map();
  const state = {
    doc,
    metadata,
    now: NOW,
    contentTime: T1,
    fail: new Set(),
    refuse: new Set(),
    drop: new Set(),
  };
  const indexOf = (principal) => {
    if (!indexes.has(principal)) {
      const storage = sqliteObject(t);
      migrateSearchIndex(storage);
      indexes.set(principal, storage);
    }
    return indexes.get(principal);
  };
  const storage = {
    syncs: 0,
    get: async (key) => structuredClone(values.get(key)),
    put: async (key, value) => void values.set(key, structuredClone(value)),
    delete: async (key) => void values.delete(key),
    sync: async () => void storage.syncs++,
  };
  const writer = new SearchPushWriter({
    storage,
    build: async () => {
      if (!state.doc || state.metadata.deleted) return null;
      const { sections, truncated } = await pageSearchSections(state.doc);
      return {
        title: state.doc.title,
        sections,
        truncated,
        contentUpdatedAt: state.contentTime,
        heads: A.getHeads(state.doc),
      };
    },
    metadata: () => state.metadata,
    heads: () => (state.doc ? A.getHeads(state.doc) : null),
    contentTime: () => state.contentTime,
    send: async (principal, path, body) => {
      calls.push({ principal, path, body, stored: structuredClone(values.get(SEARCH_PUSH_KEY)) });
      await state.before?.(principal, path, body);
      if (state.fail.has(principal)) throw Error(`${principal} is unavailable`);
      const index = indexOf(principal);
      const answer =
        path === "/internal/search-push"
          ? applyPagePush(index, body.push, { source: body.source, now: state.now })
          : removePage(index, {
              pageId: body.page_id,
              aclRevision: body.acl_revision,
              lifecycleRevision: body.lifecycle_revision,
              now: state.now,
            });
      // The index applied it, and the answer never reached the host.
      if (state.drop.has(principal)) throw Error("Search push timed out");
      if (state.refuse.has(principal)) return { ...answer, applied: false };
      return { applied: answer.applied, ...(answer.missing && { missing: answer.missing }) };
    },
    hold: (work) => holds.push(work),
    onError: (error) => errors.push(error),
    now: () => state.now,
  });
  const settle = async () => {
    while (holds.length) await Promise.all(holds.splice(0));
  };
  const pass = async () => {
    const outcome = writer.sync();
    await settle();
    return outcome;
  };
  /** What `principal`'s index holds for the Page. */
  const held = (principal) => {
    const index = indexOf(principal);
    const [row] = index.rows("SELECT * FROM search_pages WHERE page_id = ?", pageId);
    const sections = index.rows(
      "SELECT body FROM search_sections WHERE page_id = ? AND kind = 'section' ORDER BY ordinal",
      pageId,
    );
    return (
      row && {
        removed: row.removed,
        revision: row.revision,
        complete: row.complete,
        contentMs: row.content_ms,
        sections,
      }
    );
  };
  return {
    writer,
    state,
    values,
    storage,
    holds,
    errors,
    calls,
    settle,
    pass,
    held,
    index: indexOf,
    record: () => values.get(SEARCH_PUSH_KEY),
    pushes: () => calls.filter((call) => call.path === "/internal/search-push"),
    removals: () => calls.filter((call) => call.path === "/internal/search-remove"),
  };
}

/** `doc` with `markdown` appended, as an edit_page tool call adds it. */
const append = (doc, markdown) =>
  A.change(doc, (draft) => {
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: { operations: [{ op: "insert_markdown", markdown }] },
    });
  });

test("restoring starts nothing; the first pass stores the record before the push leaves", async (t) => {
  const h = harness(t, { doc: page(t, "# One\n\nfirst\n\n# Two\n\nsecond") });
  await h.writer.restore();
  assert.deepEqual(h.writer.state, queued(), "no record: a pass is pending");
  assert.equal(h.calls.length, 0, "restoring starts nothing");
  assert.equal(await h.pass(), "synced");
  const [push] = h.pushes();
  assert.equal(push.principal, OWNER);
  assert.equal(push.body.source, "owned");
  assert.deepEqual(push.stored.held, { [OWNER]: 0 }, "durable before the call left");
  assert.equal(h.storage.syncs, 1);
  // A host that knows nothing sends the order alone; the index asks for rows.
  assert.equal(push.body.push.rows.length, 0);
  assert.equal(h.pushes().length, 2, "the follow-up carried the missing rows");
  assert.deepEqual(h.held(OWNER), {
    removed: 0,
    revision: 1,
    complete: 1,
    contentMs: Date.parse(T1),
    sections: [{ body: "first" }, { body: "second" }],
  });
  assert.deepEqual(h.record(), {
    revision: 1,
    snapshot: push.body.push.snapshot,
    contentUpdatedAt: T1,
    heads: A.getHeads(h.state.doc),
    held: { [OWNER]: 1 },
  });
  assert.deepEqual(h.writer.state, idle);
});

test("unchanged content sends nothing; a new section sends only its row", async (t) => {
  const h = harness(t, { doc: page(t, "# One\n\nfirst\n\n# Two\n\nsecond") });
  await h.writer.restore();
  await h.pass();
  const before = h.calls.length;
  assert.equal(await h.pass(), "synced");
  assert.equal(h.calls.length, before, "nothing to deliver");
  h.state.doc = append(h.state.doc, "# Three\n\nthird");
  assert.equal(await h.pass(), "synced");
  const sent = h.pushes().slice(before);
  assert.equal(sent.length, 1, "no follow-up");
  assert.equal(sent[0].body.push.revision, 2);
  assert.equal(sent[0].body.push.order.length, 3);
  assert.deepEqual(
    sent[0].body.push.rows.map((row) => row.text),
    ["third"],
  );
  assert.deepEqual(
    h.held(OWNER).sections.map((row) => row.body),
    ["first", "second", "third"],
  );
  assert.deepEqual(h.record().held, { [OWNER]: 2 });
});

test("a new recipient gets a full push; a revoked one gets a removal at the new ACL revision", async (t) => {
  const h = harness(t, { doc: page(t, "Shared text") });
  await h.writer.restore();
  await h.pass();
  h.state.metadata = metadataFor([VIEWER], { revision: 2 });
  assert.equal(await h.pass(), "synced");
  const toViewer = h.pushes().filter((call) => call.principal === VIEWER);
  assert.equal(toViewer[0].body.source, "shared");
  // A recipient that holds nothing from this host gets the order, then the
  // rows its index names.
  assert.equal(toViewer[0].body.push.rows.length, 0);
  assert.equal(toViewer[1].body.push.rows.length, 1);
  assert.equal(toViewer.length, 2);
  assert.equal(h.pushes().filter((call) => call.principal === OWNER).length, 2, "owner untouched");
  assert.deepEqual(h.held(VIEWER).sections, [{ body: "Shared text" }]);
  assert.deepEqual(h.record().held, { [OWNER]: 1, [VIEWER]: 1 });

  h.state.metadata = metadataFor([], { revision: 3 });
  assert.equal(await h.pass(), "synced");
  const [removal] = h.removals();
  assert.equal(removal.principal, VIEWER);
  assert.deepEqual(removal.body, { page_id: pageId, acl_revision: 3, lifecycle_revision: 0 });
  assert.equal(h.held(VIEWER).removed, 1);
  assert.deepEqual(h.held(VIEWER).sections, []);
  assert.deepEqual(h.record().held, { [OWNER]: 1 });
});

test("trash removes the Page everywhere and a restore pushes it back", async (t) => {
  const h = harness(t, { doc: page(t, "Kept text"), metadata: metadataFor([VIEWER]) });
  await h.writer.restore();
  await h.pass();
  h.state.metadata = metadataFor([VIEWER], { lifecycleRevision: 1, trashed: true });
  assert.equal(await h.pass(), "synced");
  assert.deepEqual(
    h
      .removals()
      .map((call) => call.principal)
      .sort(),
    [OWNER, VIEWER],
  );
  assert.deepEqual(h.record().held, {});
  assert.equal(h.held(OWNER).removed, 1);
  h.state.metadata = metadataFor([VIEWER], { lifecycleRevision: 2 });
  assert.equal(await h.pass(), "synced");
  assert.equal(h.held(OWNER).removed, 0);
  assert.deepEqual(h.held(VIEWER).sections, [{ body: "Kept text" }]);
  assert.deepEqual(h.record().held, { [OWNER]: 1, [VIEWER]: 1 });
});

test("a failed delivery fails the pass; the retry waits for a live request at retryAt", async (t) => {
  const h = harness(t, { doc: page(t, "Retry me"), metadata: metadataFor([VIEWER]) });
  await h.writer.restore();
  h.state.fail.add(VIEWER);
  assert.equal(await h.pass(), "failed");
  assert.match(h.errors[0].message, /unavailable/);
  assert.deepEqual(h.writer.state, waiting(1, NOW + retryDelay(1)));
  assert.deepEqual(h.record().held, { [OWNER]: 1, [VIEWER]: 0 });
  // A pump before retryAt starts nothing.
  const before = h.calls.length;
  h.writer.pump();
  await h.settle();
  assert.equal(h.calls.length, before);
  h.state.fail.clear();
  h.state.now = NOW + retryDelay(1);
  h.writer.pump();
  await h.settle();
  assert.deepEqual(h.writer.state, idle);
  assert.deepEqual(h.record().held, { [OWNER]: 1, [VIEWER]: 1 });
  assert.deepEqual(h.held(VIEWER).sections, [{ body: "Retry me" }]);
  assert.equal(
    h.calls.filter((call) => call.principal === OWNER).length,
    2,
    "the owner was not pushed again",
  );
});

test("a refused push and a second missing answer fail the pass", async (t) => {
  const h = harness(t, { doc: page(t, "Refused") });
  await h.writer.restore();
  h.state.refuse.add(OWNER);
  assert.equal(await h.pass(), "failed");
  assert.deepEqual(h.record().held, { [OWNER]: 0 });

  const g = harness(t, { doc: page(t, "Still missing") });
  await g.writer.restore();
  // The index answers every push with the same missing key.
  const send = g.writer.send;
  g.writer.send = async (...args) => ({ ...(await send(...args)), missing: ["k"] });
  assert.equal(await g.pass(), "failed");
  assert.equal(g.pushes().length, 2, "one follow-up, no more");
  assert.deepEqual(g.record().held, { [OWNER]: 0 });
});

test("a push whose acknowledgement is lost still gets its removal", async (t) => {
  const h = harness(t, { doc: page(t, "Landed quietly"), metadata: metadataFor([VIEWER]) });
  await h.writer.restore();
  h.state.drop.add(VIEWER);
  assert.equal(await h.pass(), "failed");
  assert.deepEqual(h.record().held, { [OWNER]: 1, [VIEWER]: 0 });
  assert.equal(h.held(VIEWER).removed, 0, "the push landed");
  // The share is revoked before the retry.
  h.state.drop.clear();
  h.state.metadata = metadataFor([], { revision: 2 });
  assert.equal(await h.pass(), "synced");
  assert.deepEqual(
    h.removals().map((call) => call.principal),
    [VIEWER],
  );
  assert.equal(h.held(VIEWER).removed, 1);
  assert.deepEqual(h.record().held, { [OWNER]: 1 });
});

test("a removal whose answer is lost still gets a push when the reader is granted again", async (t) => {
  const h = harness(t, { doc: page(t, "Granted twice"), metadata: metadataFor([VIEWER]) });
  await h.writer.restore();
  await h.pass();
  h.state.metadata = metadataFor([], { revision: 2 });
  h.state.drop.add(VIEWER);
  assert.equal(await h.pass(), "failed");
  assert.equal(h.held(VIEWER).removed, 1, "the removal landed");
  assert.deepEqual(h.removals()[0].stored.held, { [OWNER]: 1, [VIEWER]: 0 }, "written ahead");
  assert.deepEqual(h.record().held, { [OWNER]: 1, [VIEWER]: 0 });
  // Granted again before the retry: a push, at the new ACL revision.
  h.state.drop.clear();
  h.state.metadata = metadataFor([VIEWER], { revision: 3 });
  assert.equal(await h.pass(), "synced");
  assert.equal(h.held(VIEWER).removed, 0);
  assert.deepEqual(h.held(VIEWER).sections, [{ body: "Granted twice" }]);
  assert.deepEqual(h.record().held, { [OWNER]: 1, [VIEWER]: 1 });
});

test("a refresh pushes the order alone to a current recipient, and nothing to anyone else", async (t) => {
  const h = harness(t, { doc: page(t, "Lost and found"), metadata: metadataFor([VIEWER]) });
  await h.writer.restore();
  await h.pass();
  // The viewer's Catalog cleared its text; the host's record can't know.
  clearSearchText(h.index(VIEWER));
  let before = h.calls.length;
  assert.equal(await h.pass(), "synced");
  assert.equal(h.calls.length, before, "the record says it is current");
  const refreshed = h.writer.sync({ refresh: VIEWER });
  await h.settle();
  assert.equal(await refreshed, "synced");
  const sent = h.calls.slice(before);
  assert.deepEqual(
    sent.map((call) => [call.principal, call.body.push.rows.length]),
    [
      [VIEWER, 0],
      [VIEWER, 1],
    ],
  );
  assert.deepEqual(h.held(VIEWER).sections, [{ body: "Lost and found" }]);
  // The refresh lasts one pass.
  before = h.calls.length;
  assert.equal(await h.pass(), "synced");
  assert.equal(h.calls.length, before);
  // A principal that is not a recipient gets nothing.
  const stranger = h.writer.sync({ refresh: "user:z" });
  await h.settle();
  assert.equal(await stranger, "synced");
  assert.equal(h.calls.length, before);
});

test("a later content time with the same sections takes a revision and moves every index's time", async (t) => {
  const h = harness(t, { doc: page(t, "Same words"), metadata: metadataFor([VIEWER]) });
  await h.writer.restore();
  await h.pass();
  const before = h.calls.length;
  h.state.contentTime = T2;
  assert.equal(await h.pass(), "synced");
  const sent = h.calls.slice(before);
  assert.deepEqual(sent.map((call) => call.principal).sort(), [OWNER, VIEWER]);
  for (const call of sent) {
    assert.equal(call.body.push.revision, 2);
    assert.equal(call.body.push.content_updated_at, T2);
    assert.equal(call.body.push.rows.length, 0, "the host knows every key");
  }
  for (const principal of [OWNER, VIEWER]) {
    assert.equal(h.held(principal).contentMs, Date.parse(T2));
    assert.equal(h.held(principal).revision, 2);
  }
  assert.deepEqual(h.record().held, { [OWNER]: 2, [VIEWER]: 2 });
  assert.equal(h.record().contentUpdatedAt, T2);
  // Unchanged again: nothing to send.
  assert.equal(await h.pass(), "synced");
  assert.equal(h.calls.length, before + 2);
});

test("removeDeletedPage drops each principal whose Catalog removed the Page or refused its form, and throws while any has not", async (t) => {
  const values = new Map([
    [
      SEARCH_PUSH_KEY,
      {
        revision: 3,
        snapshot: "s",
        contentUpdatedAt: null,
        heads: [],
        held: { [OWNER]: 3, [VIEWER]: 0, "user:r": 3, "user:x": 2 },
      },
    ],
  ]);
  const storage = {
    get: async (key) => structuredClone(values.get(key)),
    put: async (key, value) => void values.set(key, structuredClone(value)),
    delete: async (key) => void values.delete(key),
  };
  const metadata = { ...metadataFor([], { revision: 4, lifecycleRevision: 7 }), purged: true };
  const sent = [];
  let down = new Set([VIEWER, "user:x", "user:q"]);
  values.get(SEARCH_PUSH_KEY).held["user:q"] = 1;
  values.get(SEARCH_PUSH_KEY).held["user:n"] = 1;
  const send = async (principal, path, body) => {
    sent.push({ principal, path, body });
    if (principal === "user:r") throw new SearchCallRefused(400);
    if (principal === "user:q" && down.has(principal)) throw new SearchCallRefused(429);
    if (principal === "user:x" && down.has(principal)) throw Error("Search push failed with 503");
    if (down.has(principal)) throw Error("Search push timed out");
    return { applied: principal !== "user:n" };
  };
  const logged = [];
  await assert.rejects(
    removeDeletedPage({ storage, metadata, send, onError: (error) => logged.push(error) }),
    /3 search indexes/,
  );
  // The 400 and the refused removal leave `held`, and each is logged.
  assert.equal(logged.length, 2);
  assert.ok(logged.some((error) => error instanceof SearchCallRefused && error.status === 400));
  assert.deepEqual(sent[0], {
    principal: OWNER,
    path: "/internal/search-remove",
    body: { page_id: pageId, acl_revision: 4, lifecycle_revision: 7 },
  });
  assert.deepEqual(values.get(SEARCH_PUSH_KEY).held, { [VIEWER]: 0, "user:x": 2, "user:q": 1 });
  sent.length = 0;
  down = new Set();
  await removeDeletedPage({ storage, metadata, send });
  assert.deepEqual(sent.map((call) => call.principal).sort(), [VIEWER, "user:q", "user:x"].sort());
  assert.equal(values.has(SEARCH_PUSH_KEY), false);
  // No record: nothing to send.
  sent.length = 0;
  await removeDeletedPage({ storage, metadata, send });
  assert.deepEqual(sent, []);
});

test("removeDeletedPage keeps a principal whose Catalog refused with any 4xx but 400", async () => {
  for (const status of [403, 404, 409, 429]) {
    const values = new Map([
      [
        SEARCH_PUSH_KEY,
        { revision: 1, snapshot: "s", contentUpdatedAt: null, heads: [], held: { [OWNER]: 1 } },
      ],
    ]);
    const storage = {
      get: async (key) => structuredClone(values.get(key)),
      put: async (key, value) => void values.set(key, structuredClone(value)),
      delete: async (key) => void values.delete(key),
    };
    const metadata = { ...metadataFor([], { revision: 1, lifecycleRevision: 3 }), purged: true };
    const send = async () => {
      throw new SearchCallRefused(status);
    };
    await assert.rejects(
      removeDeletedPage({ storage, metadata, send }),
      /1 search indexes/,
      String(status),
    );
    assert.deepEqual(values.get(SEARCH_PUSH_KEY).held, { [OWNER]: 1 }, String(status));
  }
});

test("a restarted host restores what is pending and sends the order alone", async (t) => {
  const h = harness(t, { doc: page(t, "# A\n\none\n\n# B\n\ntwo") });
  await h.writer.restore();
  await h.pass();
  // The next object over the same storage, with nothing pending.
  const next = harness(t, { doc: h.state.doc });
  for (const [key, value] of h.values) next.values.set(key, value);
  await next.writer.restore();
  assert.deepEqual(next.writer.state, idle);
  // The same, after an edit the first host never pushed.
  const edited = harness(t, { doc: append(h.state.doc, "# C\n\nthree") });
  for (const [key, value] of h.values) edited.values.set(key, value);
  await edited.writer.restore();
  assert.deepEqual(edited.writer.state, queued());
  // The same heads, and a content time the first host never pushed.
  const timed = harness(t, { doc: h.state.doc });
  for (const [key, value] of h.values) timed.values.set(key, value);
  timed.state.contentTime = T2;
  await timed.writer.restore();
  assert.deepEqual(timed.writer.state, queued());
});

test("sync() answers the next pass to start, never one already running", async (t) => {
  const h = harness(t, { doc: page(t, "Joined") });
  await h.writer.restore();
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  h.state.before = () => gate;
  const first = h.writer.sync();
  await Promise.resolve();
  assert.equal(h.writer.state.name, "syncing");
  let secondDone = false;
  const second = h.writer.sync().then((outcome) => {
    secondDone = true;
    return outcome;
  });
  assert.deepEqual(h.writer.state, syncing(true));
  h.state.before = null;
  release();
  assert.equal(await first, "synced");
  assert.equal(secondDone, false, "the second call waits for its own pass");
  await h.settle();
  assert.equal(await second, "synced");
  assert.deepEqual(h.writer.state, idle);
});

test("a stop mid-pass stores nothing more and answers stopped", async (t) => {
  const h = harness(t, { doc: page(t, "Going away"), metadata: metadataFor([VIEWER]) });
  await h.writer.restore();
  let entered;
  const reached = new Promise((resolve) => (entered = resolve));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  h.state.before = () => {
    entered();
    return gate;
  };
  const outcome = h.writer.sync();
  await reached;
  const ahead = h.record();
  assert.deepEqual(ahead.held, { [OWNER]: 0, [VIEWER]: 0 });
  h.writer.stop();
  assert.equal(await outcome, "stopped");
  release();
  await h.settle();
  assert.deepEqual(h.record(), ahead, "no outcome stored after the stop");
  assert.deepEqual(h.writer.state, stopped);
  assert.equal(h.errors.length, 0);
  assert.equal(await h.writer.sync(), "stopped");
  h.writer.request();
  h.writer.pump();
  assert.equal(h.holds.length, 0, "a stopped writer starts nothing");
});

test("no document or a Page that isn't active pushes nothing and stores nothing new", async (t) => {
  const h = harness(t, { doc: null });
  await h.writer.restore();
  assert.equal(await h.pass(), "synced");
  assert.equal(h.calls.length, 0);
  assert.equal(h.record(), undefined);
});

test("a malformed record fails every pass rather than restarting its revision", async (t) => {
  const h = harness(t, { doc: page(t, "Broken record") });
  h.values.set(SEARCH_PUSH_KEY, { revision: "seven" });
  await h.writer.restore();
  assert.deepEqual(h.writer.state, queued());
  assert.equal(await h.pass(), "failed");
  assert.equal(h.calls.length, 0);
  assert.ok(h.errors.every((error) => /malformed/.test(error.message)));
});
