import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { interpretAsDocumentId } from "../shared/automerge-url.ts";
import { PlainHostStorage } from "../sync/plain-host-fixture.mjs";
import { decodeFrame, encodeFrame, framePipe } from "../sync/wire.ts";
import { PAGE_FAMILY_MODULES } from "../worker/document-modules.ts";
import { PlainSync, treeOf } from "../worker/plain-sync.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { readableFormats } from "../model/document-types.ts";
import { sourcesGenesis } from "../model/sources-doc.ts";
import { until } from "../sync/test-helpers.mjs";
import { pageSyncAddress } from "./page-connection.ts";
import { PageReaderRefused, connectPageReader, openPageReader } from "./page-reader.ts";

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
// with `sources`, its sources document), and a WebSocket double the reader
// opens at the address it is given.
async function renderHost(t, { sources = false } = {}) {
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
  const opened = [];
  const sockets = [];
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
    this.send = (bytes) => link.client.send(decodeFrame(bytes));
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
      answer: { serverSenderId: "pages-host", documentId, documents },
      address: () =>
        pageSyncAddress(P1, "http://localhost:9894/", null, BUILD_FEATURES, `/render/${P1}/sync`),
      signal: new AbortController().signal,
      ...options,
    });
  return { opened, sockets, connect };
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
      ["formats", "schema_features", "sync"],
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
    const held = reader.views.hold("chart");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(reader.views.replica("chart")?.state$.snapshot().name, "closed");
    assert.equal(current(reader.sourcesAnswer$), "known");
    held.release();
  } finally {
    reader.close();
  }
});
