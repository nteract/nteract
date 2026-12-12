import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { JSDOM } from "jsdom";
import { BehaviorSubject } from "rxjs";
import { setSources, sourcesGenesis } from "../model/sources-doc.ts";
import { DATAFRAME_MEDIA_TYPES, PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";

const {
  DATAFRAME_RENDERERS,
  DATAFRAME_STATUS,
  PRELOAD_MARGIN,
  dataframeFrame,
  dataframeLifecycle,
  dataframeTitleFollower,
  viewportWatcher,
} = await import("./wordgard-dataframes.ts");
const { PageSourceStore } = await import("./page-source-store.ts");
const { dataframeTableMachine } = await import("./dataframe-table-machine.ts");
const { loadTable, runTable } = await import("../shared/machine-test.ts");
const { VirtualTimeScheduler } = await import("rxjs");
const PAGE_ID = "33333333-3333-4333-8333-333333333333";
const ASSET_ID = "e".repeat(64);
const src = `/api/pages/${PAGE_ID}/assets/${ASSET_ID}`;
const WRITER = { principal: "agent", displayName: "Agent", driver: "MCP" };

function sourceStoreFixture({ initial = [] } = {}) {
  let doc = sourcesGenesis(crypto.randomUUID());
  const revisions = {};
  const set = (sourceId, name, assetId = ASSET_ID) => {
    doc = A.change(doc, (draft) => {
      setSources(
        draft,
        [
          {
            op: "set_source",
            source_id: sourceId,
            name,
            asset_id: assetId,
            source_revision: revisions[sourceId] ?? null,
          },
        ],
        { mediaTypes: new Map([[assetId, PARQUET_MEDIA_TYPE]]), by: WRITER },
      );
    });
    revisions[sourceId] = doc.sources[sourceId].revision;
    doc$.next(doc);
  };
  let demands = 0;
  const doc$ = new BehaviorSubject(undefined);
  const store = new PageSourceStore({
    pageId: PAGE_ID,
    doc$,
    demand: () => {
      demands++;
      return () => {
        demands--;
      };
    },
  });
  for (const [id, name] of initial) set(id, name);
  return {
    store,
    set,
    clear: () => doc$.next(undefined),
    get demands() {
      return demands;
    },
    destroy: () => store.destroy(),
  };
}

function withDocument(run) {
  const { window } = new JSDOM("<!doctype html><body></body>");
  const previous = globalThis.document;
  globalThis.document = window.document;
  try {
    return run(window.document);
  } finally {
    globalThis.document = previous;
    window.close();
  }
}

test("each dataframe media type has a lazily loaded renderer", () => {
  // Every type a dataframe node stores, and nothing else.
  assert.deepEqual(Object.keys(DATAFRAME_RENDERERS), [...DATAFRAME_MEDIA_TYPES]);
  assert.deepEqual(Object.keys(DATAFRAME_RENDERERS), [PARQUET_MEDIA_TYPE, "text/csv"]);
  for (const load of Object.values(DATAFRAME_RENDERERS)) assert.equal(typeof load, "function");
});

test("a titled dataframe is named and captioned by its title, as text", () =>
  withDocument(() => {
    const { dom, canvas, load } = dataframeFrame({
      src,
      media_type: PARQUET_MEDIA_TYPE,
      title: "<b>Usage</b> by day",
    });
    assert.equal(dom.getAttribute("aria-label"), "<b>Usage</b> by day");
    assert.equal(dom.querySelector(".wordgard-dataframe-title").textContent, "<b>Usage</b> by day");
    assert.equal(dom.querySelector("b"), null);
    assert.equal(canvas.hidden, false);
    assert.equal(load, DATAFRAME_RENDERERS[PARQUET_MEDIA_TYPE]);
  }));

test("a table's status starts as its waiting text, over the canvas", () =>
  withDocument(() => {
    const { dom, status, announce, canvas } = dataframeFrame({
      src,
      media_type: PARQUET_MEDIA_TYPE,
    });
    assert.equal(status.textContent, DATAFRAME_STATUS.waiting);
    // Waiting and loading aren't announced; the live region starts empty.
    assert.equal(status.hasAttribute("role"), false);
    assert.equal(announce.getAttribute("role"), "status");
    assert.equal(announce.textContent, "");
    assert.equal(dom.querySelectorAll("[role=status], [aria-live]").length, 1);
    // Both live in one body, the status after the canvas, so CSS can lay it
    // over the canvas and hiding it moves nothing.
    const body = dom.querySelector(".wordgard-dataframe-body");
    assert.deepEqual([...body.children], [canvas, status]);
  }));

test('an untitled dataframe is named and captioned "Table", muted', () =>
  withDocument(() => {
    const { dom } = dataframeFrame({ src, media_type: PARQUET_MEDIA_TYPE, title: null });
    assert.equal(dom.getAttribute("aria-label"), "Table");
    const caption = dom.querySelector(".wordgard-dataframe-title");
    assert.equal(caption.textContent, "Table");
    assert.ok(caption.classList.contains("is-untitled"));
    assert.equal(dom.querySelector("button"), null);
  }));

test("an untitled source-bound dataframe falls back to the bound source name", () =>
  withDocument(() => {
    const fixture = sourceStoreFixture({ initial: [["sales", "<b>Monthly</b> sales"]] });
    try {
      for (const title of [null, "", "   "]) {
        const { dom } = dataframeFrame({
          media_type: PARQUET_MEDIA_TYPE,
          title,
          binding: { source_id: "sales" },
          sources: fixture.store,
        });
        assert.equal(dom.getAttribute("aria-label"), "<b>Monthly</b> sales");
        const caption = dom.querySelector(".wordgard-dataframe-title");
        assert.equal(caption.textContent, "<b>Monthly</b> sales");
        assert.equal(caption.classList.contains("is-untitled"), false);
        assert.equal(dom.querySelector("b"), null);
      }
    } finally {
      fixture.destroy();
    }
  }));

test("an explicit dataframe title takes precedence over the bound source name", () =>
  withDocument(() => {
    const fixture = sourceStoreFixture({ initial: [["sales", "Monthly sales"]] });
    try {
      const frame = dataframeFrame({
        media_type: PARQUET_MEDIA_TYPE,
        title: "Q4 revenue summary",
        binding: { source_id: "sales" },
        sources: fixture.store,
      });
      const follower = dataframeTitleFollower({
        title: "Q4 revenue summary",
        binding: { source_id: "sales" },
        sources: fixture.store,
        setTitle: frame.setTitle,
      });
      follower.connect();
      fixture.set("sales", "Renamed sales");
      assert.equal(frame.dom.getAttribute("aria-label"), "Q4 revenue summary");
      assert.equal(frame.caption.textContent, "Q4 revenue summary");
      assert.equal(frame.caption.classList.contains("is-untitled"), false);
      assert.equal(fixture.demands, 0);
      follower.disconnect();
    } finally {
      fixture.destroy();
    }
  }));

test("an untitled source-bound dataframe reacts to source arrival, rename, removal, and disconnects cleanly", () =>
  withDocument(() => {
    const fixture = sourceStoreFixture();
    try {
      const frame = dataframeFrame({
        media_type: PARQUET_MEDIA_TYPE,
        title: null,
        binding: { source_id: "sales" },
        sources: fixture.store,
      });
      // Before metadata arrives, it stays untitled "Table".
      assert.equal(frame.dom.getAttribute("aria-label"), "Table");
      assert.equal(frame.caption.textContent, "Table");
      assert.equal(frame.caption.classList.contains("is-untitled"), true);

      const follower = dataframeTitleFollower({
        title: null,
        binding: { source_id: "sales" },
        sources: fixture.store,
        setTitle: frame.setTitle,
      });
      follower.connect();
      follower.connect(); // idempotent
      assert.equal(fixture.demands, 1);

      // Source metadata arrives after mount.
      fixture.set("sales", "Regional sales");
      assert.equal(frame.dom.getAttribute("aria-label"), "Regional sales");
      assert.equal(frame.caption.textContent, "Regional sales");
      assert.equal(frame.caption.classList.contains("is-untitled"), false);
      assert.equal(fixture.demands, 0);

      // Source is renamed.
      fixture.set("sales", "Global sales");
      assert.equal(frame.dom.getAttribute("aria-label"), "Global sales");
      assert.equal(frame.caption.textContent, "Global sales");
      assert.equal(frame.caption.classList.contains("is-untitled"), false);

      // Source disappears -> reverts to muted "Table".
      fixture.clear();
      assert.equal(frame.dom.getAttribute("aria-label"), "Table");
      assert.equal(frame.caption.textContent, "Table");
      assert.equal(frame.caption.classList.contains("is-untitled"), true);
      assert.equal(fixture.demands, 1);

      // Disconnecting unsubscribes and releases demand; later updates do not touch the frame.
      follower.disconnect();
      assert.equal(fixture.demands, 0);
      fixture.set("sales", "After disconnect");
      assert.equal(frame.caption.textContent, "Table");
      assert.equal(frame.caption.classList.contains("is-untitled"), true);
    } finally {
      fixture.destroy();
    }
  }));

test('an untitled dataframe without a matching named source stays "Table"', () =>
  withDocument(() => {
    const fixture = sourceStoreFixture({ initial: [["other", "Other source"]] });
    try {
      for (const attrs of [
        { binding: { source_id: "missing" }, sources: fixture.store },
        { binding: { asset_id: ASSET_ID }, sources: fixture.store },
        { binding: { source_id: "other" }, sources: null },
      ]) {
        const { dom, caption } = dataframeFrame({
          media_type: PARQUET_MEDIA_TYPE,
          title: null,
          ...attrs,
        });
        assert.equal(dom.getAttribute("aria-label"), "Table");
        assert.equal(caption.textContent, "Table");
        assert.equal(caption.classList.contains("is-untitled"), true);
      }
    } finally {
      fixture.destroy();
    }
  }));

test("a media type this build can't render says so instead of loading", () =>
  withDocument(() => {
    const { status, canvas, load } = dataframeFrame({
      src,
      media_type: "application/json",
      title: null,
    });
    assert.equal(load, undefined);
    assert.equal(canvas.hidden, true);
    assert.match(status.textContent, /can't show application\/json/);
  }));

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};
// Lets settled promises run their callbacks.
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** RxJS virtual time: `advance(ms)` runs every action due by then, in order. */
function virtualTimers() {
  const scheduler = new VirtualTimeScheduler();
  let now = 0;
  return {
    scheduler,
    advance(ms) {
      now += ms;
      scheduler.maxFrames = now;
      scheduler.flush();
      scheduler.frame = now;
    },
    get armed() {
      return scheduler.actions.filter((action) => !action.closed).length;
    },
  };
}

const DELAY = 50,
  PARK = 1000;

/** A lifecycle with virtual timers and a controllable viewport watcher:
 * `near(true|false)` answers through the newest registration. */
function lifecycleFixture() {
  const loads = [],
    mounts = [];
  const status = { hidden: false, textContent: "" };
  const announce = { textContent: "" };
  const canvas = { dataset: {} };
  const timers = virtualTimers();
  const watch = { callback: null, watching: 0, stopped: 0 };
  const lifecycle = dataframeLifecycle({
    canvas,
    status,
    announce,
    attrs: { src },
    delay: DELAY,
    park: PARK,
    scheduler: timers.scheduler,
    observe: (_element, callback) => {
      watch.callback = callback;
      watch.watching++;
      return () => watch.stopped++;
    },
    load: () => {
      const load = deferred();
      loads.push(load);
      return load.promise;
    },
  });
  const module = {
    mount: () => {
      const instance = { destroyed: false, destroy: () => (instance.destroyed = true) };
      mounts.push(instance);
      return instance;
    },
  };
  const near = (value) => watch.callback(value);
  return { lifecycle, loads, mounts, status, announce, module, canvas, watch, near, timers };
}

const TABLE = new URL("../test/fixtures/machines/dataframe-table.json", import.meta.url);

test("the dataframe-table table runs through the pure machine", async () => {
  assert.deepEqual(await runTable(dataframeTableMachine, loadTable(TABLE)), {
    rows: 48,
    pairs: 44,
    unreachable: 12,
    cases: 8,
  });
});

test("a table loads only after it nears the viewport and the delay passes", async () => {
  const f = lifecycleFixture();
  f.lifecycle.connect();
  assert.equal(f.lifecycle.state, "waiting");
  assert.equal(f.status.textContent, DATAFRAME_STATUS.waiting);
  f.timers.advance(10_000);
  assert.equal(f.loads.length, 0, "no chunk or dataset for an offscreen table");
  f.near(true);
  f.timers.advance(DELAY - 1);
  assert.equal(f.loads.length, 0);
  f.timers.advance(1);
  assert.equal(f.loads.length, 1);
  assert.equal(f.lifecycle.state, "loading");
  assert.equal(f.status.textContent, DATAFRAME_STATUS.loading);
  assert.equal(f.watch.stopped, 1, "loading stops watching");
  f.loads[0].resolve(f.module);
  await flush();
  assert.equal(f.lifecycle.state, "mounted");
  assert.equal(f.status.hidden, true);
  // Scrolling away: the watcher's stale callback is ignored and the table,
  // with the reader's view of it, stays.
  f.near(false);
  assert.equal(f.lifecycle.state, "mounted");
  assert.equal(f.mounts[0].destroyed, false);
});

test("scrolling past before the delay cancels the load", () => {
  const f = lifecycleFixture();
  f.lifecycle.connect();
  f.near(true);
  f.timers.advance(DELAY - 1);
  f.near(false);
  assert.equal(f.lifecycle.state, "waiting");
  assert.equal(f.timers.armed, 0);
  f.timers.advance(10_000);
  assert.equal(f.loads.length, 0);
  // Disconnecting a waiting table stops watching; a reconnect watches again.
  f.lifecycle.disconnect();
  assert.equal(f.watch.stopped, 1);
  f.lifecycle.connect();
  assert.equal(f.watch.watching, 2);
  f.near(true);
  f.timers.advance(DELAY);
  assert.equal(f.loads.length, 1);
});

test("a reconnect while loading mounts only the newest table", async () => {
  const f = lifecycleFixture();
  f.lifecycle.connect();
  f.near(true);
  f.timers.advance(DELAY);
  assert.equal(f.lifecycle.state, "loading");
  f.lifecycle.disconnect();
  f.lifecycle.connect();
  f.near(true);
  f.timers.advance(DELAY);
  assert.equal(f.loads.length, 2);
  // The first load resolves late, for a generation that's gone.
  f.loads[0].resolve(f.module);
  await flush();
  assert.equal(f.mounts.length, 0);
  f.loads[1].resolve(f.module);
  await flush();
  assert.equal(f.lifecycle.state, "mounted");
  assert.equal(f.mounts.length, 1);
});

test("a selection move parks the table; it's destroyed only after the park time", async () => {
  const f = lifecycleFixture();
  f.lifecycle.connect();
  f.near(true);
  f.timers.advance(DELAY);
  f.loads[0].resolve(f.module);
  await flush();
  // Wordgard moves the DOM into a selection wrapper: disconnect, connect.
  f.lifecycle.disconnect();
  f.timers.advance(PARK - 1);
  f.lifecycle.connect();
  assert.equal(f.lifecycle.state, "mounted");
  assert.equal(f.mounts[0].destroyed, false);
  assert.equal(f.loads.length, 1);
  assert.equal(f.timers.armed, 0);
  // The move replays CSS animations; the canvas is marked so they're off.
  assert.equal(f.canvas.dataset.moved, "");
  f.lifecycle.disconnect();
  f.timers.advance(PARK - 1);
  assert.equal(f.lifecycle.state, "parked");
  f.timers.advance(1);
  assert.equal(f.lifecycle.state, "idle");
  assert.equal(f.mounts[0].destroyed, true);
});

test("a failed load says so", async () => {
  const f = lifecycleFixture();
  f.lifecycle.connect();
  f.near(true);
  f.timers.advance(DELAY);
  f.loads[0].reject(Error("chunk gone"));
  await flush();
  assert.equal(f.lifecycle.state, "failed");
  assert.equal(f.status.textContent, "Table unavailable.");
  assert.equal(f.announce.textContent, "Table unavailable.");
  assert.equal(f.status.hidden, false);
});

test("a media type with no renderer never connects", () => {
  const status = { hidden: false, textContent: "can't show" };
  const lifecycle = dataframeLifecycle({
    canvas: { dataset: {} },
    status,
    attrs: { src },
    observe: () => assert.fail("watched a table it can't draw"),
  });
  lifecycle.connect();
  lifecycle.disconnect();
  assert.equal(lifecycle.state, "idle");
  assert.equal(status.textContent, "can't show");
});

/** A stub IntersectionObserver that records what it watches. */
function stubObserver() {
  const instances = [];
  class Observer {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.targets = new Set();
      instances.push(this);
    }
    observe(element) {
      this.targets.add(element);
    }
    unobserve(element) {
      this.targets.delete(element);
    }
    report(element, isIntersecting) {
      this.callback([{ target: element, isIntersecting }]);
    }
  }
  return { Observer, instances };
}

test("the viewport watcher shares one observer and routes each entry to its table", () => {
  const { Observer, instances } = stubObserver();
  const listeners = {};
  const watch = viewportWatcher({
    Observer,
    target: { addEventListener: (type, run) => (listeners[type] = run) },
  });
  const a = {},
    b = {};
  const seen = [];
  const stopA = watch(a, (near) => seen.push(["a", near]));
  watch(b, (near) => seen.push(["b", near]));
  assert.equal(instances.length, 1);
  assert.deepEqual(instances[0].options, { rootMargin: PRELOAD_MARGIN });
  instances[0].report(b, true);
  instances[0].report(a, false);
  assert.deepEqual(seen, [
    ["b", true],
    ["a", false],
  ]);
  // Stopping one table leaves the other watched; a late entry for the
  // stopped one goes nowhere.
  stopA();
  assert.deepEqual([...instances[0].targets], [b]);
  instances[0].report(a, true);
  assert.equal(seen.length, 2);
  // Printing counts every watched table as near.
  listeners.beforeprint();
  assert.deepEqual(seen.at(-1), ["b", true]);
  // A re-observe of one element replaces its callback, and the old stop
  // function doesn't remove the new one.
  const stopOld = watch(b, () => seen.push(["old", true]));
  const stopNew = watch(b, (near) => seen.push(["new", near]));
  stopOld();
  assert.ok(instances[0].targets.has(b), "an old stop doesn't unwatch the new registration");
  instances[0].report(b, true);
  assert.deepEqual(seen.at(-1), ["new", true]);
  stopNew();
  assert.equal(instances[0].targets.has(b), false);
});

test("without IntersectionObserver every table counts as near", () => {
  const watch = viewportWatcher({});
  const seen = [];
  const stop = watch({}, (near) => seen.push(near));
  assert.deepEqual(seen, [true]);
  stop();
});

test("only failure reaches the live region; waiting, loading and parking stay quiet", async () => {
  const f = lifecycleFixture();
  f.lifecycle.connect();
  f.near(true);
  f.timers.advance(DELAY);
  assert.equal(f.status.textContent, DATAFRAME_STATUS.loading);
  f.loads[0].resolve(f.module);
  await flush();
  // Parked past expiry, then reconnected: the visible text resets, quietly.
  f.lifecycle.disconnect();
  f.timers.advance(PARK);
  f.lifecycle.connect();
  assert.equal(f.status.textContent, DATAFRAME_STATUS.waiting);
  assert.equal(f.announce.textContent, "");
});
