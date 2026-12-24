// The Page's keyed view replicas: a replica opens while something holds its
// view and closes VIEW_CLOSE_DELAY_MS after the last holder lets go, each
// looks its document up by the derived id on each admitted connection, at most
// MAX_VIEWS look or draw at once, a view whose document is missing waits for
// the host without counting against that, and retirement stops every one. The holder machine's table is
// view-hold-machine.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { VirtualTimeScheduler } from "rxjs";
import { MAX_VIEWS, VIEW_CLOSE_DELAY_MS, ViewReplicas } from "./view-replicas.ts";
import { VIEW_MEDIA_TYPE } from "./view-store.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const PAGE = "0b9f2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

function fixture({ linked = true, stored = false, limit } = {}) {
  const scheduler = new VirtualTimeScheduler();
  const calls = [];
  const derivations = [];
  let connected = linked;
  const views = new ViewReplicas({
    pageId: PAGE,
    viewDocumentId: async (pageId, viewId) => {
      derivations.push(viewId);
      return `${pageId}/${viewId}`;
    },
    find: (id, { signal, onMissing } = {}) =>
      new Promise((resolve, reject) => {
        const call = { id, signal, settled: false, waiting: false };
        // The host answers it has none, and the lookup waits.
        call.miss = () => ((call.waiting = true), onMissing());
        call.resolve = (value) => ((call.settled = true), resolve(value));
        call.reject = (error) => ((call.settled = true), reject(error));
        calls.push(call);
        signal?.addEventListener("abort", () => call.reject(signal.reason ?? Error("aborted")));
      }),
    linked: () => connected,
    stored: () => stored,
    scheduler,
    closeDelay: VIEW_CLOSE_DELAY_MS,
    ...(limit && { limit }),
  });
  const advance = (ms) => {
    const target = scheduler.frame + ms;
    scheduler.maxFrames = target;
    scheduler.flush();
    scheduler.frame = target;
    scheduler.maxFrames = Infinity;
  };
  return {
    views,
    calls,
    derivations,
    scheduler,
    advance,
    /** Lookups the host hasn't answered. */
    pending: () => calls.filter((call) => !call.settled && !call.waiting),
    /** Lookups waiting for the host to create their document. */
    waiting: () => calls.filter((call) => !call.settled && call.waiting),
    /** The host creates `viewId`: the lookup waiting for it finds it. */
    create(viewId) {
      for (const call of calls)
        if (!call.settled && call.waiting && call.id === `${PAGE}/${viewId}`)
          call.resolve(handle(viewDoc(viewId)));
    },
    connect() {
      connected = true;
      views.connected();
    },
    /** The connection closes for good, as the reader's disconnect does. */
    halt() {
      connected = false;
      views.halt();
    },
  };
}

const handle = (doc) => ({ doc: () => doc, on() {}, off() {} });
const missing = (id) => Error(`Document ${id} is unavailable`);
const viewDoc = (title) => ({
  title,
  media_type: VIEW_MEDIA_TYPE,
  spec: JSON.stringify({ mark: "bar" }),
  data: {},
  revision: "1",
  producer: { kind: "edit_page", at: "2026-11-12T00:00:00.000Z", by: { principal: "agent" } },
});
const latest = (held) => {
  let value;
  held.view$.subscribe((view) => (value = view)).unsubscribe();
  return value;
};

/** Answer every running lookup as a host holding the views in `existing`
 * would, or as this tab's store does when no connection is up, then let the
 * retries and admissions that follow run. */
async function serve(f, existing, { ms = 1_000, stored = false } = {}) {
  for (const call of f.pending()) {
    const viewId = call.id.slice(PAGE.length + 1);
    if (existing.has(viewId)) call.resolve(handle(viewDoc(viewId)));
    else if (stored) call.reject(missing(call.id));
    else call.miss();
  }
  await tick();
  f.advance(ms);
  await tick();
}

test("a held view opens one replica, looked up by its derived id", async () => {
  const f = fixture();
  const a = f.views.hold("sales");
  const b = f.views.hold("sales");
  await tick();
  assert.deepEqual(f.views.open, ["sales"]);
  assert.deepEqual(
    f.calls.map((call) => call.id),
    [`${PAGE}/sales`],
    "two embeds of one view share one lookup",
  );
  a.release();
  f.advance(VIEW_CLOSE_DELAY_MS);
  assert.deepEqual(f.views.open, ["sales"], "one embed still holds it");
  b.release();
  b.release();
  f.advance(VIEW_CLOSE_DELAY_MS);
  assert.deepEqual(f.views.open, [], "the last release closes it after the delay");
  assert.equal(f.calls[0].signal.aborted, true, "its lookup stops");
});

test("a view held again within the close delay keeps its replica; after it, a new one opens", async () => {
  const f = fixture();
  const first = f.views.hold("sales");
  await tick();
  f.calls[0].resolve(handle({ title: "x" }));
  await tick();
  const replica = f.views.replica("sales");
  first.release();
  f.advance(1_900);
  const second = f.views.hold("sales");
  f.advance(10_000);
  assert.equal(f.views.replica("sales"), replica, "re-held at 1.9 s: the same replica");
  assert.equal(replica.state$.snapshot().name, "ready");
  assert.equal(f.calls.length, 1);

  second.release();
  f.advance(2_100);
  assert.equal(replica.state$.snapshot().name, "closed", "released for 2.1 s: closed");
  const third = f.views.hold("sales");
  await tick();
  assert.notEqual(f.views.replica("sales"), replica, "a new replica opens");
  assert.equal(f.calls.length, 2);
  third.release();
});

test("1,000 held view nodes keep at most MAX_VIEWS lookups in flight, and each is looked up once", async () => {
  const f = fixture();
  const holds = Array.from({ length: 1_000 }, (_, i) => f.views.hold(`view-${i}`));
  await tick();
  assert.equal(f.views.open.length, MAX_VIEWS);
  assert.equal(f.derivations.length, MAX_VIEWS, "only views with a slot derive an id");
  assert.equal(f.calls.length, MAX_VIEWS, "only views with a slot look anything up");
  assert.deepEqual(latest(holds[MAX_VIEWS]), {
    status: "unavailable",
    reason: "limit",
    sentence: "A Page shows at most 10 charts.",
  });
  // Every document is missing. Each answer frees a place for the next view;
  // the limit bounds the work in flight, not which views are looked up.
  const drain = async () => {
    for (let round = 0; f.views.waiting.length || f.pending().length; round++) {
      assert.ok(round <= 100, "every view is looked up");
      assert.ok(f.pending().length <= MAX_VIEWS);
      assert.ok(f.scheduler.actions.length <= 2 * MAX_VIEWS, "a deadline per lookup");
      await serve(f, new Set());
    }
  };
  await drain();
  assert.equal(new Set(f.derivations).size, 1_000);
  assert.equal(f.calls.length, 1_000, "one lookup each");
  assert.ok(holds.every((held) => latest(held).reason === "missing"));
  // Nothing asks again, and a new connection asks within the same bound.
  f.advance(600_000);
  await tick();
  assert.equal(f.calls.length, 1_000);
  f.connect();
  await tick();
  await drain();
  assert.equal(f.calls.length, 2_000);
  assert.equal(f.waiting().length, 1_000, "the first connection's waits stopped");
  for (const hold of holds) hold.release();
  f.advance(VIEW_CLOSE_DELAY_MS);
  await tick();
  assert.deepEqual([f.views.open, f.views.waiting, f.waiting().length], [[], [], 0]);
});

test("a missing view stops counting as soon as the host answers, so a view that waited draws", async () => {
  const f = fixture();
  const gone = Array.from({ length: MAX_VIEWS }, (_, i) => f.views.hold(`gone-${i}`));
  await tick();
  const real = f.views.hold("sales");
  await tick();
  assert.equal(latest(real).reason, "limit", "every place is looking up a view");
  f.calls[0].miss();
  await tick();
  assert.ok(f.views.open.includes("sales"), "admitted without a reload");
  await serve(f, new Set(["sales"]));
  assert.equal(latest(real).status, "ready");
  assert.deepEqual(f.views.waiting, [], "the missing view keeps its lookup");
  assert.ok(gone.every((held) => latest(held).reason === "missing"));
  for (const held of [...gone, real]) held.release();
});

test("a Page naming many missing ids draws every existing view near the viewport", async () => {
  // The host holds at most MAX_VIEWS views per Page. However many missing
  // ids the body also names, and in whatever order embeds come near the
  // viewport and stay mounted, every existing view draws.
  const f = fixture();
  const existing = new Set(Array.from({ length: MAX_VIEWS }, (_, i) => `real-${i}`));
  const names = [];
  for (let i = 0; i < 40; i++) {
    names.push(`gone-${i}`);
    if (i % 4 === 3) names.push(`real-${(i - 3) / 4}`);
  }
  const holds = [];
  for (const name of names) {
    holds.push([name, f.views.hold(name)]);
    await serve(f, existing);
  }
  await serve(f, existing);
  for (const name of existing) {
    assert.ok(f.views.open.includes(name), `${name} has a slot`);
    assert.equal(f.views.replica(name).state$.snapshot().name, "ready", `${name} is open`);
  }
  for (const [name, held] of holds)
    assert.equal(latest(held).status, existing.has(name) ? "ready" : "unavailable", name);
  for (const [, held] of holds) held.release();
});

test("any of many missing views draws when the host creates it", async () => {
  const f = fixture();
  const ids = Array.from({ length: 50 }, (_, i) => `gone-${i}`);
  const holds = ids.map((id) => f.views.hold(id));
  for (let round = 0; round < 6; round++) await serve(f, new Set());
  assert.equal(f.waiting().length, ids.length);
  for (const id of ["gone-49", "gone-0"]) {
    f.create(id);
    await tick();
    assert.equal(latest(holds[ids.indexOf(id)]).status, "ready", id);
  }
  assert.equal(f.calls.length, ids.length, "no lookup beyond each one's first");
  for (const held of holds) held.release();
});

test("ten views whose lookups failed give their slots to an existing view, and recover", async () => {
  const f = fixture();
  const gone = Array.from({ length: MAX_VIEWS }, (_, i) => f.views.hold(`gone-${i}`));
  await tick();
  // An outage: every lookup fails until the lookups give up.
  for (let round = 0; round < 20; round++) {
    for (const call of f.pending()) call.reject(Error("network"));
    await tick();
    f.advance(5_000);
    await tick();
  }
  assert.ok(gone.every((_, i) => f.views.replica(`gone-${i}`).state$.snapshot().name === "failed"));
  const real = f.views.hold("sales");
  await tick();
  assert.ok(f.views.open.includes("sales"), "a failed view gives its slot up");
  assert.equal(latest(gone.find((held) => latest(held).reason === "failed")).reason, "failed");
  // The connection recovers: views with a slot look again, and the existing
  // view draws.
  f.connect();
  await tick();
  await serve(f, new Set(["sales"]));
  assert.equal(latest(real).status, "ready");
  // The other views are missing, which frees places: the view that gave its
  // slot up is looked up again too.
  await serve(f, new Set());
  assert.deepEqual(f.views.waiting, []);
  assert.ok(gone.every((held) => latest(held).reason === "missing"));
  real.release();
  for (const held of gone) held.release();
});

test("an embed replaced within the close delay frees its slot for the one that replaces it", async () => {
  const f = fixture();
  const holds = Array.from({ length: MAX_VIEWS }, (_, i) => f.views.hold(`view-${i}`));
  await tick();
  await serve(f, new Set(Array.from({ length: MAX_VIEWS }, (_, i) => `view-${i}`)));
  // The last embed is removed; a different view's embed takes its place
  // before the close delay ends.
  holds.pop().release();
  const replacement = f.views.hold("sales");
  await tick();
  assert.ok(f.views.open.includes("sales"), "the view in its close delay gave its slot up");
  assert.ok(!f.views.open.includes(`view-${MAX_VIEWS - 1}`));
  await serve(f, new Set(["sales"]));
  assert.equal(latest(replacement).status, "ready");
  for (const held of [...holds, replacement]) held.release();
});

test("a mounted view whose document is missing says so, asks once, and draws when the host makes it", async () => {
  const f = fixture();
  const held = f.views.hold("elsewhere");
  const seen = [];
  held.view$.subscribe((view) => seen.push(view));
  await tick();
  f.calls[0].miss();
  await tick();
  f.advance(600_000);
  await tick();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(
    seen.map((view) => view.status),
    ["pending", "unavailable"],
  );
  assert.equal(seen.at(-1).sentence, "This chart isn't on this Page.");
  f.create("elsewhere");
  await tick();
  assert.equal(seen.at(-1).status, "ready");
  held.release();
});

test("a missing view nothing holds stops waiting", async () => {
  const f = fixture();
  const held = f.views.hold("elsewhere");
  await tick();
  f.calls[0].miss();
  held.release();
  f.advance(VIEW_CLOSE_DELAY_MS);
  await tick();
  assert.equal(f.calls[0].signal.aborted, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.scheduler.actions.length, 0);
});

test("an id the contract doesn't allow opens nothing and reads as missing", async () => {
  const f = fixture();
  const held = f.views.hold("Not A View");
  await tick();
  assert.equal(f.calls.length, 0);
  assert.equal(latest(held).reason, "missing");
});

test("retirement stops every view, a late lookup never installs, and nothing opens after", async () => {
  const f = fixture();
  const held = f.views.hold("sales");
  await tick();
  f.views.retire();
  f.calls[0].resolve(handle({ title: "late" }));
  await tick();
  const replica = f.views.replica("sales");
  assert.equal(replica.state$.snapshot().name, "retired");
  assert.equal(replica.doc, undefined);
  f.views.connected();
  f.advance(600_000);
  await tick();
  assert.equal(f.calls.length, 1);
  held.release();
  f.advance(VIEW_CLOSE_DELAY_MS);
  const again = f.views.hold("sales");
  const other = f.views.hold("costs");
  await tick();
  assert.equal(f.calls.length, 1);
  assert.equal(latest(again).reason, "closed");
  assert.equal(latest(other).reason, "closed");
  assert.equal(f.derivations.length, 1, "a view named after retirement derives nothing");
});

test("closing the Page's replica closes held views; the next connection reopens them", async () => {
  const f = fixture();
  const held = f.views.hold("sales");
  const parked = f.views.hold("costs");
  await tick();
  parked.release();
  f.views.close();
  assert.equal(f.calls[0].signal.aborted, true);
  assert.equal(f.views.replica("sales").state$.snapshot().name, "closed");
  assert.equal(f.views.replica("costs"), undefined, "a closing view goes at once");
  f.views.connected();
  await tick();
  assert.equal(f.calls.length, 3);
  held.release();
});

test("a halt stops every view's lookup, retry and wait, and what each view reads stays", async () => {
  const f = fixture();
  const call = (viewId) => f.calls.findLast((c) => c.id === `${PAGE}/${viewId}`);
  // A view whose document the host doesn't hold waits for it.
  const absent = f.views.hold("absent");
  await tick();
  call("absent").miss();
  await tick();
  const ready = f.views.hold("ready");
  const looking = f.views.hold("looking");
  const retrying = f.views.hold("retrying");
  await tick();
  call("ready").resolve(handle(viewDoc("ready")));
  call("retrying").reject(Error("network"));
  await tick();
  const ids = ["absent", "ready", "looking", "retrying"];
  const replicas = ids.map((id) => f.views.replica(id));
  const names = () => replicas.map((replica) => replica.state$.snapshot().name);
  assert.deepEqual(names(), ["absent", "ready", "opening", "retrying"]);
  const holds = [absent, ready, looking, retrying];
  const emitted = holds.map(() => 0);
  const subscriptions = holds.map((held, i) => held.view$.subscribe(() => emitted[i]++));
  const before = holds.map(latest);
  const lookups = f.calls.length;

  f.halt();
  assert.equal(
    f.scheduler.actions.filter((action) => !action.closed).length,
    0,
    "no lookup or retry timer is armed after the halt",
  );
  assert.equal(call("looking").signal.aborted, true);
  assert.deepEqual(names(), ["absent", "ready", "closed", "closed"]);
  assert.equal(call("absent").signal.aborted, true, "the wait ends");
  // Past every retry and lookup timeout.
  f.advance(600_000);
  await tick();
  assert.equal(f.calls.length, lookups);
  assert.deepEqual(names(), ["absent", "ready", "closed", "closed"]);
  assert.deepEqual(holds.map(latest), before, "each view reads what it read before the halt");
  assert.deepEqual(
    before.map((view) => view.status),
    ["unavailable", "ready", "pending", "pending"],
  );
  assert.equal(before[0].reason, "missing");
  assert.deepEqual(emitted, [1, 1, 1, 1], "no holder sees a change after the halt");

  // A view first held after the halt opens nothing and reads closed, and a
  // released view's close delay runs out without a lookup.
  const later = f.views.hold("later");
  looking.release();
  f.advance(600_000);
  await tick();
  assert.equal(f.calls.length, lookups);
  assert.equal(f.views.replica("later"), undefined);
  assert.equal(latest(later).reason, "closed");
  for (const subscription of subscriptions) subscription.unsubscribe();
  for (const held of [absent, ready, retrying, later]) held.release();
});

test("after a halt no view gets or gives up a slot", async () => {
  const f = fixture({ limit: 1 });
  const first = f.views.hold("first");
  const second = f.views.hold("second");
  await tick();
  assert.deepEqual(f.views.waiting, ["second"]);
  f.halt();
  // The first view's answer was on its way; it frees no place.
  f.calls[0].miss();
  f.advance(600_000);
  await tick();
  assert.equal(f.calls.length, 1);
  assert.deepEqual([f.views.open, f.views.waiting], [["first"], ["second"]]);
  assert.equal(latest(second).reason, "limit");
  first.release();
  second.release();
});

test("a view in its close delay at the halt closes when the delay ends, and nothing else moves", async () => {
  const f = fixture();
  const kept = f.views.hold("kept");
  const leaving = f.views.hold("leaving");
  await tick();
  for (const call of f.pending()) call.resolve(handle(viewDoc(call.id)));
  await tick();
  leaving.release();
  const replica = f.views.replica("leaving");
  const before = latest(kept);
  const lookups = f.calls.length;

  f.halt();
  f.advance(VIEW_CLOSE_DELAY_MS);
  await tick();
  assert.equal(f.views.replica("leaving"), undefined, "the close delay ran out");
  assert.equal(replica.state$.snapshot().name, "closed");
  f.advance(600_000);
  await tick();
  assert.equal(f.calls.length, lookups);
  assert.deepEqual(f.views.open, ["kept"]);
  assert.deepEqual(latest(kept), before);
  // Held again after it closed, the view opens nothing and reads closed.
  const again = f.views.hold("leaving");
  assert.equal(latest(again).reason, "closed");
  assert.equal(f.calls.length, lookups);
  again.release();
  kept.release();
});

test("a view held before a connection waits for one, and every view looks up on it", async () => {
  const f = fixture({ linked: false });
  const holds = Array.from({ length: 10 }, (_, i) => f.views.hold(`view-${i}`));
  await tick();
  assert.equal(f.calls.length, 0);
  f.connect();
  await tick();
  assert.equal(f.calls.length, 10, "ten embeds, ten lookups on the one connection");
  for (const call of f.calls) call.resolve(handle({}));
  await tick();
  // A reconnect keeps every open document.
  f.views.connected();
  await tick();
  assert.equal(f.calls.length, 10);
  for (const hold of holds) hold.release();
});

test("before a connection, a held view this tab stored draws, and one it didn't waits", async () => {
  const f = fixture({ linked: false, stored: true });
  const sales = f.views.hold("sales");
  const costs = f.views.hold("costs");
  await tick();
  assert.deepEqual(
    f.calls.map((call) => call.id),
    [`${PAGE}/sales`, `${PAGE}/costs`],
    "each held view reads this tab's copy once",
  );
  assert.equal(f.views.replica("sales").state$.snapshot().stored, true);
  // This tab stored the sales view, not the costs one.
  await serve(f, new Set(["sales"]), { stored: true });
  assert.equal(latest(sales).status, "ready");
  assert.equal(latest(sales).view.title, "sales");
  assert.deepEqual(latest(costs), { status: "pending" }, "a stored miss is not a verdict");
  assert.deepEqual(f.views.replica("costs").state$.snapshot(), { name: "closed", checked: true });
  f.advance(600_000);
  await tick();
  assert.equal(f.calls.length, 2, "standing demand doesn't read the store again");
  // The connection keeps the open view and looks the other up on it.
  f.connect();
  await tick();
  assert.deepEqual(
    f.calls.slice(2).map((call) => call.id),
    [`${PAGE}/costs`],
  );
  await serve(f, new Set(["costs"]));
  assert.equal(latest(costs).status, "ready");
  assert.equal(latest(sales).status, "ready");
  sales.release();
  costs.release();
});

test("a stored miss holds its place until the connection answers, even with a view waiting", async () => {
  const f = fixture({ linked: false, stored: true, limit: 1 });
  const first = f.views.hold("first");
  await tick();
  await serve(f, new Set(), { stored: true });
  assert.deepEqual(f.views.replica("first").state$.snapshot(), { name: "closed", checked: true });
  // A view named while the slot is taken waits until a connection is
  // admitted, even if this tab stored it: the slot rules don't evict a stored
  // miss. Every view waited for the connection before stored reads, so this
  // costs nothing that was there; it leaves a gain on the table.
  const second = f.views.hold("second");
  await tick();
  assert.deepEqual(f.views.open, ["first"]);
  assert.deepEqual(f.views.waiting, ["second"]);
  assert.deepEqual(latest(first), { status: "pending" });
  assert.equal(latest(second).reason, "limit");
  // On the connection the first view is looked up; once the host answers it
  // holds none, the view that waited is looked up.
  f.connect();
  await tick();
  assert.equal(f.calls.at(-1).id, `${PAGE}/first`);
  await serve(f, new Set(["second"]));
  assert.deepEqual(f.views.open, ["first", "second"]);
  await serve(f, new Set(["second"]));
  assert.equal(latest(second).status, "ready");
  first.release();
  second.release();
});
