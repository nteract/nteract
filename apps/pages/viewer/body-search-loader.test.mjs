// The body-search load machine over every state and event, and
// BodySearchLoader's interpretation of it.
import assert from "node:assert/strict";
import { defineMachine } from "../shared/machine.mjs";
import test from "node:test";
import { runTable } from "../shared/machine-test.mjs";
import {
  BODY_SEARCH_LOAD_REJECT as NO,
  bodySearchLoadMachine,
} from "./body-search-load-machine.ts";
import { BodySearchLoader } from "./body-search-loader.ts";

const heron = { query: "heron", access: null, sort: "activity", projectId: null };
const egret = { ...heron, query: "egret" };
const blank = { ...heron, query: "" };

const idle = (params = null) => ({ name: "idle", params });
const loading = (params) => ({ name: "loading", params });
const READY = { name: "ready" };
const FAILED = { name: "failed" };

const list = (params, asks) => ({ type: "list", params, asks });
const bind = (asks) => ({ type: "bind", asks });
const DISCONNECT = { type: "disconnect" };
const LOADED = { type: "loaded" };
const FAILED_LOAD = { type: "failed" };

const IMPORT = { type: "import" };
const begin = (params) => ({ type: "begin", params });
const ok = (state, ...effects) => ({ state, effects });
const no = (state, reason) => ({ state, effects: [], rejected: reason });
const row = (label, state, event, expect, extra = {}) => ({
  label,
  state,
  event,
  expect,
  ...extra,
});

const ROWS = [
  row(
    "a query that asks starts the import",
    idle(),
    list(heron, true),
    ok(loading(heron), IMPORT),
    {
      case: "asks",
    },
  ),
  row("a request that asks nothing waits", idle(), list(heron, false), ok(idle(heron)), {
    case: "quiet",
  }),
  row(
    "an account that can ask starts the import for the waiting query",
    idle(heron),
    bind(true),
    ok(loading(heron), IMPORT),
    {
      case: "asks",
    },
  ),
  row(
    "an account that can't ask leaves it waiting",
    idle(heron),
    bind(false),
    no(idle(heron), NO.quiet),
    {
      case: "quiet",
    },
  ),
  row("a disconnect drops the waiting request", idle(heron), DISCONNECT, ok(idle())),
  row(
    "a newer request replaces the one waiting for the chunk",
    loading(heron),
    list(egret, true),
    ok(loading(egret)),
  ),
  row(
    "an account change waits for the chunk",
    loading(heron),
    bind(false),
    no(loading(heron), NO.loading),
  ),
  row("a disconnect leaves nothing to hand over", loading(heron), DISCONNECT, ok(loading(null))),
  row(
    "the chunk hands the newest request to its BodySearch",
    loading(egret),
    LOADED,
    ok(READY, begin(egret)),
  ),
  row("a failed import shows nothing", loading(heron), FAILED_LOAD, ok(FAILED)),
  row(
    "the next query after a failure tries again",
    FAILED,
    list(egret, true),
    ok(loading(egret), IMPORT),
    {
      case: "asks",
    },
  ),
  row(
    "a request that asks nothing doesn't retry",
    FAILED,
    list(blank, false),
    no(FAILED, NO.quiet),
    {
      case: "quiet",
    },
  ),
  row("an account change doesn't retry", FAILED, bind(true), no(FAILED, NO.failed)),
  row("a disconnect after a failure changes nothing", FAILED, DISCONNECT, no(FAILED, NO.failed)),
];

test("the body-search load table runs through the pure machine", async () => {
  const machine = defineMachine({
    name: "body-search-load",
    states: ["idle", "loading", "ready", "failed"],
    events: ["list", "bind", "disconnect", "loaded", "failed"],
    unreachable: [
      ["idle", "loaded", "The import runs only from loading"],
      ["idle", "failed", "The import runs only from loading"],
      ["failed", "loaded", "The import runs only from loading"],
      ["failed", "failed", "The import runs only from loading"],
      ["ready", "list", "The loaded BodySearch takes listed requests"],
      ["ready", "bind", "The loaded BodySearch takes account changes"],
      ["ready", "disconnect", "The loaded BodySearch takes the disconnect"],
      ["ready", "loaded", "The chunk loads once"],
      ["ready", "failed", "The chunk loads once"],
    ],
    cases: {
      "idle/list": ["asks", "quiet"],
      "idle/bind": ["asks", "quiet"],
      "failed/list": ["asks", "quiet"],
    },
    transition: bodySearchLoadMachine.step,
  });
  assert.deepEqual(await runTable(machine, ROWS), {
    rows: 14,
    pairs: 11,
    unreachable: 9,
    cases: 6,
  });
});

test("only a loading search can settle, and the loaded search owns subsequent requests", () => {
  for (const state of [bodySearchLoadMachine.initial, { name: "ready" }, { name: "failed" }]) {
    for (const event of [{ type: "loaded" }, { type: "failed" }]) {
      assert.throws(() => bodySearchLoadMachine.step(state, event), /only settle while loading/);
    }
  }
  for (const type of ["list", "bind", "disconnect"]) {
    assert.throws(
      () => bodySearchLoadMachine.step({ name: "ready" }, { type }),
      /loaded BodySearch/,
    );
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}

/** A chunk whose BodySearch records what the loader hands it. */
function fakeChunk() {
  const made = [];
  class BodySearch {
    log = [];
    constructor(options) {
      this.options = options;
      made.push(this);
    }
    connect() {
      this.log.push("connect");
      return () => this.log.push("disconnect");
    }
    bind(principal) {
      this.log.push(["bind", principal]);
      return true;
    }
    show(params) {
      this.log.push(["show", params.query]);
      return true;
    }
  }
  return { module: { BodySearch }, made };
}

test("the loader imports on the first query and hands its BodySearch the newest one", async () => {
  const { module, made } = fakeChunk();
  const pending = deferred();
  let loads = 0;
  const call = () => {};
  const memory = new Map();
  const loader = new BodySearchLoader({
    call,
    memory,
    principal: "user:alice",
    load: () => (loads++, pending.promise),
  });
  const disconnect = loader.connect();
  loader.show(blank);
  assert.equal(loads, 0, "an empty query loads nothing");
  loader.show(heron);
  loader.show(egret);
  assert.equal(loads, 1);
  assert.equal(loader.search, null);
  assert.equal(loader.module, null);
  pending.resolve(module);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(loader.store.snapshot(), READY);
  assert.equal(loader.module, module);
  const [search] = made;
  assert.equal(loader.search, search);
  assert.deepEqual(search.options, { call, memory, principal: "user:alice" });
  assert.deepEqual(search.log, ["connect", ["show", "egret"]]);
  loader.show(heron);
  loader.bind("user:bob");
  disconnect();
  assert.deepEqual(search.log.slice(2), [["show", "heron"], ["bind", "user:bob"], "disconnect"]);
});

test("the loader waits for an account that can ask", async () => {
  const { module, made } = fakeChunk();
  let loads = 0;
  const memory = new Map([["user:bob", false]]);
  const loader = new BodySearchLoader({
    call: () => {},
    memory,
    load: async () => (loads++, module),
  });
  loader.connect();
  loader.show(heron);
  loader.bind("user:bob");
  assert.equal(loads, 0, "no account, or one remembered without body search, loads nothing");
  loader.bind("user:alice");
  assert.equal(loads, 1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(made[0].options.principal, "user:alice");
  assert.deepEqual(made[0].log, ["connect", ["show", "heron"]]);
});

for (const [label, load] of [
  ["rejects", () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"))],
  [
    "throws",
    () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    },
  ],
  ["has no BodySearch", async () => ({})],
])
  test(`an import that ${label} fails quietly and the next query tries again`, async () => {
    const { module, made } = fakeChunk();
    const loads = [load, async () => module];
    let count = 0;
    const loader = new BodySearchLoader({
      call: () => {},
      memory: new Map(),
      principal: "user:alice",
      load: () => loads[count++](),
    });
    loader.connect();
    loader.show(heron);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(loader.store.snapshot(), FAILED);
    assert.equal(loader.search, null);
    loader.show(heron);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(count, 2);
    assert.deepEqual(made[0].log, ["connect", ["show", "heron"]]);
  });

test("a loader disconnected during the import connects its BodySearch on the next connect", async () => {
  const { module, made } = fakeChunk();
  const pending = deferred();
  const loader = new BodySearchLoader({
    call: () => {},
    memory: new Map(),
    principal: "user:alice",
    load: () => pending.promise,
  });
  const disconnect = loader.connect();
  loader.show(heron);
  disconnect();
  assert.equal(loader.show(egret), false, "nothing is listed while disconnected");
  pending.resolve(module);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(made[0].log, [], "nothing is asked for a library that left");
  loader.connect();
  loader.show(egret);
  assert.deepEqual(made[0].log, ["connect", ["show", "egret"]]);
});

test("punctuation-only queries do not load the body-search chunk", () => {
  let loads = 0;
  const loader = new BodySearchLoader({
    call: () => {},
    memory: new Map(),
    principal: "user:alice",
    load: () => {
      loads++;
      return fakeChunk().module;
    },
  });
  loader.connect();
  for (const query of ['"', "---", "() :", "   "]) {
    loader.show({ projectId: null, access: null, sort: "activity", query });
  }
  assert.equal(loads, 0);
  assert.deepEqual(loader.store.snapshot().name, "idle");
});
