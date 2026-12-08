import test from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { VirtualTimeScheduler, filter, firstValueFrom } from "rxjs";
import {
  BUILD_CHECK_INTERVAL_MS,
  BuildMonitor,
  VISIBLE_RECHECK_MS,
  ReloadGate,
  UNSENT_COMMENT,
} from "./build-freshness.ts";
import * as Automerge from "@automerge/automerge";
import { observeResponses, request } from "./request.ts";
import { CLOSE_DRAIN_MS, PageSession } from "./session.ts";
import { createPageData, initializePage } from "../model/page.ts";
import { SessionHost } from "./session-host.ts";
import { FakeSession, deferred, manualTimers } from "./session-fixture.ts";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { closeTrashedSessions } from "./trash-core.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc");

const A = "aaaaaaaaaaaa",
  B = "bbbbbbbbbbbb";

function harness({ advertisement = { build: A, minViewerProtocol: 1 } } = {}) {
  const page = new EventTarget();
  page.visibilityState = "visible";
  const timers = new Map();
  let nextTimer = 0,
    clock = 1_000_000;
  const fetched = [];
  const monitor = new BuildMonitor({
    build: A,
    protocol: 1,
    document: page,
    now: () => clock,
    setInterval: (fn, ms) => {
      timers.set(++nextTimer, { fn, ms });
      return nextTimer;
    },
    clearInterval: (id) => timers.delete(id),
    fetchAdvertisement: async () => {
      fetched.push(clock);
      if (advertisement instanceof Error) throw advertisement;
      return advertisement;
    },
  });
  return {
    monitor,
    fetched,
    timers,
    setAdvertisement: (value) => (advertisement = value),
    advance: (ms) => (clock += ms),
    show: (state) => {
      page.visibilityState = state;
      page.dispatchEvent(new Event("visibilitychange"));
    },
  };
}

test("checks on a slow interval only while the tab is visible", async () => {
  const h = harness();
  h.monitor.start();
  assert.deepEqual(
    [...h.timers.values()].map(({ ms }) => ms),
    [BUILD_CHECK_INTERVAL_MS],
  );
  assert.equal(h.fetched.length, 0, "opening requests already carried the headers");
  h.show("hidden");
  assert.equal(h.timers.size, 0, "no polling while hidden");
  h.advance(VISIBLE_RECHECK_MS);
  h.show("visible");
  await h.monitor.checking;
  assert.equal(h.fetched.length, 1, "regaining visibility checks once");
  assert.equal(h.timers.size, 1);
  // Quick tab switching does not hammer /health.
  h.show("hidden");
  h.show("visible");
  assert.equal(h.fetched.length, 1);
  [...h.timers.values()][0].fn();
  await h.monitor.checking;
  assert.equal(h.fetched.length, 2);
  h.monitor.stop();
  assert.equal(h.timers.size, 0);
});

test("a different build asks for a reload; a raised floor requires one and stops polling", async () => {
  const h = harness({ advertisement: { build: B, minViewerProtocol: 1 } });
  const states = [];
  h.monitor.subscribe(({ state }) => states.push(state));
  h.monitor.start();
  await h.monitor.check();
  assert.deepEqual(h.monitor.getSnapshot(), {
    state: "update",
    server: { build: B, minViewerProtocol: 1 },
  });
  // A host still on the old build during a rolling deploy cannot undo it.
  h.setAdvertisement({ build: A, minViewerProtocol: 1 });
  await h.monitor.check();
  assert.equal(h.monitor.getSnapshot().state, "update");
  h.setAdvertisement({ build: B, minViewerProtocol: 2 });
  await h.monitor.check();
  assert.deepEqual(states, ["update", "required"]);
  assert.equal(h.timers.size, 0);
  h.advance(VISIBLE_RECHECK_MS);
  h.show("visible");
  await h.monitor.check();
  assert.equal(h.fetched.length, 3, "a required reload never polls again");
});

test("failed checks and the same build keep the tab quiet", async () => {
  const h = harness({ advertisement: new Error("offline") });
  let notified = 0;
  h.monitor.subscribe(() => notified++);
  await h.monitor.check();
  h.setAdvertisement({ build: A, minViewerProtocol: 1 });
  await h.monitor.check();
  assert.equal(h.monitor.getSnapshot().state, "current");
  assert.equal(notified, 0);
});

test("headers on ordinary requests are compared without another request", async () => {
  const h = harness();
  const stop = observeResponses(h.monitor.observeHeaders);
  try {
    await request(
      "/api/connect?page=x",
      {},
      {
        fetch: async () =>
          new Response(JSON.stringify({ ok: true }), {
            headers: {
              "content-type": "application/json",
              "X-Pages-Build": B,
              "X-Pages-Min-Viewer-Protocol": "1",
            },
          }),
      },
    );
    assert.equal(h.monitor.getSnapshot().state, "update");
    assert.equal(h.fetched.length, 0);
    // An observer that throws never breaks the request it watches.
    const broken = observeResponses(() => {
      throw new Error("observer bug");
    });
    try {
      assert.deepEqual(
        await request(
          "/api/saved",
          {},
          {
            fetch: async () =>
              new Response("{}", { headers: { "content-type": "application/json" } }),
          },
        ),
        {},
      );
    } finally {
      broken();
    }
  } finally {
    stop();
  }
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A reload gate following a SessionHost. Fake sessions drain on `timers`;
 * the gate's own timeout runs on `scheduler`. */
function gate() {
  const timers = manualTimers();
  const scheduler = new VirtualTimeScheduler();
  const host = new SessionHost();
  const reloadGate = new ReloadGate({ scheduler });
  reloadGate.watch(host);
  let reloaded = 0;
  return {
    timers,
    scheduler,
    host,
    reloadGate,
    reloaded: () => reloaded,
    reload: (options) => reloadGate.reload({ reload: () => reloaded++, ...options }),
    session: (pageId, options) => new FakeSession(pageId, { timers, ...options }),
    hold: (session) => host.install(session, host.generation, session.identity.principal),
    records: () => reloadGate.store.snapshot().records,
    record: (key) => reloadGate.store.snapshot().records.find((record) => record.key === key),
    owned: () => reloadGate.store.snapshot().sessions,
  };
}
const timeouts = (scheduler) => scheduler.actions.map((action) => action.delay);

test("reload waits for accepted edits to be saved on the host", async () => {
  const g = gate();
  const session = g.session();
  g.hold(session);
  const result = g.reload();
  assert.deepEqual([...session.pauses], ["reload"], "no new edits race the flush");
  assert.deepEqual(session.calls, ["queueSaved"]);
  // A local checkpoint is not enough: the reload must not depend on it.
  session.set({ statusId: "saved-locally" });
  await settle();
  assert.equal(g.reloaded(), 0);
  session.set({ statusId: "saved", pending: false });
  assert.deepEqual(await result, { ok: true });
  assert.equal(g.reloaded(), 1);
  assert.deepEqual(timeouts(g.scheduler), []);
});

test("reload is immediate with nothing to save, and retries a stalled save", async () => {
  assert.deepEqual(await gate().reload(), { ok: true });
  const g = gate();
  const saved = g.session();
  saved.set({ pending: false, statusId: "saved" });
  g.hold(saved);
  assert.deepEqual(await g.reload(), { ok: true });
  assert.equal(g.reloaded(), 1);

  const h = gate();
  const offline = h.session();
  offline.statusId = "offline";
  h.hold(offline);
  const result = h.reload();
  assert.deepEqual(offline.calls, [["retry", { retryReceipt: true }]]);
  offline.set({ statusId: "saved", pending: false });
  assert.deepEqual(await result, { ok: true });
});

test("edits that can't be saved block the reload and say why", async () => {
  for (const reason of ["auth", "access", "failed"]) {
    const g = gate();
    const session = g.session();
    if (reason === "failed") session.statusId = "local-failed";
    else session.pause(reason);
    g.hold(session);
    const result = await g.reload();
    assert.equal(result.ok, false, reason);
    assert.match(result.message, /edits/);
    assert.equal(g.reloaded(), 0);
    assert.equal(session.editsPaused, false, "editing resumes after a voluntary attempt");
  }
  // A save that fails mid-wait stops the attempt too.
  const g = gate();
  const session = g.session();
  g.hold(session);
  const failing = g.reload();
  session.set({ statusId: "local-failed" });
  assert.equal((await failing).ok, false);
  assert.equal(g.reloaded(), 0);
});

test("a raised floor during a failed reload keeps edits paused", async () => {
  const g = gate();
  const session = g.session();
  g.hold(session);
  const result = g.reload();
  // The floor rises while the optional reload is waiting for its receipt.
  session.pauseEdits("protocol");
  assert.deepEqual(timeouts(g.scheduler), [15_000]);
  g.scheduler.flush();
  const { ok, message } = await result;
  assert.equal(ok, false);
  assert.match(message, /couldn’t confirm your latest edits were saved/);
  assert.deepEqual([...session.pauses], ["protocol"], "only the reload's pause is released");
  assert.equal(session.editsPaused, true);
});

test("unsent comment drafts block the reload until sent or discarded", async () => {
  const g = gate();
  const drafts = g.reloadGate.watchDrafts();
  drafts.set(true);
  assert.deepEqual(await g.reload(), { ok: false, message: UNSENT_COMMENT });
  // A draft typed while edits wait to save also blocks.
  drafts.set(false);
  const session = g.session();
  g.hold(session);
  const waiting = g.reload();
  drafts.set(true);
  session.set({ statusId: "saved", pending: false });
  assert.deepEqual(await waiting, { ok: false, message: UNSENT_COMMENT });
  assert.equal(session.editsPaused, false);
  drafts.set(false);
  assert.deepEqual(await g.reload(), { ok: true });
  drafts.stop();
  assert.equal(g.reloadGate.hasDrafts(), false);
});

test("a Page being left keeps saving, and Reload waits for its receipt", async () => {
  const g = gate();
  const left = g.session();
  g.hold(left);
  const closed = g.host.release();
  assert.deepEqual(left.calls, [], "still open while its receipt is in flight");
  assert.equal([...g.timers.pending][0].ms, CLOSE_DRAIN_MS);
  const result = g.reload();
  await settle();
  assert.equal(g.reloaded(), 0);
  left.set({ statusId: "saved", pending: false });
  await closed;
  assert.deepEqual(left.calls, ["close"]);
  assert.deepEqual(await result, { ok: true });
  assert.deepEqual(g.owned(), []);
  assert.deepEqual(g.records(), []);
});

/** Leave a Page that goes offline before its receipt: the drain ends and
 * close writes the IndexedDB checkpoint (or fails to). */
async function leaveUnsaved(g, session) {
  g.hold(session);
  const closed = g.host.release();
  session.set({ statusId: "offline" });
  await closed;
  await settle();
}

test("a closed Page keeps only metadata, never its session", async () => {
  const g = gate();
  const left = g.session("page-left");
  await leaveUnsaved(g, left);
  assert.deepEqual(left.calls, ["close"]);
  assert.equal(left.listeners.size, 0, "no listener keeps the session alive");
  assert.deepEqual(g.owned(), []);
  assert.deepEqual(g.host.store.snapshot().owned, []);
  assert.deepEqual(g.records(), [
    {
      key: "dev:page-left",
      account: "dev",
      pageId: "page-left",
      title: "Garden notes",
      checkpointWritten: true,
    },
  ]);
  // Plain data only: nothing the gate retains reaches the session or its doc.
  const seen = new Set();
  (function walk(value) {
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    assert.notEqual(value, left);
    assert.notEqual(value, left.doc);
    seen.add(value);
    for (const child of Object.values(value)) walk(child);
  })(g.reloadGate.store.snapshot());
  // A saved leave keeps nothing at all.
  const saved = g.session();
  g.hold(saved);
  const closing = g.host.release();
  saved.set({ statusId: "saved", pending: false });
  await closing;
  await settle();
  assert.equal(g.records().length, 1);
});

test("the gate releases a closed session for garbage collection", async () => {
  const g = gate();
  let left = g.session("page-gc");
  const ref = new WeakRef(left);
  await leaveUnsaved(g, left);
  left = null;
  await settle();
  gc();
  assert.equal(ref.deref(), undefined);
  assert.equal(g.records().length, 1);
});

test("Reload names closed Pages waiting in IndexedDB and asks before reloading", async () => {
  const g = gate();
  await leaveUnsaved(g, g.session("page-left"));
  const second = g.session("page-two");
  second.doc = { title: "Plans" };
  await leaveUnsaved(g, second);
  const result = await g.reload();
  assert.equal(result.ok, false);
  assert.equal(result.reason, "checkpointed");
  assert.deepEqual(
    result.pages.map((page) => page.pageId),
    ["page-left", "page-two"],
  );
  assert.equal(
    result.message,
    "Your edits to Garden notes and Plans are saved in this browser. Open those Pages here again and Pages will try to sync them.",
  );
  assert.equal(g.reloaded(), 0);
  // Opening one of them supersedes its record; the new session owns the receipt.
  const reopened = g.session("page-left");
  g.hold(reopened);
  const waiting = g.reload();
  reopened.set({ statusId: "saved", pending: false });
  const again = await waiting;
  assert.equal(
    again.message,
    "Your edits to Plans are saved in this browser. Open that Page here again and Pages will try to sync them.",
  );
  // Reload anyway: the checkpoints stay in IndexedDB for the next open.
  assert.deepEqual(await g.reload({ acceptCheckpoints: true }), { ok: true });
});

test("a failed checkpoint blocks Reload until its Markdown is downloaded or discarded", async () => {
  const g = gate();
  const left = g.session("page-lost");
  left.checkpointFails = true;
  await leaveUnsaved(g, left);
  await leaveUnsaved(g, g.session("page-kept"));
  const result = await g.reload();
  assert.equal(result.reason, "unsaved");
  assert.deepEqual(result.pages, [
    {
      key: "dev:page-lost",
      account: "dev",
      pageId: "page-lost",
      title: "Garden notes",
      checkpointWritten: false,
      heads: ["h1"],
      markdown: "# Garden notes\n\nUnsent edit\n",
    },
  ]);
  assert.match(result.message, /^Edits on Garden notes couldn't be saved in this browser/);
  // Reload anyway does not cover edits that exist nowhere else.
  assert.equal((await g.reload({ acceptCheckpoints: true })).reason, "unsaved");
  assert.equal(g.reloaded(), 0);
  // Discard and reload drops only that record.
  assert.equal((await g.reload({ discard: [result.pages[0].key] })).reason, "checkpointed");
  // A close that throws keeps the export too.
  const broken = g.session("page-broken");
  broken.checkpointFails = true;
  broken.closeError = new Error("disk");
  const errors = [];
  g.hold(broken);
  const closing = g.host.release({ onError: (error) => errors.push(error.message) });
  broken.set({ statusId: "offline" });
  await closing;
  await settle();
  assert.deepEqual(errors, ["disk"]);
  assert.equal(g.record("dev:page-broken").checkpointWritten, false);
});

test("reopening never clears a failed checkpoint; only a covering receipt or discard does", async () => {
  const g = gate();
  const left = g.session("page-lost");
  left.checkpointFails = true;
  left.heads = ["lost-1", "lost-2"];
  await leaveUnsaved(g, left);
  // The reopened replica lacks the lost edits, so its receipt covers other heads.
  const reopened = g.session("page-lost");
  reopened.heads = ["server"];
  g.hold(reopened);
  assert.equal(g.record("dev:page-lost").checkpointWritten, false);
  let waiting = g.reload();
  reopened.set({ statusId: "saved", pending: false, savedHeads: ["server"] });
  assert.equal((await waiting).reason, "unsaved", "a receipt for other heads keeps the record");
  // Leaving again with a written checkpoint, or fully saved, keeps it too.
  await g.host.release();
  await settle();
  assert.equal(g.record("dev:page-lost").checkpointWritten, false);
  // A second failed checkpoint adds its copy instead of replacing the first.
  const again = g.session("page-lost");
  again.checkpointFails = true;
  again.heads = ["lost-3"];
  await leaveUnsaved(g, again);
  const record = g.record("dev:page-lost");
  assert.deepEqual(record.heads, ["lost-1", "lost-2", "lost-3"]);
  assert.equal(record.markdown.split("# Garden notes").length, 3);
  // A receipt that includes every recorded head clears it.
  const synced = g.session("page-lost");
  g.hold(synced);
  waiting = g.reload();
  synced.set({ statusId: "saved", pending: false, savedHeads: ["lost-1", "lost-2", "lost-3"] });
  assert.deepEqual(await waiting, { ok: true });
});

test("closed records are keyed by account and Page id", async () => {
  const g = gate();
  const first = g.session("shared-page");
  first.checkpointFails = true;
  await leaveUnsaved(g, first);
  const other = g.session("shared-page", { principal: "other" });
  other.checkpointFails = true;
  await leaveUnsaved(g, other);
  const { pages } = await g.reload();
  assert.deepEqual(
    pages.map((page) => page.key),
    ["dev:shared-page", "other:shared-page"],
  );
  assert.deepEqual(
    (await g.reload({ discard: [pages[0].key] })).pages.map((page) => page.key),
    ["other:shared-page"],
  );
});

test("a closed Page whose access was removed never traps Reload", async () => {
  const g = gate();
  const left = g.session("page-revoked");
  g.hold(left);
  // Access removal stops the drain at once; close still writes the checkpoint.
  left.pause("access");
  await g.host.release();
  await settle();
  const result = await g.reload();
  assert.equal(result.reason, "checkpointed");
  assert.deepEqual(await g.reload({ acceptCheckpoints: true }), { ok: true });
  // A deleted Page has nothing to keep.
  const h = gate();
  const deleted = h.session("page-deleted");
  h.hold(deleted);
  const closing = h.host.release();
  void deleted.markDeleted();
  await closing;
  await settle();
  assert.equal(h.record("dev:page-deleted"), undefined);
});

test("navigation during the wait cancels the reload", async () => {
  const g = gate();
  const first = g.session();
  g.hold(first);
  const result = g.reload();
  void g.host.release();
  const second = g.session();
  second.set({ pending: false, statusId: "saved" });
  g.hold(second);
  first.set({ statusId: "saved", pending: false });
  assert.deepEqual(await result, { ok: false, cancelled: true });
  assert.equal(g.reloaded(), 0);
  assert.equal(first.editsPaused, false);
});

test("paused edits need every reason released and survive capability refreshes", () => {
  const session = new PageSession("page");
  session.credentialCanWrite = true;
  session.access = { role: "owner", canWrite: true, canComment: true, canDelete: true };
  session.updateCapabilities();
  assert.equal(session.canWrite, true);
  let emitted = 0;
  session.subscribe(() => emitted++);
  session.pauseEdits("reload");
  assert.deepEqual(
    [session.canWrite, session.canComment, session.canDelete],
    [false, false, false],
  );
  assert.throws(() => session.change(() => {}), /read only/);
  // Sign-in and access refreshes recompute capabilities; the pause holds.
  session.updateCapabilities();
  assert.equal(session.canWrite, false);
  session.pauseEdits("reload");
  assert.equal(emitted, 1, "repeating a pause does not repaint");
  session.pauseEdits("protocol");
  session.pauseEdits("reload", false);
  assert.equal(session.canWrite, false, "the protocol floor still holds");
  session.pauseEdits("protocol", false);
  assert.equal(session.canWrite, true);
  assert.equal(emitted, 4);
});

test("moving a Page to Trash closes it through the host: a held checkpoint blocks Reload", async () => {
  const g = gate();
  const trashed = g.session("page-trashed");
  g.hold(trashed);
  trashed.closeGate = deferred();
  g.host.detach();
  const closing = closeTrashedSessions(g.host, [trashed, trashed]);
  trashed.set({ statusId: "saved", pending: false });
  const result = g.reload();
  await settle();
  assert.deepEqual(trashed.calls, ["close"], "the checkpoint close is in flight");
  assert.equal(g.reloaded(), 0, "Reload waits for the held checkpoint");
  trashed.closeGate.resolve();
  await closing;
  assert.deepEqual(await result, { ok: true });
  assert.equal(g.reloaded(), 1);
});

test("a failed checkpoint while moving a Page to Trash offers its recovery export", async () => {
  const g = gate();
  const trashed = g.session("page-trash-lost");
  trashed.checkpointFails = true;
  g.hold(trashed);
  g.host.detach();
  const closing = closeTrashedSessions(g.host, [trashed]);
  trashed.set({ statusId: "offline" });
  await closing;
  await settle();
  const result = await g.reload();
  assert.equal(result.reason, "unsaved");
  assert.equal(result.pages[0].pageId, "page-trash-lost");
  assert.equal(result.pages[0].markdown, "# Garden notes\n\nUnsent edit\n");
});

test("Reload waits for an access reload that closes its old replica", async () => {
  const g = gate();
  const reader = g.session("page-restored");
  reader.pause("reload");
  g.hold(reader);
  const reloading = g.host.reloadAccess(reader, { install: async () => false });
  const result = g.reload();
  await settle();
  assert.equal(g.reloaded(), 0);
  reader.finishArchive(undefined, g.session("page-restored"));
  await reloading;
  assert.deepEqual(await result, { ok: true });
});

test("a failed access reload keeps its live session blocking Reload", async () => {
  const g = gate();
  const writer = g.session("page-switch-failed");
  writer.pause("reload");
  g.hold(writer);
  const errors = [];
  const reloading = g.host.reloadAccess(writer, {
    install: async () => true,
    onError: (error) => errors.push(error.message),
  });
  writer.finishArchive(new Error("checkpoint failed"));
  await reloading;
  await settle();
  assert.deepEqual(errors, ["checkpoint failed"]);
  const result = g.reload();
  await settle();
  assert.equal(g.reloaded(), 0, "unsent edits on the live session still block Reload");
  assert.match((await result).message, /can't be saved/);
});

/** A real PageSession saving an unacknowledged edit, whose final checkpoint
 * waits for `flush` and `persist`, and whose backend release waits for
 * `release`. */
function closingSession() {
  const pageId = crypto.randomUUID();
  const doc = Automerge.change(
    Automerge.from(createPageData({ pageId, title: "Garden notes" })),
    initializePage,
  );
  const session = new PageSession(pageId);
  const flush = deferred();
  const persist = deferred();
  session.identity = { principal: "dev" };
  session.handle = { doc: () => doc };
  session.repo = { flush: () => flush.promise };
  session.localPage = { pending: true };
  session.persistLocal = (_, options) =>
    options?.allowClosed ? persist.promise : Promise.resolve();
  const release = deferred();
  release.resolve();
  const released = { ...release };
  session.releaseLocal = () => released.promise;
  session.disconnectSockets = async () => {};
  session.queueSaved = () => {};
  session.statusId = "saving";
  session.dispatch({ type: "opened", denied: false });
  /** Hold the backend release until the returned function runs. */
  const holdRelease = () => {
    const held = deferred();
    released.promise = held.promise;
    return held.resolve;
  };
  return { session, flush, persist, holdRelease };
}

test("a direct close during Reload never reloads before its final checkpoint", async () => {
  const g = gate();
  const { session, flush, persist } = closingSession();
  g.hold(session);
  const waiting = g.reload();
  // Sign-out and unmount close at once, without the drain.
  const closed = g.host.close(session);
  assert.equal(session.phase$.snapshot().name, "checkpointing");
  assert.deepEqual(await waiting, { ok: false, cancelled: true });
  assert.equal(g.reloaded(), 0);
  // A new attempt waits for the checkpoint, then names the Page.
  const again = g.reload();
  await settle();
  assert.equal(g.reloaded(), 0, "Reload waits for the final checkpoint");
  flush.resolve();
  persist.resolve();
  await closed;
  const outcome = await again;
  assert.equal(outcome.reason, "checkpointed");
  assert.deepEqual(
    outcome.pages.map((page) => page.pageId),
    [session.pageId],
  );
  assert.equal(g.reloaded(), 0);
});

test("a direct close whose checkpoint fails keeps its recovery export", async () => {
  const g = gate();
  const { session, flush, persist } = closingSession();
  g.hold(session);
  const closed = g.host.close(session);
  const result = g.reload();
  await settle();
  assert.equal(g.reloaded(), 0, "Reload waits while the checkpoint is in flight");
  flush.resolve();
  persist.reject(new Error("disk"));
  await closed;
  const outcome = await result;
  assert.equal(outcome.reason, "unsaved");
  const [page] = outcome.pages;
  assert.equal(page.pageId, session.pageId);
  assert.equal(page.checkpointWritten, false);
  assert.match(page.markdown, /Garden notes/);
  assert.ok(page.heads.length > 0, "the export names the heads it holds");
  assert.equal(g.reloaded(), 0);
});

test("Reload waits for a deleted Page to archive its copy and release its backend", async () => {
  const g = gate();
  const { session, holdRelease } = closingSession();
  const finishRelease = holdRelease();
  g.hold(session);
  // The open Page is deleted: it archives its local copy, then closes.
  const deleting = session.markDeleted();
  assert.deepEqual(session.phase$.snapshot(), { name: "retiring", reason: "deleted" });
  const result = g.reload();
  await firstValueFrom(session.phase$.state$.pipe(filter((phase) => phase.name === "retired")));
  await settle();
  assert.equal(g.reloaded(), 0, "Reload waits for the backend release");
  assert.equal(g.host.store.snapshot().owned.length, 1, "the host still owns the session");
  finishRelease();
  await deleting;
  assert.deepEqual(await result, { ok: true });
  assert.equal(g.reloaded(), 1);
  assert.deepEqual(g.records(), [], "a deleted Page keeps nothing");
});

test("a failed checkpoint's record waits for the backend release too", async () => {
  const g = gate();
  const { session, flush, persist, holdRelease } = closingSession();
  const finishRelease = holdRelease();
  g.hold(session);
  const closed = g.host.close(session);
  const result = g.reload();
  flush.resolve();
  persist.reject(new Error("disk"));
  await settle();
  assert.equal(session.phase$.snapshot().name, "closed", "the checkpoint settled");
  assert.equal(g.reloaded(), 0, "Reload waits for the backend release");
  finishRelease();
  await closed;
  const outcome = await result;
  assert.equal(outcome.reason, "unsaved");
  assert.equal(outcome.pages[0].pageId, session.pageId);
  assert.match(outcome.pages[0].markdown, /Garden notes/);
});

test("a late deletion whose archive fails holds Reload, then keeps the copy as unsaved", async () => {
  const g = gate();
  const { session, flush, persist, holdRelease } = closingSession();
  const finishRelease = holdRelease();
  // Another path answers 404 as the close lands, before any watcher reads
  // the close.
  let deleting;
  session.phase$.state$.subscribe((phase) => {
    if (phase.name === "closed" && !deleting) deleting = session.markDeleted();
  });
  session.retireLocal = async () => {
    throw new Error("IndexedDB unavailable");
  };
  g.hold(session);
  const closed = g.host.close(session);
  flush.resolve();
  persist.resolve();
  await firstValueFrom(session.phase$.state$.pipe(filter((phase) => phase.name === "retiring")));
  const result = g.reload();
  await settle();
  assert.deepEqual(session.phase$.snapshot(), { name: "retireFailed", reason: "deleted" });
  assert.equal(session.recoveryArchived, false, "a failed archive is never reported as written");
  assert.equal(session.retireProblem, "IndexedDB unavailable");
  assert.equal(g.reloaded(), 0, "a failed archive doesn't end the wait for the release");
  assert.equal(g.host.store.snapshot().owned.length, 1, "the host still owns the session");
  finishRelease();
  await deleting;
  await closed;
  const outcome = await result;
  assert.equal(outcome.reason, "unsaved", "the tab's copy blocks Reload until downloaded");
  assert.equal(outcome.pages[0].pageId, session.pageId);
  assert.match(outcome.pages[0].markdown, /Garden notes/);
  assert.equal(g.reloaded(), 0);
});

test("leave() bookkeeping holds until a late deletion's archive settles after the release", async () => {
  const g = gate();
  const { session, flush, persist, holdRelease } = closingSession();
  const finishRelease = holdRelease();
  const forget = deferred();
  session.retireLocal = () => forget.promise;
  g.hold(session);
  const closed = g.host.close(session);
  flush.resolve();
  persist.resolve();
  await firstValueFrom(session.phase$.state$.pipe(filter((phase) => phase.name === "closed")));
  // A late 404 lands while the release runs; the release then finishes first.
  void session.markDeleted().catch(() => {});
  finishRelease();
  for (let i = 0; i < 3; i++) await settle();
  assert.equal(g.host.store.snapshot().owned.length, 1, "the host still owns the session");
  assert.ok(g.host.closingFor("dev", session.pageId), "a reopen still waits for this close");
  assert.equal(g.owned().length, 1, "the gate still waits for it");
  forget.resolve();
  await closed;
  await settle();
  assert.equal(g.host.store.snapshot().owned.length, 0);
  assert.equal(g.host.closingFor("dev", session.pageId), undefined);
  assert.equal(g.owned().length, 0);
});

function* permutations(items) {
  if (items.length <= 1) return yield items;
  for (const [index, item] of items.entries())
    for (const rest of permutations(items.filter((_, i) => i !== index))) yield [item, ...rest];
}

test("a close's ownership ends only after its last step, in every settling order", async () => {
  let runs = 0;
  for (const forgetFails of [false, true])
    for (const order of permutations(["flush", "persist", "release", "forget"])) {
      const g = gate();
      const { session, flush, persist, holdRelease } = closingSession();
      const finishRelease = holdRelease();
      const forget = deferred();
      session.retireLocal = () => forget.promise;
      // A late deletion lands as the checkpoint settles.
      let deleting;
      session.phase$.state$.subscribe((phase) => {
        if (phase.name !== "closed" || deleting) return;
        deleting = session.markDeleted();
        deleting.catch(() => {});
      });
      g.hold(session);
      const closed = g.host.close(session);
      const steps = {
        flush: () => flush.resolve(),
        persist: () => persist.resolve(),
        release: finishRelease,
        forget: () =>
          forgetFails ? forget.reject(new Error("IndexedDB unavailable")) : forget.resolve(),
      };
      const held = () => [
        g.host.store.snapshot().owned.length,
        !!g.host.closingFor("dev", session.pageId),
        g.owned().length,
      ];
      for (const step of order) {
        assert.deepEqual(held(), [1, true, 1], `${order.join(" > ")}: held before ${step}`);
        steps[step]();
        for (let i = 0; i < 3; i++) await settle();
      }
      await closed;
      await settle();
      assert.deepEqual(held(), [0, false, 0], `${order.join(" > ")}: released after the last step`);
      runs++;
    }
  assert.equal(runs, 48);
});

test("a saved Page's failed retirement with a comment draft blocks Reload until discarded", async () => {
  const g = gate();
  const { session } = closingSession();
  session.statusId = "saved";
  session.localPage = { pending: false };
  session.savedHeads = Automerge.getHeads(session.doc);
  session.watchCommentDrafts(() => [{ kind: "comment", body: "Unsent draft before removal" }]);
  session.retireLocal = async () => {
    throw new Error("The quota has been exceeded.");
  };
  g.hold(session);
  await session.revoke();
  await g.host.release();
  await settle();
  const key = `dev:${session.pageId}`;
  assert.equal(session.phase$.snapshot().name, "retireFailed");
  assert.equal(g.record(key).explicit, true);
  assert.match(g.record(key).markdown, /Unsent draft before removal/);
  // The unchanged Page reopens, and its receipt covers every recorded head.
  const reopened = g.session(session.pageId);
  g.hold(reopened);
  const waiting = g.reload();
  reopened.set({ statusId: "saved", pending: false, savedHeads: [...session.savedHeads] });
  const blocked = await waiting;
  assert.equal(blocked.reason, "unsaved", "a document receipt never clears the drafts");
  assert.deepEqual(
    blocked.pages.map((page) => page.key),
    [key],
  );
  assert.equal(g.reloaded(), 0);
  assert.deepEqual(await g.reload({ discard: [key] }), { ok: true });
  assert.equal(g.reloaded(), 1);
});

test("a retirement whose capture fails holds its backend and Reload, then keeps its copy", async () => {
  const g = gate();
  const { session } = closingSession();
  session.statusId = "saved";
  session.localPage = { pending: false };
  session.savedHeads = Automerge.getHeads(session.doc);
  // The replica can't be serialized for the archive; its Markdown still
  // projects.
  session.exportRecovery = () => {
    throw new Error("could not save the document");
  };
  let released = 0;
  session.releaseLocal = async () => {
    released++;
  };
  g.hold(session);
  await session.revoke();
  await settle();
  assert.deepEqual(session.phase$.snapshot(), {
    name: "retireFailed",
    reason: "access",
    held: true,
  });
  assert.equal(released, 0, "the backend stays for Try again");
  assert.equal(g.owned().length, 1, "the gate still follows the held copy");
  const waiting = g.reload();
  await settle();
  assert.equal(g.reloaded(), 0, "a held copy holds Reload");
  await g.host.release();
  await settle();
  assert.equal(released, 1, "leaving releases the backend");
  const key = `dev:${session.pageId}`;
  assert.equal(g.record(key).explicit, true);
  assert.match(g.record(key).markdown, /Garden notes/);
  assert.equal((await waiting).ok, false);
  const again = await g.reload();
  assert.equal(again.reason, "unsaved", "the best-effort copy blocks Reload until downloaded");
  assert.equal(again.pages[0].pageId, session.pageId);
  assert.equal(g.reloaded(), 0);
});
