// The Page's source store and a table that follows a source through it:
// the projection, per-source versions, the one resolver with its byte cache,
// and freeing what nothing reads.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { BehaviorSubject } from "rxjs";
import { setSources, sourcesGenesis } from "../model/sources-doc.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import {
  PageSourceStore,
  SourceUnavailable,
  projectSources,
  sourcesAnswer,
  sourcesAnswer$,
} from "./page-source-store.ts";
import { STATES as OPEN_STATES } from "./host-doc-open-machine.ts";
import { HostDocReplica } from "./host-doc-replica.ts";
import { Store } from "./store.ts";
import { followSource, markDrawnVersion, versionKey } from "./source-follow.ts";

const PAGE = "0b9f2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const tick = () => new Promise((resolve) => setImmediate(resolve));
const asset = (char) => char.repeat(64);
const writer = { principal: "agent", displayName: "Agent", driver: "MCP" };

/** A sources document the host wrote, and `set` for the host's next write. */
function hostDoc() {
  let doc = sourcesGenesis(crypto.randomUUID());
  const revisions = {};
  return {
    get doc() {
      return doc;
    },
    set(sourceId, assetId, name = sourceId) {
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
          { mediaTypes: new Map([[assetId, PARQUET_MEDIA_TYPE]]), by: writer },
        );
      });
      revisions[sourceId] = doc.sources[sourceId].revision;
      return doc;
    },
  };
}

/** A fetch that answers every Page asset with its id's bytes, counting. */
function datasetFetch() {
  const calls = [];
  const request = async (url, { signal } = {}) => {
    calls.push(url);
    signal?.throwIfAborted();
    return new Response(new TextEncoder().encode(url.slice(-64)), {
      headers: { "content-type": PARQUET_MEDIA_TYPE },
    });
  };
  return { calls, request };
}

/** A decoder whose tables record whether they were freed. */
function decoder() {
  const tables = [];
  const loadTableFile = async (bytes) => {
    const table = { text: new TextDecoder().decode(bytes), disposed: false };
    table.dispose = () => (table.disposed = true);
    tables.push(table);
    return table;
  };
  return { tables, loadTableFile };
}

function storeOver(doc) {
  const doc$ = new BehaviorSubject(doc);
  const fetches = datasetFetch();
  const store = new PageSourceStore({ pageId: PAGE, doc$, request: fetches.request });
  return { doc$, store, fetches };
}

test("a Page with no sources document projects no sources", () => {
  assert.deepEqual(projectSources(undefined), {});
  const { store } = storeOver(undefined);
  assert.deepEqual(store.snapshot(), {});
  const seen = [];
  store.versions(["usage"]).subscribe((versions) => seen.push(versions));
  assert.deepEqual(seen, [{ usage: null }]);
  assert.throws(() => store.resolve({ source_id: "usage" }), SourceUnavailable);
});

test("the projection reads each source, and an entry the host would refuse hides only itself", () => {
  const host = hostDoc();
  host.set("usage", asset("a"), "Usage");
  host.set("costs", asset("b"), "Costs");
  const broken = A.change(host.doc, (draft) => {
    draft.sources.costs.revision = "9";
  });
  assert.deepEqual(projectSources(broken), {
    usage: {
      source_id: "usage",
      name: "Usage",
      asset_id: asset("a"),
      media_type: PARQUET_MEDIA_TYPE,
      revision: "1",
      set_at: broken.sources.usage.producer.at,
      pins: { 1: { asset_id: asset("a"), media_type: PARQUET_MEDIA_TYPE } },
    },
  });
});

test("a pinned binding reads the history state its revision names", () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  host.set("usage", asset("b"));
  const { store } = storeOver(host.set("usage", asset("c")));
  assert.deepEqual(store.resolve({ source_id: "usage", revision: "2" }), {
    source_id: "usage",
    asset_id: asset("b"),
    media_type: PARQUET_MEDIA_TYPE,
    revision: "2",
  });
  assert.equal(store.resolve({ source_id: "usage" }).asset_id, asset("c"));
  assert.throws(
    () => store.resolve({ source_id: "usage", revision: "9" }),
    (error) => error instanceof SourceUnavailable && error.reason === "revision",
  );
  assert.throws(
    () => store.resolve({ source_id: "gone", revision: "1" }),
    (error) => error instanceof SourceUnavailable && error.reason === "missing",
  );
});

test("source metadata updates independently of dataset versions, and removal clears the line's input", () => {
  const host = hostDoc();
  const doc = host.set("usage", asset("a"));
  const { store, doc$ } = storeOver(doc);
  const metadata = [];
  const versions = [];
  const line = store.sources$.subscribe((value) => metadata.push(value));
  const consumer = store.versions(["usage"]).subscribe((value) => versions.push(value));
  const at = "2026-11-14T00:00:00.000Z";
  doc$.next(
    A.change(doc, (draft) => {
      draft.sources.usage.producer.at = at;
      draft.sources.usage.history[0].at = at;
    }),
  );
  assert.equal(metadata.length, 2);
  assert.equal(metadata.at(-1).usage.set_at, at);
  assert.equal(versions.length, 1, "time-only metadata does not reload a dataset");
  doc$.next(
    A.change(doc$.value, (draft) => {
      delete draft.sources.usage;
    }),
  );
  assert.deepEqual(store.snapshot(), {});
  assert.deepEqual(versions.at(-1), { usage: null });
  line.unsubscribe();
  consumer.unsubscribe();
  store.destroy();
});

test("a reader waiting on a source the store doesn't hold asks for the document while it waits", () => {
  const host = hostDoc();
  const doc$ = new BehaviorSubject(undefined);
  let asks = 0;
  let standing = 0;
  const demand = () => {
    asks++;
    standing++;
    let held = true;
    return () => {
      if (held) standing--;
      held = false;
    };
  };
  const store = new PageSourceStore({ pageId: PAGE, doc$, demand });
  // Nothing reads a source: nothing asks.
  assert.equal(asks, 0);
  const seen = [];
  const follower = store.versions(["usage"]).subscribe((v) => seen.push(v.usage));
  assert.deepEqual([asks, standing], [1, 1], "a follower of a missing source keeps asking");
  assert.throws(() => store.resolve({ source_id: "usage" }), SourceUnavailable);
  assert.deepEqual([asks, standing], [2, 1], "a resolve of a missing source asks once");
  doc$.next(host.set("usage", asset("a")));
  assert.equal(seen.at(-1).asset_id, asset("a"));
  assert.equal(standing, 0, "a source that arrived stops the asking");
  doc$.next(host.set("costs", asset("b")));
  assert.deepEqual([asks, standing], [2, 0], "a change to another source asks nothing");
  follower.unsubscribe();

  const waiting = store.versions(["gone"]).subscribe(() => {});
  assert.equal(standing, 1);
  waiting.unsubscribe();
  assert.equal(standing, 0, "a reader that stops waiting stops asking");
});

test("each decoder gets its own resolver over the Page's one byte cache", async () => {
  const host = hostDoc();
  const { store, fetches: fetcher } = storeOver(host.set("usage", asset("a")));
  const tables = store.resolver(async (bytes) => ({ kind: "table", bytes }));
  const charts = store.resolver(async (bytes) => ({ kind: "chart", bytes }));
  assert.notEqual(tables, charts);
  const version = store.resolve({ source_id: "usage" });
  assert.equal((await tables.load(version)).table.kind, "table");
  assert.equal((await charts.load(version)).table.kind, "chart");
  assert.equal(fetcher.calls.length, 1, "both read one download");
  assert.deepEqual(charts.cached(), [asset("a")]);
});

test("a refresh reaches the subscriber of that source and not another", () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  host.set("costs", asset("b"));
  const { doc$, store } = storeOver(host.doc);
  const usage = [];
  const costs = [];
  store.versions(["usage"]).subscribe((v) => usage.push(v.usage));
  store.versions(["costs"]).subscribe((v) => costs.push(v.costs));
  assert.equal(usage.length, 1, "each subscriber gets the current version at once");
  assert.equal(costs.length, 1);

  doc$.next(host.set("usage", asset("c")));
  assert.deepEqual(
    usage.map((v) => [v.asset_id, v.revision]),
    [
      [asset("a"), "1"],
      [asset("c"), "2"],
    ],
  );
  assert.equal(costs.length, 1, "refreshing usage doesn't reach a costs subscriber");

  // A new document value that changes no source reaches no one: the store
  // reads only the sources document, so a prose edit never gets this far.
  doc$.next(A.change(host.doc, (draft) => (draft.unrelated = true)));
  doc$.next(A.clone(host.doc));
  assert.equal(usage.length, 2);
  assert.equal(costs.length, 1);

  // The document closing (a retired replica) reads as no sources.
  doc$.next(undefined);
  assert.equal(usage.at(-1), null);
  assert.equal(costs.at(-1), null);
});

test("the resolver turns a binding into the version it reads now", () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  const { doc$, store } = storeOver(host.doc);
  assert.deepEqual(store.resolve({ source_id: "usage" }), {
    source_id: "usage",
    asset_id: asset("a"),
    media_type: PARQUET_MEDIA_TYPE,
    revision: "1",
  });
  doc$.next(host.set("usage", asset("b")));
  assert.equal(store.resolve({ source_id: "usage" }).asset_id, asset("b"));
  assert.deepEqual(store.resolve({ asset_id: asset("d") }), {
    asset_id: asset("d"),
    media_type: PARQUET_MEDIA_TYPE,
    revision: null,
  });
  assert.throws(() => store.resolve({ source_id: "nope" }), /isn't on this Page/);
  assert.throws(() => store.resolve(null), SourceUnavailable);
});

test("one resolver per store, one byte cache: each load decodes its own table", async () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  const { store, fetches } = storeOver(host.doc);
  const { tables, loadTableFile } = decoder();
  const resolver = store.resolver(loadTableFile);
  assert.equal(store.resolver(loadTableFile), resolver);
  const version = store.resolve({ source_id: "usage" });
  const [first, second] = await Promise.all([resolver.load(version), resolver.load(version)]);
  assert.equal(fetches.calls.length, 1, "two tables over one asset fetch it once");
  assert.notEqual(first.table, second.table);
  assert.equal(first.table.text, asset("a"));
  assert.deepEqual(
    { ...first, table: undefined },
    { table: undefined, ...version },
    "the load names the version it drew",
  );
  await resolver.load(store.resolve({ asset_id: asset("a") }));
  assert.equal(fetches.calls.length, 1, "a pinned table over the same asset shares the bytes");
  assert.equal(tables.length, 3);
});

test("a table decoded after its reader left is freed, and destroy stops everything", async () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  const { store, fetches } = storeOver(host.doc);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const tables = [];
  const resolver = store.resolver(async () => {
    await held;
    const table = { disposed: false, dispose: () => (table.disposed = true) };
    tables.push(table);
    return table;
  });
  const reader = new AbortController();
  const loading = resolver.load(store.resolve({ source_id: "usage" }), { signal: reader.signal });
  await tick();
  reader.abort();
  release();
  await assert.rejects(loading, /stopped/);
  assert.equal(tables.length, 1);
  assert.equal(tables[0].disposed, true, "nothing reads it, so it is freed");

  // The byte cache keeps the newest assets only.
  const small = new PageSourceStore({
    pageId: PAGE,
    doc$: new BehaviorSubject(undefined),
    request: fetches.request,
    maxEntries: 2,
  });
  const cached = small.resolver(async () => ({ dispose() {} }));
  for (const char of ["a", "b", "c"]) await cached.load(small.resolve({ asset_id: asset(char) }));
  assert.deepEqual(cached.cached(), [asset("b"), asset("c")]);

  small.destroy();
  assert.deepEqual(cached.cached(), []);
  await assert.rejects(
    cached.load({ asset_id: asset("a"), media_type: PARQUET_MEDIA_TYPE, revision: null }),
    /stopped/,
  );
  assert.throws(() => small.resolver(async () => ({})), /closed/);
});

test("a shared resolver decodes one asset once for every reader, and keeps the newest", async () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  const { fetches } = storeOver(host.doc);
  const store = new PageSourceStore({
    pageId: PAGE,
    doc$: new BehaviorSubject(host.doc),
    request: fetches.request,
    maxEntries: 2,
  });
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const decoded = [];
  const decode = async (bytes) => {
    await held;
    decoded.push(new TextDecoder().decode(bytes));
    if (decoded.at(-1) === asset("c")) throw Error("Not a Parquet file.");
    return new TextEncoder().encode(`arrow ${decoded.at(-1)}`);
  };
  const shared = store.sharedResolver(decode);
  assert.equal(store.sharedResolver(decode), shared);
  const version = store.resolve({ source_id: "usage" });
  // One reader leaves before the decode ends; the other still gets it.
  const leaving = new AbortController();
  const first = shared.load(version, { signal: leaving.signal });
  const second = shared.load(store.resolve({ asset_id: asset("a") }));
  await tick();
  leaving.abort();
  release();
  await assert.rejects(first, { name: "AbortError" });
  const loaded = await second;
  assert.equal(new TextDecoder().decode(loaded.table), `arrow ${asset("a")}`);
  assert.equal(loaded.revision, null, "the load names the version it was asked for");
  const again = await shared.load(version);
  assert.equal(again.table, loaded.table, "the same decoded bytes");
  assert.equal(again.source_id, "usage");
  assert.deepEqual(decoded, [asset("a")], "decoded once");
  assert.equal(fetches.calls.length, 1);
  // A failed decode is kept: the next reader gets the same failure without
  // a second fetch or decode.
  const broken = { asset_id: asset("c"), media_type: PARQUET_MEDIA_TYPE, revision: null };
  await assert.rejects(shared.load(broken), /Not a Parquet file/);
  assert.deepEqual(shared.decoded(), [asset("a"), asset("c")]);
  await assert.rejects(shared.load(broken), /Not a Parquet file/);
  assert.equal(decoded.filter((id) => id === asset("c")).length, 1, "decoded once");
  assert.equal(fetches.calls.length, 2);
  // The newest two assets stay decoded.
  await shared.load({ ...broken, asset_id: asset("b") });
  await shared.load(version);
  await shared.load({ ...broken, asset_id: asset("d") });
  assert.deepEqual(shared.decoded(), [asset("a"), asset("d")]);
  store.destroy();
  assert.throws(() => store.sharedResolver(decode), /closed/);
});

test("a shared resolver tries a failed fetch again", async () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  let calls = 0;
  const request = async (url) => {
    calls++;
    if (calls === 1) return new Response("unavailable", { status: 503 });
    return new Response(new TextEncoder().encode(url.slice(-64)), {
      headers: { "content-type": PARQUET_MEDIA_TYPE },
    });
  };
  const store = new PageSourceStore({ pageId: PAGE, doc$: new BehaviorSubject(host.doc), request });
  let decodes = 0;
  const shared = store.sharedResolver(async (bytes) => {
    decodes++;
    return new TextDecoder().decode(bytes);
  });
  const version = store.resolve({ source_id: "usage" });
  await assert.rejects(shared.load(version));
  assert.deepEqual(shared.decoded(), [], "a failed fetch is not kept");
  assert.equal(decodes, 0);
  const loaded = await shared.load(version);
  assert.equal(loaded.table, asset("a"));
  assert.equal(calls, 2);
  store.destroy();
});

test("a destroyed store reads as a Page with no sources", () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  host.set("costs", asset("b"));
  const { doc$, store } = storeOver(host.doc);
  const seen = [];
  const subscription = store.versions(["usage", "costs"]).subscribe((v) => seen.push(v));
  assert.equal(Object.keys(store.snapshot()).length, 2);
  store.destroy();
  assert.deepEqual(store.snapshot(), {});
  assert.throws(() => store.resolve({ source_id: "usage" }), SourceUnavailable);
  assert.throws(() => store.resolve({ asset_id: asset("a") }), SourceUnavailable);
  assert.deepEqual(seen.at(-1), { usage: null, costs: null }, "subscribers get nulls");
  assert.equal(subscription.closed, false, "and stay open");
  // The document no longer reaches it.
  doc$.next(host.set("usage", asset("c")));
  assert.equal(seen.length, 2);
  assert.deepEqual(store.snapshot(), {});
});

test("a followed table redraws on a refresh, frees the version it replaced, and records what drew", async () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  const { doc$, store } = storeOver(host.doc);
  const { tables, loadTableFile } = decoder();
  const renders = [];
  const drawn = [];
  const element = { dataset: {} };
  const follow = followSource({
    binding: { source_id: "usage" },
    sources: store,
    loadTableFile,
    render: (key, load, version) => renders.push({ key, load, version }),
    onDrawn: (version) => {
      drawn.push(version);
      markDrawnVersion(element, version);
    },
  });
  assert.equal(renders.length, 1);
  assert.equal(renders[0].key, `${asset("a")}:1`);
  const firstTable = await renders[0].load();
  assert.equal(firstTable.text, asset("a"));
  assert.deepEqual(element.dataset, { assetId: asset("a"), sourceRevision: "1" });

  // An agent refreshes the source. A new key replaces the table; the
  // renderer frees the old one on unmount (Sift does), and a load still
  // running for it is stopped.
  const staleLoad = renders[0].load();
  doc$.next(host.set("usage", asset("b")));
  assert.equal(renders.length, 2);
  assert.equal(renders[1].key, versionKey({ asset_id: asset("b"), revision: "2" }));
  await assert.rejects(staleLoad, { name: "AbortError" });
  assert.equal(tables.length, 1, "the replaced version's stopped load decodes nothing");
  const secondTable = await renders[1].load();
  assert.equal(secondTable.text, asset("b"));
  assert.deepEqual(element.dataset, { assetId: asset("b"), sourceRevision: "2" });
  assert.deepEqual(
    drawn.map((v) => [v.asset_id, v.revision]),
    [
      [asset("a"), "1"],
      [asset("b"), "2"],
    ],
  );

  // Another source changing doesn't redraw this table.
  doc$.next(host.set("costs", asset("c")));
  assert.equal(renders.length, 2);

  // The source isn't on the Page any more: the table says so.
  doc$.next(undefined);
  assert.equal(renders.length, 3);
  assert.equal(renders[2].key, "missing");
  assert.equal(renders[2].load, null);

  follow.destroy();
  doc$.next(host.doc);
  assert.equal(renders.length, 3, "a destroyed table follows nothing");
});

test("what the Page knows about its sources document, by lookup state and link", () => {
  const answers = Object.fromEntries(
    OPEN_STATES.map((name) => [name, sourcesAnswer({ name }, "connected")]),
  );
  assert.deepEqual(answers, {
    closed: "unknown",
    absent: "known",
    unserved: "known",
    unreadable: "known",
    opening: "unknown",
    retrying: "unknown",
    failed: "unreachable",
    ready: "known",
    retired: "known",
  });
  const checked = { name: "closed", checked: true };
  for (const link of ["connecting", "reconnecting", "connected"])
    assert.equal(sourcesAnswer(checked, link), "unknown", link);
  assert.equal(sourcesAnswer(checked, "offline"), "unreachable");
  assert.equal(sourcesAnswer({ name: "closed" }, "offline"), "unknown", "not read yet");
});

test("a stored miss reads as unreachable only while the Page shows Offline, and known once a connection opens it", async () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const finds = [];
  let up = false;
  const replica = new HostDocReplica({
    find: (id, { signal } = {}) =>
      new Promise((resolve, reject) => {
        finds.push({ id, resolve, reject });
        signal?.addEventListener("abort", () => reject(signal.reason ?? Error("aborted")));
      }),
    linked: () => up,
    stored: () => true,
    derive: async () => "sources-derived",
  });
  const sync = new Store({ name: "idle", revision: 0, pending: false, link: "connecting" });
  const seen = [];
  const subscription = sourcesAnswer$(replica.state$.state$, sync.state$).subscribe((answer) =>
    seen.push(answer),
  );
  // A view asks: this tab's stored copy is read, and holds no sources.
  const stop = replica.demand();
  await tick();
  assert.equal(replica.state$.snapshot().name, "opening");
  finds[0].reject(Error("Document sources-derived is unavailable"));
  await tick();
  assert.deepEqual(replica.state$.snapshot(), { name: "closed", checked: true });
  assert.deepEqual(seen, ["unknown"], "a new tab still connecting says nothing new");
  // The connection attempt fails: the Page shows Offline.
  sync.update((state) => ({ ...state, link: "offline" }));
  assert.deepEqual(seen, ["unknown", "unreachable"]);
  // Back online: the lookup runs on the connection and opens the document.
  up = true;
  sync.update((state) => ({ ...state, link: "connected" }));
  replica.connected();
  await tick();
  finds.at(-1).resolve({
    doc: () => A.from({ sources: {} }),
    on() {},
    off() {},
  });
  await tick();
  assert.equal(replica.state$.snapshot().name, "ready");
  assert.deepEqual(seen, ["unknown", "unreachable", "unknown", "known"]);
  subscription.unsubscribe();
  stop();
});

test("tables and charts resolve the same usage refresh, pins stay put, and deletion empties every consumer", () => {
  const host = hostDoc();
  host.set("usage", asset("a"));
  const { doc$, store } = storeOver(host.doc);
  const follow = { source_id: "usage" },
    pin = { source_id: "usage", revision: "1" };
  const following = [],
    pinned = [];
  const mounts = [
    [follow, following],
    [pin, pinned],
  ].map(([binding, seen]) =>
    followSource({
      binding,
      sources: store,
      loadTableFile: async () => ({}),
      render: (_key, _load, version) => seen.push(version),
    }),
  );
  doc$.next(host.set("usage", asset("b")));
  assert.equal(following.at(-1).asset_id, asset("b"));
  assert.equal(
    store.resolve(follow).asset_id,
    following.at(-1).asset_id,
    "chart and table use the same resolver",
  );
  assert.equal(pinned.length, 1, "a refresh does not remount a pinned table");
  assert.equal(pinned[0].asset_id, asset("a"));
  const deleted = A.change(A.clone(host.doc), (draft) =>
    setSources(draft, [{ op: "delete_source", source_id: "usage", source_revision: "2" }], {
      mediaTypes: new Map(),
      by: writer,
    }),
  );
  doc$.next(deleted);
  assert.equal(following.at(-1), null);
  assert.equal(pinned.at(-1), null);
  assert.throws(() => store.resolve(follow), SourceUnavailable);
  assert.throws(() => store.resolve(pin), SourceUnavailable);
  for (const mount of mounts) mount.destroy();
  store.destroy();
});

test("a derived source with no current result says why, keeps its pins, and draws again once it has one", async () => {
  const definition = { from: "runs", last: 1 };
  const derived = (doc, input, result, operations = []) =>
    A.change(A.clone(doc), (draft) => {
      setSources(draft, [{ op: "set_source", ...input }, ...operations], {
        mediaTypes: new Map([[input.asset_id, PARQUET_MEDIA_TYPE]]),
        by: writer,
        derived: [
          {
            source_id: "latest",
            definition,
            input: {
              asset_id: input.asset_id,
              revision: String(Number(input.source_revision ?? 0) + 1),
              media_type: PARQUET_MEDIA_TYPE,
            },
            defined: operations.length > 0,
            result,
          },
        ],
      });
    });
  const good = { asset_id: asset("b"), media_type: PARQUET_MEDIA_TYPE };
  const problem = { code: "missing_column", message: "There is no pass column." };
  const first = derived(
    sourcesGenesis(crypto.randomUUID()),
    { source_id: "runs", asset_id: asset("a") },
    good,
    [{ op: "set_source", source_id: "latest", derive: definition }],
  );
  const broken = derived(
    first,
    { source_id: "runs", asset_id: asset("c"), source_revision: "1" },
    { problem },
  );
  const { doc$, store } = storeOver(first);
  const seen = [];
  const follow = followSource({
    binding: { source_id: "latest" },
    sources: store,
    loadTableFile: async () => ({}),
    render: (_key, load, version, why) => seen.push([version?.asset_id ?? null, !!load, why]),
  });
  doc$.next(broken);
  assert.deepEqual(seen, [
    [asset("b"), true, undefined],
    [null, false, problem.message],
  ]);
  assert.throws(
    () => store.resolve({ source_id: "latest" }),
    (error) => error.reason === "problem" && error.message === problem.message,
  );
  // A reader that loads what versions() gave it, unresolved, is refused too.
  await assert.rejects(
    store.resolver(async () => ({})).load(store.snapshot().latest),
    (error) => error.reason === "problem",
  );
  assert.equal(store.resolve({ source_id: "latest", revision: "1" }).asset_id, asset("b"));
  doc$.next(
    derived(broken, { source_id: "runs", asset_id: asset("a"), source_revision: "2" }, good),
  );
  assert.deepEqual(seen.at(-1), [asset("b"), true, undefined]);
  follow.destroy();
  store.destroy();
});
