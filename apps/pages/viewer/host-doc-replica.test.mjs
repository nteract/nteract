// The host-document replica's interpreter: discovery answers, lookups by a
// derived id when something asks, lookups with a timeout, retries on virtual
// time, a lookup that waits on the host after it answered "none", retirement,
// and that the open document's changes reach `doc$`. Over a real host it
// syncs the document, never sends a change for it, and finds a document the
// host creates after it answered, on the same connection.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { interpretAsDocumentId } from "../shared/automerge-url.ts";
import { VirtualTimeScheduler } from "rxjs";
import { SyncClient } from "../sync/client.ts";
import { DocStore, MemoryByteStore } from "../sync/doc-store.ts";
import { PlainHostStorage } from "../sync/plain-host-fixture.mjs";
import { until } from "../sync/test-helpers.mjs";
import { decodeFrame, encodeFrame, framePipe } from "../sync/wire.ts";
import { PAGE_FAMILY_MODULES } from "../worker/document-modules.ts";
import { PlainSync, treeOf } from "../worker/plain-sync.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { readableFormats } from "../model/document-types.ts";
import { setSources, sourcesGenesis } from "../model/sources-doc.ts";
import { retryDelay } from "./host-doc-open-machine.ts";
import { LOOKUP_TIMEOUT_MS, HostDocReplica } from "./host-doc-replica.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const ID = "sources-1";
const named = (id = ID) => ({ documents: { sources: { id, type: "pages.sources", format: 1 } } });
const none = { documents: { page: { id: "p", type: "pages.page", format: 3 } } };

/** A repo whose `find` calls are held until the test settles them. With
 * `ignoreAbort`, an aborted find still settles however the test settles it,
 * as a find whose answer was already on its way does. */
function heldFind({ ignoreAbort = false } = {}) {
  const calls = [];
  const find = (id, { signal, onMissing } = {}) =>
    new Promise((resolve, reject) => {
      // `miss()`: the host answers it has none, and the find stays pending.
      calls.push({ id, signal, resolve, reject, miss: onMissing });
      if (!ignoreAbort)
        signal?.addEventListener("abort", () => reject(signal.reason ?? Error("aborted")));
    });
  return { calls, find };
}

/** A handle on `doc` whose value the test can move, as a remote change. */
function handleOf(doc) {
  let current = doc;
  const listeners = new Set();
  return {
    doc: () => current,
    on: (type, fn) => type === "change" && listeners.add(fn),
    off: (type, fn) => listeners.delete(fn),
    land(next) {
      current = next;
      for (const fn of listeners) fn({});
    },
    listeners,
  };
}

function replica({ linked, stored, derive, ignoreAbort } = {}) {
  const scheduler = new VirtualTimeScheduler();
  const repo = heldFind({ ignoreAbort });
  const derivations = [];
  const sources = new HostDocReplica({
    find: repo.find,
    ...(linked && { linked }),
    ...(stored && { stored }),
    scheduler,
    ...(derive !== null && {
      derive: async () => {
        derivations.push(1);
        return derive ? derive() : DERIVED;
      },
    }),
  });
  const docs = [];
  sources.doc$.subscribe((doc) => docs.push(doc));
  /** Run virtual time forward by `ms`. */
  // The virtual clock moves only as far as the actions it runs; set it to
  // the target after each flush, so timers armed later count from there.
  const advance = (ms) => {
    const target = scheduler.frame + ms;
    scheduler.maxFrames = target;
    scheduler.flush();
    scheduler.frame = target;
    scheduler.maxFrames = Infinity;
  };
  return {
    sources,
    repo,
    scheduler,
    docs,
    advance,
    derivations,
    state: () => sources.state$.snapshot(),
  };
}

const DERIVED = "derived-1";
// Longer than every retry and lookup timeout together.
const PAST_EVERY_TIMER = 600_000;
const missing = (id = DERIVED) => Error(`Document ${id} is unavailable`);

const sourcesDoc = (sources = {}) => A.from({ sources });

test("a Page with no sources document looks nothing up and publishes nothing", async () => {
  const r = replica();
  r.sources.discovered(none);
  await tick();
  assert.deepEqual(r.state(), { name: "absent" });
  assert.equal(r.repo.calls.length, 0);
  assert.deepEqual(r.docs, [undefined]);
  assert.equal(r.sources.doc, undefined);
});

test("a Page with no sources document and nothing asking derives nothing", async () => {
  const r = replica();
  r.sources.discovered(none);
  r.advance(600_000);
  await tick();
  assert.equal(r.derivations.length, 0);
  assert.equal(r.repo.calls.length, 0);
});

test("an ask on an absent document looks it up by its derived id on this connection", async () => {
  const r = replica();
  r.sources.discovered(none);
  r.sources.want();
  await tick();
  assert.deepEqual(r.state(), { name: "opening", attempt: 1, id: DERIVED });
  assert.equal(r.repo.calls[0].id, DERIVED);
  // Asking again while it looks derives nothing more.
  r.sources.want();
  await tick();
  assert.equal(r.repo.calls.length, 1);
  const handle = handleOf(sourcesDoc({ usage: {} }));
  r.repo.calls[0].resolve(handle);
  await tick();
  assert.deepEqual(r.state(), { name: "ready", id: DERIVED });
  assert.equal(r.sources.doc, handle.doc());
  // An open document answers an ask without deriving or looking anything up.
  const derived = r.derivations.length;
  r.sources.want();
  await tick();
  assert.equal(r.derivations.length, derived);
  assert.equal(r.repo.calls.length, 1);
});

test("a lookup the host answers none waits, however long, and finds the document when it is created", async () => {
  const r = replica();
  r.sources.discovered(none);
  r.sources.want();
  await tick();
  r.repo.calls[0].miss();
  assert.deepEqual(r.state(), { name: "absent", id: DERIVED, attempt: 1 });
  // Nothing polls, no timeout ends the wait, and asking again adds nothing.
  assert.equal(r.scheduler.actions.filter((action) => !action.closed).length, 0);
  r.advance(PAST_EVERY_TIMER);
  for (let i = 0; i < 20; i++) r.sources.want();
  await tick();
  assert.equal(r.repo.calls.length, 1);
  assert.equal(r.repo.calls[0].signal.aborted, false);
  // The host creates it: the same lookup opens it.
  const handle = handleOf(sourcesDoc({ usage: {} }));
  r.repo.calls[0].resolve(handle);
  await tick();
  assert.deepEqual(r.state(), { name: "ready", id: DERIVED });
  assert.equal(r.sources.doc, handle.doc());
});

test("each connection asks once for a missing document, only while something wants it", async () => {
  const r = replica();
  const stop = r.sources.demand();
  for (let connection = 1; connection <= 3; connection++) {
    r.sources.discovered(none);
    await tick();
    assert.equal(r.repo.calls.length, connection);
    if (connection > 1)
      assert.equal(r.repo.calls[connection - 2].signal.aborted, true, "the old wait stops");
    r.repo.calls.at(-1).miss();
    assert.equal(r.state().name, "absent");
  }
  stop();
  stop();
  r.sources.discovered(none);
  await tick();
  assert.deepEqual(r.state(), { name: "absent" });
  assert.equal(r.repo.calls.length, 3, "nothing asks once the demand stops");
});

test("standing demand made before a connection looks the document up when one is admitted", async () => {
  let linked = false;
  const r = replica({ linked: () => linked });
  const stop = r.sources.demand();
  r.sources.discovered(none);
  await tick();
  assert.equal(r.repo.calls.length, 0, "no lookup while nothing is linked");
  linked = true;
  r.sources.discovered(none);
  await tick();
  assert.equal(r.repo.calls.length, 1);
  stop();
});

test("a new connection looks a derived document up again at once", async () => {
  const r = replica();
  r.sources.connected();
  await tick();
  assert.deepEqual(r.state(), { name: "opening", attempt: 1, id: DERIVED });
  r.sources.connected();
  await tick();
  assert.equal(r.repo.calls[0].signal.aborted, true, "the first connection's lookup stops");
  assert.equal(r.repo.calls.length, 2);
});

test("a derivation that settles after retirement or close steps nothing", async () => {
  let release;
  const r = replica({ derive: () => new Promise((resolve) => (release = resolve)) });
  r.sources.connected();
  await tick();
  r.sources.retire();
  release(DERIVED);
  await tick();
  assert.deepEqual(r.state(), { name: "retired" });
  assert.equal(r.repo.calls.length, 0);

  const other = replica({ derive: () => new Promise((resolve) => (release = resolve)) });
  other.sources.discovered(none);
  other.sources.want();
  await tick();
  other.sources.close();
  release(DERIVED);
  await tick();
  assert.deepEqual(other.state(), { name: "closed" });
  assert.equal(other.repo.calls.length, 0);
});

test("a replica without a derivation opens only what discovery names", async () => {
  const r = replica({ derive: null });
  r.sources.discovered(none);
  r.sources.want();
  r.sources.connected();
  await tick();
  assert.deepEqual(r.state(), { name: "absent" });
  assert.equal(r.repo.calls.length, 0);
});

test("a document that appears on a later discovery opens then", async () => {
  const r = replica();
  r.sources.discovered(none);
  // An agent writes the first source; the next admitted connection's
  // discovery names the new document.
  r.sources.discovered(named());
  await tick();
  assert.equal(r.repo.calls.length, 1);
  assert.equal(r.repo.calls[0].id, ID);
  const handle = handleOf(sourcesDoc());
  r.repo.calls[0].resolve(handle);
  await tick();
  assert.deepEqual(r.state(), { name: "ready", id: ID });
  assert.equal(r.sources.doc, handle.doc());
  // A refresh reaches doc$.
  const refreshed = sourcesDoc({ usage: { name: "Usage" } });
  handle.land(refreshed);
  assert.equal(r.docs.at(-1), refreshed);
});

test("a failed lookup retries on the backoff, and a reconnect retries at once", async () => {
  const r = replica();
  r.sources.discovered(named());
  await tick();
  r.repo.calls[0].reject(Error("network"));
  await tick();
  assert.equal(r.state().name, "retrying");
  r.advance(retryDelay(1) - 1);
  await tick();
  assert.equal(r.repo.calls.length, 1, "no lookup before the delay");
  r.advance(1);
  await tick();
  assert.equal(r.repo.calls.length, 2, "the timer starts the next lookup");
  r.repo.calls[1].reject(Error("network"));
  await tick();
  assert.deepEqual(r.state(), { name: "retrying", attempt: 2, id: ID });
  // A reconnect's discovery restarts at once and clears the timer.
  r.sources.discovered(named());
  await tick();
  assert.equal(r.repo.calls.length, 3);
  r.advance(retryDelay(2) * 4);
  await tick();
  assert.equal(r.repo.calls.length, 3, "the cleared timer never fires");
  r.repo.calls[2].resolve(handleOf(sourcesDoc()));
  await tick();
  assert.equal(r.state().name, "ready");
});

test("a lookup that outlasts its timeout counts as failed", async () => {
  const r = replica();
  r.sources.discovered(named());
  await tick();
  r.advance(LOOKUP_TIMEOUT_MS - 1);
  await tick();
  assert.equal(r.state().name, "opening");
  r.advance(1);
  await tick();
  assert.equal(r.repo.calls[0].signal.aborted, true);
  assert.equal(r.state().name, "retrying");
});

test("a lookup running when a new connection is admitted restarts on it", async () => {
  const r = replica({ ignoreAbort: true });
  r.sources.discovered(named());
  await tick();
  r.sources.discovered(named());
  await tick();
  assert.equal(r.repo.calls[0].signal.aborted, true);
  assert.equal(r.repo.calls.length, 2);
  // The first lookup's late handle never installs.
  r.repo.calls[0].resolve(handleOf(sourcesDoc()));
  await tick();
  assert.deepEqual(r.state(), { name: "opening", attempt: 1, id: ID });
});

test("a lookup that fails after the host answered none keeps the answer and stops waiting", async () => {
  const r = replica();
  r.sources.discovered(named());
  await tick();
  r.repo.calls[0].miss();
  r.repo.calls[0].reject(Error("deleted here"));
  await tick();
  assert.deepEqual(r.state(), { name: "absent" });
  r.advance(PAST_EVERY_TIMER);
  await tick();
  assert.equal(r.repo.calls.length, 1, "nothing retries");
  // An older host's discovery has no document map.
  r.sources.discovered({ documentId: "p" });
  assert.deepEqual(r.state(), { name: "unserved" });
});

test("a find that throws fails its lookup", async () => {
  const r = replica();
  const sources = new HostDocReplica({
    find: () => {
      throw Error("no replica");
    },
    scheduler: r.scheduler,
  });
  sources.discovered(named());
  await tick();
  assert.equal(sources.state$.snapshot().name, "retrying");
  sources.close();
});

test("a document at a format this build doesn't read is never looked up", async () => {
  const r = replica();
  r.sources.discovered({ documents: { sources: { id: ID, type: "pages.sources", format: 9 } } });
  await tick();
  assert.deepEqual(r.state(), { name: "unreadable" });
  assert.equal(r.repo.calls.length, 0);
});

test("retiring cancels a lookup, drops the document, and nothing opens again", async () => {
  const r = replica();
  r.sources.discovered(named());
  await tick();
  const handle = handleOf(sourcesDoc());
  r.repo.calls[0].resolve(handle);
  await tick();
  assert.equal(r.sources.doc, handle.doc());
  r.sources.retire();
  assert.deepEqual(r.state(), { name: "retired" });
  assert.equal(r.sources.doc, undefined);
  assert.equal(handle.listeners.size, 0, "the handle's listener is removed");
  handle.land(sourcesDoc({ late: {} }));
  assert.equal(r.sources.doc, undefined);
  r.sources.discovered(named());
  r.sources.close();
  await tick();
  assert.equal(r.repo.calls.length, 1);
  assert.deepEqual(r.state(), { name: "retired" });

  // A lookup in flight at retirement is cancelled and never installs, even
  // when its find resolves after the abort.
  const other = replica({ ignoreAbort: true });
  other.sources.discovered(named());
  await tick();
  other.sources.retire();
  assert.equal(other.repo.calls[0].signal.aborted, true);
  other.repo.calls[0].resolve(handleOf(sourcesDoc()));
  await tick();
  assert.equal(other.sources.doc, undefined);
});

/** A replica whose link the test drops, as the reader's disconnect does. */
function linkedReplica(options = {}) {
  const link = { up: true };
  const r = replica({ linked: () => link.up, ignoreAbort: true, ...options });
  return {
    ...r,
    /** Drop the link and halt. Right after it no timer is armed. */
    async halt() {
      link.up = false;
      r.sources.halt();
      assert.equal(
        r.scheduler.actions.filter((action) => !action.closed).length,
        0,
        "no timer is armed after the halt",
      );
      await tick();
    },
    async runOut() {
      r.advance(PAST_EVERY_TIMER);
      await tick();
    },
  };
}

test("a halt during a lookup closes it, and its answer or any timer changes nothing", async () => {
  const r = linkedReplica();
  r.sources.discovered(named());
  await tick();
  assert.equal(r.state().name, "opening");
  await r.halt();
  assert.deepEqual(r.state(), { name: "closed" });
  assert.equal(r.repo.calls[0].signal.aborted, true);
  // The find answers after the abort, as one already on its way does.
  r.repo.calls[0].resolve(handleOf(sourcesDoc()));
  await r.runOut();
  assert.deepEqual(r.state(), { name: "closed" });
  assert.equal(r.repo.calls.length, 1);
  assert.equal(r.sources.doc, undefined);
});

test("a halt while retrying clears the retry, and nothing looks again", async () => {
  const r = linkedReplica();
  r.sources.discovered(named());
  await tick();
  r.repo.calls[0].reject(Error("network"));
  await tick();
  assert.equal(r.state().name, "retrying");
  await r.halt();
  assert.deepEqual(r.state(), { name: "closed" });
  await r.runOut();
  assert.deepEqual(r.state(), { name: "closed" });
  assert.equal(r.repo.calls.length, 1);
});

test("a halt with a derivation pending steps nothing when it settles", async () => {
  let release;
  const r = linkedReplica({ derive: () => new Promise((resolve) => (release = resolve)) });
  r.sources.connected();
  await tick();
  await r.halt();
  release(DERIVED);
  await tick();
  assert.deepEqual(r.state(), { name: "closed" });
  await r.runOut();
  assert.deepEqual(r.state(), { name: "closed" });
  assert.equal(r.repo.calls.length, 0);
});

test("a halt while a lookup waits on the host ends the wait and keeps the answer", async () => {
  const r = linkedReplica();
  r.sources.discovered(none);
  const stop = r.sources.demand();
  await tick();
  r.repo.calls[0].miss();
  await r.halt();
  assert.deepEqual(r.state(), { name: "absent" });
  assert.equal(r.repo.calls[0].signal.aborted, true);
  // The document arrives after the halt, as one already on its way does.
  r.repo.calls[0].resolve(handleOf(sourcesDoc()));
  r.sources.want();
  await r.runOut();
  assert.deepEqual(r.state(), { name: "absent" });
  assert.equal(r.repo.calls.length, 1);
  stop();
});

test("after a halt with no link and no stored copy, an ask starts no lookup and arms no timer", async () => {
  for (const start of ["closed", "absent", "opening"]) {
    const r = replica({ linked: () => false, stored: () => false });
    if (start === "absent") {
      r.sources.discovered(none);
      await tick();
    }
    if (start === "opening") {
      r.sources.discovered(named());
      await tick();
    }
    const calls = r.repo.calls.length;
    r.sources.halt();
    r.sources.want();
    const stop = r.sources.demand();
    await tick();
    r.sources.want();
    await tick();
    assert.equal(r.repo.calls.length, calls, `${start}: no lookup`);
    assert.equal(
      r.scheduler.actions.filter((action) => !action.closed).length,
      0,
      `${start}: no timer`,
    );
    r.advance(PAST_EVERY_TIMER);
    await tick();
    assert.equal(r.repo.calls.length, calls, `${start}: none later either`);
    stop();
  }
});

test("a halt leaves an open document installed", async () => {
  const r = linkedReplica();
  r.sources.discovered(named());
  await tick();
  const handle = handleOf(sourcesDoc({ usage: {} }));
  r.repo.calls[0].resolve(handle);
  await tick();
  await r.halt();
  await r.runOut();
  assert.deepEqual(r.state(), { name: "ready", id: ID });
  assert.equal(r.sources.doc, handle.doc());
  assert.equal(r.repo.calls.length, 1);
});

test("the replica exposes its state and the document's value, and no handle", async () => {
  const r = replica();
  r.sources.discovered(named());
  await tick();
  const handle = handleOf(sourcesDoc());
  r.repo.calls[0].resolve(handle);
  await tick();
  assert.equal(r.state().name, "ready");
  // Its own enumerable properties are the two streams; nothing reaches the
  // handle or a function that returns it.
  assert.deepEqual(Object.keys(r.sources).sort(), ["doc$", "state$"]);
  for (const value of Object.values(r.sources)) {
    assert.notEqual(value, handle);
    assert.notEqual(typeof value, "function");
  }
  assert.equal(r.sources.find, undefined);
  assert.equal(r.sources.doc, handle.doc(), "the value, not the handle");
});

// Over a real host: PlainSync serving the Page family, and a browser repo
// with this build's formats.
async function hostWithSources(
  t,
  { seed = true, connect = true, bytes = new MemoryByteStore() } = {},
) {
  const pageId = crypto.randomUUID();
  const uuid = crypto.randomUUID();
  const sourcesId = interpretAsDocumentId(
    Uint8Array.from(Buffer.from(uuid.replaceAll("-", ""), "hex")),
  );
  const plain = new PlainSync({
    storage: new PlainHostStorage(),
    modules: PAGE_FAMILY_MODULES,
    policy: {
      account: () => ({ role: "viewer", canWrite: false, canComment: false, generation: 0 }),
      leaseExpiresAt: () => Infinity,
    },
  });
  await plain.load([]);
  const create = () => plain.host.seed(treeOf(sourcesId), "sources", sourcesGenesis(uuid));
  if (seed) await create();
  t.after(() => plain.close());
  // The browser side: a socket stand-in for PlainSync.accept and the frames
  // the browser sends.
  const sent = [];
  /** Admit a connection from `backend` to the host. */
  const attach = (backend) => {
    const link = framePipe();
    const transport = {
      ...link.client,
      send(frame) {
        sent.push(frame);
        return link.client.send(frame);
      },
      onMessage: (fn) => link.client.onMessage(fn),
      onClose: (fn) => link.client.onClose(fn),
      close: (...args) => link.client.close(...args),
    };
    const socket = new EventTarget();
    socket.send = (bytes) => link.host.send(decodeFrame(bytes));
    socket.close = (code, reason) => link.host.close(code, reason);
    link.host.onMessage((frame) =>
      socket.dispatchEvent(
        Object.assign(new Event("message"), { data: encodeFrame(frame).buffer }),
      ),
    );
    link.host.onClose(() => socket.dispatchEvent(new Event("close")));
    plain.accept(
      socket,
      {
        principal: "account:reader",
        displayName: "Reader",
        driver: "Browser",
        canWrite: false,
        credentialKind: "session",
      },
      {
        features: [...BUILD_FEATURES],
        formats: readableFormats(),
        senderId: `b-${crypto.randomUUID()}`,
      },
    );
    backend.addConnection(transport, { hostId: "pages-host" });
  };
  const repo = await SyncClient.load({ store: new DocStore(bytes) });
  if (connect) attach(repo);
  t.after(() => repo.shutdown?.());
  /** The host's own write: a source pointing at `asset`. */
  const write = async (sourceId, asset, previous = null) => {
    const handle = await plain.repo.find(sourcesId);
    await handle.change((doc) =>
      setSources(
        doc,
        [
          {
            op: "set_source",
            source_id: sourceId,
            name: sourceId,
            asset_id: asset,
            source_revision: previous,
          },
        ],
        {
          mediaTypes: new Map([[asset, "application/vnd.apache.parquet"]]),
          by: { principal: "agent", displayName: "Agent", driver: "MCP" },
        },
      ),
    );
  };
  return {
    pageId,
    sourcesId,
    repo,
    sent,
    write,
    create,
    connect: () => attach(repo),
    /** A browser on `store` that holds no connection until it connects. */
    browser: async (store) => {
      const localRepo = await SyncClient.load({ store: new DocStore(store) });
      t.after(() => localRepo.shutdown?.());
      return {
        repo: localRepo,
        connect: () => attach(localRepo),
        /** Persist what it holds and let go of the store, as a reload does. */
        async unload() {
          await localRepo.flush();
          await localRepo.shutdown();
        },
      };
    },
  };
}

test("over a real host the replica syncs the document and never sends a change for it", async (t) => {
  const h = await hostWithSources(t);
  await h.write("usage", "a".repeat(64));
  const sources = new HostDocReplica({ find: (id, options) => h.repo.find(id, options) });
  sources.discovered(named(h.sourcesId));
  await until(() => sources.state$.snapshot().name === "ready", { label: "sources open" });
  assert.equal(sources.doc.sources.usage.current.asset_id, "a".repeat(64));
  // An agent refreshes the source: the host's write reaches doc$.
  await h.write("usage", "b".repeat(64), "1");
  await until(() => sources.doc?.sources.usage.revision === "2", { label: "refresh" });
  assert.equal(sources.doc.sources.usage.current.asset_id, "b".repeat(64));
  // Every frame the browser sent for this document carried no change.
  const frames = h.sent.filter((frame) => frame.doc === treeOf(h.sourcesId));
  assert.ok(frames.length > 0);
  for (const frame of frames) {
    assert.equal(frame.t, "sync");
    if (frame.m) assert.deepEqual(A.decodeSyncMessage(frame.m).changes, []);
  }
  assert.ok(!h.sent.some((frame) => frame.t === "refused"));
  sources.close();
});

/** A replica over `h`'s browser, looking `id` up on its connection. */
function overHost(h, id = h.sourcesId) {
  const sources = new HostDocReplica({
    find: (doc, options) => h.repo.find(doc, options),
    derive: async () => id,
  });
  return sources;
}
const syncFrames = (h) =>
  h.sent.filter((frame) => frame.t === "sync" && frame.doc === treeOf(h.sourcesId)).length;

test("over a real host, a document created after it answered none opens on the same connection, unasked", async (t) => {
  const h = await hostWithSources(t, { seed: false });
  const sources = overHost(h);
  sources.discovered(none);
  sources.want();
  await until(() => sources.state$.snapshot().name === "absent" && syncFrames(h) > 0, {
    label: "the host's answer",
  });
  const asked = syncFrames(h);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(syncFrames(h), asked, "the browser asks once");
  // The host creates the document (an agent's first source).
  await h.create();
  await h.write("usage", "a".repeat(64));
  await until(() => sources.doc?.sources.usage, { label: "sent by the host" });
  assert.equal(sources.state$.snapshot().name, "ready");
  // From then on it is an open document like any other.
  await h.write("usage", "b".repeat(64), "1");
  await until(() => sources.doc.sources.usage.revision === "2", { label: "a refresh" });
  sources.close();
});

test("over a real host, a lookup racing the document's creation always finds it", async (t) => {
  for (let turns = 0; turns < 24; turns++) {
    const h = await hostWithSources(t, { seed: false });
    const sources = overHost(h);
    sources.connected();
    // Create it a little later each round, through and past the lookup.
    for (let i = 0; i < turns; i++)
      await (i % 2 ? new Promise((resolve) => setTimeout(resolve, 0)) : Promise.resolve());
    await h.create();
    await until(() => sources.state$.snapshot().name === "ready", { label: `${turns} turns` });
    sources.close();
  }
});

test("over a real host, a wait that was cancelled and asked again still finds the document", async (t) => {
  const h = await hostWithSources(t, { seed: false });
  const sources = overHost(h);
  sources.connected();
  await until(() => sources.state$.snapshot().name === "absent", { label: "none" });
  sources.close();
  sources.connected();
  await until(() => sources.state$.snapshot().name === "absent", { label: "none again" });
  await h.create();
  await until(() => sources.state$.snapshot().name === "ready", { label: "found" });
  sources.close();
});

// Before a connection: an ask reads this tab's stored copy (`stored`).

/** A replica whose Page is open from this tab's copy, with no connection
 * until `connect()`. */
function offline() {
  let up = false;
  const r = replica({
    linked: () => up,
    stored: () => true,
  });
  return {
    ...r,
    connect() {
      up = true;
    },
  };
}

test("before a connection, an ask opens the document from this tab's copy, and the connection keeps it", async () => {
  const r = offline();
  const stop = r.sources.demand();
  await tick();
  assert.deepEqual(r.state(), { name: "opening", attempt: 1, id: DERIVED, stored: true });
  assert.equal(r.repo.calls[0].id, DERIVED);
  const handle = handleOf(sourcesDoc({ usage: {} }));
  r.repo.calls[0].resolve(handle);
  await tick();
  assert.deepEqual(r.state(), { name: "ready", id: DERIVED });
  assert.equal(r.sources.doc, handle.doc());
  // The connection derives the same id: the document stays open.
  r.connect();
  r.sources.connected();
  r.sources.discovered(named(DERIVED));
  await tick();
  assert.equal(r.repo.calls.length, 1, "no lookup on the connection");
  assert.deepEqual(r.state(), { name: "ready", id: DERIVED });
  const refreshed = sourcesDoc({ usage: { name: "Usage" } });
  handle.land(refreshed);
  assert.equal(r.sources.doc, refreshed);
  // A discovery that names none drops it, as for any open document.
  stop();
  r.sources.discovered(none);
  assert.deepEqual(r.state(), { name: "absent" });
  assert.equal(r.sources.doc, undefined);
  assert.equal(handle.listeners.size, 0);
});

test("a stored miss is not a verdict: the replica closes, reads nothing again, and the connection looks", async () => {
  // No socket: the repo rejects the read. A socket that isn't admitted yet:
  // the host may answer it. Both close the replica.
  for (const settle of ["reject", "miss"]) {
    const r = offline();
    const stop = r.sources.demand();
    await tick();
    r.repo.calls[0][settle](missing());
    await tick();
    assert.deepEqual(r.state(), { name: "closed", checked: true }, settle);
    assert.deepEqual(r.docs, [undefined], "nothing is shown as missing or failed");
    if (settle === "miss")
      assert.equal(r.repo.calls[0].signal.aborted, true, "it waits for nobody");
    const derived = r.derivations.length;
    r.sources.want();
    r.sources.demand()();
    r.advance(PAST_EVERY_TIMER);
    await tick();
    assert.equal(r.repo.calls.length, 1, "standing demand doesn't read the store again");
    assert.equal(r.derivations.length, derived, "an ask in that state derives nothing");
    r.connect();
    r.sources.connected();
    await tick();
    assert.deepEqual(r.state(), { name: "opening", attempt: 1, id: DERIVED });
    assert.equal(r.repo.calls.length, 2);
    r.repo.calls[1].resolve(handleOf(sourcesDoc()));
    await tick();
    assert.equal(r.state().name, "ready");
    stop();
  }
});

test("a stored read that outlasts its timeout closes the replica the same way", async () => {
  const r = offline();
  r.sources.want();
  await tick();
  r.advance(LOOKUP_TIMEOUT_MS);
  await tick();
  assert.equal(r.repo.calls[0].signal.aborted, true);
  assert.deepEqual(r.state(), { name: "closed", checked: true });
});

test("a connection admitted during a stored read cancels it and looks up on the link", async () => {
  const r = offline();
  r.sources.want();
  await tick();
  r.connect();
  r.sources.discovered(named(DERIVED));
  await tick();
  assert.equal(r.repo.calls[0].signal.aborted, true, "the stored read stops");
  assert.equal(r.repo.calls.length, 2);
  assert.deepEqual(r.state(), { name: "opening", attempt: 1, id: DERIVED });
  r.repo.calls[1].resolve(handleOf(sourcesDoc()));
  await tick();
  assert.equal(r.state().name, "ready");
});

test("a connection admitted while the id derives looks up on the link, not in storage", async () => {
  let release;
  let up = false;
  const r = replica({
    linked: () => up,
    stored: () => true,
    derive: () => new Promise((resolve) => (release = resolve)),
  });
  r.sources.want();
  await tick();
  up = true;
  release(DERIVED);
  await tick();
  assert.equal(r.repo.calls.length, 0);
  assert.deepEqual(r.state(), { name: "closed" });
});

test("nothing reads the store until something asks, and a tab without a stored Page reads nothing", async () => {
  const r = offline();
  r.advance(60_000);
  await tick();
  assert.equal(r.derivations.length, 0);
  assert.equal(r.repo.calls.length, 0);
  const fresh = replica({ linked: () => false, stored: () => false });
  fresh.sources.demand();
  await tick();
  assert.equal(fresh.repo.calls.length, 0);
  assert.deepEqual(fresh.state(), { name: "closed" });
});

test("retire and close stop a stored read; a replaced backend's copy is read afresh", async () => {
  const r = offline();
  r.sources.want();
  await tick();
  r.sources.retire();
  assert.equal(r.repo.calls[0].signal.aborted, true);
  assert.deepEqual(r.state(), { name: "retired" });
  r.sources.want();
  await tick();
  assert.equal(r.repo.calls.length, 1);

  const other = offline();
  other.sources.want();
  await tick();
  other.sources.close();
  assert.equal(other.repo.calls[0].signal.aborted, true);
  assert.deepEqual(other.state(), { name: "closed" });
  other.sources.want();
  await tick();
  assert.equal(other.repo.calls.length, 2, "the new backend's copy is read");
  other.repo.calls[1].reject(missing());
  await tick();
  other.sources.close();
  assert.deepEqual(other.state(), { name: "closed" }, "a close clears the read");
});

/** A replica on `tab`'s repo whose Page is open from the tab's store, with
 * no connection until the test admits one. */
function storedReplica(tab, id, { onFind = () => {} } = {}) {
  let up = false;
  const states = [];
  const sources = new HostDocReplica({
    find: (doc, options) => {
      const found = tab.repo.find(doc, options);
      onFind(up);
      return found;
    },
    linked: () => up,
    stored: () => true,
    derive: async () => id,
  });
  sources.state$.state$.subscribe((state) => states.push(state.name));
  return {
    sources,
    states,
    /** Admit a connection whose discovery names `id`. */
    admit() {
      tab.connect();
      up = true;
      sources.discovered(named(id));
    },
  };
}

test("over a real host, a document this tab stored opens before the connection and then syncs on it", async (t) => {
  const bytes = new MemoryByteStore();
  const h = await hostWithSources(t, { connect: false });
  await h.write("usage", "a".repeat(64));
  // An earlier visit synced the document into this tab's store.
  const visit = await h.browser(bytes);
  visit.connect();
  const synced = await visit.repo.find(h.sourcesId);
  await until(() => synced.doc()?.sources?.usage?.revision === "1", { label: "first visit" });
  await visit.unload();
  // A reload: the same store, no connection.
  const tab = await h.browser(bytes);
  const { sources, admit } = storedReplica(tab, h.sourcesId);
  const stop = sources.demand();
  await until(() => sources.state$.snapshot().name === "ready", { label: "opened from storage" });
  assert.equal(sources.doc.sources.usage.current.asset_id, "a".repeat(64));
  // The host moves on while the tab has no connection.
  await h.write("usage", "b".repeat(64), "1");
  await tick();
  assert.equal(sources.doc.sources.usage.revision, "1");
  // The connection is admitted: discovery names the open document, and the
  // host's change reaches doc$.
  const values = [];
  sources.doc$.subscribe((doc) => values.push(doc?.sources.usage.revision));
  admit();
  assert.equal(sources.state$.snapshot().name, "ready", "the open document stays open");
  await until(() => sources.doc?.sources.usage.revision === "2", { label: "synced on the link" });
  assert.equal(values.at(-1), "2");
  assert.equal(sources.doc.sources.usage.current.asset_id, "b".repeat(64));
  stop();
  sources.close();
});

test("over a real host, a tab with no stored copy waits for the host, which finds the document", async (t) => {
  const h = await hostWithSources(t, { connect: false });
  await h.write("usage", "a".repeat(64));
  const tab = await h.browser(new MemoryByteStore());
  const { sources, states, admit } = storedReplica(tab, h.sourcesId);
  const stop = sources.demand();
  // With no bytes and no peer, the repo answers at once: unavailable.
  await until(() => sources.state$.snapshot().checked === true, { label: "stored miss" });
  assert.equal(sources.doc, undefined);
  // A named discovery on the live link asks the host.
  admit();
  await until(() => sources.state$.snapshot().name === "ready", { label: "found on the link" });
  assert.equal(sources.doc.sources.usage.current.asset_id, "a".repeat(64));
  for (const name of ["failed", "absent", "unserved", "retrying"])
    assert.ok(!states.includes(name), `never ${name}`);
  stop();
  sources.close();
});

test("over a real host, a connection admitted while a stored read settles still finds the document", async (t) => {
  const h = await hostWithSources(t, { connect: false });
  await h.write("usage", "a".repeat(64));
  // The repo's answer to the stored read is on its way for a few turns: admit
  // the connection a little later each round, through and past that window.
  // With `twice`, a second admission follows at once and cancels the first
  // lookup.
  for (const twice of [false, true])
    for (let round = 0; round < 24; round++) {
      const label = `round ${round}${twice ? ", admitted twice" : ""}`;
      const tab = await h.browser(new MemoryByteStore());
      let admitted;
      const replica = storedReplica(tab, h.sourcesId, {
        onFind: (up) => {
          if (up) return;
          admitted = (async () => {
            for (let i = 0; i < round; i++) await Promise.resolve();
            replica.admit();
            if (!twice) return;
            await Promise.resolve();
            replica.admit();
          })();
        },
      });
      const { sources, states } = replica;
      sources.want();
      await until(() => admitted !== undefined, { label: "stored read" });
      await admitted;
      await until(() => sources.state$.snapshot().name === "ready", {
        label: `found on the link, ${label}`,
      });
      assert.ok(!states.includes("unserved"), `${label}: never unserved`);
      sources.close();
      await tab.unload();
    }
});
