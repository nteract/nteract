import assert from "node:assert/strict";
import { test } from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import * as A from "@automerge/automerge";
import { interpretAsDocumentId } from "../shared/automerge-url.ts";
import { PlainHostStorage } from "../sync/plain-host-fixture.mjs";
import { decodeFrame, encodeFrame, framePipe } from "../sync/wire.ts";
import { PAGE_FAMILY_MODULES } from "../worker/document-modules.ts";
import { PlainSync, treeOf } from "../worker/plain-sync.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { readableFormats } from "../model/document-types.ts";
import { sourcesGenesis } from "../model/sources-doc.ts";
import { channelStateKey } from "../shared/view-state.ts";
import { until } from "../sync/test-helpers.mjs";
import { LOOKUP_TIMEOUT_MS } from "./host-doc-replica.ts";
import { retryDelay } from "./host-doc-open-machine.ts";
import { pageSyncAddress, socketOpened } from "./page-connection.ts";
import { PageReaderRefused, connectPageReader, openPageReader } from "./page-reader.ts";
import { SyncClient } from "../sync/client.ts";

const P1 = "11111111-1111-4111-8111-111111111111";
const access = (role) => ({
  role,
  revision: 1,
  generation: 1,
  canRead: true,
  canWrite: role === "owner",
});
const answer = (fields = {}) => ({
  identity: { principal: "user:alice" },
  access: access("owner"),
  serverSenderId: "host",
  documentId: "doc",
  ...fields,
});
const open = (reply, { owner = true } = {}) => {
  const asked = [];
  return {
    asked,
    reader: openPageReader({
      pageId: P1,
      principal: "user:alice",
      owner,
      signal: new AbortController().signal,
      href: "http://localhost:9894/",
      connect: async (url) => {
        asked.push(url);
        return reply;
      },
    }),
  };
};
const refusedWith = (reason) => (error) =>
  error instanceof PageReaderRefused && error.reason === reason;

test("an owner reader asks the Page's connect route and opens nothing for a non-owner", async () => {
  const editor = open(answer({ access: access("editor") }));
  await assert.rejects(editor.reader, refusedWith("not_owner"));
  assert.deepEqual(editor.asked, [`/api/connect?page=${P1}&sync=automerge`]);
  await assert.rejects(
    open(answer({ identity: { principal: "user:bob" } })).reader,
    refusedWith("not_owner"),
    "a row for another account",
  );
  await assert.rejects(
    open(answer({ access: access("editor"), documentId: undefined }), { owner: false }).reader,
    refusedWith("unavailable"),
    "a reader that doesn't need the owner passes an editor on",
  );
  await assert.rejects(
    open(answer({ identity: { principal: "user:bob" } }), { owner: false }).reader,
    refusedWith("not_owner"),
    "another account is refused whatever the role",
  );
});

test("a connect answer without an identity or document is unavailable", async () => {
  await assert.rejects(open(answer({ identity: null })).reader, refusedWith("unavailable"));
  await assert.rejects(open(answer({ documentId: undefined })).reader, refusedWith("unavailable"));
  await assert.rejects(open(answer({ access: { role: "owner" } })).reader, /Invalid Page access/);
});

// The socket half over a real host: PlainSync serving a Page document (and,
// with `sources` / `state`, its sources and view state documents), and a
// WebSocket double the reader opens at the address it is given.
async function renderHost(t, { sources = false, state = null } = {}) {
  const plain = new PlainSync({
    storage: new PlainHostStorage(),
    modules: PAGE_FAMILY_MODULES,
    policy: {
      account: () => ({ role: "viewer", canWrite: false, canComment: false, generation: 0 }),
      leaseExpiresAt: () => Infinity,
    },
  });
  await plain.load([]);
  t.after(() => plain.close());
  const documentId = interpretAsDocumentId(crypto.getRandomValues(new Uint8Array(16)));
  await plain.host.seed(
    treeOf(documentId),
    "page",
    A.from({ title: "Read over a render socket", blocks: {} }, { actor: "00".repeat(16) }),
  );
  const documents = {};
  if (sources) {
    const uuid = crypto.randomUUID();
    const sourcesId = interpretAsDocumentId(
      Uint8Array.from(Buffer.from(uuid.replaceAll("-", ""), "hex")),
    );
    await plain.host.seed(treeOf(sourcesId), "sources", sourcesGenesis(uuid));
    documents.sources = { id: sourcesId, type: "pages.sources", format: 1 };
  }
  const view_state = state ? { seq: 1, values: { ...state } } : undefined;
  const opened = [];
  const sockets = [];
  // Frames the reader sends for a document in `held` wait here until the
  // test lets them through.
  const held = new Set();
  const queued = [];
  let deliver;
  const release = (id) => {
    held.delete(id);
    for (const frame of queued.splice(0)) deliver(frame);
  };
  t.mock.method(globalThis, "WebSocket", function (url) {
    opened.push(String(url));
    sockets.push(this);
    const events = new EventTarget();
    const link = framePipe();
    Object.defineProperty(this, "binaryType", { value: "blob", writable: true });
    Object.defineProperty(this, "readyState", { value: 0, writable: true });
    this.addEventListener = events.addEventListener.bind(events);
    this.removeEventListener = events.removeEventListener.bind(events);
    this.dispatchEvent = events.dispatchEvent.bind(events);
    deliver = (frame) => {
      if (held.has(frame.doc)) queued.push(frame);
      else link.client.send(frame);
    };
    this.send = (bytes) => deliver(decodeFrame(bytes));
    this.close = () => {
      this.readyState = 3;
      link.client.close();
    };
    link.client.onMessage((frame) =>
      events.dispatchEvent(
        Object.assign(new Event("message"), { data: encodeFrame(frame).buffer }),
      ),
    );
    link.client.onClose(() => events.dispatchEvent(new Event("close")));
    plain.accept(
      new EventTarget(),
      { principal: "account:render", driver: "Browser", canWrite: false },
      {
        transport: link.host,
        features: [...BUILD_FEATURES],
        formats: readableFormats(),
        readOnly: true,
      },
    );
    queueMicrotask(() => {
      this.readyState = 1;
      events.dispatchEvent(new Event("open"));
    });
  });
  const connect = (options = {}) =>
    connectPageReader({
      pageId: P1,
      answer: {
        serverSenderId: "pages-host",
        documentId,
        documents,
        ...(view_state && { view_state }),
      },
      address: () =>
        pageSyncAddress(P1, "http://localhost:9894/", null, BUILD_FEATURES, `/render/${P1}/sync`),
      signal: new AbortController().signal,
      ...options,
    });
  return { opened, sockets, connect, documents, held, release, plain, documentId };
}
/** The answer `answer$` holds now. */
const current = (answer$) => {
  let value;
  answer$.subscribe((state) => (value = state)).unsubscribe();
  return value;
};

test("connectPageReader reads the Page over the address and asset request it is given", async (t) => {
  const { opened, sockets, connect } = await renderHost(t);
  const request = async () => Response.json({});
  const reader = await connect({ request });
  try {
    assert.equal(reader.doc.title, "Read over a render socket");
    assert.equal(reader.sources.request, request, "the source store reads bytes with `request`");
    assert.equal(opened.length, 1);
    const address = new URL(opened[0]);
    assert.equal(address.protocol, "ws:");
    assert.equal(address.pathname, `/render/${P1}/sync`);
    assert.deepEqual(
      [...address.searchParams.keys()].sort(),
      ["formats", "schema_features", "sync", "view_state"],
      "the render socket's address names no page or sender",
    );
    // Disconnecting closes the socket and keeps the document and the store.
    reader.disconnect();
    assert.equal(sockets[0].readyState, 3);
    assert.equal(reader.doc.title, "Read over a render socket");
    assert.equal(reader.sources.request, request);
  } finally {
    reader.close();
  }
});

test("awaitSources resolves once the sources document is open, or at once when there is none", async (t) => {
  const named = await renderHost(t, { sources: true });
  const early = await named.connect();
  try {
    assert.equal(current(early.sourcesAnswer$), "unknown", "without the wait, the lookup runs on");
  } finally {
    early.close();
  }
  const waited = await named.connect({ awaitSources: true });
  try {
    assert.equal(current(waited.sourcesAnswer$), "known");
  } finally {
    waited.close();
  }
  const none = await (await renderHost(t)).connect({ awaitSources: true });
  try {
    assert.equal(current(none.sourcesAnswer$), "known", "a Page with no sources answers at once");
  } finally {
    none.close();
  }
});

test("awaitState seeds view_state from connect answer and receives live WS deltas", async (t) => {
  const key = channelStateKey("region");
  const named = await renderHost(t, { state: { [key]: JSON.stringify("North") } });
  const early = await named.connect();
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      current(early.stateDoc$),
      undefined,
      "without awaitState, view_state is not hydrated",
    );
  } finally {
    early.close();
  }
  const waited = await named.connect({ awaitState: true });
  try {
    assert.equal(String(current(waited.stateDoc$)?.values?.[key]), JSON.stringify("North"));
    // Live delta broadcast over the render socket updates stateDoc$ immediately.
    named.plain.broadcastState(named.documentId, {
      seq: 2,
      sets: { [key]: JSON.stringify("South") },
    });
    await until(() => current(waited.stateDoc$)?.values?.[key] === JSON.stringify("South"), {
      label: "live state delta reaches render reader",
    });
    waited.disconnect();
    assert.equal(
      String(current(waited.stateDoc$)?.values?.[key]),
      JSON.stringify("South"),
      "disconnect preserves the hydrated state map",
    );
  } finally {
    waited.close();
  }
  assert.equal(current(waited.stateDoc$), undefined, "close clears the hydrated state map");
  const none = await (await renderHost(t)).connect({ awaitState: true });
  try {
    assert.equal(current(none.stateDoc$), undefined, "a Page with no state answers at once");
  } finally {
    none.close();
  }
});

test("after disconnect, nothing the reader holds looks a document up again", async (t) => {
  const { connect } = await renderHost(t);
  const reader = await connect();
  try {
    // A view whose lookup is in flight closes, and still reads as pending.
    const looking = reader.views.hold("looking");
    await until(() => reader.views.replica("looking")?.state$.snapshot().name === "opening", {
      label: "the view's lookup starts",
    });
    reader.disconnect();
    assert.equal(reader.views.replica("looking")?.state$.snapshot().name, "closed");
    let drawn;
    looking.view$.subscribe((view) => (drawn = view)).unsubscribe();
    assert.equal(drawn.status, "pending");
    looking.release();
    // A view first held after the disconnect opens nothing and reads closed.
    const held = reader.views.hold("chart");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(reader.views.replica("chart"), undefined);
    let chart;
    held.view$.subscribe((view) => (chart = view)).unsubscribe();
    assert.equal(chart.reason, "closed");
    assert.equal(current(reader.sourcesAnswer$), "known");
    held.release();
  } finally {
    reader.close();
  }
});

/** Run `scheduler`'s virtual clock forward by `ms`. */
const advance = (scheduler, ms) => {
  const target = scheduler.frame + ms;
  scheduler.maxFrames = target;
  scheduler.flush();
  scheduler.frame = target;
  scheduler.maxFrames = Infinity;
};
/** Timers still armed on `scheduler`. */
const armed = (scheduler) => scheduler.actions.filter((action) => !action.closed).length;
/** How `promise` stands once pending callbacks have run. */
const outcome = (promise) =>
  Promise.race([
    promise.then(
      () => "resolved",
      (error) => error,
    ),
    new Promise((resolve) => setImmediate(() => resolve("pending"))),
  ]);

test("an abort while the reader loads rejects at once and opens no socket", async (t) => {
  const { opened, connect } = await renderHost(t);
  const controller = new AbortController();
  const reading = connect({ signal: controller.signal });
  controller.abort(new Error("gone"));
  await assert.rejects(reading, /gone/);
  assert.equal(opened.length, 0);
  // An abort before the call reads nothing either.
  await assert.rejects(connect({ signal: AbortSignal.abort(new Error("early")) }), /early/);
  assert.equal(opened.length, 0);
});

test("an abort during the sources wait rejects at once and leaves no timer armed", async (t) => {
  const host = await renderHost(t, { sources: true });
  host.held.add(host.documents.sources.id);
  const scheduler = new VirtualTimeScheduler();
  const controller = new AbortController();
  let caughtUp = false;
  const reading = host.connect({
    awaitSources: true,
    signal: controller.signal,
    scheduler,
    until: () => (caughtUp = true),
  });
  await until(() => caughtUp, { label: "the Page document catches up" });
  assert.equal(await outcome(reading), "pending", "the sources lookup is held");
  assert.ok(armed(scheduler) > 0, "the sources lookup's deadline is armed");
  controller.abort(new Error("gone"));
  const result = await outcome(reading);
  assert.match(String(result), /gone/, "the wait rejects with the abort's reason");
  assert.equal(armed(scheduler), 0, "no lookup, retry or catch-up timer is left");
  assert.equal(host.sockets[0].readyState, 3);
});

test("socketOpened rejects at once when its signal aborts, and waits on without one", async () => {
  const socket = Object.assign(new EventTarget(), { readyState: 0 });
  const controller = new AbortController();
  const watched = socketOpened(socket, controller.signal);
  const unwatched = socketOpened(socket);
  controller.abort(new Error("gone"));
  assert.match(String(await outcome(watched)), /gone/);
  assert.equal(await outcome(unwatched), "pending");
  socket.dispatchEvent(new Event("open"));
  assert.equal(await outcome(unwatched), "resolved");
  await assert.rejects(socketOpened(socket, AbortSignal.abort(new Error("early"))), /early/);
});

test("awaitSources waits past catchUpMs while the lookup retries, and ends when it answers or aborts", async (t) => {
  const host = await renderHost(t, { sources: true });
  const sourcesId = host.documents.sources.id;
  /** A reader whose sources lookup is held and then fails once on timeout,
   * so it is retrying well past its catch-up bound. */
  const retrying = async (signal) => {
    host.held.add(sourcesId);
    const scheduler = new VirtualTimeScheduler();
    let caughtUp = false;
    const reading = host.connect({
      awaitSources: true,
      signal,
      scheduler,
      catchUpMs: 100,
      until: () => (caughtUp = true),
    });
    await until(() => caughtUp, { label: "the Page document catches up" });
    advance(scheduler, LOOKUP_TIMEOUT_MS);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await outcome(reading), "pending", "a retrying lookup keeps the reader waiting");
    return { reading, scheduler };
  };

  const { reading, scheduler } = await retrying(new AbortController().signal);
  // The host answers the retry.
  host.release(sourcesId);
  advance(scheduler, retryDelay(1));
  const reader = await reading;
  try {
    assert.equal(current(reader.sourcesAnswer$), "known");
  } finally {
    reader.close();
  }

  const controller = new AbortController();
  const aborted = await retrying(controller.signal);
  controller.abort(new Error("deadline"));
  assert.match(String(await outcome(aborted.reading)), /deadline/);
  host.release(sourcesId);
});

test("an abort as the Page's find resolves starts no lookup after the reader closed", async (t) => {
  const host = await renderHost(t, { sources: true });
  const controller = new AbortController();
  const found = [];
  const find = SyncClient.prototype.find;
  t.mock.method(SyncClient.prototype, "find", async function (id, options) {
    found.push(id);
    const handle = await find.call(this, id, options);
    // The page's find has answered; the abort lands before the reader goes on.
    if (found.length === 1) controller.abort(new Error("gone"));
    return handle;
  });
  await assert.rejects(host.connect({ awaitSources: true, signal: controller.signal }), /gone/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(found.length, 1, `nothing looked up after the close: ${found}`);
});

test("openPageReader forwards valid /api/connect view_state and drops malformed snapshots", async (t) => {
  const host = await renderHost(t);
  const key = channelStateKey("demo.region");
  const baseAnswer = {
    identity: { principal: "user:kilo:ada" },
    access: access("viewer"),
    serverSenderId: "pages-host",
    documentId: host.documentId,
    documents: host.documents,
  };
  const validReader = await openPageReader({
    pageId: P1,
    principal: "user:kilo:ada",
    href: "http://localhost:9894/",
    awaitState: true,
    signal: new AbortController().signal,
    connect: async () => ({
      ...baseAnswer,
      view_state: { seq: 2, values: { [key]: JSON.stringify("North"), bad: 7 } },
    }),
  });
  try {
    assert.deepEqual(current(validReader.stateDoc$), {
      format: 1,
      seq: 2,
      values: { [key]: JSON.stringify("North") },
    });
  } finally {
    validReader.close();
  }

  const malformedReader = await openPageReader({
    pageId: P1,
    principal: "user:kilo:ada",
    href: "http://localhost:9894/",
    awaitState: true,
    signal: new AbortController().signal,
    connect: async () => ({ ...baseAnswer, view_state: { seq: -1, values: {} } }),
  });
  try {
    assert.equal(current(malformedReader.stateDoc$), undefined);
  } finally {
    malformedReader.close();
  }
});
